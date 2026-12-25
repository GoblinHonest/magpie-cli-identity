// Claude Code CLI wire-profile shaping (CPA-style headers, dynamic betas,
// billing attribution with 3-char fingerprint and 5-char CCH, stainless
// identity, metadata.user_id, currentDate reminder, context_management).
//
// Pure functions of (body bytes/object, context options) plus a stable
// per-account identity seed; all randomness and clocks can be injected.

import crypto from "node:crypto"
import { signCCH } from "./cch.mjs"
import { stripInternalHeaders, applyExtraHeaders } from "./cli-shapes.mjs"

export const BETA = {
  code: "claude-code-20250219",
  oauth: "oauth-2025-04-20",
  interleaved: "interleaved-thinking-2025-05-14",
  redactThinking: "redact-thinking-2026-02-12",
  contextMgmt: "context-management-2025-06-27",
  promptScope: "prompt-caching-scope-2026-01-05",
  context1m: "context-1m-2025-08-07",
  midConvSystem: "mid-conversation-system-2026-04-07",
  perTurnControl: "per-turn-control-2026-07-01",
  perTurnTiming: "timing-2026-09-09",
  midConvToolChanges: "mid-conversation-tool-changes-2026-07-01",
  inlineTools: "inline-tools-2026-09-15",
  midConvClearAt: "mid-conversation-system-clear-at-2026-08-21",
  advisor: "advisor-tool-2026-03-01",
  toolProvenance: "tool-provenance-2026-10-26",
  advancedToolUse: "advanced-tool-use-2025-11-20",
  thinkingTokens: "thinking-token-count-2026-05-13",
  effort: "effort-2025-11-24",
  dangerousTool: "dangerous-tool-use-2026-09-03",
  serverFallback: "server-side-fallback-2026-06-01",
  fallbackCredit: "fallback-credit-2026-06-01",
  thinkingBinding: "thinking-binding-controls-2026-08-01",
  thinkingDisplayUpdates: "thinking-display-updates-2026-08-18",
  thinkingResumption: "thinking-resumption-2026-07-17",
  fastMode: "fast-mode-2026-02-01",
  afkMode: "afk-mode-2026-01-31",
  extendedCacheTTL: "extended-cache-ttl-2025-04-11",
  promptCacheEvict: "prompt-caching-evict-2026-05-12",
  cacheDiagnosis: "cache-diagnosis-2026-04-07",
  messageThreads: "message-threads-2026-08-12",
  structuredOutputs: "structured-outputs-2025-12-15",
  tokenCounting: "token-counting-2024-11-01",
}

const BILLING_PREFIX = "x-anthropic-billing-header"
const CC_IDENTITY = "You are Claude Code, Anthropic's CLI for Claude."
const CC_SDK_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const FINGERPRINT_SALT = "59cf53e54c78"
const CONTEXT_MANAGEMENT_DEFAULT = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] }
const NAMESPACE_DNS = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex")

const LEGACY_SYSTEM_MODELS = new Set([
  "claude-3-5-haiku-20241022", "claude-3-5-sonnet-20241022", "claude-3-7-sonnet-20250219",
  "claude-3-7-sonnet-latest", "claude-haiku-4-5", "claude-haiku-4-5-20251001",
  "claude-opus-4", "claude-opus-4-20250514", "claude-opus-4-1", "claude-opus-4-1-20250805",
  "claude-opus-4-5", "claude-opus-4-5-20251101", "claude-opus-4-6", "claude-opus-4-7",
  "claude-sonnet-4", "claude-sonnet-4-20250514", "claude-sonnet-4-5", "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-6",
])

