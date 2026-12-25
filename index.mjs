// magpie-cli-identity: one npm/git/local plugin package that exposes six
// independent provider cards in magpie, one per CLI wire identity.
//
// host.js's servers(mod) collects every exported function (deduplicated by
// reference), so ONLY plugin factory functions are exported here. Each
// factory registers its own auth.provider id, models hook and loader fetch.
// Model ids are never simulated: they come from the relay's /models endpoint.

import { makeCliPlugin } from "./src/factory.mjs"

export const PROVIDER_IDS = {
  claudeCode: "claude-code-relay",
  codex: "codex-cli-relay",
  geminiCli: "gemini-cli-relay",
  antigravity: "antigravity-cli-relay",
  grok: "grok-cli-relay",
  openCode: "opencode-cli-relay",
}
const PROVIDER_ID = PROVIDER_IDS.claudeCode
export { PROVIDER_ID }

export const ClaudeCodeProfilePlugin = makeCliPlugin({
  key: "claudeCode",
  providerId: PROVIDER_IDS.claudeCode,
  labelZh: "Claude Code 画像中转",
  labelEn: "Claude Code Profile",
  npm: "@ai-sdk/anthropic",
  protocolKind: "anthropic",
  versionSpec: "claudeCode",
  defaultBase: "https://api.anthropic.com/v1",
  uaHint: (v) => `claude-cli/${v} (external, cli)`,
})

export const CodexCliProfilePlugin = makeCliPlugin({
  key: "codex",
  providerId: PROVIDER_IDS.codex,
  labelZh: "Codex CLI 画像中转",
  labelEn: "Codex CLI Profile",
  npm: "@ai-sdk/openai",
  protocolKind: "responses",
  versionSpec: "codex",
  defaultBase: "https://chatgpt.com/backend-api/codex",
  uaHint: (v) => `codex_cli_rs/${v} (Mac OS 26.5.2; arm64) Apple_Terminal/455`,
})

export const GeminiCliProfilePlugin = makeCliPlugin({
  key: "geminiCli",
  providerId: PROVIDER_IDS.geminiCli,
  labelZh: "Gemini CLI 画像中转",
  labelEn: "Gemini CLI Profile",
  npm: "@ai-sdk/google",
  protocolKind: "gemini",
  versionSpec: "geminiCli",
  defaultBase: "https://cloudcode-pa.googleapis.com",
  uaHint: (v) => `GeminiCLI/${v} (Windows; AMD64)`,
})

export const AntigravityProfilePlugin = makeCliPlugin({
  key: "antigravity",
  providerId: PROVIDER_IDS.antigravity,
  labelZh: "Antigravity 画像中转",
  labelEn: "Antigravity Profile",
  npm: "@ai-sdk/google",
  protocolKind: "gemini",
  // Antigravity IDE is distributed via VSIX/desktop, not npm: Aether pins 4.3.0.
  versionSpec: null,
  defaultBase: "https://cloudcode-pa.googleapis.com",
  uaHint: (v) => `vscode/1.X.X (Antigravity/${v})`,
})

export const GrokCliProfilePlugin = makeCliPlugin({
  key: "grok",
  providerId: PROVIDER_IDS.grok,
  labelZh: "Grok CLI 画像中转",
  labelEn: "Grok CLI Profile",
  npm: "@ai-sdk/openai",
  protocolKind: "responses",
  versionSpec: "grok",
  defaultBase: "https://cli-chat-proxy.grok.com/v1",
  uaHint: (v) => `xai-grok-workspace/${v}`,
})

export const OpenCodeCliProfilePlugin = makeCliPlugin({
  key: "openCode",
  providerId: PROVIDER_IDS.openCode,
  labelZh: "OpenCode CLI 画像中转",
  labelEn: "OpenCode CLI Profile",
  npm: "@ai-sdk/openai-compatible",
  protocolKind: "chat",
  versionSpec: "openCode",
  defaultBase: "https://opencode.ai/zen/v1",
  uaHint: (v) => `opencode/latest/${v}/cli`,
})

// Default export is one of the same function references: host.js's servers()
// deduplicates by reference, so Claude Code is loaded once, not twice.
export default ClaudeCodeProfilePlugin
