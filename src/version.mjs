// Multi-CLI version profile refresh (Aether-style release verification
// and background refresh). Request paths read the in-memory snapshot only;
// network fetches run off the hot path and failures keep the prior version.

import fs from "node:fs"
import path from "node:path"

export const BUILTIN_CLI_VERSION = "2.1.354"
export const STAINLESS_PACKAGE_VERSION = "0.128.0"
export const STAINLESS_RUNTIME_VERSION = "v26.12.1"

const CC_TARGETS_8 = [
  "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64",
  "linux-arm64-musl", "linux-x64-musl", "win32-arm64", "win32-x64",
]
const TARGETS_6 = [
  "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64",
  "win32-arm64", "win32-x64",
]
const MAX_RELEASE_BYTES = 256 * 1024
const RETRY_MS = 15 * 60_000

export const VERSION_SPECS = {
  claudeCode: {
    key: "claudeCode",
    builtin: BUILTIN_CLI_VERSION,
    minVersion: "",
    packageName: "@anthropic-ai/claude-code",
    npmUrl: "https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest",
    platformTargets: CC_TARGETS_8,
    depMode: "exact",
  },
  codex: {
    key: "codex",
    builtin: "0.180.0",
    minVersion: "",
    packageName: "@openai/codex",
    npmUrl: "https://registry.npmjs.org/@openai%2Fcodex/latest",
    platformTargets: TARGETS_6,
    depMode: "npm-alias", // "npm:@openai/codex@0.180.0-linux-x64"
  },
  geminiCli: {
    key: "geminiCli",
    builtin: "0.74.1",
    minVersion: "",
    packageName: "@google/gemini-cli",
    npmUrl: "https://registry.npmjs.org/@google%2Fgemini-cli/latest",
    platformTargets: [], // pure JS bundle, no same-version platform packages
    depMode: "none",
  },
  grok: {
    key: "grok",
    builtin: "1.0.116",
    minVersion: "",
    packageName: "@xai-official/grok",
    npmUrl: "https://registry.npmjs.org/@xai-official%2Fgrok/latest",
    platformTargets: TARGETS_6,
    depMode: "exact",
    stableUrl: "https://x.ai/cli/stable",
  },
  openCode: {
    key: "openCode",
    builtin: "2.6.7",
    minVersion: "2.4.4", // magpie's OpenCodeVersion floor (2.x gzip/session wire shape)
    packageName: "@opencode/cli",
    npmUrl: "https://registry.npmjs.org/@opencode%2Fcli/latest",
    platformTargets: [],
    depMode: "none",
    stableUrl: "https://opencode.ai/update/api/latest/cli/npm", // JSON {version}
  },
}

const isValidVersion = (v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v.trim()) && v.trim().split(".").every((n) => Number(n) < 1e9)

export function compareVersions(a, b) {
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0)
  return 0
}

function aboveFloor(ver, minVersion) {
  return !minVersion || compareVersions(ver, minVersion) >= 0
}

export function parseNpmRelease(data, spec) {
  if (!data || typeof data !== "object") return null
  const pkg = data.packageName || spec.packageName
  if (data.name !== pkg || !isValidVersion(data.version)) return null
  const ver = data.version.trim()
  if (!aboveFloor(ver, spec.minVersion)) return null
  if (spec.depMode === "none" || !spec.platformTargets?.length) return ver
  const od = data.optionalDependencies
  if (!od || typeof od !== "object") return null
  for (const target of spec.platformTargets) {
    const key = `${pkg}-${target}`
    const want = spec.depMode === "npm-alias" ? `npm:${pkg}@${ver}-${target}` : ver
    if (od[key] !== want) return null
  }
  return ver
}

// Kept for callers/tests from 0.1.0.
export function parseCliRelease(data) {
  return parseNpmRelease(data, VERSION_SPECS.claudeCode)
}

// Parses either the stable channel payload or npm release metadata.
export function parseReleasePayload(text, spec, source) {
  if (typeof text !== "string" || text.length > MAX_RELEASE_BYTES) return null
  if (source === "stable") {
    const trimmed = text.trim()
    if (isValidVersion(trimmed)) return aboveFloor(trimmed, spec.minVersion) ? trimmed : null
    try {
      const j = JSON.parse(trimmed)
      const v = typeof j?.version === "string" ? j.version.trim() : ""
      if (isValidVersion(v) && aboveFloor(v, spec.minVersion)) return v
      if (spec.packageName && j?.name) return parseNpmRelease(j, spec)
    } catch {}
    return null
  }
  try {
    return parseNpmRelease(JSON.parse(text), spec)
  } catch {
    return null
  }
}