export function canonicalModel(m) {
  let s = String(m || "").trim().toLowerCase()
  const slash = s.lastIndexOf("/")
  if (slash >= 0) s = s.slice(slash + 1)
  return s
}
function modelHas(model, names) {
  const m = canonicalModel(model)
  return names.some((n) => m === n || m.startsWith(n + "-") || m.startsWith(n + "[") || m.startsWith(n + "."))
}
const isOpus55 = (m) => modelHas(m, ["claude-opus-5-5"])
const isOpus56 = (m) => modelHas(m, ["claude-opus-5-6"])
const isSonnet55 = (m) => modelHas(m, ["claude-sonnet-5-5"])
const isSonnet56 = (m) => modelHas(m, ["claude-sonnet-5-6"])
const isHaiku55 = (m) => modelHas(m, ["claude-haiku-5-5"])
const isFable51 = (m) => canonicalModel(m).startsWith("claude-fable-5-1")
const isFable52 = (m) => modelHas(m, ["claude-fable-5-2"])
const isSonnet5 = (m) => modelHas(m, ["claude-sonnet-5"]) && !isSonnet55(m) && !isSonnet56(m)
const isProgressDisplayModel = (m) => isOpus55(m) || isOpus56(m) || isFable51(m) || isFable52(m) || isSonnet5(m) || isSonnet55(m) || isSonnet56(m) || isHaiku55(m)
const hasPerTurnEffort = (m) => isOpus55(m) || isOpus56(m) || isFable51(m) || isFable52(m) || isSonnet55(m) || isSonnet56(m) || isHaiku55(m)
const isLegacySystemModel = (m) => LEGACY_SYSTEM_MODELS.has(canonicalModel(m)) || canonicalModel(m).startsWith("claude-3-")

function isQuotaProbe(b) {
  if (Number(b?.max_tokens) !== 1) return false
  if (Array.isArray(b.tools) && b.tools.length > 0) return false
  if (!Array.isArray(b.messages) || b.messages.length === 0) return true
  if (b.messages.length !== 1 || b.messages[0]?.role !== "user") return false
  const c = b.messages[0].content
  if (typeof c === "string") return ["quota", "test", ".", "probe"].includes(c.trim())
  if (Array.isArray(c)) {
    let nonReminder = 0, matched = false
    for (const part of c) {
      const t = String(part?.text || "").trim()
      if (t.includes("<system-reminder>")) continue
      nonReminder++
      if (["quota", "test", ".", "probe"].includes(t) || (t === "Hi" && part.cache_control)) matched = true
    }
    return nonReminder === 1 && matched
  }
  return false
}

function isTitleHelper(b) {
  const schemaProps = b?.output_config?.format?.schema?.properties
  const hasTitleSchema = schemaProps && typeof schemaProps === "object" && Object.keys(schemaProps).length === 1 && "title" in schemaProps
  const texts = []
  if (typeof b?.system === "string") texts.push(b.system)
  else if (Array.isArray(b?.system)) for (const x of b.system) if (x?.text) texts.push(String(x.text))
  if (Array.isArray(b?.messages)) for (const m of b.messages) {
    if (m?.role !== "system") continue
    if (typeof m.content === "string") texts.push(m.content)
    else if (Array.isArray(m.content)) for (const x of m.content) if (x?.text) texts.push(String(x.text))
  }
  const matches = (t) => t.includes("naming a coding session") || t.includes("Return a short title") || t.includes("Write the title in the predominant language")
  if (hasTitleSchema) return texts.some(matches)
  if (b?.output_config && typeof b.output_config === "object" && "format" in b.output_config) return false
  return texts.some(matches)
}
const isProbeOrHelper = (b) => isQuotaProbe(b) || isTitleHelper(b)

function isSubagentRequest(b, headers) {
  if (headers?.get?.("x-claude-code-agent-id") || headers?.get?.("x-claude-code-parent-agent-id")) return true
  const uid = b?.metadata?.user_id
  if (typeof uid === "string" && (uid.includes('"parent_session_id"') || uid.includes("parent_session_id"))) return true
  const sys0 = Array.isArray(b?.system) ? b.system[0]?.text : (typeof b?.system === "string" ? b.system : "")
  return String(sys0 || "").includes("cc_is_subagent=true")
}

function has1hTTL(b) {
  const check = (o) => o && typeof o === "object" && o.cache_control && o.cache_control.ttl === "1h"
  if (check(b)) return true
  if (Array.isArray(b?.system)) for (const x of b.system) if (check(x)) return true
  if (Array.isArray(b?.tools)) for (const x of b.tools) if (check(x)) return true
  if (Array.isArray(b?.messages)) for (const m of b.messages) {
    if (Array.isArray(m?.content)) for (const x of m.content) if (check(x)) return true
  }
  return false
}

