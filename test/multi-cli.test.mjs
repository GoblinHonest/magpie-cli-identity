import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import zlib from "node:zlib"

import { parseNpmRelease, parseReleasePayload, VERSION_SPECS } from "../src/version.mjs"
import {
  shapeCodexBody, applyCodexHeaders,
  shapeGrokBody, applyGrokHeaders,
  shapeGeminiCliBody, applyGeminiCliHeaders,
  shapeAntigravityBody, applyAntigravityHeaders,
  openCodeSessionId, applyOpenCodeHeaders,
} from "../src/cli-shapes.mjs"
import {
  PROVIDER_IDS,
  ClaudeCodeProfilePlugin,
  CodexCliProfilePlugin,
  GeminiCliProfilePlugin,
  AntigravityProfilePlugin,
  GrokCliProfilePlugin,
  OpenCodeCliProfilePlugin,
} from "../index.mjs"

test("npm release verification handles Codex npm-alias, OpenCode floor/stable JSON, Grok stable text and Gemini pure JS", () => {
  const codexTargets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]
  const codexGood = {
    name: "@openai/codex",
    version: "0.181.0",
    optionalDependencies: Object.fromEntries(codexTargets.map((t) => [`@openai/codex-${t}`, `npm:@openai/codex@0.181.0-${t}`])),
  }
  assert.equal(parseNpmRelease(codexGood, VERSION_SPECS.codex), "0.181.0")
  const codexBad = structuredClone(codexGood)
  codexBad.optionalDependencies["@openai/codex-win32-x64"] = "npm:@openai/codex@0.180.0-win32-x64"
  assert.equal(parseNpmRelease(codexBad, VERSION_SPECS.codex), null)

  assert.equal(parseReleasePayload('{"version":"2.7.0"}', VERSION_SPECS.openCode, "stable"), "2.7.0")
  assert.equal(parseReleasePayload('{"version":"2.4.3"}', VERSION_SPECS.openCode, "stable"), null, "below 2.4.4 floor rejected")
  assert.equal(parseReleasePayload("1.0.117\n", VERSION_SPECS.grok, "stable"), "1.0.117")

  assert.equal(parseNpmRelease({ name: "@google/gemini-cli", version: "0.75.0", optionalDependencies: { "node-pty": "1.0.0" } }, VERSION_SPECS.geminiCli), "0.75.0")
})

