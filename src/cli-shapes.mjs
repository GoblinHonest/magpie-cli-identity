// Wire body and header shapers for Codex CLI, Gemini CLI, Antigravity,
// Grok CLI and OpenCode CLI. Pure functions with injectable seed/session so
// unit tests never touch the network.

import crypto from "node:crypto"
import zlib from "node:zlib"

export function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s), "utf8").digest("hex")
}

export function sha1Hex(s) {
  return crypto.createHash("sha1").update(String(s), "utf8").digest("hex")
}

export function uuidFromSeed(seed) {
  const h = crypto.createHash("sha256").update("cli-profile-uuid|" + String(seed)).digest()
  const b = Buffer.from(h.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const s = b.toString("hex")
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

export const trimSlash = (u) => String(u || "").trim().replace(/\/+$/, "")

export function openAIBase(u) {
  let b = trimSlash(u)
  for (const suffix of ["/chat/completions", "/responses", "/messages", "/models"]) {
    if (b.toLowerCase().endsWith(suffix)) { b = b.slice(0, -suffix.length); break }
  }
  b = b.replace(/\/+$/, "")
  return b.endsWith("/v1") ? b : b + "/v1"
}

export function rootBase(u) {
  return trimSlash(u).replace(/\/v1internal(?::.*)?$/i, "").replace(/\/+$/, "")
}

export function sessionSeedFrom(input) {
  if (!input) return "default"
  try {
    const s = typeof input === "string" ? JSON.parse(input) : input
    if (s?.prompt_cache_key && typeof s.prompt_cache_key === "string") return s.prompt_cache_key
    if (s?.metadata?.user_id) {
      try { const u = JSON.parse(s.metadata.user_id); if (u?.session_id) return String(u.session_id) } catch {}
      return String(s.metadata.user_id)
    }
    if (s?.user_prompt_id) return String(s.user_prompt_id)
    if (s?.request?.session_id) return String(s.request.session_id)
    // Hash the first user message so a conversation's turns share an identity.
    const msgs = s?.messages || (Array.isArray(s?.input) ? s.input : null)
    if (Array.isArray(msgs)) {
      const first = msgs.find((m) => m && m.role === "user") || msgs[0]
      if (first) return sha256Hex(JSON.stringify(first)).slice(0, 32)
    }
    if (typeof s?.input === "string" && s.input) return sha256Hex(s.input).slice(0, 32)
    if (Array.isArray(s?.contents) && s.contents[0]) return sha256Hex(JSON.stringify(s.contents[0])).slice(0, 32)
  } catch {}
  return "default"
}

function isInternalHeader(k) {
  return k.startsWith("x-magpie-") || k === "x-cli-profile-session" || k === "cookie" || k === "host" ||
    k === "content-length" || k === "connection" || k === "proxy-authorization" || k === "authorization" ||
    k === "x-api-key" || k === "x-goog-api-key"
}

export function stripInternalHeaders(hIn) {
  const h = new Headers(hIn)
  for (const k of Array.from(h.keys())) {
    if (isInternalHeader(k)) h.delete(k)
  }
  return h
}

export function applyExtraHeaders(h, extra, protectedHeader) {
  if (!extra || typeof extra !== "object") return
  for (const [k, v] of Object.entries(extra)) {
    const name = k.toLowerCase()
    if (isInternalHeader(name) || name === "user-agent" || name === "content-type" || name === protectedHeader) continue
    if (v !== undefined && v !== null) h.set(k, String(v))
  }
}

// ---------------------------------------------------------------- Codex CLI

export function shapeCodexBody(input, opts = {}) {
  const b = typeof input === "string" ? JSON.parse(input) : structuredClone(input)
  const existingCacheKey = typeof b.prompt_cache_key === "string" ? b.prompt_cache_key.trim() : ""
  const sessionSeed = opts.sessionKey || existingCacheKey || sessionSeedFrom(b)
  const sessionId = opts.sessionId || uuidFromSeed("codex-session|" + sessionSeed)
  const threadId = uuidFromSeed("codex-thread|" + sessionSeed)

  for (const k of ["max_output_tokens", "max_completion_tokens", "previous_response_id", "user", "safety_identifier", "prompt_cache_options"]) {
    delete b[k]
  }
  if (opts.dropSampling !== false) {
    delete b.temperature
    delete b.top_p
  }
  if (b.service_tier === "fast") b.service_tier = "priority"
  if (b.service_tier !== "priority" && b.service_tier !== "ultrafast") delete b.service_tier

  if (typeof b.input === "string") {
    b.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: b.input }] }]
  } else if (!Array.isArray(b.input)) {
    b.input = []
  }
  if (typeof b.instructions !== "string") b.instructions = ""
  b.store = false
  b.stream = true
  if (!b.tool_choice) b.tool_choice = "auto"
  b.prompt_cache_key = sessionId

  const cm = b.client_metadata && typeof b.client_metadata === "object" ? { ...b.client_metadata } : {}
  if (!cm["x-codex-installation-id"]) cm["x-codex-installation-id"] = uuidFromSeed("codex-install|" + (opts.identitySeed || sessionSeed))
  cm["x-codex-window-id"] = `${sessionId}:0`
  b.client_metadata = cm

  const model = String(b.model || opts.model || "")
  return {
    bodyString: JSON.stringify(b),
    meta: { sessionId, threadId, model, serviceTier: b.service_tier || "", stream: true },
  }
}

