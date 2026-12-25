import test from "node:test"
import assert from "node:assert/strict"
import { shapeMessagesBody, BETA } from "../src/profile.mjs"

const m5 = { type: "ephemeral" }
const h1 = { type: "ephemeral", ttl: "1h" }
const opts = { version: "2.1.358", identitySeed: "cache-test", sessionKey: "cache-test", date: "2026-12-25" }
const base = { model: "claude-sonnet-5-5", max_tokens: 256, stream: false }

function marksOf(b) {
  const marks = []
  const isMark = (v) => v && typeof v === "object" && v.type === "ephemeral"
  const add = (where, cc) => marks.push({ where, ttl: cc.ttl || "5m" })
  if (Array.isArray(b.tools)) b.tools.forEach((t, i) => { if (isMark(t?.cache_control)) add(`tools.${i}`, t.cache_control) })
  if (Array.isArray(b.system)) b.system.forEach((s, i) => { if (isMark(s?.cache_control)) add(`system.${i}`, s.cache_control) })
  if (Array.isArray(b.messages)) {
    const walk = (blocks, path) => {
      ;(blocks || []).forEach((x, j) => {
        if (isMark(x?.cache_control)) add(`${path}.${j}`, x.cache_control)
        if (x?.type === "tool_result" && Array.isArray(x.content)) walk(x.content, `${path}.${j}.content`)
      })
    }
    b.messages.forEach((m, i) => { if (Array.isArray(m?.content)) walk(m.content, `messages.${i}.content`) })
  }
  // A top-level cache_control is Anthropic's automatic breakpoint at the end of
  // the request, so it comes after tools, system and messages in cache order.
  if (isMark(b.cache_control)) add("cache_control", b.cache_control)
  return marks
}

function assertLegal(marks) {
  assert.ok(marks.length <= 4, `expected at most 4 cache_control blocks, got ${marks.length}: ${JSON.stringify(marks)}`)
  let seen5m = false
  for (const m of marks) {
    if (m.ttl === "5m") seen5m = true
    else if (m.ttl === "1h") {
      assert.ok(!seen5m, `ttl=1h block at ${m.where} follows a ttl=5m block: ${JSON.stringify(marks)}`)
    }
  }
}

const shape = async (body, extra = {}) => JSON.parse((await shapeMessagesBody(JSON.stringify(body), { ...opts, ...extra })).bodyString)

test("client 1h cache marks are left in place; identity block adds no 5m mark before them", async () => {
  const body = {
    ...base,
    tools: [{ name: "foo", description: "d", input_schema: { type: "object" }, cache_control: h1 }],
    system: [{ type: "text", text: "sys" }, { type: "text", text: "sys2", cache_control: h1 }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "q", cache_control: h1 }] },
    ],
  }
  const res = await shapeMessagesBody(JSON.stringify(body), opts)
  const out = JSON.parse(res.bodyString)
  assert.equal(out.system[1].cache_control, undefined, "identity block must not add a 5m mark ahead of the caller's 1h marks")
  const marks = marksOf(out)
  assert.equal(marks.length, 3)
  assert.deepEqual(marks.map((m) => m.ttl), ["1h", "1h", "1h"])
  assertLegal(marks)
  assert.ok(res.meta.betaString.includes(BETA.extendedCacheTTL))
})

test("a client that already uses all four cache marks is not pushed to five", async () => {
  const body = {
    ...base,
    tools: [{ name: "foo", description: "d", input_schema: { type: "object" }, cache_control: m5 }],
    system: [{ type: "text", text: "sys", cache_control: m5 }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi", cache_control: m5 }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "q", cache_control: m5 }] },
    ],
  }
  const out = await shape(body)
  assert.equal(out.system[1].cache_control, undefined)
  const marks = marksOf(out)
  assert.equal(marks.length, 4)
  assert.deepEqual(marks.map((m) => m.ttl), ["5m", "5m", "5m", "5m"])
  assertLegal(marks)
})

test("Magpie Responses translation (two 1h marks) stays legal and keeps its 1h TTL", async () => {
  const body = {
    ...base,
    system: [{ type: "text", text: "sys", cache_control: h1 }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "q", cache_control: h1 }] },
    ],
  }
  const res = await shapeMessagesBody(JSON.stringify(body), opts)
  const out = JSON.parse(res.bodyString)
  assert.equal(out.system[1].cache_control, undefined)
  const marks = marksOf(out)
  assert.deepEqual(marks.map((m) => m.ttl), ["1h", "1h"])
  assertLegal(marks)
  assert.ok(res.meta.betaString.includes(BETA.extendedCacheTTL))
})

test("Magpie Chat translation (two 5m marks) keeps exactly its own marks", async () => {
  const body = {
    ...base,
    system: [{ type: "text", text: "sys", cache_control: m5 }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "q", cache_control: m5 }] },
    ],
  }
  const out = await shape(body)
  assert.equal(out.system[1].cache_control, undefined)
  const marks = marksOf(out)
  assert.equal(marks.length, 2)
  assert.deepEqual(marks.map((m) => m.ttl), ["5m", "5m"])
  assertLegal(marks)
})

test("with no client cache marks the identity block still carries the default 5m mark", async () => {
  const body = {
    ...base,
    system: [{ type: "text", text: "sys" }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }
  const out = await shape(body)
  assert.deepEqual(out.system[1].cache_control, { type: "ephemeral" })
  assert.equal(out.system[2].cache_control, undefined)
  const marks = marksOf(out)
  assert.equal(marks.length, 1)
  assert.equal(marks[0].where, "system.1")
  assert.equal(marks[0].ttl, "5m")
  assertLegal(marks)
})

test("explicitCache option disables the identity mark even without client marks", async () => {
  const body = {
    ...base,
    system: [{ type: "text", text: "sys" }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }
  const out = await shape(body, { explicitCache: true })
  assert.equal(out.system[1].cache_control, undefined)
  assert.equal(marksOf(out).length, 0)
})

test("top-level automatic cache_control counts toward the four-block budget", async () => {
  const body = {
    ...base,
    cache_control: m5,
    tools: [{ name: "foo", description: "d", input_schema: { type: "object" }, cache_control: m5 }],
    system: [{ type: "text", text: "sys", cache_control: m5 }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: m5 }] }],
  }
  const out = await shape(body)
  assert.equal(out.system[1].cache_control, undefined)
  const marks = marksOf(out)
  assert.equal(marks.length, 4)
  assert.deepEqual(marks.map((m) => m.ttl), ["5m", "5m", "5m", "5m"])
  assertLegal(marks)
})

test("a cache mark nested inside tool_result counts as a client mark", async () => {
  const body = {
    ...base,
    messages: [{
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "t1",
        content: [{ type: "text", text: "result", cache_control: m5 }],
      }],
    }],
  }
  const out = await shape(body)
  assert.equal(out.system[1].cache_control, undefined)
  const marks = marksOf(out)
  assert.equal(marks.length, 1)
  assert.equal(marks[0].where, "messages.0.content.0.content.0")
  assertLegal(marks)
})