test("Codex and Grok Responses bodies and headers carry CLI wire identity", () => {
  const codex = shapeCodexBody(JSON.stringify({
    model: "gpt-5.1-codex", input: "hello", max_output_tokens: 32, temperature: 0.5, service_tier: "fast", store: true,
  }), { sessionKey: "conv-1", identitySeed: "acct-a" })
  const cb = JSON.parse(codex.bodyString)
  assert.equal(cb.store, false)
  assert.equal(cb.stream, true)
  assert.equal(cb.instructions, "")
  assert.equal(cb.service_tier, "priority")
  assert.equal(cb.temperature, undefined)
  assert.equal(cb.max_output_tokens, undefined)
  assert.equal(cb.prompt_cache_key, codex.meta.sessionId)
  assert.match(codex.meta.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  const ch = applyCodexHeaders({ authorization: "Bearer wrong" }, codex.meta, { version: "0.180.0", apiKey: "sk-codex" })
  assert.equal(ch.get("originator"), "codex_cli_rs")
  assert.equal(ch.get("user-agent"), "codex_cli_rs/0.180.0 (Mac OS 26.5.2; arm64) Apple_Terminal/455")
  assert.equal(ch.get("version"), "0.180.0")
  assert.equal(ch.get("session-id"), codex.meta.sessionId)
  assert.equal(ch.get("thread-id"), codex.meta.threadId)
  assert.equal(ch.get("authorization"), "Bearer sk-codex")

  const grok = shapeGrokBody({ model: "grok-4", input: [{ type: "message", role: "user", content: "hi" }] }, { sessionKey: "g-1" })
  const gh = applyGrokHeaders({}, grok.meta, { version: "1.0.116", apiKey: "xai-key" })
  assert.equal(gh.get("user-agent"), "xai-grok-workspace/1.0.116")
  assert.equal(gh.get("x-grok-client-version"), "1.0.116")
  assert.equal(gh.get("x-xai-token-auth"), "xai-grok-cli")
  assert.equal(gh.get("x-grok-client-identifier"), "grok-shell")
  assert.equal(gh.get("authorization"), "Bearer xai-key")
})

test("Gemini CLI and Antigravity Code Assist envelopes and headers match their clients", () => {
  const inner = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], model: "gemini-2.5-pro" })
  const gc = shapeGeminiCliBody(inner, { sessionKey: "gc-1", project: "proj-123" })
  const gcb = JSON.parse(gc.bodyString)
  assert.equal(gcb.model, "gemini-2.5-pro")
  assert.equal(gcb.request.model, undefined)
  assert.ok(gcb.user_prompt_id)
  assert.equal(gcb.project, "proj-123")
  const gch = applyGeminiCliHeaders({ "x-goog-api-key": "stale" }, gc.meta, { version: "0.74.1", apiKey: "gm-key" })
  assert.equal(gch.get("user-agent"), "GeminiCLI/0.74.1 (Windows; AMD64)")
  assert.equal(gch.get("x-goog-api-client"), "gl-node/22.14.0 gemini-cli/0.74.1")
  assert.equal(gch.get("authorization"), "Bearer gm-key")
  assert.equal(gch.get("x-goog-api-key"), null)

  const ag = shapeAntigravityBody(inner, { version: "4.3.0", sessionKey: "ag-1" })
  const agb = JSON.parse(ag.bodyString)
  assert.equal(agb.model, "gemini-2.5-pro")
  assert.equal(agb.userAgent, "vscode/1.X.X (Antigravity/4.3.0)")
  assert.match(agb.requestId, /^[0-9a-f-]{36}$/)
  const agh = applyAntigravityHeaders({}, ag.meta, { version: "4.3.0", apiKey: "ag-key" })
  assert.equal(agh.get("user-agent"), "vscode/1.X.X (Antigravity/4.3.0)")
  assert.equal(agh.get("x-client-name"), "antigravity")
  assert.equal(agh.get("x-client-version"), "4.3.0")
})

test("OpenCode session id and gzip body headers match OpenCode 2.x CLI", () => {
  const sid = openCodeSessionId("conv-open")
  assert.match(sid, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(openCodeSessionId("conv-open"), sid, "deterministic per seed")
  const packed = applyOpenCodeHeaders({ "x-magpie-session": "abc" }, { sessionId: "conv-open" }, {
    version: "2.6.7", apiKey: "sk-oc", bodyString: '{"model":"kimi-k2.5"}', url: "https://opencode.ai/zen/v1/chat/completions",
  })
  assert.equal(packed.headers.get("user-agent"), "opencode/latest/2.6.7/cli")
  assert.equal(packed.headers.get("x-opencode-client"), "cli")
  assert.equal(packed.headers.get("x-opencode-session-id"), sid)
  assert.equal(packed.headers.get("x-magpie-session"), null)
  assert.equal(packed.headers.get("content-encoding"), "gzip")
  assert.equal(zlib.gunzipSync(packed.body).toString("utf8"), '{"model":"kimi-k2.5"}')
})

test("six exported plugins register distinct provider cards and loader fetches hit upstream wire formats", async (t) => {
  isolateConfig(t)

  const seen = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString("utf8")
    seen.push({ url: req.url, headers: req.headers, raw })
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end("data: {}\n\n")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  const addr = `http://127.0.0.1:${server.address().port}`

  const cases = [
    { factory: CodexCliProfilePlugin, id: PROVIDER_IDS.codex, base: addr + "/v1", npm: "@ai-sdk/openai", uaPrefix: "codex_cli_rs/", pathPrefix: "/v1/responses" },
    { factory: GrokCliProfilePlugin, id: PROVIDER_IDS.grok, base: addr + "/v1", npm: "@ai-sdk/openai", uaPrefix: "xai-grok-workspace/", pathPrefix: "/v1/responses" },
    { factory: GeminiCliProfilePlugin, id: PROVIDER_IDS.geminiCli, base: addr, npm: "@ai-sdk/google", uaPrefix: "GeminiCLI/", pathPrefix: "/v1internal:streamGenerateContent" },
    { factory: AntigravityProfilePlugin, id: PROVIDER_IDS.antigravity, base: addr, npm: "@ai-sdk/google", uaPrefix: "vscode/1.X.X (Antigravity/", pathPrefix: "/v1internal:streamGenerateContent" },
    { factory: OpenCodeCliProfilePlugin, id: PROVIDER_IDS.openCode, base: addr + "/v1", npm: "@ai-sdk/openai-compatible", uaPrefix: "opencode/latest/", pathPrefix: "/v1/chat/completions" },
  ]

  for (const c of cases) {
    const plugin = await c.factory({}, { cliVersion: "1.2.3" })
    const cfg = {}
    await plugin.config(cfg)
    assert.equal(cfg.provider[c.id].npm, c.npm)
    assert.ok(plugin.provider.models && plugin.auth.provider === c.id)

    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "secret-key-123", metadata: { baseURL: c.base } }))
    const before = seen.length
    const res = await loader.fetch(c.base + "/models/gemini-2.5-pro:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }], contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(seen.length, before + 1)
    const got = seen[seen.length - 1]
    assert.ok(got.url.startsWith(c.pathPrefix), `${c.id}: got path ${got.url}`)
    assert.ok(got.headers["user-agent"].startsWith(c.uaPrefix), `${c.id}: got UA ${got.headers["user-agent"]}`)
    assert.ok(JSON.stringify(got.headers).includes("secret-key-123"), `${c.id}: api key forwarded`)

    const bad = await loader.fetch("http://127.0.0.1:1/leak", { method: "POST", body: "{}" })
    assert.equal(bad.status, 403, `${c.id}: cross-origin refused`)
  }
})