function usesAdvancedToolUse(b) {
  if (!Array.isArray(b?.tools)) return false
  return b.tools.some((t) => {
    const ty = String(t?.type || "").toLowerCase()
    return ty.startsWith("tool_search_tool_") || t?.defer_loading === true || t?.input_examples !== undefined || t?.allowed_callers !== undefined
  })
}
function hasAdvisorTool(b) {
  return Array.isArray(b?.tools) && b.tools.some((t) => String(t?.type || "").startsWith("advisor_"))
}
function hasInlineTools(b) {
  if (!Array.isArray(b?.messages)) return false
  for (const m of b.messages) if (Array.isArray(m?.content)) {
    for (const blk of m.content) if (String(blk?.type || "").toLowerCase() === "tool_addition" && blk.tool?.definition !== undefined) return true
  }
  return false
}
function includePerTurnTiming(b, requested, model) {
  if (requested.has(BETA.perTurnTiming)) return true
  const m = canonicalModel(model)
  if (isHaiku55(m) || !(hasPerTurnEffort(m) || m.startsWith("claude-mythos-5-1") || m.startsWith("claude-mythos-5-2") || m.startsWith("claude-mythos-5.2"))) return false
  if (b?.output_config?.timing !== undefined) return true
  return Array.isArray(b?.messages) && b.messages.some((msg) => msg?.output_config?.timing !== undefined)
}
function includeMidConvClearAt(b, requested, model) {
  if (requested.has(BETA.midConvClearAt) || isProgressDisplayModel(model)) return true
  return Array.isArray(b?.messages) && b.messages.some((m) => m?.clear_at !== undefined)
}
function requestSupportsEffort(b, requested, isProbe, model) {
  const m = String(model || "").toLowerCase()
  if (m.includes("haiku") && !isHaiku55(m)) return false
  if (String(b?.thinking?.type || "").toLowerCase() === "disabled") return false
  return !isProbe || requested.has(BETA.effort)
}