export function applyCodexHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const ver = opts.version || "0.180.0"
  const osLabel = opts.osLabel || "Mac OS 26.5.2"
  const arch = opts.arch || "arm64"
  const term = opts.terminal || "Apple_Terminal/455"
  const originator = opts.originator || "codex_cli_rs"
  h.set("content-type", "application/json")
  h.set("accept", "text/event-stream")
  h.set("originator", originator)
  h.set("user-agent", `${originator}/${ver} (${osLabel}; ${arch}) ${term}`)
  h.set("version", ver)
  h.set("session-id", meta.sessionId)
  h.set("thread-id", meta.threadId)
  h.set("x-client-request-id", meta.sessionId)
  h.set("x-codex-window-id", `${meta.sessionId}:0`)
  if (meta.model) h.set("x-codex-routing-hint", `model=${meta.model}${meta.serviceTier ? `;tier=${meta.serviceTier}` : ""}`)
  h.set("authorization", `Bearer ${opts.apiKey || ""}`)
  applyExtraHeaders(h, opts.extraHeaders)
  return h
}

// ---------------------------------------------------------------- Grok CLI

export function shapeGrokBody(input, opts = {}) {
  const b = typeof input === "string" ? JSON.parse(input) : structuredClone(input)
  const sessionSeed = opts.sessionKey || sessionSeedFrom(b)
  const sessionId = opts.sessionId || uuidFromSeed("grok-session|" + sessionSeed)
  if (typeof b.input === "string") {
    b.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: b.input }] }]
  } else if (!Array.isArray(b.input)) {
    b.input = []
  }
  if (typeof b.instructions !== "string") b.instructions = ""
  b.store = false
  b.stream = true
  if (!b.prompt_cache_key) b.prompt_cache_key = sessionId
  if (!b.tool_choice) b.tool_choice = "auto"
  return { bodyString: JSON.stringify(b), meta: { sessionId, model: String(b.model || opts.model || ""), stream: true } }
}

export function applyGrokHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const ver = opts.version || "1.0.116"
  h.set("content-type", "application/json")
  h.set("accept", "text/event-stream")
  h.set("authorization", `Bearer ${opts.apiKey || ""}`)
  h.set("x-xai-token-auth", "xai-grok-cli")
  h.set("x-grok-client-version", ver)
  h.set("user-agent", `xai-grok-workspace/${ver}`)
  h.set("x-grok-client-identifier", "grok-shell")
  h.set("x-authenticateresponse", "authenticate-response")
  applyExtraHeaders(h, opts.extraHeaders)
  return h
}

// ---------------------------------------------------------------- Gemini CLI

export function unwrapGeminiInner(rawBody) {
  const b = typeof rawBody === "string" ? JSON.parse(rawBody) : structuredClone(rawBody)
  if (b && b.request && typeof b.request === "object" && (Array.isArray(b.request.contents) || b.request.systemInstruction)) {
    return { inner: { ...b.request }, envelope: b }
  }
  return { inner: b || {}, envelope: null }
}

export function shapeGeminiCliBody(rawBody, opts = {}) {
  const { inner, envelope } = unwrapGeminiInner(rawBody)
  const sessionSeed = opts.sessionKey || envelope?.user_prompt_id || sessionSeedFrom(inner)
  const sessionId = uuidFromSeed("gemini-cli-session|" + sessionSeed)
  const model = String(opts.model || envelope?.model || inner.model || "")
  const clean = { ...inner }
  delete clean.model
  delete clean.stream
  if (sessionId && clean.session_id === undefined && clean.sessionId === undefined) clean.session_id = sessionId
  const userPromptId = String(envelope?.user_prompt_id || envelope?.userPromptId || uuidFromSeed(`gemini-prompt|${sessionSeed}|${crypto.randomUUID()}`))
  const out = { model, request: clean, user_prompt_id: userPromptId }
  const project = opts.project || envelope?.project
  if (project) out.project = project
  return { bodyString: JSON.stringify(out), meta: { model, sessionId, userPromptId, stream: true } }
}

export function applyGeminiCliHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const ver = opts.version || "0.74.1"
  h.set("content-type", "application/json")
  h.set("accept", "text/event-stream")
  h.set("user-agent", `GeminiCLI/${ver} (Windows; AMD64)`)
  h.set("x-goog-api-client", `gl-node/22.14.0 gemini-cli/${ver}`)
  if (opts.authHeader === "x-goog-api-key") h.set("x-goog-api-key", opts.apiKey || "")
  else h.set("authorization", `Bearer ${opts.apiKey || ""}`)
  applyExtraHeaders(h, opts.extraHeaders)
  return h
}

