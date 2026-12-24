// Pure-JS xxHash64 (seeded) and Claude Code CCH normalization/signing.
// Normalization and vector expectations follow CLIProxyAPI's
// internal/runtime/executor/claude_signing.go (MIT).

const MASK64 = (1n << 64n) - 1n
const P1 = 0x9E3779B185EBCA87n
const P2 = 0xC2B2AE3D27D4EB4Fn
const P3 = 0x165667B19E3779F9n
const P4 = 0x85EBCA77C2B2AE63n
const P5 = 0x27D4EB2F165667C5n

export const CCH_SEED = 0x4D659218E32A3268n

const rotl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & MASK64

export function xxHash64(bytes, seed = 0n) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes))
  const len = buf.length
  let p = 0
  const read64 = (o) => {
    let v = 0n
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(buf[o + i])
    return v
  }
  const read32 = (o) => BigInt((buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0)
  const round = (acc, input) => {
    acc = (acc + input * P2) & MASK64
    acc = rotl(acc, 31)
    return (acc * P1) & MASK64
  }

  let h
  if (len >= 32) {
    let v1 = (seed + P1 + P2) & MASK64
    let v2 = (seed + P2) & MASK64
    let v3 = seed & MASK64
    let v4 = (seed - P1) & MASK64
    const limit = len - 32
    while (p <= limit) {
      v1 = round(v1, read64(p))
      v2 = round(v2, read64(p + 8))
      v3 = round(v3, read64(p + 16))
      v4 = round(v4, read64(p + 24))
      p += 32
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & MASK64
    for (const v of [v1, v2, v3, v4]) {
      h = (((h ^ round(0n, v)) * P1) + P4) & MASK64
    }
  } else {
    h = (seed + P5) & MASK64
  }
  h = (h + BigInt(len)) & MASK64
  while (p + 8 <= len) {
    h ^= round(0n, read64(p))
    h = (rotl(h, 27) * P1 + P4) & MASK64
    p += 8
  }
  if (p + 4 <= len) {
    h ^= (read32(p) * P1) & MASK64
    h = (rotl(h, 23) * P2 + P3) & MASK64
    p += 4
  }
  while (p < len) {
    h ^= (BigInt(buf[p]) * P5) & MASK64
    h = (rotl(h, 11) * P1) & MASK64
    p++
  }
  h ^= h >> 33n
  h = (h * P2) & MASK64
  h ^= h >> 29n
  h = (h * P3) & MASK64
  h ^= h >> 32n
  return h
}

const EXCLUDED = new Set(["max_tokens", "fallbacks", "fallback_credit_token"])

function findSub(buf, needle, from) {
  outer: for (let i = from; i <= buf.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}
const CCH_NEEDLE = new TextEncoder().encode("cch=")
const ZERO_5 = new TextEncoder().encode("00000")
const isLowerHex = (b) => (b >= 48 && b <= 57) || (b >= 97 && b <= 102)

function findCCHDigits(buf) {
  // Decode system[0].text via JSON.parse, and only search inside the exact
  // byte span of that first system block's billing string in the source.
  // This never touches a user prompt or tool result that quotes "cch=...".
  let parsed
  try { parsed = JSON.parse(new TextDecoder().decode(buf)) } catch { return -1 }
  const sys0 = Array.isArray(parsed?.system) ? parsed.system[0] : null
  if (!sys0 || typeof sys0.text !== "string" || !sys0.text.startsWith("x-anthropic-billing-header")) return -1
  const encodedText = JSON.stringify(sys0.text)
  const start = findSub(buf, new TextEncoder().encode(encodedText), 0)
  if (start < 0) return -1
  const end = start + encodedText.length
  for (let at = start; ;) {
    const idx = findSub(buf, CCH_NEEDLE, at)
    if (idx < 0 || idx + 4 >= end) return -1
    const d = idx + 4
    if (d + 5 < end && buf[d + 5] === 59) {
      let ok = true
      for (let k = 0; k < 5; k++) if (!isLowerHex(buf[d + k])) { ok = false; break }
      if (ok) return d
    }
    at = idx + 4
  }
}
const BILLING_MARKER = new TextEncoder().encode("x-anthropic-billing-header")

// Normalizes without reserializing JSON: every "model" string value's
// contents are emptied, and every max_tokens / fallbacks / fallback_credit_token
// member (at any object depth, outside arrays) is removed with the exact
// comma rules Claude Code's string surgery leaves behind.
export function normalizeCCHInput(input) {
  const b = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input))
  const n = b.length
  let pos = 0
  const edits = []
  const ws = () => { while (pos < n && (b[pos] === 32 || b[pos] === 9 || b[pos] === 10 || b[pos] === 13)) pos++ }
  const consume = (c) => { if (b[pos] !== c) return false; pos++; return true }
  const str = () => {
    if (b[pos] !== 34) throw new Error("expected JSON string")
    const s = pos++
    while (pos < n) {
      if (b[pos] === 92) pos += 2
      else if (b[pos] === 34) { pos++; return [s, pos] }
      else pos++
    }
    throw new Error("unterminated JSON string")
  }
  const value = (collect) => {
    ws()
    if (pos >= n) throw new Error("unexpected end of JSON")
    if (b[pos] === 123) return object(collect)
    if (b[pos] === 91) return array(collect)
    if (b[pos] === 34) { str(); return }
    const start = pos
    while (pos < n && b[pos] !== 44 && b[pos] !== 125 && b[pos] !== 93 && b[pos] !== 32 && b[pos] !== 9 && b[pos] !== 13 && b[pos] !== 10) pos++
    if (pos === start) throw new Error("invalid JSON value")
  }
  const object = (collect) => {
    pos++
    ws()
    if (consume(125)) return
    const members = []
    let commaBefore = -1
    for (;;) {
      ws()
      const start = pos
      const [ks, ke] = str()
      ws()
      if (!consume(58)) throw new Error("missing object colon")
      ws()
      const key = new TextDecoder().decode(b.subarray(ks + 1, ke - 1))
      const excluded = collect && EXCLUDED.has(key)
      if (collect && key === "model" && b[pos] === 34) {
        const [vs, ve] = str()
        if (ve - vs > 2) edits.push([vs + 1, ve - 1])
      } else {
        value(collect && !excluded)
      }
      const end = pos
      ws()
      let commaAfter = -1
      if (consume(44)) commaAfter = pos - 1
      members.push({ start, end, commaBefore, commaAfter, excluded })
      if (commaAfter >= 0) { commaBefore = commaAfter; continue }
      if (!consume(125)) throw new Error("missing object end")
      break
    }
    if (collect) {
      for (let s = 0; s < members.length;) {
        if (!members[s].excluded) { s++; continue }
        let e = s
        while (e + 1 < members.length && members[e + 1].excluded) e++
        if (e + 1 < members.length) edits.push([members[s].start, members[e].commaAfter + 1])
        else if (s > 0 && e > s) edits.push([members[s].start, members[e].end])
        else if (s > 0) edits.push([members[s].commaBefore, members[e].end])
        else edits.push([members[s].start, members[e].end])
        s = e + 1
      }
    }
  }
  const array = (collect) => {
    pos++
    ws()
    if (consume(93)) return
    for (;;) {
      value(collect)
      ws()
      if (consume(44)) continue
      if (!consume(93)) throw new Error("missing array end")
      return
    }
  }
  value(true)
  ws()
  edits.sort((x, y) => x[0] - y[0])
  const chunks = []
  let last = 0
  for (const [s, e] of edits) {
    if (s < last || e > n) continue
    chunks.push(b.subarray(last, s))
    last = e
  }
  chunks.push(b.subarray(last))
  const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0))
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