function isolateConfig(t) {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-identity-"))
  process.env.XDG_CONFIG_HOME = dir
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    fs.rmSync(dir, { recursive: true, force: true })
  })
}

test("account identities are stable and separate keys sharing their last eight characters", async (t) => {
  isolateConfig(t)
  const plugin = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.358" })
  t.mock.method(globalThis, "fetch", async (_, init) => Response.json(JSON.parse(JSON.parse(init.body).metadata.user_id)))
  const identity = async (key) => {
    const loader = await plugin.auth.loader(async () => ({ key, metadata: { baseURL: "https://relay.invalid" } }))
    const res = await loader.fetch(loader.baseURL + "/messages", {
      method: "POST", headers: { "x-cli-profile-session": "same-conversation" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    })
    return res.json()
  }
  const first = await identity("fake-a-12345678")
  const second = await identity("fake-b-12345678")
  assert.deepEqual(await identity("fake-a-12345678"), first)
  for (const field of ["device_id", "account_uuid", "session_id"]) assert.notEqual(first[field], second[field], field)
})

test("review fixes: auth.same separates same key on different Base URLs", (t) => {
  isolateConfig(t)
  return (async () => {
    const p = await ClaudeCodeProfilePlugin({}, {})
    const same = p.auth.same
    assert.equal(same({ key: "k1", metadata: { baseURL: "https://a.example/v1" } }, { key: "k1", metadata: { baseURL: "https://a.example" } }), true)
    assert.equal(same({ key: "k1", metadata: { baseURL: "https://a.example/v1" } }, { key: "k1", metadata: { baseURL: "https://b.example/v1" } }), false)
    assert.equal(same({ key: "k1", metadata: { baseURL: "https://a.example/v1" } }, { key: "k2", metadata: { baseURL: "https://a.example/v1" } }), false)
  })()
})

test("loader strips caller credentials and internal headers, keeps GET and never follows redirects", async (t) => {
  isolateConfig(t)
  const seen = []
  t.mock.method(globalThis, "fetch", async (input, init) => {
    seen.push(new Request(input, init))
    return Response.redirect("https://other.invalid/models", 307)
  })
  const plugin = await ClaudeCodeProfilePlugin({}, {
    cliVersion: "2.1.358", extraHeaders: { cookie: "blocked", "X-Magpie-Trace": "blocked" },
  })
  const auth = { key: "fake-account", metadata: { baseURL: "https://relay.invalid" } }
  const loader = await plugin.auth.loader(async () => auth)
  const url = loader.baseURL + "/models?limit=3"
  const headers = {
    "X-Cli-Profile-Session": "conv", "X-Magpie-Trace": "private", cookie: "session=private",
    authorization: "Bearer caller", "x-api-key": "caller", "x-goog-api-key": "caller",
    "proxy-authorization": "Basic caller", "x-trace": "keep",
  }
  for (const method of ["GET", "HEAD", "POST"]) {
    const res = method === "HEAD"
      ? await loader.fetch(new Request(url, { method, headers }))
      : await loader.fetch(url, { method, headers, redirect: "follow", body: method === "POST" ? '{"messages":[]}' : undefined })
    assert.equal(res.status, 307)
    const req = seen.at(-1)
    assert.equal(req.method, method)
    if (method !== "POST") assert.equal(req.url, url)
    assert.equal(req.redirect, "manual")
    assert.equal(req.headers.get("x-trace"), "keep")
    assert.equal(req.headers.get("x-api-key"), auth.key)
    for (const k of ["cookie", "x-magpie-trace", "x-cli-profile-session", "authorization", "proxy-authorization", "x-goog-api-key"]) {
      assert.equal(req.headers.get(k), null, `${method}: ${k}`)
    }
    assert.equal((await loader.fetch(res.headers.get("location"), { method: "GET" })).status, 403)
  }
  assert.equal(seen.length, 3)
  const models = await plugin.provider.models({}, { auth, refresh: true })
  assert.equal(seen.at(-1).redirect, "manual")
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
})

test("invalid account base and cross-origin rewritten endpoints are refused before fetch", async (t) => {
  isolateConfig(t)
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response())
  const plugin = await GeminiCliProfilePlugin({}, { cliVersion: "0.74.1", upstreamPath: "@other.invalid/generate" })
  for (const baseURL of ["invalid", "https://relay.invalid"]) {
    const loader = await plugin.auth.loader(async () => ({ key: "fake-account", metadata: { baseURL } }))
    const res = await loader.fetch("https://relay.invalid/generate", { method: "POST", body: "{}" })
    assert.equal(res.status, 403)
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test("review fixes: Claude bearer mode strips x-api-key, applies extraHeaders and optional flags", async (t) => {
  isolateConfig(t)

  let seenReq = null
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const c of req) raw += c
    seenReq = { headers: req.headers, body: JSON.parse(raw) }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end("data: {\"type\":\"message_start\"}\n\n")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  const addr = `http://127.0.0.1:${server.address().port}`

  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.358", authHeader: "bearer", passthrough: false, deferredTools: false, extraHeaders: { "x-custom-trace": "abc123", "x-api-key": "evil" } })
  const cfg = {}
  await p.config(cfg)
  assert.equal(cfg.provider[PROVIDER_IDS.claudeCode].passthrough, undefined)
  assert.equal(cfg.provider[PROVIDER_IDS.claudeCode].deferredTools, undefined)

  const loader = await p.auth.loader(async () => ({ type: "api", key: "sk-bearer-key", metadata: { baseURL: addr + "/v1" } }))
  await loader.fetch(addr + "/v1/messages", {
    method: "POST",
    headers: { "x-api-key": "leftover-key", authorization: "Bearer wrong", "content-type": "application/json" },
    // probe-like body with no stream field: Claude profile must send stream:true
    body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(seenReq.headers["authorization"], "Bearer sk-bearer-key")
  assert.equal(seenReq.headers["x-api-key"], undefined)
  assert.equal(seenReq.headers["x-custom-trace"], "abc123")
  assert.equal(seenReq.headers["accept"], "text/event-stream")
  assert.equal(seenReq.body.stream, true)
  assert.ok(!seenReq.headers["anthropic-beta"].includes("oauth-"))
})

test("review fixes: chat.headers bridges session id into Codex session-id, prompt_cache_key and client_metadata", async (t) => {
  isolateConfig(t)

  let seenReq = null
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const c of req) raw += c
    seenReq = { headers: req.headers, body: JSON.parse(raw) }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end("data: {}\n\n")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  const addr = `http://127.0.0.1:${server.address().port}`

  const p = await CodexCliProfilePlugin({}, { cliVersion: "0.180.0" })
  const out = { headers: {} }
  await p["chat.headers"]({ sessionID: "conv-bridge-1", provider: { info: { id: PROVIDER_IDS.codex } }, message: { model: { providerID: PROVIDER_IDS.codex } } }, out)
  assert.equal(out.headers["x-cli-profile-session"], "conv-bridge-1")

  // Another provider's request must not get our bridge header
  const other = { headers: {} }
  await p["chat.headers"]({ sessionID: "conv-other", provider: { info: { id: PROVIDER_IDS.grok } }, message: { model: { providerID: PROVIDER_IDS.grok } } }, other)
  assert.equal(other.headers["x-cli-profile-session"], undefined)

  const loader = await p.auth.loader(async () => ({ type: "api", key: "sk-codex", metadata: { baseURL: addr } }))
  // Bare origin gets /v1 appended for OpenAI-style base
  assert.equal(loader.baseURL, addr + "/v1")
  await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { ...out.headers, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.1-codex", prompt_cache_key: "stale-key", input: "hi" }),
  })
  assert.equal(seenReq.headers["x-cli-profile-session"], undefined)
  assert.equal(seenReq.body.prompt_cache_key, seenReq.headers["session-id"])
  assert.equal(seenReq.body.client_metadata["x-codex-window-id"], seenReq.headers["x-codex-window-id"])
  assert.equal(seenReq.body.client_metadata["x-codex-window-id"], `${seenReq.headers["session-id"]}:0`)
  assert.notEqual(seenReq.headers["session-id"], "stale-key")
})

test("models refresh returns vendor ids without built-in default duplicates, avoids Claude discovery headers, and caches the list", async (t) => {
  isolateConfig(t)

  let failNext = false
  let lastModelsHeaders = {}
  const server = http.createServer(async (req, res) => {
    if (req.url.includes("/models")) lastModelsHeaders = req.headers
    if (failNext) { res.writeHead(503); res.end("down"); return }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [
      { id: "claude-code-relay/claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
      { id: "group/deepseek-v4.1-flash", display_name: "DeepSeek-V4.1-Flash" },
    ] }))
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  const addr = `http://127.0.0.1:${server.address().port}`

  // Use the Claude Code plugin: it used to send anthropic-version + claude-cli UA
  // on /models and mix defaultModels into the fetched list.
  const p = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354" })
  const given = { api: addr + "/v1", models: { "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" } } }
  const ctx = { auth: { key: "sk-test", metadata: { baseURL: addr + "/v1" } }, refresh: true }
  const list = await p.provider.models(given, ctx)

  // Must NOT trigger upstream Magpie's Claude Code discovery alias rewriting.
  assert.equal(lastModelsHeaders["anthropic-version"], undefined, "models fetch must not send anthropic-version header")
  assert.ok(!/claude-cli\//.test(lastModelsHeaders["user-agent"] || ""), "models fetch must not send claude-cli UA")
  assert.equal(lastModelsHeaders["x-api-key"], "sk-test")

  assert.ok(list["claude-code-relay/claude-sonnet-5-5"], "prefixed vendor id kept as sent")
  assert.ok(list["group/deepseek-v4.1-flash"], "group/ id from vendor kept as sent")
  assert.equal(list["claude-sonnet-5-5"], undefined, "built-in default claude-sonnet-5-5 not injected alongside vendor ids")
  assert.equal(list["claude-opus-5-5"], undefined, "other unserved built-in defaults not injected")

  // Non-refresh (host's ordinary listing) but NOT ctx.local: still fetches from relay.
  const freshPlugin = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.354" })
  const nonRefresh = await freshPlugin.provider.models(given, { auth: { key: "sk-test", metadata: { baseURL: addr + "/v1" } } })
  assert.ok(nonRefresh["claude-code-relay/claude-sonnet-5-5"], "host ordinary listing also fetches real relay list")

  // ctx.local: pure local read, must hit cache and NOT call the network.
  lastModelsHeaders = {}
  const localOnly = await freshPlugin.provider.models(given, { local: true, auth: { key: "sk-test", metadata: { baseURL: addr + "/v1" } } })
  assert.ok(localOnly["claude-code-relay/claude-sonnet-5-5"], "ctx.local serves cached vendor list")
  assert.equal(Object.keys(lastModelsHeaders).length, 0, "ctx.local made no network request")

  failNext = true
  const fb = await p.provider.models(given, ctx)
  assert.equal(fb[Symbol.for("magpie.fellBack")], true, "failed refresh flagged as fallback so host keeps prior list")
  assert.ok(fb["claude-code-relay/claude-sonnet-5-5"], "cached vendor list used as fallback instead of short defaults")
})