// computeBetas reproduces CPA's claudeCodeCLIBetasForEntrypoint order and gates.
// oauthToken = whether the upstream credential is OAuth (adds oauth- beta).
export function computeBetas(b, opts = {}) {
  const oauthToken = opts.oauthToken === true
  const entrypoint = String(opts.entrypoint || "cli").trim().toLowerCase()
  const countTokens = opts.countTokens === true
  const requested = opts.requested instanceof Set ? opts.requested : new Set(opts.requested || [])
  const isProbe = isProbeOrHelper(b)
  const isQuota = isQuotaProbe(b)
  const model = b?.model || ""
  const haikuAfterScope = isHaiku55(model)
  const legacySystem = isLegacySystemModel(model)

  if (countTokens) {
    const out = [BETA.code]
    if (oauthToken) out.push(BETA.oauth)
    out.push(BETA.interleaved, BETA.contextMgmt, BETA.tokenCounting)
    if (requested.has(BETA.advisor) || hasAdvisorTool(b)) out.push(BETA.advisor)
    return out.join(",")
  }

  const out = []
  if (!isQuota && !haikuAfterScope) out.push(BETA.code)
  if (oauthToken) out.push(BETA.oauth)
  if (requested.has(BETA.context1m)) out.push(BETA.context1m)
  const redact = b?.thinking?.display === undefined && entrypoint !== "sdk-cli"
  out.push(BETA.interleaved)
  if (redact) out.push(BETA.redactThinking)
  out.push(BETA.contextMgmt, BETA.promptScope)
  if (!isQuota && haikuAfterScope) out.push(BETA.code)

  if (!legacySystem) {
    if (requested.has(BETA.midConvSystem)) out.push(BETA.midConvSystem)
    if (requested.has(BETA.perTurnControl) || hasPerTurnEffort(model)) out.push(BETA.perTurnControl)
    if (includePerTurnTiming(b, requested, model)) out.push(BETA.perTurnTiming)
    if (!isSonnet5(model)) out.push(BETA.midConvToolChanges)
    if (requested.has(BETA.inlineTools) || hasInlineTools(b)) out.push(BETA.inlineTools)
  } else {
    if (requested.has(BETA.perTurnControl)) out.push(BETA.perTurnControl)
    if (requested.has(BETA.perTurnTiming)) out.push(BETA.perTurnTiming)
  }
  if (requested.has(BETA.advisor) || hasAdvisorTool(b)) out.push(BETA.advisor)
  if (!isQuota && (!isProbe || requested.has(BETA.toolProvenance))) out.push(BETA.toolProvenance)
  if (!isQuota || requested.has(BETA.thinkingTokens)) out.push(BETA.thinkingTokens)
  if (requested.has(BETA.advancedToolUse) || usesAdvancedToolUse(b)) out.push(BETA.advancedToolUse)
  if (!legacySystem && includeMidConvClearAt(b, requested, model)) out.push(BETA.midConvClearAt)
  if (requestSupportsEffort(b, requested, isProbe, model)) out.push(BETA.effort)
  if (requested.has(BETA.dangerousTool) || b?.safeguards !== undefined) out.push(BETA.dangerousTool)
  if (!isProbe && (requested.has(BETA.serverFallback) || b?.fallbacks !== undefined)) out.push(BETA.serverFallback)
  if (requested.has(BETA.fallbackCredit) || b?.fallback_credit_token !== undefined || (oauthToken && b?.fallbacks !== undefined)) out.push(BETA.fallbackCredit)
  for (const beta of [BETA.serverFallback, BETA.fallbackCredit, BETA.structuredOutputs]) {
    if (beta === BETA.serverFallback || beta === BETA.fallbackCredit) continue
    if (requested.has(beta)) out.push(beta)
  }
  const thinkingType = b?.thinking?.type || ""
  if (requested.has(BETA.thinkingBinding) || b?.thinking?.block_binding !== undefined || (!isProbe && isProgressDisplayModel(model) && thinkingType !== "disabled")) {
    out.push(BETA.thinkingBinding)
  }
  if (!isProbe && thinkingType !== "disabled" && (requested.has(BETA.thinkingDisplayUpdates) || b?.thinking?.display === "updates")) {
    out.push(BETA.thinkingDisplayUpdates)
  }
  if (requested.has(BETA.thinkingResumption)) out.push(BETA.thinkingResumption)
  if (requested.has(BETA.fastMode) || String(b?.speed || "").trim().toLowerCase() === "fast") out.push(BETA.fastMode)
  if (requested.has(BETA.afkMode)) out.push(BETA.afkMode)
  if (!isProbe) {
    const includeExt = (oauthToken && !isSubagentRequest(b, opts.headers)) || requested.has(BETA.extendedCacheTTL) || has1hTTL(b)
    if (includeExt) out.push(BETA.extendedCacheTTL)
  }
  if (requested.has(BETA.promptCacheEvict) || b?.evict_on_complete !== undefined) out.push(BETA.promptCacheEvict)
  if (b?.diagnostics && typeof b.diagnostics === "object") out.push(BETA.cacheDiagnosis)
  if (requested.has(BETA.messageThreads) || (b?.thread && typeof b.thread === "object")) out.push(BETA.messageThreads)

  // Forward caller-requested betas unknown to the managed profile, deduped at the end;
  // oauth-* betas belong to OAuth credentials only and never go on API-key requests.
  for (const beta of requested) {
    if (!beta || (!oauthToken && beta.startsWith("oauth-"))) continue
    if (!out.includes(beta)) out.push(beta)
  }
  const seen = new Set()
  return out.filter((x) => x && !seen.has(x) && seen.add(x)).join(",")
}

export function firstUserText(b) {
  if (!Array.isArray(b?.messages)) return ""
  const m = b.messages.find((x) => x?.role === "user")
  if (!m) return ""
  if (typeof m.content === "string") return m.content
  if (Array.isArray(m.content)) {
    for (const blk of m.content) {
      if (blk?.type !== "text" || typeof blk.text !== "string") continue
      if (isCurrentDateReminder(blk.text) || isContextReminder(blk.text)) continue
      return blk.text
    }
  }
  return ""
}

const DATE_PREFIX = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# currentDate\nToday's date is "
export function isCurrentDateReminder(t) {
  return typeof t === "string" && t.startsWith(DATE_PREFIX) && /^<system-reminder>/.test(t)
}
function isContextReminder(t) {
  return typeof t === "string" && t.startsWith("<system-reminder>") && !isCurrentDateReminder(t)
}
export function currentDateReminder(date) {
  return `${DATE_PREFIX}${date}.\n\n      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.\n</system-reminder>\n\n`
}

export async function computeFingerprint(messageText, version) {
  // JS UTF-16 code unit indices 4, 7, 20; missing -> '0'. TextEncoder turns
  // any isolated surrogate into U+FFFD, matching Node's Buffer behavior.
  const sample = String.fromCharCode(
    (messageText.charCodeAt(4) || 48),
    (messageText.charCodeAt(7) || 48),
    (messageText.charCodeAt(20) || 48),
  )
  const bytes = new TextEncoder().encode(FINGERPRINT_SALT + sample + version)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest.subarray(0, 2), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 3)
}

