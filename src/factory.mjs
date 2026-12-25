import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { shapeMessagesBody, applyClaudeCodeHeaders } from "./profile.mjs"
import { VersionManager, VERSION_SPECS, BUILTIN_CLI_VERSION, STAINLESS_PACKAGE_VERSION, STAINLESS_RUNTIME_VERSION } from "./version.mjs"
import {
  trimSlash, openAIBase, rootBase, sessionSeedFrom, sha1Hex, sha256Hex, stripInternalHeaders,
  shapeCodexBody, applyCodexHeaders,
  shapeGrokBody, applyGrokHeaders,
  shapeGeminiCliBody, applyGeminiCliHeaders,
  shapeAntigravityBody, applyAntigravityHeaders, ANTIGRAVITY_DEFAULT_VERSION,
  applyOpenCodeHeaders,
} from "./cli-shapes.mjs"

const SESSION_BRIDGE_HEADER = "x-cli-profile-session"

function magpieConfigDir() {
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, "magpie")
  return path.join(os.homedir(), ".config", "magpie")
}

function loadPluginOptions() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(magpieConfigDir(), "plugins.json"), "utf8"))
    for (const e of list.plugins || []) {
      const spec = String(e.spec || "")
      if (spec.includes("magpie-cli-identity")) return e.options || {}
    }
  } catch {}
  return {}
}

const anthropicRoot = (u) => {
  const b = trimSlash(u).replace(/\/v1\/messages(\/count_tokens)?$/i, "").replace(/\/messages$/i, "").replace(/\/v1$/i, "")
  return b + "/v1"
}

function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return String(input?.url || input || "")
}

function openAIEndpointBase(raw) {
  const clean = trimSlash(raw).replace(/\/(responses|chat\/completions)$/i, "")
  try {
    const u = new URL(clean)
    if (u.pathname === "" || u.pathname === "/") return trimSlash(clean) + "/v1"
  } catch {}
  return clean
}

const sha1Tag = (s) => sha1Hex(s).slice(0, 12)

function httpOrigin(s) {
  try {
    const u = new URL(s)
    if (u.protocol === "http:" || u.protocol === "https:") return u.origin
  } catch {}
  return ""
}

function refusedOrigin() {
  return new Response(JSON.stringify({ type: "error", error: { type: "permission_error", message: "refused cross-origin request" } }), { status: 403 })
}

function modelImage(m) {
  if (typeof m?.image === "boolean") return m.image
  if (Array.isArray(m?.modalities?.input)) return m.modalities.input.includes("image")
  return false
}

function modelEntry(m, baseForModels, npm) {
  const limit = m.limit || { context: m.context || 200000, output: m.output || 64000 }
  const image = modelImage(m)
  const reasoning = m.reasoning !== false
  return {
    name: m.name || m.id,
    limit,
    reasoning,
    tool_call: true,
    modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: m.temperature ?? true,
      reasoning,
      toolcall: true,
      attachment: image,
      input: { text: true, image },
      output: { text: true },
    },
    api: { id: m.id, url: baseForModels, npm },
  }
}

function normalizeModelList(rawText) {
  const data = JSON.parse(rawText)
  const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : null
  if (!arr || !arr.length) return null
  const out = []
  for (const m of arr) {
    const id = typeof m === "string" ? m : String(m?.id || m?.name || "").replace(/^models\//, "").trim()
    if (!id) continue
    const image = typeof m === "object" ? (m.image ?? m.supports_vision ?? m.vision ?? (Array.isArray(m.modalities?.input) && m.modalities.input.includes("image"))) : false
    out.push({
      id,
      name: (typeof m === "object" && (m.display_name || m.displayName || m.name)) || id,
      context: Number(m?.context_window ?? m?.contextWindow ?? m?.max_input_tokens ?? 200000) || 200000,
      output: Number(m?.max_output_tokens ?? m?.max_tokens ?? 64000) || 64000,
      reasoning: typeof m === "object" ? (m.reasoning ?? m.thinking ?? true) : true,
      image: image === true,
    })
  }
  return out.length ? out : null
}

async function readBodyString(input, init) {
  if (typeof init?.body === "string") return init.body
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body)
  if (init?.body && typeof init.body.arrayBuffer === "function") return new TextDecoder().decode(new Uint8Array(await init.body.arrayBuffer()))
  if (input && typeof input === "object" && typeof input.text === "function") return await input.text()
  return ""
}

