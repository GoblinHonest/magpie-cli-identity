// magpie-cli-identity: one npm/git/local plugin package that exposes six
// independent provider cards in magpie, one per CLI wire identity.
//
// host.js's servers(mod) collects every exported function (deduplicated by
// reference), so ONLY plugin factory functions are exported here. Each
// factory registers its own auth.provider id, models hook and loader fetch.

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
  defaultModels: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", context: 1000000, output: 128000, reasoning: true, image: true },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", context: 1000000, output: 128000, reasoning: true, image: true },
    { id: "claude-opus-4-6", name: "Claude Opus 4.6", context: 200000, output: 128000, reasoning: true, image: true },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", context: 200000, output: 128000, reasoning: true, image: true },
    { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", context: 200000, output: 64000, reasoning: true, image: true },
  ],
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
  defaultModels: [
    { id: "gpt-5.1-codex", name: "GPT-5.1 Codex", context: 400000, output: 128000, reasoning: true },
    { id: "gpt-5.1", name: "GPT-5.1", context: 400000, output: 128000, reasoning: true },
    { id: "gpt-5-codex", name: "GPT-5 Codex", context: 400000, output: 128000, reasoning: true },
  ],
})

export const GeminiCliProfilePlugin = makeCliPlugin({
  key: "geminiCli",
  providerId: PROVIDER_IDS.geminiCli,
  labelZh: "Gemini CLI 画像中转",
  labelEn: "Gemini CLI Profile",
  npm: "@ai-sdk/google",
  protocolKind: "gemini",
  versionSpec: "geminiCli",
  modelsList: "none",
  defaultBase: "https://cloudcode-pa.googleapis.com",
  uaHint: (v) => `GeminiCLI/${v} (Windows; AMD64)`,
  defaultModels: [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", context: 1048576, output: 65536, reasoning: true, image: true },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", context: 1048576, output: 65536, reasoning: true, image: true },
  ],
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
  modelsList: "none",
  defaultBase: "https://cloudcode-pa.googleapis.com",
  uaHint: (v) => `vscode/1.X.X (Antigravity/${v})`,
  defaultModels: [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", context: 1048576, output: 65536, reasoning: true, image: true },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", context: 1048576, output: 65536, reasoning: true, image: true },
  ],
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
  defaultModels: [
    { id: "grok-code-fast-1", name: "Grok Code Fast 1", context: 256000, output: 65536, reasoning: true },
    { id: "grok-4", name: "Grok 4", context: 256000, output: 65536, reasoning: true },
    { id: "grok-4-fast", name: "Grok 4 Fast", context: 2000000, output: 65536, reasoning: true },
  ],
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
  defaultModels: [
    { id: "kimi-k2.5", name: "Kimi K2.5", context: 262144, output: 65536, reasoning: true },
    { id: "glm-4.7", name: "GLM-4.7", context: 204800, output: 65536, reasoning: true },
    { id: "deepseek-v3.2", name: "DeepSeek V3.2", context: 128000, output: 8192, reasoning: true },
  ],
})

// Default export is one of the same function references: host.js's servers()
// deduplicates by reference, so Claude Code is loaded once, not twice.
export default ClaudeCodeProfilePlugin