export class VersionManager {
  constructor(opts = {}) {
    this.spec = opts.spec || VERSION_SPECS.claudeCode
    this.builtin = isValidVersion(opts.builtin) ? opts.builtin.trim() : this.spec.builtin
    this.fixed = isValidVersion(opts.fixed) ? opts.fixed.trim() : ""
    this.refreshMs = Math.max(60_000, Number(opts.refreshMs) || 24 * 60 * 60 * 1000)
    this.cacheFile = opts.cacheFile || ""
    this.fetchImpl = opts.fetchImpl || globalThis.fetch
    this.onChange = opts.onChange || null
    this.version = this.fixed || this.builtin
    this.checkedAt = 0
    this.lastAttemptAt = 0
    this.lastError = ""
    this.lastSource = this.fixed ? "fixed" : "builtin"
    this.inflight = null
    this.timer = null
    this._restoreCache()
  }

  get cliVersion() { return this.fixed || this.version }

  snapshot() {
    return {
      version: this.cliVersion,
      builtin: this.builtin,
      fixed: this.fixed || "",
      source: this.fixed ? "fixed" : this.lastSource,
      checkedAt: this.checkedAt,
      lastError: this.lastError,
      refreshing: Boolean(this.inflight),
    }
  }

  _restoreCache() {
    if (!this.cacheFile) return
    try {
      const st = fs.statSync(this.cacheFile)
      if (st.size > 64 * 1024) return
      const j = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"))
      if (isValidVersion(j?.version) && aboveFloor(j.version, this.spec.minVersion)) {
        this.version = j.version
        this.checkedAt = Number(j.checkedAt) || st.mtimeMs
        this.lastSource = "cache"
      }
    } catch {}
  }

  _saveCache() {
    if (!this.cacheFile) return
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      const tmp = `${this.cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: this.version, checkedAt: this.checkedAt }), { mode: 0o600 })
      fs.renameSync(tmp, this.cacheFile)
    } catch {}
  }

  setFixed(v) {
    const t = typeof v === "string" ? v.trim() : ""
    this.fixed = isValidVersion(t) ? t : ""
    if (this.fixed) this.version = this.fixed
    if (this.onChange) this.onChange(this.snapshot())
  }

  start() {
    if (this.fixed || this.timer) return
    this._schedule(1500)
  }

  _schedule(delay) {
    this.stop()
    this.timer = setTimeout(() => { this.refresh().catch(() => {}) }, delay)
    if (this.timer.unref) this.timer.unref()
  }

  stop() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  _nextDelay(now) {
    // A failed attempt takes precedence even when an older success is cached.
    if (this.lastError) return this.lastAttemptAt + RETRY_MS - now
    return this.checkedAt ? this.checkedAt + this.refreshMs - now : 0
  }

  async refresh(force = false) {
    if (this.fixed) return this.cliVersion
    if (this.inflight) return this.inflight
    const now = Date.now()
    const delay = this._nextDelay(now)
    if (!force && delay > 0) {
      if (this.timer) this._schedule(delay)
      return this.version
    }
    this.lastAttemptAt = now
    this.inflight = this._fetchAndApply().finally(() => {
      this.inflight = null
      if (this.timer) this._schedule(this._nextDelay(Date.now()))
    })
    return this.inflight
  }

  async _getText(url) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    try {
      const res = await this.fetchImpl(url, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { accept: "application/json, text/plain", "user-agent": "magpie-cli-identity" },
      })
      if (!res || !res.ok) throw new Error(`${url} answered ${res ? res.status : "nothing"}`)
      const len = Number(res.headers?.get?.("content-length") || 0)
      if (len > MAX_RELEASE_BYTES) throw new Error("release metadata too large")
      const text = await res.text()
      if (text.length > MAX_RELEASE_BYTES) throw new Error("release metadata too large")
      return text
    } finally {
      clearTimeout(timer)
    }
  }

  async _fetchAndApply() {
    try {
      let ver = null
      const errs = []
      // Aether order: stable channel first (when configured), npm fallback.
      if (this.spec.stableUrl) {
        try {
          ver = parseReleasePayload(await this._getText(this.spec.stableUrl), this.spec, "stable")
          if (ver) this.lastSource = "stable"
        } catch (e) { errs.push(e?.message || String(e)) }
      }
      if (!ver) {
        try {
          const url = this.spec.npmUrl || `https://registry.npmjs.org/${encodeURIComponent(this.spec.packageName)}/latest`
          ver = parseReleasePayload(await this._getText(url), this.spec, "npm")
          if (ver) this.lastSource = "npm"
        } catch (e) { errs.push(e?.message || String(e)) }
      }
      if (!ver) {
        this.lastError = `CLI release refresh failed verification (${errs.join("; ") || "metadata mismatch"}); kept ${this.version}`
        return this.version
      }
      this.checkedAt = Date.now()
      this.lastError = ""
      if (ver !== this.version) {
        this.version = ver
        if (this.onChange) this.onChange(this.snapshot())
      }
      this._saveCache()
      return this.version
    } catch (e) {
      this.lastError = `npm refresh failed: ${e?.message || String(e)}`
      return this.version
    }
  }
}
