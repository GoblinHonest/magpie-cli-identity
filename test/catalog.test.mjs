import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"

import { CatalogManager, buildSnapshotFromApi } from "../src/catalog.mjs"
import { PROVIDER_IDS, ClaudeCodeProfilePlugin } from "../index.mjs"

function isolateConfig(t) {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-identity-catalog-"))
  process.env.XDG_CONFIG_HOME = dir
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

async function startServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  return `http://127.0.0.1:${server.address().port}`
}

test("bundled models.dev catalog provides Claude limits, vision and reasoning effort levels", () => {
  const catalog = new CatalogManager({})

  const sonnet = catalog.lookup("claude-code-relay/claude-sonnet-5-5", "anthropic")
  assert.deepEqual(sonnet.limit, { context: 1000000, output: 128000 })
  assert.equal(sonnet.reasoning, true)
  assert.deepEqual(sonnet.modalities.input, ["text", "image", "pdf"])
  assert.equal(sonnet.attachment, true)
  assert.deepEqual(sonnet.reasoning_options.find((o) => o.type === "effort").values, ["low", "medium", "high", "xhigh", "max"])

  const haiku = catalog.lookup("claude-haiku-4-5", "anthropic")
  assert.deepEqual(haiku.limit, { context: 200000, output: 64000 })
  assert.equal(haiku.reasoning_options.some((o) => o.type === "effort"), false, "haiku has toggle/budget, no effort levels")

  assert.ok(catalog.lookup("claude-sonnet-4-5-20250929", "anthropic"), "legacy dated id resolves through canonical index")
  assert.ok(catalog.lookup("claude-opus-4-6[1m]", "anthropic"), "bracket marker stripped")
  assert.ok(catalog.lookup("us.anthropic.claude-sonnet-4-5-20250929-v1:0", "anthropic"), "Bedrock id normalized")
  assert.equal(catalog.lookup("no-such-model-xyz", "anthropic"), null)
  assert.equal(catalog.listModels("anthropic").length, 18)
})

test("config hook gives configured option models catalog limits and variants", async (t) => {
  isolateConfig(t)
  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354", models: ["claude-sonnet-5-5"] })
  const cfg = {}
  await p.config(cfg)
  const m = cfg.provider[PROVIDER_IDS.claudeCode].models["claude-sonnet-5-5"]
  assert.deepEqual(m.limit, { context: 1000000, output: 128000 })
  assert.equal(m.reasoning, true)
  assert.deepEqual(Object.keys(m.variants), ["low", "medium", "high", "xhigh", "max"])
  assert.ok(m.modalities.input.includes("image"))
  assert.equal(m.capabilities.input.image, true)
  assert.equal(m.api, undefined)
})

test("relay ids keep their names but capability metadata comes from models.dev", async (t) => {
  const cfgDir = isolateConfig(t)
  const addr = await startServer(t, (req, res) => {
    assert.ok(req.url.startsWith("/v1/models"))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [
      { id: "claude-code-relay/claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
      { id: "group/deepseek-v4.1-flash", display_name: "DeepSeek-V4.1-Flash" },
      { id: "custom/unknown-model", display_name: "Unknown Model" },
    ] }))
  })
  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354" })
  const auth = { key: "sk-test", metadata: { baseURL: addr + "/v1" } }
  const list = await p.provider.models({}, { auth, refresh: true })

  const sonnet = list["claude-code-relay/claude-sonnet-5-5"]
  assert.deepEqual(sonnet.limit, { context: 1000000, output: 128000 })
  assert.equal(sonnet.reasoning, true)
  assert.equal(sonnet.name, "Claude Sonnet 5.5")
  assert.deepEqual(Object.keys(sonnet.variants), ["low", "medium", "high", "xhigh", "max"])
  assert.deepEqual(sonnet.modalities.input, ["text", "image", "pdf"])
  assert.deepEqual(sonnet.capabilities.input, { text: true, image: true, pdf: true })
  assert.equal(sonnet.capabilities.attachment, true)
  assert.equal(sonnet.capabilities.temperature, false)

  const deepseek = list["group/deepseek-v4.1-flash"]
  assert.deepEqual(deepseek.limit, { context: 1000000, output: 384000 })
  assert.deepEqual(Object.keys(deepseek.variants), ["low", "high", "max"])
  assert.equal(deepseek.capabilities.input.image, true)

  const unknown = list["custom/unknown-model"]
  assert.deepEqual(unknown.limit, { context: 200000, output: 64000 })
  assert.equal(unknown.reasoning, false, "unknown models do not claim reasoning support")
  assert.equal(unknown.modalities.input.includes("image"), false)
  assert.equal(unknown.variants, undefined)

  const cacheDir = path.join(cfgDir, "magpie", "plugins", "cli-identity")
  const cacheFile = fs.readdirSync(cacheDir).find((f) => f.startsWith("claudeCode-models-") && f.endsWith(".json"))
  assert.ok(cacheFile, "models cache written")
  const cached = JSON.parse(fs.readFileSync(path.join(cacheDir, cacheFile), "utf8"))
  assert.equal(cached.version, 2)
  assert.equal(cached.models.length, 3)
  assert.equal(cached.models[0].context, undefined, "relay response did not invent context numbers in cache")

  // ctx.local reads the v2 cache and applies the same catalog metadata.
  const local = await p.provider.models({}, { local: true, auth })
  assert.deepEqual(local["claude-code-relay/claude-sonnet-5-5"].limit, { context: 1000000, output: 128000 })
  assert.deepEqual(Object.keys(local["claude-code-relay/claude-sonnet-5-5"].variants), ["low", "medium", "high", "xhigh", "max"])
})

