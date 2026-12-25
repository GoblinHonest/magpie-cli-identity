// models.dev catalog integration: capability metadata (limits, vision,
// reasoning effort levels) looked up by model id instead of relying on a
// relay's usually bare /models response. The bundled snapshot is a slimmed
// copy of https://models.dev/api.json (MIT, Copyright (c) 2025 models.dev);
// a background refresh replaces it atomically when a newer catalog validates.
// Request paths only read the in-memory snapshot and never wait on the network.

import fs from "node:fs"
import path from "node:path"

export const CATALOG_URL = "https://models.dev/api.json"
export const CATALOG_SOURCE = "https://models.dev/api.json"
export const CATALOG_PROVIDERS = ["anthropic", "openai", "google", "xai", "opencode", "opencode-go"]
export const PROFILE_PROVIDER = {
  claudeCode: "anthropic",
  codex: "openai",
  geminiCli: "google",
  antigravity: "google",
  grok: "xai",
  openCode: "opencode",
}

const PROVIDER_PRIORITY = ["anthropic", "openai", "google", "xai", "opencode", "opencode-go", "google-vertex", "amazon-bedrock"]
const MAX_CATALOG_BYTES = 16 * 1024 * 1024
const MAX_CACHE_BYTES = 2 * 1024 * 1024
const DEFAULT_REFRESH_MS = 7 * 24 * 60 * 60 * 1000
const MIN_REFRESH_MS = 60 * 60 * 1000
const RETRY_MS = 15 * 60 * 1000

const positiveInt = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}

function slimReasoningOptions(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const o of raw) {
    if (!o || typeof o !== "object") continue
    const type = typeof o.type === "string" ? o.type.trim() : ""
    if (type === "effort") {
      const values = Array.isArray(o.values)
        ? o.values.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
        : []
      if (values.length) out.push({ type: "effort", values })
    } else if (type === "toggle") {
      out.push({ type: "toggle" })
    } else if (type === "budget_tokens") {
      const b = { type: "budget_tokens" }
      const min = positiveInt(o.min)
      const max = positiveInt(o.max)
      if (min !== undefined) b.min = min
      if (max !== undefined) b.max = max
      out.push(b)
    }
  }
  return out.length ? out : undefined
}

export function slimModelMeta(m) {
  if (!m || typeof m !== "object") return null
  const out = {}
  if (typeof m.name === "string" && m.name.trim()) out.name = m.name.trim()
  const limit = {}
  const context = positiveInt(m.limit?.context)
  const output = positiveInt(m.limit?.output)
  if (context !== undefined) limit.context = context
  if (output !== undefined) limit.output = output
  if (Object.keys(limit).length) out.limit = limit
  if (typeof m.reasoning === "boolean") out.reasoning = m.reasoning
  const reasoningOptions = slimReasoningOptions(m.reasoning_options)
  if (reasoningOptions) out.reasoning_options = reasoningOptions
  const input = Array.isArray(m.modalities?.input)
    ? m.modalities.input.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
    : []
  const outputModalities = Array.isArray(m.modalities?.output)
    ? m.modalities.output.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
    : []
  if (input.length || outputModalities.length) {
    out.modalities = {}
    if (input.length) out.modalities.input = input
    if (outputModalities.length) out.modalities.output = outputModalities
  }
  for (const key of ["attachment", "tool_call", "temperature"]) {
    if (typeof m[key] === "boolean") out[key] = m[key]
  }
  return out
}