// ensureBillingPlaceholder returns bytes whose system[0] is the billing
// header with cch=00000; (reusing an existing billing header if present).
export function withCCHPlaceholder(input, fallbackBilling) {
  const src = typeof input === "string" ? new TextEncoder().encode(input) : input
  const text = new TextDecoder().decode(src)
  const d = findCCHDigits(src)
  if (d >= 0) {
    const out = new Uint8Array(src)
    out.set(ZERO_5, d)
    return out
  }
  const outText = ensureBillingText(text, fallbackBilling)
  return new TextEncoder().encode(outText)
}

function ensureBillingText(text, fallbackBilling) {
  try {
    const doc = JSON.parse(text)
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.system) || doc.system.length === 0) return text
    const b0 = doc.system[0]
    if (!b0 || typeof b0.text !== "string" || !b0.text.startsWith("x-anthropic-billing-header")) return text
    if (/ cch=[0-9a-f]{5};/.test(b0.text)) return text
    if (!fallbackBilling) return text
    // Insert cch=00000; right after cc_entrypoint=...; when present, else after cc_version=...;
    const m = b0.text.match(/cc_entrypoint=[^;]+;/) || b0.text.match(/cc_version=[^;]+;/)
    const ins = m ? m.index + m[0].length : 0
    b0.text = b0.text.slice(0, ins) + " cch=00000;" + b0.text.slice(ins)
    doc.system[0] = { ...b0 }
    return JSON.stringify(doc)
  } catch {
    return text
  }
}

export function signCCH(input, fallbackBilling = "") {
  const placeholder = withCCHPlaceholder(input, fallbackBilling)
  const d = findCCHDigits(placeholder)
  if (d < 0) return typeof input === "string" ? input : placeholder
  const normalized = normalizeCCHInput(placeholder)
  const hex = (xxHash64(normalized, CCH_SEED) & 0xFFFFFn).toString(16).padStart(5, "0")
  placeholder.set(new TextEncoder().encode(hex), d)
  return typeof input === "string" ? new TextDecoder().decode(placeholder) : placeholder
}
