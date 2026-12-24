import test from "node:test"
import assert from "node:assert/strict"
import { xxHash64, signCCH, normalizeCCHInput } from "../src/cch.mjs"

const BASE = `{"model":"model-a","messages":[{"role":"user","content":[{"type":"text","text":"x"}]}],"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.220.test; cc_entrypoint=sdk-cli; cch=00000;"},{"type":"text","text":"system-x"}],"tools":[],"metadata":{"user_id":"meta-x"},"max_tokens":1,"thinking":{"type":"adaptive","display":"omitted"},"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]},"output_config":{"effort":"high"},"stream":true}`

const getCCH = (str) => str.match(/ cch=([0-9a-f]{5});/)[1]

test("xxHash64 matches known XXH64 vectors", () => {
  assert.equal(xxhHex(""), "ef46db3751d8e999")
  assert.equal(xxhHex("a"), "d24ec4f1a98c6e5b")
})
function xxhHex(s) { return xxHash64(Buffer.from(s)).toString(16).padStart(16, "0") }

// Exact expected vectors from CLIProxyAPI's claude_signing_test.go
test("CCH matches CLIProxyAPI known vectors", () => {
  const cases = [
    ["base", BASE, "7ee87"],
    ["model ignored", BASE.replace('"model":"model-a"', '"model":"model-b"'), "7ee87"],
    ["max_tokens ignored", BASE.replace('"max_tokens":1', '"max_tokens":2'), "7ee87"],
    ["text changes", BASE.replace('"text":"x"', '"text":"y"'), "b9cc8"],
    ["system changes", BASE.replace('"system-x"', '"system-y"'), "a30d3"],
    ["metadata changes", BASE.replace('"user_id":"meta-x"', '"user_id":"meta-y"'), "7a89d"],
    ["thinking changes", BASE.replace('"thinking":{"type":"adaptive","display":"omitted"}', '"thinking":{"type":"disabled"}'), "7205c"],
    ["context changes", BASE.replace('"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]}', '"context_management":{"edits":[]}'), "05073"],
    ["effort changes", BASE.replace('"effort":"high"', '"effort":"low"'), "12366"],
    ["stream changes", BASE.replace('"stream":true', '"stream":false'), "60400"],
    ["nested model ignored", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","model":"a"}'), "0601b"],
    ["nested max_tokens omitted", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","max_tokens":2}'), "7ee87"],
    ["top fallbacks omitted", BASE.replace('"stream":true}', '"stream":true,"fallbacks":[{"model":"fallback-a"}]}'), "7ee87"],
    ["trailing dispatch run keeps native comma", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","max_tokens":999,"fallbacks":[{"model":"fallback-model"}]}'), "4589b"],
  ]
  for (const [name, body, want] of cases) {
    assert.equal(getCCH(JSON.parse(signCCH(body, "")).system[0].text), want, name)
  }
})

test("CCH does not touch literal cch=00000; inside message text and preserves bytes outside", () => {
  const literal = "keep literal cch=00000; in the message"
  const body = BASE.replace('"text":"x"', `"text":"${literal}"`)
  const signed = signCCH(body, "")
  assert.equal(signed.includes(literal), true)
  // Replace only the cch digits in system.0.text, never a same-looking
  // cch=00000; token inside a user message that happens to come first.
  const sysMatch = signed.match(/("system"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*".*?cch=)([0-9a-f]{5})(;)/s)
  assert.ok(sysMatch, "billing block found in system[0]")
  const unsigned = signed.slice(0, sysMatch.index + sysMatch[1].length) + "00000" + signed.slice(sysMatch.index + sysMatch[1].length + 5)
  assert.equal(unsigned, body)
})