// Build the compact snapshot the runtime keeps in memory/cache. It contains
// the six profile providers' own model maps plus a canonical (cross-provider)
// capability index for everything in the catalog, so prefixed relay ids and
// legacy models absent from the official provider map still resolve.
export function buildSnapshotFromApi(api) {
  if (!api || typeof api !== "object" || Array.isArray(api)) return null
  const providers = {}
  const allEntries = new Map()
  for (const [pid, pv] of Object.entries(api)) {
    if (!pv || typeof pv !== "object" || !pv.models || typeof pv.models !== "object") continue
    const pOrder = PROVIDER_PRIORITY.indexOf(pid)
    for (const [mid, m] of Object.entries(pv.models)) {
      if (!m || typeof m !== "object") continue
      const cid = typeof m.canonical_model_id === "string" && m.canonical_model_id.trim()
        ? m.canonical_model_id.trim()
        : `${pid}/${mid}`
      let list = allEntries.get(cid)
      if (!list) { list = []; allEntries.set(cid, list) }
      list.push({ pid, pOrder: pOrder === -1 ? 99 : pOrder, mid, m })
      if (CATALOG_PROVIDERS.includes(pid)) {
        const slim = slimModelMeta(m)
        if (slim) {
          providers[pid] ??= {}
          providers[pid][mid] = slim
        }
      }
    }
  }
  const providerModelCount = Object.values(providers).reduce((n, pm) => n + Object.keys(pm).length, 0)
  if (!providers.anthropic || !Object.keys(providers.anthropic).length || providerModelCount < 10) return null
  const canonical = {}
  for (const [cid, entries] of allEntries) {
    entries.sort((a, b) => a.pOrder - b.pOrder || a.pid.localeCompare(b.pid) || a.mid.localeCompare(b.mid))
    const slim = slimModelMeta(entries[0].m)
    if (slim) canonical[cid] = slim
  }
  return { version: 2, source: CATALOG_SOURCE, providers, canonical }
}

function isSnapshot(v) {
  return Boolean(
    v && typeof v === "object" && v.version === 2 &&
    v.providers && typeof v.providers === "object" &&
    v.canonical && typeof v.canonical === "object" &&
    v.providers.anthropic && typeof v.providers.anthropic === "object" &&
    Object.keys(v.providers.anthropic).length > 0,
  )
}

let bundledLoaded = false
let bundled = null
export function bundledCatalog() {
  if (bundledLoaded) return bundled
  bundledLoaded = true
  try {
    const raw = fs.readFileSync(new URL("./catalog-data.json", import.meta.url), "utf8")
    const snapshot = JSON.parse(raw)
    if (isSnapshot(snapshot)) bundled = snapshot
  } catch {}
  return bundled
}

// IDs arrive with provider/group prefixes, dates, [1m] markers, Vertex @dates
// and dots/dashes for versions. Return lookup candidates in priority order.
export function modelIdCandidates(raw) {
  let s = String(raw || "").trim().toLowerCase()
  if (!s) return []
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1)
  s = s.replace(/(\[[^\]]*\]|\([^)]*\))+$/g, "").trim()
  if (!s) return []
  s = s.replace(/^(?:us|eu|apac|jp|global)\./, "").replace(/^anthropic\./, "")
  s = s.replace(/-v\d+(?::\d+)?$/, "").replace(/@/g, "-")
  const out = []
  const add = (v) => {
    const t = String(v || "").trim()
    if (t && !out.includes(t)) out.push(t)
  }
  const bases = [s]
  const noDate = s.replace(/-\d{8}$/, "")
  if (noDate !== s) bases.push(noDate)
  for (const base of bases) add(base)
  for (const base of bases) {
    add(base.replace(/\./g, "-"))
    add(base.replace(/(\d)-(\d)/g, "$1.$2"))
  }
  return out
}

export class CatalogManager {
  constructor(opts = {}) {
    this.cacheFile = opts.cacheFile || ""
    this.url = opts.url || CATALOG_URL
    this.refreshMs = Math.max(MIN_REFRESH_MS, Number(opts.refreshMs) || DEFAULT_REFRESH_MS)
    this.fetchImpl = opts.fetchImpl || globalThis.fetch
    this.snapshot = bundledCatalog()
    this.source = this.snapshot ? "bundled" : "none"
    const t = Date.parse(this.snapshot?.fetchedAt || "")
    this.checkedAt = Number.isFinite(t) ? t : 0
    this.lastAttemptAt = 0
    this.lastError = ""
    this.inflight = null
    this.timer = null
    this.canonicalByShort = new Map()
    this._restoreCache()
    this._rebuildIndex()
  }

  snapshotInfo() {
    return {
      source: this.source,
      checkedAt: this.checkedAt,
      lastError: this.lastError,
      refreshing: Boolean(this.inflight),
      providers: this.snapshot ? Object.keys(this.snapshot.providers || {}) : [],
    }
  }

  _restoreCache() {
    if (!this.cacheFile) return
    try {
      const st = fs.statSync(this.cacheFile)
      if (st.size > MAX_CACHE_BYTES) return
      const snapshot = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"))
      if (!isSnapshot(snapshot)) return
      this.snapshot = snapshot
      const t = Date.parse(snapshot.fetchedAt || "")
      this.checkedAt = Number.isFinite(t) ? t : st.mtimeMs
      this.source = "cache"
    } catch {}
  }

