// Credential and personal-data redaction for text that can surface in error
// messages, response summaries, claim-page replies and logs.
//
// The plugin's own secrets are additionally masked by maskSaid(secret) with
// every encoding a vendor might echo; these patterns are the safety net for
// everything else (a proxy's error page, a refresh endpoint echoing the
// request, an upstream exception).

const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{6,}(?:\.|%2[eE])[A-Za-z0-9_-]{6,}(?:(?:\.|%2[eE])[A-Za-z0-9_-]*)?/g

// Chinese mobile numbers, bare or with 86 / 0086 and separators. The masked
// value keeps the first three and last four digits, like maskPhone's card name.
const PHONE_PATTERN = /(?<!\d)(?:(?:\+|00)?86[-\s]?)?(1[3-9]\d)[-\s]?(\d{4})[-\s]?(\d{4})(?!\d)/g

const PATTERNS = [
  [/\b(Bearer)(?:\s+|%20+|\+)[A-Za-z0-9._~+/%=:-]{6,}/gi, "$1 [REDACTED]"],
  [/\b(Basic)(?:\s+|%20+)[A-Za-z0-9+/=]{6,}/gi, "$1 [REDACTED]"],
  [JWT_PATTERN, "[REDACTED_JWT]"],
  [/\b(sk|pk|rk|key|api[_-]?key|access[_-]?key|secret|token)[-_][A-Za-z0-9_-]{10,}\b/gi, "[REDACTED_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_KEY]"],
  [/\b(authorization)\b("?\s*[:=]\s*"?)(?:(?:Bearer|Basic)\s+)?([^"&\s,;}，。；）)]+)/gi, "$1$2[REDACTED]"],
  [
    /\b((?:access|refresh|id)[_-]?token|accessToken|refreshToken|idToken|token|secret|password|passwd|cookie|captcha[_-]?param)\b("?\s*[:=]\s*"?)([^"&\s,;}，。；）)]+)/gi,
    "$1$2[REDACTED]",
  ],
  [/\b((?:access|refresh|id)[_-]?token|password|passwd)\b(%3[dD])([^&\s]+)/gi, "$1$2[REDACTED]"],
]

export function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "")
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement)
  text = text.replace(PHONE_PATTERN, "$1****$3")
  return text
}

export function redactHeaders(headers = {}) {
  const entries =
    headers && typeof headers.forEach === "function" && !Array.isArray(headers)
      ? (() => {
          const list = []
          headers.forEach((value, key) => list.push([key, value]))
          return list
        })()
      : Array.isArray(headers)
        ? headers
        : Object.entries(headers ?? {})
  const out = {}
  for (const [key, value] of entries) {
    const name = String(key)
    out[name] = /authorization|cookie|token|secret|key|password|session/i.test(name) ? "[REDACTED]" : redactText(value)
  }
  return out
}