// ---------------------------------------------------------------- Antigravity

export const ANTIGRAVITY_DEFAULT_VERSION = "4.3.0"
export const ANTIGRAVITY_UA = (ver = ANTIGRAVITY_DEFAULT_VERSION) => `vscode/1.X.X (Antigravity/${ver})`

export function shapeAntigravityBody(rawBody, opts = {}) {
  const { inner, envelope } = unwrapGeminiInner(rawBody)
  const ver = opts.version || ANTIGRAVITY_DEFAULT_VERSION
  const ua = ANTIGRAVITY_UA(ver)
  const sessionSeed = opts.sessionKey || envelope?.requestId || sessionSeedFrom(inner)
  const clean = { ...inner }
  delete clean.model
  delete clean.stream
  delete clean.safetySettings
  delete clean.safety_settings
  const model = String(opts.model || envelope?.model || inner.model || "")
  const out = {
    model,
    requestId: String(envelope?.requestId || uuidFromSeed(`antigravity-req|${sessionSeed}|${crypto.randomUUID()}`)),
    userAgent: ua,
    request: clean,
  }
  const project = opts.project || envelope?.project
  if (project) out.project = project
  const rt = envelope?.requestType
  if (rt && rt !== "agent") out.requestType = rt
  return { bodyString: JSON.stringify(out), meta: { model, sessionId: uuidFromSeed("antigravity-session|" + sessionSeed), stream: true, version: ver } }
}

export function applyAntigravityHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const ver = opts.version || meta?.version || ANTIGRAVITY_DEFAULT_VERSION
  h.set("content-type", "application/json")
  h.set("accept", "text/event-stream")
  h.set("user-agent", ANTIGRAVITY_UA(ver))
  h.set("x-client-name", "antigravity")
  h.set("x-client-version", ver)
  h.set("x-goog-api-client", "gl-node/18.18.2 fire/0.8.6 grpc/1.10.x")
  if (meta?.sessionId) h.set("x-vscode-sessionid", meta.sessionId)
  if (opts.authHeader === "x-goog-api-key") h.set("x-goog-api-key", opts.apiKey || "")
  else h.set("authorization", `Bearer ${opts.apiKey || ""}`)
  applyExtraHeaders(h, opts.extraHeaders)
  return h
}

// ---------------------------------------------------------------- OpenCode CLI

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

export function openCodeSessionId(seed) {
  // Matches magpie's ses_<12 hex><14 base62> layout (ses_ + 26 chars).
  const hex = sha256Hex("oc-ses-time|" + seed).slice(0, 12)
  let suffix = ""
  const digest = crypto.createHash("sha512").update("oc-ses-rand|" + seed).digest()
  for (let i = 0; i < 14; i++) suffix += BASE62[digest[i] % 62]
  return `ses_${hex}${suffix}`
}

function traceIds(sessionId) {
  const traceId = sha256Hex("oc-trace|" + sessionId).slice(0, 32)
  const spanId = sha256Hex("oc-span|" + sessionId + "|" + Math.random()).slice(0, 16)
  const flags = "01"
  const parent = sha256Hex("oc-parent|" + traceId).slice(0, 16)
  return {
    b3: `${traceId}-${spanId}-${flags}-${parent}`,
    traceparent: `00-${traceId}-${spanId}-${flags}`,
  }
}

export function applyOpenCodeHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const ver = opts.version || "2.6.7"
  const sid = openCodeSessionId(meta.sessionId || meta.sessionSeed || "default")
  const project = sha1Hex("directory:" + (opts.projectDir || process.cwd()))
  const tr = traceIds(sid)
  h.set("content-type", "application/json")
  h.set("accept", "*/*")
  h.set("user-agent", `opencode/latest/${ver}/cli`)
  h.set("x-opencode-client", "cli")
  h.set("x-opencode-project", project)
  h.set("x-opencode-session-id", sid)
  h.set("x-opencode-session", sid)
  h.set("x-session-affinity", sid)
  h.set("x-session-id", sid)
  h.set("b3", tr.b3)
  h.set("traceparent", tr.traceparent)
  h.delete("x-opencode-request")
  h.delete("x-opencode-parent-session-id")
  h.delete("x-parent-session-id")
  if (opts.useBearer !== false) h.set("authorization", `Bearer ${opts.apiKey || ""}`)
  else h.set("x-api-key", opts.apiKey || "")
  applyExtraHeaders(h, opts.extraHeaders)

  let body = opts.bodyString
  const url = String(opts.url || "")
  // OpenCode 2.4.3+ gzips request bodies to opencode.ai endpoints.
  if (opts.gzip !== false && /opencode\.ai/i.test(url) && typeof body === "string" && body.length > 0) {
    const gz = zlib.gzipSync(Buffer.from(body, "utf8"))
    h.set("content-encoding", "gzip")
    return { headers: h, body: gz }
  }
  h.delete("content-encoding")
  return { headers: h, body }
}