test("rich relay metadata still parses when models.dev lookup is disabled", async (t) => {
  isolateConfig(t)
  const addr = await startServer(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [{
      id: "group/custom-reasoner",
      display_name: "Custom Reasoner",
      context_length: 131072,
      max_completion_tokens: 32768,
      architecture: { input_modalities: ["text", "image"] },
      reasoning: { supported_efforts: ["low", "high"] },
    }] }))
  })
  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354", catalog: false })
  const list = await p.provider.models({}, {
    auth: { key: "sk-test", metadata: { baseURL: addr + "/v1" } }, refresh: true,
  })
  const m = list["group/custom-reasoner"]
  assert.deepEqual(m.limit, { context: 131072, output: 32768 })
  assert.equal(m.reasoning, true)
  assert.equal(m.capabilities.input.image, true)
  assert.deepEqual(Object.keys(m.variants), ["low", "high"])
})

test("relay without /models falls back to the models.dev Anthropic list", async (t) => {
  isolateConfig(t)
  const addr = await startServer(t, (req, res) => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not found" }))
  })
  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354" })
  const list = await p.provider.models({}, {
    auth: { key: "sk-test", metadata: { baseURL: addr + "/v1" } }, refresh: true,
  })
  assert.equal(list[Symbol.for("magpie.fellBack")], undefined)
  assert.equal(Object.keys(list).length, 18)
  const sonnet = list["claude-sonnet-5-5"]
  assert.ok(sonnet)
  assert.deepEqual(sonnet.limit, { context: 1000000, output: 128000 })
  assert.deepEqual(Object.keys(sonnet.variants), ["low", "medium", "high", "xhigh", "max"])
  assert.equal(sonnet.capabilities.input.image, true)
  const haiku = list["claude-haiku-4-5"]
  assert.deepEqual(haiku.limit, { context: 200000, output: 64000 })
  assert.equal(haiku.variants, undefined)
})

test("CatalogManager refresh validates, caches atomically and keeps the old snapshot on failure", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-identity-catalog-manager-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cacheFile = path.join(dir, "models-dev-catalog.json")

  const fakeModels = (n, prefix) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}-${i}`, {
    name: `${prefix} ${i}`,
    limit: { context: 100000 + i, output: 10000 + i },
    reasoning: true,
    modalities: { input: ["text"], output: ["text"] },
    attachment: false,
    tool_call: true,
    temperature: true,
  }]))
  const goodApi = {
    anthropic: { models: {
      "claude-test-1": {
        name: "Claude Test 1",
        limit: { context: 123456, output: 4096 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        modalities: { input: ["text", "image"], output: ["text"] },
        attachment: true,
        tool_call: true,
        temperature: false,
      },
      "claude-test-2": { name: "Claude Test 2", limit: { context: 654321, output: 8192 }, reasoning: true, modalities: { input: ["text"], output: ["text"] } },
    } },
    openai: { models: fakeModels(8, "gpt-mini") },
  }

  let mode = "good"
  const addr = await startServer(t, (req, res) => {
    if (mode === "error") { res.writeHead(503); res.end("down"); return }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(mode === "good" ? goodApi : { nonsense: true }))
  })
  const url = addr + "/api.json"

  const manager = new CatalogManager({ cacheFile, url })
  await manager.refresh(true)
  assert.equal(manager.lastError, "")
  assert.equal(manager.source, "models.dev")
  const first = manager.lookup("claude-test-1", "anthropic")
  assert.deepEqual(first.limit, { context: 123456, output: 4096 })
  assert.deepEqual(first.reasoning_options, [{ type: "effort", values: ["low", "high"] }])
  assert.equal(manager.listModels("anthropic").length, 2)
  const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"))
  assert.equal(saved.version, 2)
  assert.ok(Date.parse(saved.fetchedAt) > 0)

  // New manager restores the disk cache instead of the bundled snapshot.
  const restored = new CatalogManager({ cacheFile, url })
  assert.equal(restored.source, "cache")
  assert.deepEqual(restored.lookup("claude-test-2", "anthropic").limit, { context: 654321, output: 8192 })

  // Invalid payload during refresh keeps the validated snapshot and cache.
  mode = "bad"
  await manager.refresh(true)
  assert.match(manager.lastError, /validation/)
  assert.deepEqual(manager.lookup("claude-test-1", "anthropic").limit, { context: 123456, output: 4096 })

  mode = "error"
  await manager.refresh(true)
  assert.match(manager.lastError, /503/)
  assert.deepEqual(manager.lookup("claude-test-1", "anthropic").limit, { context: 123456, output: 4096 })

  const reloaded = new CatalogManager({ cacheFile, url })
  assert.equal(reloaded.source, "cache")
  assert.deepEqual(reloaded.lookup("claude-test-1", "anthropic").limit, { context: 123456, output: 4096 })
})

test("buildSnapshotFromApi rejects empty or malformed catalogs", () => {
  assert.equal(buildSnapshotFromApi(null), null)
  assert.equal(buildSnapshotFromApi({}), null)
  assert.equal(buildSnapshotFromApi({ anthropic: { models: {} } }), null)
  assert.equal(buildSnapshotFromApi({ anthropic: { models: { a: {} } } }), null)
})