export function uuidV5(name, namespaceHex = "6ba7b8109dad11d180b400c04fd430c8") {
  const ns = namespaceHex === "6ba7b8109dad11d180b400c04fd430c8" ? NAMESPACE_DNS : Buffer.from(namespaceHex, "hex")
  const h = crypto.createHash("sha1").update(ns).update(Buffer.from(name, "utf8")).digest()
  const b = Buffer.from(h.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x50
  b[8] = (b[8] & 0x3f) | 0x80
  const s = b.toString("hex")
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

export function deriveIdentity(seed, sessionKey = "") {
  const clean = String(seed || "anonymous")
  const deviceId = crypto.createHash("sha256").update("cpa-claude-code-cli-device|" + clean).digest("hex")
  const accountUuid = uuidV5("cpa-claude-code-cli-account|" + clean)
  const sessionId = uuidV5("session|" + clean + "|" + (sessionKey || "default"))
  return { deviceId, accountUuid, sessionId }
}

function mergeBetasString(s) {
  const out = []
  for (const part of String(s || "").split(",")) {
    const t = part.trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

// isConfirmedClaudeCode applies CPA's standard native-signal check.
export function isConfirmedClaudeCode(headers, b, opts = {}) {
  const ua = String(headers.get("user-agent") || "").trim()
  if (!/^claude-cli\//i.test(ua)) return false
  const xApp = String(headers.get("x-app") || "").trim().toLowerCase()
  const xAppOk = xApp === "cli" || xApp === "claude-code" || xApp.startsWith("cli-")
  const betas = String(headers.get("anthropic-beta") || "")
  const betaOk = betas.includes(BETA.code)
  const uidOk = typeof b?.metadata?.user_id === "string" && b.metadata.user_id.trim().length > 0
  const sysText = Array.isArray(b?.system) ? b.system.map((x) => x?.text || "").join("\n") : String(b?.system || "")
  const promptOk = sysText.includes(CC_IDENTITY) || sysText.includes(BILLING_PREFIX)
  return (xAppOk && betaOk && (opts.countTokens || uidOk || promptOk)) || (betaOk && promptOk)
}

function buildBillingText({ cch, version, fingerprint, entrypoint, workload, isSubagent, prevReq, promptId, turnOrigin }) {
  let s = `${BILLING_PREFIX}: cc_version=${version}.${fingerprint}; cc_entrypoint=${entrypoint};`
  if (cch) s += " cch=00000;"
  if (workload) s += ` cc_workload=${workload};`
  if (isSubagent) s += " cc_is_subagent=true;"
  if (cch) {
    if (prevReq) s += ` cc_prev_req=${prevReq};`
    if (promptId) s += ` cc_prompt_id=${promptId};`
    if (turnOrigin === "human" || turnOrigin === "sdk") s += ` cc_turn_origin=${turnOrigin};`
  }
  return s
}

const pinnedDates = new Map()
export function localDateString(now = new Date()) {
  const y = now.getFullYear(), m = String(now.getMonth() + 1).padStart(2, "0"), d = String(now.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

// countClientCacheMarks counts the prompt-cache breakpoints the caller already
// placed. Anthropic allows at most four cache_control blocks per request and
// requires every ttl="1h" breakpoint to come before any ttl="5m" one, in
// tools -> system -> messages order. Our own identity block sits at the head
// of system, so marking it unconditionally would push a request with four
// client marks over the limit and put a 5m mark ahead of the caller's 1h one
// (Magpie's Responses translation defaults to 1h marks; Claude Code can send
// them too). The identity block is therefore marked only when the caller
// marks nothing.
function countClientCacheMarks(b) {
  const isMark = (v) => v && typeof v === "object" && v.type === "ephemeral"
  let n = 0
  const walk = (blocks) => {
    if (!Array.isArray(blocks)) return
    for (const x of blocks) {
      if (isMark(x?.cache_control)) n++
      if (x?.type === "tool_result" && Array.isArray(x.content)) walk(x.content)
    }
  }
  if (isMark(b?.cache_control)) n++
  if (Array.isArray(b?.tools)) for (const t of b.tools) if (isMark(t?.cache_control)) n++
  if (Array.isArray(b?.system)) for (const s of b.system) if (isMark(s?.cache_control)) n++
  if (Array.isArray(b?.messages)) for (const m of b.messages) walk(m?.content)
  return n
}

// shapeMessagesBody rewrites the JSON body into Claude Code's wire shape and
// returns { bodyString, meta } so headers and cch are derived from the exact
// final serialized bytes. Never mutates the caller's object.
export async function shapeMessagesBody(input, opts = {}) {
  const original = typeof input === "string" ? input : JSON.stringify(input)
  const b = typeof input === "string" ? JSON.parse(input) : structuredClone(input)
  if (!b || typeof b !== "object" || !Array.isArray(b.messages)) return { bodyString: original, meta: { skipped: true } }
  const clientCacheMarks = countClientCacheMarks(b)

  const version = String(opts.version || "2.1.354").trim()
  const entrypoint = String(opts.entrypoint || "cli").trim().toLowerCase() || "cli"
  const oauthToken = opts.oauthToken === true // oauth-2025-04-20 only for OAuth credentials, never plain API keys
  const cchSigning = opts.cchSigning !== false
  const headers = opts.headers || new Headers()
  const reqBetaRaw = String(opts.incomingBeta || headers.get("anthropic-beta") || "")
  const requested = new Set(mergeBetasString(reqBetaRaw))
  const isProbe = isProbeOrHelper(b)
  const subagent = isSubagentRequest(b, headers)
  const model = String(b.model || "")
  const sessionKey = String(opts.sessionKey || b?.metadata?.user_id || "")

  // 1. Current date reminder pinned for the conversation's lifetime.
  const dateKey = sessionKey || model || "default"
  if (!pinnedDates.has(dateKey)) pinnedDates.set(dateKey, opts.date || localDateString(opts.now || new Date()))
  const dateText = currentDateReminder(pinnedDates.get(dateKey))

  // 2. Extract caller system blocks (string or array), dropping our own
  // previous billing / identity blocks so re-applying is idempotent.
  const callerBlocks = []
  if (typeof b.system === "string" && b.system.trim()) {
    callerBlocks.push({ type: "text", text: b.system })
  } else if (Array.isArray(b.system)) {
    for (const blk of b.system) {
      if (!blk || typeof blk.text !== "string" || !blk.text.trim()) continue
      const t = blk.text.trimStart()
      if (t.startsWith(BILLING_PREFIX) || t === CC_IDENTITY || t === CC_SDK_IDENTITY) continue
      if (isCurrentDateReminder(blk.text)) continue
      callerBlocks.push({ ...blk })
    }
  }
  const messageText = firstUserText(b)
  const fp = await computeFingerprint(messageText, version)
  const prevReq = opts.prevReq || ""
  const promptId = !isProbe ? (opts.promptId || uuidV5(`prompt|${dateKey}|${Date.now()}|${Math.random()}`)) : ""
  const turnOrigin = !isProbe && !subagent ? "human" : ""
  const billingText = buildBillingText({
    cch: cchSigning, version, fingerprint: fp, entrypoint,
    workload: opts.workload || "", isSubagent: subagent, prevReq, promptId, turnOrigin,
  })

  const identityBlock = { type: "text", text: entrypoint === "sdk-cli" ? CC_SDK_IDENTITY : CC_IDENTITY }
  if (!opts.explicitCache && clientCacheMarks === 0) identityBlock.cache_control = { type: "ephemeral" }
  const newSystem = [{ type: "text", text: billingText }, identityBlock]
  for (const blk of callerBlocks) newSystem.push(blk)

  // 3. Put the pinned currentDate reminder in the first user message,
  // after any leading tool_result blocks (Anthropic's tool pairing rule).
  const firstUser = b.messages.find((m) => m?.role === "user")
  if (firstUser) {
    const dateBlock = { type: "text", text: dateText }
    if (typeof firstUser.content === "string") {
      firstUser.content = [dateBlock, { type: "text", text: firstUser.content }]
    } else if (Array.isArray(firstUser.content)) {
      const rest = firstUser.content.filter((blk) => !(blk?.type === "text" && isCurrentDateReminder(blk.text)))
      let at = 0
      while (at < rest.length && rest[at]?.type === "tool_result") at++
      rest.splice(at, 0, dateBlock)
      firstUser.content = rest
    }
  }

  b.system = newSystem
  // 4. context_management & thinking.display consistency with betas.
  const tType = String(b?.thinking?.type || "").toLowerCase()
  if (b.context_management === undefined && (tType === "enabled" || tType === "adaptive")) {
    b.context_management = structuredClone(CONTEXT_MANAGEMENT_DEFAULT)
  }
  if (b.thinking && b.thinking.display === undefined && isProgressDisplayModel(model) && (tType === "enabled" || tType === "adaptive")) {
    b.thinking = { ...b.thinking, display: "updates" }
  }
  // 5. metadata.user_id — real Claude Code sends a JSON string of
  // {device_id, account_uuid, session_id}.
  const identity = deriveIdentity(opts.identitySeed || "anonymous", sessionKey)
  const parentExtra = (() => {
    try {
      const prev = JSON.parse(b?.metadata?.user_id || "")
      return prev && typeof prev.parent_session_id === "string" ? prev.parent_session_id : ""
    } catch { return "" }
  })()
  let userIdObj = `{"device_id":${JSON.stringify(identity.deviceId)},"account_uuid":${JSON.stringify(identity.accountUuid)},"session_id":${JSON.stringify(identity.sessionId)}`
  if (parentExtra) userIdObj += `,"parent_session_id":${JSON.stringify(parentExtra)}`
  userIdObj += "}"
  b.metadata = { ...(b.metadata && typeof b.metadata === "object" ? b.metadata : {}), user_id: userIdObj }

  if (!Array.isArray(b.tools)) b.tools = []
  if (b.tools.length === 0 && b.tool_choice !== undefined) delete b.tool_choice
  if (b.max_tokens === undefined) b.max_tokens = 32000
  if (!opts.countTokens) b.stream = opts.stream !== false

  // 6. Serialize once, then compute CCH over those exact bytes so nothing
  // downstream changes the hashed payload.
  let bodyString = JSON.stringify(b)
  const betaString = computeBetas(b, {
    oauthToken, entrypoint,
    countTokens: opts.countTokens === true,
    requested, headers,
  })
  if (cchSigning) {
    bodyString = signCCH(bodyString, billingText)
  }

  return {
    bodyString,
    meta: {
      skipped: false,
      betaString,
      billingText,
      fingerprint: fp,
      sessionId: identity.sessionId,
      deviceId: identity.deviceId,
      accountUuid: identity.accountUuid,
      promptId,
      countTokens: opts.countTokens === true,
      isProbe,
      subagent,
    },
  }
}

export function applyClaudeCodeHeaders(hIn, meta, opts = {}) {
  const h = stripInternalHeaders(hIn)
  const set = (k, v) => h.set(k, v)
  const del = (k) => h.delete(k)
  set("content-type", "application/json")
  set("accept", meta.stream === false ? "application/json" : "text/event-stream")
  set("anthropic-version", "2023-06-01")
  set("anthropic-beta", meta.betaString)
  set("anthropic-dangerous-direct-browser-access", "true")
  set("x-app", "cli")
  set("user-agent", `claude-cli/${opts.version || "2.1.354"} (external, cli)`)
  set("x-stainless-lang", "js")
  set("x-stainless-runtime", "node")
  set("x-stainless-retry-count", "0")
  set("x-stainless-package-version", opts.packageVersion || "0.128.0")
  set("x-stainless-runtime-version", opts.runtimeVersion || "v26.12.1")
  set("x-stainless-os", opts.os || "MacOS")
  set("x-stainless-arch", opts.arch || "arm64")
  if (meta.countTokens) del("x-stainless-timeout")
  else set("x-stainless-timeout", opts.timeout || "600")
  del("x-stainless-async")
  del("x-stainless-helper-method")
  if (meta.sessionId) set("x-claude-code-session-id", meta.sessionId)
  del("x-client-request-id")
  if (opts.firstPartyHeaders) {
    if (!meta.subagent) {
      set("x-claude-1p-request-class", "main")
      set("x-claude-code-request-class", "main")
    }
    if (meta.promptId) set("x-claude-code-prompt-id", meta.promptId)
    set("x-claude-code-sandy-plover", "[]")
    set("x-client-request-id", crypto.randomUUID())
  }
  applyExtraHeaders(h, opts.extraHeaders, "anthropic-beta")
  return h
}