  _saveCache(snapshot) {
    if (!this.cacheFile) return
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      const tmp = `${this.cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
      fs.renameSync(tmp, this.cacheFile)
    } catch {}
  }

  _rebuildIndex() {
    this.canonicalByShort = new Map()
    const canonical = this.snapshot?.canonical || {}
    for (const [cid, meta] of Object.entries(canonical)) {
      const slash = cid.indexOf("/")
      const pid = slash === -1 ? "" : cid.slice(0, slash)
      const short = slash === -1 ? cid : cid.slice(slash + 1)
      if (!short) continue
      let list = this.canonicalByShort.get(short)
      if (!list) { list = []; this.canonicalByShort.set(short, list) }
      const p = PROVIDER_PRIORITY.indexOf(pid)
      list.push({ pOrder: p === -1 ? 99 : p, cid, meta })
    }
    for (const list of this.canonicalByShort.values()) {
      list.sort((a, b) => a.pOrder - b.pOrder || a.cid.localeCompare(b.cid))
    }
  }

  lookup(rawId, providerId = "") {
    const candidates = modelIdCandidates(rawId)
    if (!candidates.length) return null
    const providerModels = this.snapshot?.providers?.[providerId]
    if (providerModels) {
      for (const c of candidates) if (providerModels[c]) return providerModels[c]
    }
    for (const c of candidates) {
      const list = this.canonicalByShort.get(c)
      if (list?.length) return list[0].meta
    }
    return null
  }

  listModels(providerId) {
    const pm = this.snapshot?.providers?.[providerId]
    if (!pm) return []
    return Object.entries(pm).map(([id, meta]) => ({ id, ...meta }))
  }

  start() {
    if (this.timer) return
    this._schedule(1500)
  }

  _schedule(delay) {
    this.stop()
    this.timer = setTimeout(() => { this.refresh().catch(() => {}) }, Math.max(0, delay))
    if (this.timer.unref) this.timer.unref()
  }

  stop() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  _nextDelay(now) {
    if (this.lastError) return this.lastAttemptAt + RETRY_MS - now
    return this.checkedAt ? this.checkedAt + this.refreshMs - now : 0
  }

  async refresh(force = false) {
    if (this.inflight) return this.inflight
    const now = Date.now()
    const delay = this._nextDelay(now)
    if (!force && delay > 0) {
      if (this.timer) this._schedule(delay)
      return this.snapshot
    }
    this.lastAttemptAt = now
    this.inflight = this._fetchAndApply().finally(() => {
      this.inflight = null
      if (this.timer) this._schedule(this._nextDelay(Date.now()))
    })
    return this.inflight
  }

  async _fetchAndApply() {
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 30_000)
      let text
      try {
        const res = await this.fetchImpl(this.url, {
          signal: ctrl.signal,
          redirect: "follow",
          headers: { accept: "application/json", "user-agent": "magpie-cli-identity" },
        })
        if (!res || !res.ok) throw new Error(`models.dev answered ${res ? res.status : "nothing"}`)
        const len = Number(res.headers?.get?.("content-length") || 0)
        if (len > MAX_CATALOG_BYTES) throw new Error("models.dev catalog too large")
        text = await res.text()
        if (text.length > MAX_CATALOG_BYTES) throw new Error("models.dev catalog too large")
      } finally {
        clearTimeout(timer)
      }
      const snapshot = buildSnapshotFromApi(JSON.parse(text))
      if (!snapshot) throw new Error("models.dev catalog failed validation")
      snapshot.fetchedAt = new Date().toISOString()
      this.snapshot = snapshot
      this.source = "models.dev"
      this.checkedAt = Date.now()
      this.lastError = ""
      this._rebuildIndex()
      this._saveCache(snapshot)
      return snapshot
    } catch (e) {
      this.lastError = `models.dev catalog refresh failed: ${e?.message || String(e)}`
      return this.snapshot
    }
  }
}

const managers = new Map()
export function getCatalogManager(opts = {}) {
  const key = opts.cacheFile || ""
  let manager = managers.get(key)
  if (!manager) {
    manager = new CatalogManager(opts)
    managers.set(key, manager)
  }
  return manager
}