export function makeCliPlugin(def) {
  const { key, providerId, labelZh, labelEn, npm, defaultBase, defaultModels } = def

  const buildPlugin = async (_input, pkgOptions = {}) => {
    const allOpts = { ...loadPluginOptions(), ...(pkgOptions || {}) }
    const ownOpts = (allOpts.profiles && typeof allOpts.profiles[key] === "object" ? allOpts.profiles[key] : {})
    const opts = { ...allOpts, ...ownOpts }
    const cacheDir = path.join(magpieConfigDir(), "plugins", "cli-identity")

    // Version manager is created on demand (restoring its cache synchronously)
    // and its background refresh timer only starts once THIS provider is used,
    // so loading the pack never starts 5 unused npm/stable pollers.
    let vm = null
    const ensureVm = (start = false) => {
      if (!vm && def.versionSpec && VERSION_SPECS[def.versionSpec]) {
        const vSpec = VERSION_SPECS[def.versionSpec]
        const fixed = opts.cliVersion || (allOpts.cliVersions && allOpts.cliVersions[key]) || process.env[`${key.toUpperCase()}_CLI_VERSION`] || ""
        vm = new VersionManager({
          spec: vSpec,
          builtin: opts.builtinVersion || vSpec.builtin,
          fixed,
          refreshMs: opts.refreshIntervalMs || 24 * 60 * 60 * 1000,
          cacheFile: path.join(cacheDir, `${key}-cli-version.json`),
        })
      }
      if (vm && start) vm.start()
      return vm
    }
    const currentVersion = () => {
      const m = ensureVm(false)
      return m ? m.cliVersion : (opts.cliVersion || ANTIGRAVITY_DEFAULT_VERSION)
    }

    const fmtBase = (base) => {
      if (def.protocolKind === "anthropic") return anthropicRoot(base)
      if (def.protocolKind === "gemini") return rootBase(base)
      return openAIEndpointBase(base)
    }

    const profileOpts = (extra = {}) => ({
      version: currentVersion(),
      packageVersion: opts.packageVersion || STAINLESS_PACKAGE_VERSION,
      runtimeVersion: opts.runtimeVersion || STAINLESS_RUNTIME_VERSION,
      os: opts.os || "MacOS",
      arch: opts.arch || "arm64",
      osLabel: opts.osLabel || "Mac OS 26.5.2",
      timeout: opts.timeout || "600",
      entrypoint: opts.entrypoint || "cli",
      cchSigning: opts.cchSigning !== false,
      extraHeaders: opts.extraHeaders,
      ...extra,
    })

    const configModelEntry = (m) => {
      const e = modelEntry(m, "", npm)
      delete e.api
      return e
    }

    return {
      config: async (cfg) => {
        cfg.provider ??= {}
        const base = fmtBase(opts.defaultBaseURL || defaultBase)
        const models = {}
        for (const m of defaultModels) models[m.id] = configModelEntry(m)
        const entry = {
          name: opts.name || (labelZh || labelEn),
          npm,
          api: base,
          models,
        }
        if (def.protocolKind === "anthropic") {
          if (opts.passthrough !== false) entry.passthrough = true
          if (opts.deferredTools !== false) entry.deferredTools = true
        } else if (def.passthrough) {
          entry.passthrough = true
        }
        cfg.provider[providerId] = entry
      },

      // Session id bridge: magpie hands the conversation id to chat.headers,
      // then merges out.headers into the fetch call. fetch reads it and every
      // shaper strips x-cli-profile-session before going upstream.
      "chat.headers": async (input, output) => {
        const pid = input?.message?.model?.providerID || input?.provider?.info?.id || ""
        if (pid && pid !== providerId) return
        const sid = String(input?.sessionID || input?.message?.sessionID || "").trim()
        if (!sid) return
        output.headers = output.headers || {}
        output.headers[SESSION_BRIDGE_HEADER] = sid
      },

      provider: {
        id: providerId,
        localModels: true,
        models: async (given, ctx) => {
          ensureVm(ctx?.refresh === true)
          const auth = ctx?.auth || {}
          const apiKey = auth.key || auth.access || ""
          const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
          const metaBase = meta.baseURL || meta.baseUrl || ""
          const base = fmtBase(metaBase || given?.api || opts.defaultBaseURL || defaultBase)
          const modelBase = def.protocolKind === "anthropic" ? base : (def.protocolKind === "gemini" ? rootBase(base) : openAIBase(base))
          const configured = Array.isArray(opts.models) && opts.models.length
            ? opts.models.map((m) => typeof m === "string" ? { id: m, name: m, context: 200000, output: 64000 } : m)
            : []
          const defaultIds = new Set(defaultModels.map((m) => m.id))
          // Last vendor list fetched for this account Base URL, kept on disk
          // so non-refresh listings (e.g. right after a restart) don't fall
          // back to our short built-in defaults before magpie's own cache.
          const cacheFile = path.join(cacheDir, `${key}-models-${sha1Tag(base)}.json`)
          let cachedList = null
          try {
            const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"))
            if (Array.isArray(raw) && raw.length) cachedList = raw
          } catch {}

          const out = {}
          for (const m of (cachedList || defaultModels)) out[m.id] = modelEntry(m, modelBase, npm)
          for (const m of configured) out[m.id] = { ...(out[m.id] || {}), ...modelEntry(m, modelBase, npm) }
          for (const [id, m] of Object.entries(given?.models || {})) {
            // given.models includes our config() defaults: keep a manual
            // addition, never force a built-in default over the vendor list.
            const isBuiltinOnly = defaultIds.has(id) && !(cachedList || []).some((x) => x.id === id)
            if (isBuiltinOnly && !opts.models?.some?.((x) => (typeof x === "string" ? x : x.id) === id)) continue
            const prior = out[id]
            out[id] = {
              ...(prior || {}),
              ...m,
              api: { ...((prior && prior.api) || {}), ...(m.api || {}), id: m.api?.id || id, url: modelBase, npm },
            }
          }

          if (ctx?.refresh && apiKey && opts.discoverModels !== false && def.modelsList !== "none") {
            try {
              const ctrl = new AbortController()
              const t = setTimeout(() => ctrl.abort(), 12_000)
              try {
                const url = def.protocolKind === "anthropic"
                  ? anthropicRoot(base) + "/models?limit=100"
                  : modelBase + "/models"
                // Do NOT send anthropic-version or claude-cli UA here: an
                // upstream Magpie gateway treats that pair as Claude Code's
                // gateway model discovery and rewrites non-Claude ids into
                // synthetic "anthropic/magpie-<n>" aliases.
                const h = { accept: "application/json" }
                if (def.protocolKind === "anthropic") {
                  if (opts.authHeader === "bearer" || meta.authHeader === "bearer") h["authorization"] = `Bearer ${apiKey}`
                  else h["x-api-key"] = apiKey
                  h["user-agent"] = "magpie-cli-identity"
                } else {
                  h["authorization"] = `Bearer ${apiKey}`
                  h["user-agent"] = def.uaHint ? def.uaHint(currentVersion()) : "magpie-cli-identity"
                }
                const res = await fetch(url, { signal: ctrl.signal, headers: h, redirect: "manual" })
                if (res.ok) {
                  const list = normalizeModelList(await res.text())
                  if (list) {
                    // Vendor list is the source of truth: built-in defaults the
                    // vendor does not serve are NOT injected alongside it.
                    const merged = {}
                    for (const m of list) merged[m.id] = modelEntry(m, modelBase, npm)
                    for (const m of configured) {
                      merged[m.id] = { ...modelEntry(m, modelBase, npm), name: m.name || merged[m.id]?.name || m.id }
                    }
                    for (const [id, m] of Object.entries(given?.models || {})) {
                      if (defaultIds.has(id) && !merged[id]) continue
                      if (!merged[id]) merged[id] = m
                    }
                    try {
                      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
                      fs.writeFileSync(cacheFile, JSON.stringify(list), { mode: 0o600 })
                    } catch {}
                    return merged
                  }
                }
              } finally { clearTimeout(t) }
            } catch {}
            // Vendor list failed during an explicit refresh: tell magpie this
            // is a fallback list so it keeps the last known list state.
            Object.defineProperty(out, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
          }
          return out
        },
      },

      auth: {
        provider: providerId,
        single: false,
        // Keep two accounts with the same API key on different upstream Base
        // URLs separate (host.js's default rule merges by key alone).
        same(a, b) {
          const ka = a?.key || a?.access || ""
          const kb = b?.key || b?.access || ""
          if (!ka || ka !== kb) return false
          const ba = a?.metadata?.baseURL || a?.metadata?.baseUrl || opts.defaultBaseURL || defaultBase
          const bb = b?.metadata?.baseURL || b?.metadata?.baseUrl || opts.defaultBaseURL || defaultBase
          return fmtBase(ba) === fmtBase(bb)
        },
        methods: [
          {
            type: "api",
            label: labelZh || "API Key",
            labels: { en: labelEn || "API key" },
            placeholder: "sk-...",
            prompts: [
              {
                type: "text",
                key: "baseURL",
                message: `${labelZh || key} 上游 Base URL`,
                messages: { en: `${labelEn || key} upstream Base URL` },
                placeholder: defaultBase,
                validate: (v) => httpOrigin(v) ? undefined : "请输入合法的 http(s) Base URL",
              },
              ...(def.extraPrompts ? def.extraPrompts(opts) : []),
            ],
            // No authorize: host.js saves { type: "api", key, metadata: inputs } directly.
          },
        ],

        async loader(getAuth) {
          ensureVm(true)
          const auth = await getAuth()
          const apiKey = auth?.key || auth?.access || ""
          const meta = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
          const rawBase = meta.baseURL || meta.baseUrl || opts.defaultBaseURL || defaultBase
          const loaderBase = fmtBase(rawBase)
          const origin = httpOrigin(loaderBase)
          const seed = `${key}-seed|${loaderBase}|${sha256Hex(apiKey)}`
          let authHeader = "authorization"
          if (def.protocolKind === "anthropic" && opts.authHeader !== "bearer" && meta.authHeader !== "bearer") authHeader = "x-api-key"
          if (def.protocolKind === "gemini" && (opts.authHeader === "x-goog-api-key" || meta.authHeader === "x-goog-api-key")) authHeader = "x-goog-api-key"
          if (key === "openCode" && opts.useBearer === false) authHeader = "x-api-key"
          const setAuth = (h) => h.set(authHeader, authHeader === "authorization" ? `Bearer ${apiKey}` : apiKey)

          return {
            baseURL: loaderBase,
            apiKey,
            headers: { "content-type": "application/json" },
            async fetch(input, init = {}) {
              const target = new URL(urlOf(input))
              if (!origin || target.origin !== origin || !["http:", "https:"].includes(target.protocol)) return refusedOrigin()
              const method = String(init?.method || (typeof input === "object" && input?.method) || "POST").toUpperCase()
              const headers = init?.headers || input?.headers
              if (method !== "POST") {
                const h = stripInternalHeaders(headers)
                if (apiKey) setAuth(h)
                return fetch(input instanceof Request ? input : target.href, { ...init, headers: h, method, redirect: "manual" })
              }

              const rawBody = await readBodyString(input, init)
              const incomingHeaders = new Headers(headers)
              const sessionHeader = incomingHeaders.get(SESSION_BRIDGE_HEADER) || incomingHeaders.get("x-magpie-session") || incomingHeaders.get("x-session-id") || ""
              const sessionKey = sessionHeader || sessionSeedFrom(rawBody)
              // Claude Code sends stream:true on /v1/messages; stream is only
              // left false when the caller explicitly asked for stream:false.
              const parsedStream = (() => { try { return JSON.parse(rawBody)?.stream !== false } catch { return true } })()

              let outUrl = target.href
              let outBody = rawBody
              let outHeaders = incomingHeaders

              if (def.protocolKind === "anthropic") {
                const countTokens = target.pathname.endsWith("/count_tokens")
                const expected = anthropicRoot(rawBase) + (countTokens ? "/messages/count_tokens" : "/messages")
                target.pathname = new URL(expected).pathname
                const isFirstParty = (() => {
                  const u = new URL(anthropicRoot(rawBase))
                  return u.protocol === "https:" && u.hostname.toLowerCase() === "api.anthropic.com" && (!u.port || u.port === "443")
                })()
                const keepBeta = target.searchParams.get("beta")
                target.search = ""
                if (!countTokens && keepBeta !== null && keepBeta !== "") target.searchParams.set("beta", keepBeta)
                if (!countTokens && isFirstParty && !target.searchParams.has("beta")) target.searchParams.set("beta", "true")
                outUrl = target.href

                // oauth-2025-04-20 is for OAuth credentials only; API keys must
                // not claim it (explicit opt-in via oauthBetas: true).
                const oauthToken = opts.oauthBetas === true || meta.oauthBetas === true
                const shaped = await shapeMessagesBody(rawBody, {
                  ...profileOpts({ headers: incomingHeaders, incomingBeta: incomingHeaders.get("anthropic-beta") || "", countTokens, stream: parsedStream }),
                  oauthToken,
                  identitySeed: seed,
                  sessionKey,
                })
                outBody = shaped.bodyString
                outHeaders = applyClaudeCodeHeaders(incomingHeaders, { ...shaped.meta, stream: parsedStream }, profileOpts({}))
                setAuth(outHeaders)

              } else if (key === "codex") {
                const clean = openAIEndpointBase(rawBase)
                target.pathname = new URL(clean + "/responses").pathname
                target.search = ""
                outUrl = target.href
                const shaped = shapeCodexBody(rawBody, {
                  identitySeed: seed,
                  sessionKey: sessionHeader || undefined,
                  dropSampling: opts.dropSampling !== false,
                })
                outBody = shaped.bodyString
                outHeaders = applyCodexHeaders(incomingHeaders, shaped.meta, profileOpts({ apiKey, extraHeaders: opts.extraHeaders }))
                if (meta.accountId || opts.chatgptAccountId) outHeaders.set("chatgpt-account-id", meta.accountId || opts.chatgptAccountId)

              } else if (key === "grok") {
                const clean = openAIEndpointBase(rawBase)
                target.pathname = new URL(clean + "/responses").pathname
                target.search = ""
                outUrl = target.href
                const shaped = shapeGrokBody(rawBody, { sessionKey: sessionHeader || undefined })
                outBody = shaped.bodyString
                outHeaders = applyGrokHeaders(incomingHeaders, shaped.meta, profileOpts({ apiKey }))

              } else if (key === "geminiCli" || key === "antigravity") {
                const root = rootBase(rawBase)
                const sub = opts.upstreamPath || "/v1internal:streamGenerateContent"
                const u = new URL(root + sub)
                if (u.origin !== origin) return refusedOrigin()
                for (const [k, v] of target.searchParams) if (!["beta", "key"].includes(k.toLowerCase())) u.searchParams.set(k, v)
                u.searchParams.set("alt", "sse")
                outUrl = u.href
                const project = meta.project || opts.project || ""
                const shaped = key === "geminiCli"
                  ? shapeGeminiCliBody(rawBody, { sessionKey, project, model: extractModel(rawBody, target) })
                  : shapeAntigravityBody(rawBody, { version: currentVersion(), sessionKey, project, model: extractModel(rawBody, target) })
                outBody = shaped.bodyString
                outHeaders = key === "geminiCli"
                  ? applyGeminiCliHeaders(incomingHeaders, shaped.meta, profileOpts({ apiKey, authHeader }))
                  : applyAntigravityHeaders(incomingHeaders, shaped.meta, profileOpts({ apiKey, authHeader }))

              } else if (key === "openCode") {
                const clean = openAIEndpointBase(rawBase)
                target.pathname = new URL(clean + "/chat/completions").pathname
                target.search = ""
                outUrl = target.href
                const packed = applyOpenCodeHeaders(incomingHeaders, { sessionId: sessionHeader || sessionKey }, profileOpts({
                  apiKey,
                  bodyString: rawBody,
                  url: outUrl,
                  gzip: opts.gzip !== false,
                  useBearer: authHeader === "authorization",
                }))
                outHeaders = packed.headers
                outBody = packed.body
              }

              return fetch(outUrl, {
                method: "POST",
                headers: outHeaders,
                body: outBody,
                signal: init?.signal,
                redirect: "manual",
              })
            },
          }
        },
      },
    }
  }

  // Named export per CLI profile; the factory returns the plugin factory function.
  return async function CliProfilePlugin(input, pkgOptions) {
    return buildPlugin(input, pkgOptions)
  }
}

function extractModel(rawBody, targetUrl) {
  try {
    const b = JSON.parse(rawBody)
    if (b?.model) return String(b.model)
    if (b?.request?.model) return String(b.request.model)
  } catch {}
  const m = targetUrl?.pathname?.match(/\/models\/([^/:]+)/)
  return m ? decodeURIComponent(m[1]) : ""
}

export { BUILTIN_CLI_VERSION }
