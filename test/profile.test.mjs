import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { shapeMessagesBody, computeBetas, BETA, applyClaudeCodeHeaders } from "../src/profile.mjs"
import { ClaudeCodeProfilePlugin, PROVIDER_ID } from "../index.mjs"

const mkHeaders = (o = {}) => new Headers({ "user-agent": "opencode/1.0", "anthropic-beta": "claude-code-20250219,context-1m-2025-08-07", ...o })

test("shapeMessagesBody injects billing block with matching cc_version fingerprint, cch, system migration and user_id", async () => {
  const req = {
    model: "claude-sonnet-5-5",
    max_tokens: 1024,
    stream: true,
    system: "You are OpenCode, an interactive CLI tool.",
    messages: [{ role: "user", content: [{ type: "text", text: "01234567890123456789012345 help me refactor" }] }],
    tools: [{ name: "bash", description: "run", input_schema: { type: "object" } }],
  }
  const res = await shapeMessagesBody(JSON.stringify(req), {
    version: "2.1.354", entrypoint: "cli", identitySeed: "test-seed", sessionKey: "conv-a", date: "2026-12-24",
    headers: mkHeaders(), oauthToken: true,
  })
  const defaultNoOauth = await shapeMessagesBody(JSON.stringify(req), {
    version: "2.1.354", entrypoint: "cli", identitySeed: "test-seed", sessionKey: "conv-a", date: "2026-12-24",
    headers: mkHeaders(),
  })
  assert.ok(!defaultNoOauth.meta.betaString.includes(BETA.oauth), "oauthToken defaults off for API-key relays")
  const b = JSON.parse(res.bodyString)
  assert.equal(b.system[0].type, "text")
  assert.match(b.system[0].text, /^x-anthropic-billing-header: cc_version=2\.1\.354\.[0-9a-f]{3}; cc_entrypoint=cli; cch=[0-9a-f]{5}; cc_prompt_id=[0-9a-f-]+; cc_turn_origin=human;$/)
  assert.equal(b.system[1].text, "You are Claude Code, Anthropic's CLI for Claude.")
  assert.ok(b.system[2].text.includes("You are OpenCode"))
  // Original user text preserved and currentDate reminder prepended
  assert.equal(b.messages[0].role, "user")
  assert.ok(b.messages[0].content[0].text.includes("# currentDate\nToday's date is 2026-12-24."))
  assert.equal(b.messages[0].content[1].text, "01234567890123456789012345 help me refactor")
  const uid = JSON.parse(b.metadata.user_id)
  assert.equal(uid.account_uuid.length, 36)
  assert.equal(uid.session_id.length, 36)
  // Display added on progress-display model so redact-thinking can coexist
  assert.equal(b.thinking, undefined)
  assert.ok(res.meta.betaString.startsWith(`${BETA.code},${BETA.oauth},${BETA.context1m},${BETA.interleaved}`))
  assert.ok(res.meta.betaString.includes(BETA.context1m))

  // Idempotency: passing the shaped body again doesn't stack system prompts or reminders
  const again = JSON.parse((await shapeMessagesBody(res.bodyString, { version: "2.1.354", identitySeed: "test-seed", sessionKey: "conv-a", date: "2026-12-24", headers: mkHeaders() })).bodyString)
  assert.equal(again.system.length, b.system.length)
  assert.equal(again.messages[0].content.filter((x) => x.text.includes("Today's date is")).length, 1)
})

test("computeBetas places haiku-5-5 claude-code beta after context scope and omits oauth for non-oauth", () => {
  const haiku = computeBetas({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] }, { oauthToken: false })
  assert.ok(!haiku.includes(BETA.oauth))
  assert.ok(haiku.indexOf(BETA.code) > haiku.indexOf(BETA.promptScope))
  const probe = computeBetas({ model: "claude-sonnet-5-5", max_tokens: 1, messages: [{ role: "user", content: "quota" }] }, { oauthToken: true })
  assert.ok(!probe.includes(BETA.code))
})

test("applyClaudeCodeHeaders sets CLI user-agent, stainless 0.128.0/v26.12.1 and beta header", async () => {
  const s = await shapeMessagesBody({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }, { version: "2.1.358", headers: mkHeaders() })
  const h = applyClaudeCodeHeaders(mkHeaders({ authorization: "Bearer magpie-token" }), { ...s.meta, stream: true }, { version: "2.1.358" })
  assert.equal(h.get("user-agent"), "claude-cli/2.1.358 (external, cli)")
  assert.equal(h.get("x-app"), "cli")
  assert.equal(h.get("x-stainless-package-version"), "0.128.0")
  assert.equal(h.get("x-stainless-runtime-version"), "v26.12.1")
  assert.equal(h.get("anthropic-beta"), s.meta.betaString)
})

test("plugin loader fetch sends Claude Code wire body and headers through stub upstream (gateway + test paths)", async (t) => {
  const seen = []
  const server = http.createServer(async (req, res) => {
    let data = ""
    for await (const chunk of req) data += chunk
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(data) })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } }))
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise((r) => server.close(r)))
  const addr = `http://127.0.0.1:${server.address().port}`

  const prevXdg = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "ccprof-"))
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
  })

  const plugin = await ClaudeCodeProfilePlugin({}, { cliVersion: "2.1.358", cchSigning: true })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider[PROVIDER_ID].npm, "@ai-sdk/anthropic")
  assert.equal(cfg.provider[PROVIDER_ID].passthrough, true)
  assert.equal(cfg.provider[PROVIDER_ID].deferredTools, true)

  const opts = await plugin.auth.loader(async () => ({
    type: "api", key: "sk-relay-test-key-12345", metadata: { baseURL: addr + "/v1" },
  }))
  assert.equal(opts.baseURL, addr + "/v1")

  // Simulate magpie gateway normal headers (e.g. user-agent of OpenCode, or magpie's Test probe)
  const res = await opts.fetch(opts.baseURL + "/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Go-http-client/1.1", "anthropic-beta": "claude-code-20250219", "x-api-key": "magpie-gateway-key" },
    body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 32, stream: false, messages: [{ role: "user", content: "ping" }], system: "hello" }),
  })
  assert.equal(res.status, 200)
  assert.equal(seen.length, 1)
  const got = seen[0]
  assert.equal(got.url, "/v1/messages")
  assert.equal(got.headers["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(got.headers["x-app"], "cli")
  assert.equal(got.headers["x-api-key"], "sk-relay-test-key-12345")
  assert.equal(got.headers["authorization"], undefined)
  assert.notEqual(got.headers["x-api-key"], "magpie-gateway-key")
  assert.equal(got.headers["accept"], "application/json")
  assert.match(got.headers["anthropic-beta"], /^claude-code-20250219,/)
  assert.ok(!got.headers["anthropic-beta"].includes("oauth-2025-04-20"), "API key must not claim oauth beta by default")
  assert.match(got.body.system[0].text, /cc_version=2\.1\.358\.[0-9a-f]{3};.* cch=[0-9a-f]{5};/)
  assert.equal(got.body.system[1].text, "You are Claude Code, Anthropic's CLI for Claude.")
  assert.ok(got.body.system.some((x) => x.text === "hello"))

  // cross-origin refusal: loader must never leak the key elsewhere
  const bad = await opts.fetch("http://127.0.0.1:1/evil", { method: "POST", body: "{}" })
  assert.equal(bad.status, 403)
  assert.equal(seen.length, 1)
})
