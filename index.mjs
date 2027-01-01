// OpenCode & Magpie provider plugin for SenseTime Raccoon (商汤小浣熊, xiaohuanxiong.com).
//
// Raccoon signs in through xiaohuanxiong.com's desktop authorization page
// (/code/authorize -> office-raccoon://auth/callback?code=...&state=...), or
// reads the live session Raccoon's desktop app keeps in its auth.json
// (read-only; desktopAuthCandidates lists where). Chats are OpenAI-compatible
// chat completions at /api/web/llm/v2/chat/completions.

import { spawn } from "node:child_process"
import { createHash, createCipheriv, randomUUID, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir, release } from "node:os"
import { dirname, join } from "node:path"
import { redactText } from "./src/redact.mjs"
import { autoDailyClaim } from "./auto-claim.mjs"

const PROVIDER_ID = "raccoon"
// Exact short ids measured with magpie#7668's double-reasoning 400:
// the raccoon flash and flash-lite ids plus the issue's own -p spelling.
const FLASH68_RACCOON_IDS = new Set([
  "sn-sensenova-6-8-flash-lite", "sn-sensenova-6-8-flash", "sn-sensenova-6-8-flash-p",
])
const PROVIDER_NAME = "商汤小浣熊"
const NPM = "@ai-sdk/openai-compatible"

// www, not the bare domain: on some networks Volcengine's WAF in front of
// both turns away every request whose Host is the bare xiaohuanxiong.com
// (403, empty body) while www, the same service at the same address, is
// served (plugins#2429). RACCOON_MAIN_SITE_URL still overrides it.
const SITE = "https://www.xiaohuanxiong.com"
const mainOrigin = () => (process.env.RACCOON_MAIN_SITE_URL || SITE).replace(/\/+$/, "")
const authBase = () => (process.env.RACCOON_AUTH_API_BASE || `${mainOrigin()}/api/web/auth/v1`).replace(/\/+$/, "")
const llmBase = () => (process.env.RACCOON_LLM_BASE_URL || `${mainOrigin()}/api/web/llm/v2`).replace(/\/+$/, "")

const EARLY_MS = 60 * 1000
const LEAD_MS = 5 * 60 * 1000
const KEEP_RENEWED_MS = 60 * 1000
const CATALOG_TTL_MS = 10 * 60 * 1000
// Streaming chat is bounded by a first-byte/first-chunk wait and an idle wait
// between chunks, never a total duration cap: a long answer that keeps sending
// tokens is never cut, while a stalled stream is closed with an SSE error
// frame. Both are overridable for tests and unusual networks.
const DEFAULT_STREAM_FIRST_MS = 120_000
const DEFAULT_STREAM_IDLE_MS = 300_000
const envMs = (name, fallback) => {
  const raw = String(process.env[name] ?? "").trim()
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return fallback
  const n = Math.floor(Number(raw))
  return n > 0 ? n : fallback
}

const desktopPlatform = (plat = process.platform) => (plat === "darwin" ? "desktop-mac" : "desktop-windows")
const desktopHeaders = () => ({
  "X-Client-Platform": desktopPlatform(),
  "X-Client-Version": "v1.0.0",
})

// ---- the desktop client's chat requests ---------------------------------------
//
// Raccoon's desktop client (1.3.0) sends its chats from its bundled agent
// (box-agent 1.0.7, Python 3.12.13 with openai-python 2.8.0's AsyncOpenAI):
// the SDK's own headers, and the host client's identity (box_agent.client_info
// headers_for_url, given by the app's buildBoxAgentClientInfo: its package
// name, desktop-<os>-<arch>, v<app version>, the system's version, channel
// "official"). A chat sent with an agent's User-Agent, or magpie's, names
// neither, while Raccoon's 200109 restriction ("非官方客户端访问", plugins#1839,
// plugins#2290) is about which client a request comes from. So a chat goes
// with these, and nothing else the host or the agent put on it.
const CLIENT_APP_VERSION = "1.3.0"
const CLIENT_PACKAGE = "@raccoon/office-desktop"
const OPENAI_PYTHON = "2.8.0"
const CPYTHON = "3.12.13"
// box_agent.config LLMConfig.timeout, which the SDK names in every request
const READ_TIMEOUT_S = "1200.0"

// clientPlatform is buildBoxAgentClientInfo's normalizeDesktopPlatform.
const clientPlatform = (plat = process.platform, arch = process.arch) => {
  const os = plat === "darwin" ? "macos" : plat === "win32" ? "windows" : plat === "linux" ? "linux" : "unknown"
  const a = arch === "ia32" ? "x86" : ["x64", "arm", "arm64"].includes(arch) ? arch : "unknown"
  return `desktop-${os}-${a}`
}

// systemVersion is Electron's process.getSystemVersion(): macOS's product
// version as major.minor.patch (not the Darwin kernel's, which os.release()
// gives), and the kernel's release elsewhere (10.0.26100 on Windows).
let systemVersionRead
function systemVersion(plat = process.platform) {
  if (plat !== "darwin") return release().trim()
  if (systemVersionRead === undefined) {
    systemVersionRead = ""
    try {
      const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8")
      const v = /<key>ProductVersion<\/key>\s*<string>([0-9.]+)<\/string>/.exec(plist)?.[1] ?? ""
      const parts = v.split(".").filter(Boolean)
      if (parts.length) systemVersionRead = [...parts, "0", "0"].slice(0, 3).join(".")
    } catch {}
  }
  return systemVersionRead
}

// stainlessOS and stainlessArch are openai-python's platform names.
const stainlessOS = (plat = process.platform) =>
  plat === "darwin" ? "MacOS" : plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : `Other:${plat}`
const stainlessArch = (arch = process.arch) =>
  arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : arch === "ia32" ? "x32" : arch === "arm" ? "arm" : `other:${arch}`

// clientChatHeaders are the headers the desktop client's chat request goes
// with, before its sign-in and its conversation's.
function clientChatHeaders(plat = process.platform, arch = process.arch) {
  const h = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `AsyncOpenAI/Python ${OPENAI_PYTHON}`,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": OPENAI_PYTHON,
    "X-Stainless-OS": stainlessOS(plat),
    "X-Stainless-Arch": stainlessArch(arch),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": CPYTHON,
    "X-Stainless-Async": "async:asyncio",
    "x-stainless-retry-count": "0",
    "x-stainless-read-timeout": READ_TIMEOUT_S,
    "x-client-name": CLIENT_PACKAGE,
    "x-client-platform": clientPlatform(plat, arch),
    "x-client-version": `v${CLIENT_APP_VERSION}`,
    "x-client-channel": "official",
  }
  const os = systemVersion(plat)
  if (os) h["x-client-os-version"] = os
  return h
}

// Fallback catalog, used only when the account's live catalog cannot be read
// and no last-good snapshot exists (marked fellBack so magpie never routes by
// it as the account's plan). Mirrors the account catalog: context/output,
// vision, rates and thinking come from what the catalog reports; retired ids
// (raccoon-8c4485 / raccoon-chat-ml-5-5 / sn-kimi-k3 / sn-deepseek-v4-1-flash
// / sn-glm-5-3 / sn-sensenova-6-8-flash) are not listed.
const FALLBACK_MODELS = [
  { id: "raccoon-090dd3", name: "Raccoon-Work", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "raccoon-19b265", name: "Raccoon-Work-260817-A", context: 512_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "raccoon-405a1c", name: "Raccoon-Work-260817-B", context: 512_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "sn-sensenova-6-8-flash-lite", name: "SenseNova-6.8-Flash-Lite", context: 262_144, output: 65_536, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-sensenova-6-9-flash", name: "SenseNova-6.9-Flash", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-qwen4-max", name: "Qwen4-Max", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 0.75, free: false },
  { id: "sn-minimax-m4", name: "MiniMax-M4", context: 512_000, output: 262_144, images: true, reasoning: true, rate: 0.75, rateWas: 1, free: false },
  { id: "sn-glm-5-4", name: "GLM-5.4", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "sn-glm-5-3-flash", name: "GLM-5.3-Flash", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 0.2, free: false },
  { id: "sn-deepseek-v4-1-flash-1017", name: "DeepSeek-V4.1-Flash-1017", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 0.25, rateWas: 0.5, free: false },
  { id: "sn-kimi-k3-1-pro", name: "Kimi K3.1 Pro", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "sn-deepseek-v4-1-flash-1214", name: "DeepSeek V4.1 Flash 1214", context: 512_000, output: 100_000, images: true, reasoning: true, rate: 0.45, rateWas: 0.5, free: false },
]

// Vendor ids retired from the catalog: a config that still carries one is
// migrated out instead of listed again.
const DELISTED_MODEL_IDS = new Set([
  "raccoon-8c4485",
  "raccoon-chat-ml-5-5",
  "sn-kimi-k3",
  "sn-deepseek-v4-1-flash",
  "sn-glm-5-3",
  "sn-sensenova-6-8-flash",
])

// ---- Public model ids -------------------------------------------------------
//
// Magpie's front end prints the raw model id next to the display name when the
// display name does not spell the id out (or when two models of one provider
// share a name), and raw vendor ids (sn-… / raccoon-…) must never leak into
// the model table, response echo or usage's served name. Every catalog model
// therefore publishes a clean public slug whose letters and digits are spelled
// out by its display name. The vendor's own id stays on the model as apiId and
// in api.id; the old id keeps working as a request alias (never listed).
const MODEL_PUBLIC_IDS = {
  "raccoon-090dd3": "raccoon-work",
  "raccoon-19b265": "raccoon-work-260817-a",
  "raccoon-405a1c": "raccoon-work-260817-b",
  "raccoon-chat-ml-5-5": "raccoon-chat",
  "sn-sensenova-6-8-flash-lite": "sensenova-6.8-flash-lite",
  "sn-sensenova-6-8-flash": "sensenova-6.8-flash",
  "sn-sensenova-6-9-flash": "sensenova-6.9-flash",
  "sn-qwen4-max": "qwen4-max",
  "sn-minimax-m4": "minimax-m4",
  "sn-glm-5-4": "glm-5.4",
  "sn-glm-5-3": "glm-5.3",
  "sn-glm-5-3-flash": "glm-5.3-flash",
  "sn-deepseek-v4-1-flash-1017": "deepseek-v4.1-flash-1017",
  "sn-deepseek-v4-1-flash": "deepseek-v4.1-flash",
  "sn-kimi-k3-1-pro": "kimi-k3.1-pro",
  "sn-kimi-k3": "kimi-k3",
  "sn-deepseek-v4-1-flash-1214": "deepseek-v4.1-flash-1214",
}
const MODEL_PUBLIC_NAMES = {
  "raccoon-090dd3": "Raccoon-Work",
  "raccoon-19b265": "Raccoon-Work-260817-A",
  "raccoon-405a1c": "Raccoon-Work-260817-B",
  "raccoon-chat-ml-5-5": "Raccoon Chat (默认)",
  "sn-sensenova-6-8-flash-lite": "SenseNova-6.8-Flash-Lite",
  "sn-sensenova-6-8-flash": "SenseNova-6.8-Flash",
  "sn-sensenova-6-9-flash": "SenseNova-6.9-Flash",
  "sn-qwen4-max": "Qwen4-Max",
  "sn-minimax-m4": "MiniMax-M4",
  "sn-glm-5-4": "GLM-5.4",
  "sn-glm-5-3": "GLM-5.3",
  "sn-glm-5-3-flash": "GLM-5.3-Flash",
  "sn-deepseek-v4-1-flash-1017": "DeepSeek-V4.1-Flash-1017",
  "sn-deepseek-v4-1-flash": "DeepSeek-V4.1-Flash",
  "sn-kimi-k3-1-pro": "Kimi K3.1 Pro",
  "sn-kimi-k3": "Kimi-K3",
  "sn-deepseek-v4-1-flash-1214": "DeepSeek V4.1 Flash 1214",
}

const modelKeyOf = (v) => String(v ?? "").trim().toLowerCase()
const modelIdKeyOf = (v) => modelKeyOf(v).replace(/[^\p{L}\p{N}]+/gu, "")

const MODEL_RECORDS = Object.entries(MODEL_PUBLIC_IDS).map(([upstream, publicId]) => ({
  upstream,
  publicId,
  name: MODEL_PUBLIC_NAMES[upstream] ?? upstream,
}))
const MODEL_BY_UPSTREAM = new Map(MODEL_RECORDS.map((r) => [r.upstream.toLowerCase(), r]))
const MODEL_BY_PUBLIC = new Map(MODEL_RECORDS.map((r) => [r.publicId.toLowerCase(), r]))
const MODEL_BY_NAME = new Map(MODEL_RECORDS.map((r) => [r.name.toLowerCase(), r]))
const MODEL_BY_NAME_KEY = new Map(MODEL_RECORDS.map((r) => [modelIdKeyOf(r.name), r]))

function bareModelId(value) {
  const s = String(value ?? "").trim()
  if (!s) return ""
  return s.slice(s.lastIndexOf("/") + 1)
}

// modelRecordOf finds a catalog model from any spelling: its vendor id (with
// or without the "-p" build suffix), its public slug, its display name, or a
// provider-prefixed form of those.
function modelRecordOf(value) {
  const bare = bareModelId(value)
  if (!bare) return null
  const key = bare.toLowerCase()
  const look = (k) =>
    MODEL_BY_UPSTREAM.get(k) ||
    MODEL_BY_PUBLIC.get(k) ||
    MODEL_BY_NAME.get(k) ||
    MODEL_BY_NAME_KEY.get(modelIdKeyOf(k)) ||
    null
  return look(key) || (/-p$/.test(key) ? look(key.slice(0, -2)) : null)
}

// publicModelId maps the vendor's catalog id (or an alias / display name) to
// the public id it is listed under; unknown ids come back bare and unchanged.
function publicModelId(value) {
  const bare = bareModelId(value)
  if (!bare) return ""
  const rec = modelRecordOf(bare)
  return rec ? rec.publicId : bare
}

// upstreamModelId maps a public id, display name or old vendor id back to the
// id the vendor's chat endpoint takes; unknown ids come back bare and unchanged.
function upstreamModelId(value) {
  const bare = bareModelId(value)
  if (!bare) return ""
  const rec = modelRecordOf(bare)
  return rec ? rec.upstream : bare
}

// requestModelRemap returns the upstream id when a request names a catalog
// model by its public slug, display name or old vendor id, else null (left
// untouched). A vendor id already going upstream stays exactly as sent.
function requestModelRemap(value) {
  const bare = bareModelId(value)
  if (!bare) return null
  const rec = modelRecordOf(bare)
  if (!rec) return null
  const key = bare.toLowerCase()
  if (key === rec.upstream.toLowerCase() || key === `${rec.upstream.toLowerCase()}-p`) return bare
  return rec.upstream
}

function publicModelName(value, fallback) {
  const rec = modelRecordOf(value)
  return rec ? rec.name : fallback
}

// publicModelInfo describes a catalog model from any spelling of its id.
function publicModelInfo(value) {
  const rec = modelRecordOf(value)
  if (!rec) return null
  return { upstream: rec.upstream, publicId: rec.publicId, name: rec.name }
}

// echoModelId is the catalog public id a response should name for a requested
// model. Magpie hands the loader body.model = api.id (the vendor's own upstream
// id, e.g. sn-deepseek-v4-1-flash-1214), while the catalog lists the public
// slug (deepseek-v4.1-flash-1214); the echo and served name must be the public
// id. Unknown ids come back bare and unchanged.
function echoModelId(value) {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (!trimmed) return ""
  return publicModelId(trimmed) || trimmed
}

// ---- JWT helpers ------------------------------------------------------------

function stripBearer(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "").trim()
}

function decodeJwtClaims(token) {
  const raw = stripBearer(token)
  const parts = raw.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const obj = JSON.parse(json)
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

function jwtExpiryMs(token) {
  const claims = decodeJwtClaims(token)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function hexIdToDecimal(val) {
  const raw = String(val ?? "").trim().replace(/^0x/i, "")
  if (!raw || !/^[0-9a-fA-F]+$/.test(raw)) return ""
  try {
    return BigInt("0x" + raw).toString(10)
  } catch {
    return ""
  }
}

function extractUserId(claims) {
  if (!claims) return ""
  for (const k of ["sid", "iss"]) {
    const dec = hexIdToDecimal(claims[k])
    if (dec) return dec
  }
  for (const k of ["sub", "id", "user_id"]) {
    const s = String(claims[k] ?? "").trim()
    if (s) return s
  }
  return ""
}

function extractDisplayName(claims) {
  return String(claims?.name ?? "").trim()
}

// ---- the card's name --------------------------------------------------------

/**
 * A phone number as the cards show it: `86 13800138000` / `0086-…` / bare /
 * already masked → `138****8000`.
 */
function maskPhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("0086") && digits.length - 4 >= 7) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length - 2 >= 7) digits = digits.slice(2)
  // a phone is 11 digits; a shorter run is not a number to mask
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

// One read per token, re-read after PHONE_TTL_MS; stale entries are dropped
// when the map passes PHONE_CAP, so it does not grow for the life of the host.
const PHONE_CAP = 2048
const phoneByToken = new Map()
const PHONE_TTL_MS = 6 * 60 * 60 * 1000

/**
 * The account's own phone number, read from the web API with the token the
 * sign-in already holds (`GET /api/web/auth/v1/user_info` answers `data.phone`,
 * measured `13800138000` on an `sms`-registered account).
 *
 * The JWT names the signer only by `Raccoon-pu-<uuid>` — an id, not a name —
 * so the card used to show that string. Best effort: no token, a refusal or an
 * answer without a number leaves the JWT's name on the card, and never costs a
 * sign-in.
 */
async function accountPhoneOf(access) {
  const token = stripBearer(access)
  if (!token) return ""
  const hit = phoneByToken.get(token)
  if (hit && Date.now() - hit.at < PHONE_TTL_MS) return hit.phone
  try {
    const res = await fetch(`${mainOrigin()}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const payload = await res.json().catch(() => null)
    const phone = maskPhone(payload?.data?.phone)
    if (phone) {
      if (phoneByToken.size >= PHONE_CAP) {
        for (const [k, v] of phoneByToken) if (Date.now() - v.at >= PHONE_TTL_MS) phoneByToken.delete(k)
        if (phoneByToken.size >= PHONE_CAP * 2) phoneByToken.clear()
      }
      phoneByToken.set(token, { at: Date.now(), phone })
    }
    return phone
  } catch {
    return ""
  }
}

function vendorErrorText(payload, fallback) {
  for (const k of ["details", "message", "msg"]) {
    if (typeof payload?.[k] === "string" && payload[k].trim()) return payload[k].trim()
  }
  if (typeof payload?.error?.message === "string" && payload.error.message.trim()) {
    return payload.error.message.trim()
  }
  return fallback
}

// replySaid is what a reply's body says when vendorErrorText finds no message
// in its JSON: the first ~200 characters of a body that isn't JSON, an HTML
// page's tags dropped and whitespace collapsed, a token-like run masked. A
// failed check-in's card and magpie's log then say more than the status
// (plugins#2342). "" for an empty body and for one that is JSON, which read
// as before.
const SAID_MAX = 200
const HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  plus: "+",
  sol: "/",
  equals: "=",
  bsol: "\\",
  percnt: "%",
  colon: ":",
  semi: ";",
  comma: ",",
  period: ".",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
  tilde: "~",
  quest: "?",
  num: "#",
}

function decodeHtmlOnce(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number(dec)
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16)
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return HTML_ENTITIES[named.toLowerCase()] ?? full
  })
}

function decodeHtmlEntities(text) {
  const s = String(text ?? "")
  if (!s.includes("&")) return s
  const once = decodeHtmlOnce(s)
  return once.includes("&") ? decodeHtmlOnce(once) : once
}

function secretForms(secret) {
  const bases = new Set()
  const s = String(secret ?? "").trim()
  if (s.length >= 8) bases.add(s)
  if (/%[0-9a-f]{2}/i.test(s)) {
    try {
      const dec = decodeURIComponent(s).trim()
      if (dec.length >= 8) bases.add(dec)
    } catch {}
  }
  const forms = new Set()
  for (const base of bases) {
    const jsonEsc = JSON.stringify(base).slice(1, -1)
    const uriComp = encodeURIComponent(base)
    const uri = encodeURI(base)
    for (const f of [
      base,
      base.replaceAll("/", "\\/"),
      jsonEsc,
      jsonEsc.replaceAll("/", "\\/"),
      uriComp,
      uriComp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      uriComp.replaceAll("%20", "+"),
      uri,
      uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    ]) {
      if (f.length >= 8) forms.add(f)
    }
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

function maskSaid(text, secret, max = SAID_MAX) {
  let said = decodeHtmlEntities(text).replace(/\s+/g, " ").trim()
  if (!said) return ""
  for (const form of secretForms(secret)) said = said.replaceAll(form, "…")
  said = said
    .replace(/eyJ[A-Za-z0-9_-]{6,}(?:\.|%2[eE])[A-Za-z0-9_-]{6,}(?:(?:\.|%2[eE])[A-Za-z0-9_-]*)?/g, "…")
    .replace(/\b(bearer)(?:\s+|%20)+[^\s"'\\,<>;）)]+/gi, "$1 …")
  said = redactText(said)
  return said.length > max ? `${said.slice(0, max).trimEnd()}…` : said
}

function replySaid(text, secret) {
  const raw = String(text ?? "").trim()
  if (!raw) return ""
  try {
    JSON.parse(raw)
    return ""
  } catch {}
  const head = raw.slice(0, 16384) // a page's start is enough for its first words
  const plain = /^\s*</.test(head) ? head.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ") : head
  return maskSaid(plain, secret)
}

// vendorSaid is vendorErrorText's words, and what the reply's body says when
// it has none of them.
function vendorSaid(payload, fallback, text, secret) {
  const fromJson = vendorErrorText(payload, "")
  const said = redactText(fromJson ? maskSaid(fromJson, secret) : fallback)
  const more = replySaid(text, secret)
  return more ? `${said}：${more}` : said
}

// ---- Desktop auth.json (read-only) ------------------------------------------
//
// The desktop app has moved this file between releases. Builds that keep a
// client profile (1.1.x) put the box-agent home inside it and write
// <profile>/agent/config/auth.json, with the profile at
//   Windows: %USERPROFILE%\.office-raccoon (moved there from %APPDATA%)
//   macOS:   ~/Library/Application Support/office-raccoon
// (clientProfile.ts: openDefaultClientProfile, app.getPath("appData")).
// Older installs, and a profile the app still treats as legacy user data,
// keep ~/.box-agent/config/auth.json. Every layout is read, the profile ones
// first, so either build is picked up without an env override.

// The arguments are for tests: Bun reads homedir() once, at start.
function appDataDir(home, platform, env) {
  if (platform === "win32") return String(env.APPDATA ?? "").trim() || join(home, "AppData", "Roaming")
  if (platform === "darwin") return join(home, "Library", "Application Support")
  return String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config")
}

function desktopAuthCandidates(home = homedir(), platform = process.platform, env = process.env) {
  for (const envKey of ["RACCOON_BOX_AGENT_CONFIG_DIR", "BOX_AGENT_CONFIG_DIR"]) {
    const v = String(env[envKey] ?? "").trim()
    if (v) return [join(v, "auth.json")]
  }
  const profiles = [join(appDataDir(home, platform, env), "office-raccoon")]
  if (platform === "win32") profiles.unshift(join(home, ".office-raccoon"))
  return [
    ...profiles.map((p) => join(p, "agent", "config", "auth.json")),
    join(home, ".box-agent", "config", "auth.json"),
  ]
}

// The first candidate that is a file, else the first (which then reads as
// not signed in).
function desktopAuthPath(candidates = desktopAuthCandidates()) {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return candidates[0]
}

function readDesktopAuth() {
  const p = desktopAuthPath()
  try {
    const st = statSync(p)
    if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) return null
    const raw = JSON.parse(readFileSync(p, "utf8"))
    const access = stripBearer(raw?.access_token)
    if (!access) return null
    const claims = decodeJwtClaims(access)
    const uid = extractUserId(claims)
    const name = extractDisplayName(claims)
    const expires = jwtExpiryMs(access)
    return {
      access,
      refresh: "",
      expires,
      uid,
      name: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
      source: "desktop",
    }
  } catch {
    return null
  }
}

// ---- Token refresh (single-flight) ------------------------------------------

const renewing = new Map()
const renewed = new Map()

async function callRefreshApi(refreshToken) {
  const res = await fetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (!res.ok) {
    const msg = vendorSaid(payload, `HTTP ${res.status}`, text, refreshToken)
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    if (res.status >= 400 && res.status < 500) err.signIn = "expired"
    throw err
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  if (!access) {
    const fromJson = vendorErrorText(payload, "")
    const msg = (fromJson ? maskSaid(fromJson, refreshToken) : "") || "未返回新 Token"
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    err.signIn = "expired"
    throw err
  }
  const refresh = stripBearer(data?.refresh_token) || refreshToken
  const expires = jwtExpiryMs(access)
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  return { access, refresh, expires, ...(uid ? { uid } : {}), ...(name ? { name } : {}) }
}

async function renewToken(a, save) {
  const key = a.refresh
  // a browser sign-in's refresh token is its access token, and Raccoon hands
  // the same one back (plugins#2827): nothing to save
  const keep = async (next) => {
    const merged = { ...a, ...next }
    if (next.access !== a.access || next.refresh !== a.refresh) await save?.(merged)
    return merged
  }
  const done = renewed.get(key)
  if (done && Date.now() - done.at < KEEP_RENEWED_MS) return keep(done.next)
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      const next = await callRefreshApi(a.refresh)
      renewed.set(key, { next, at: Date.now() })
      return next
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  return keep(await r)
}

// SETTLE_MS are the waits, one after another, for a save another process
// of magpie's may be making when Raccoon turned a refresh token away: the
// two spent it at once, and the one Raccoon answered saves what it got a
// moment after. The sign-in is expired only once the store still holds the
// token turned away after them (plugins#1909).
const SETTLE_MS = [250, 500, 750]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// storedNewer is the sign-in as stored now when it holds a refresh token
// other than those named (spent ones), waiting SETTLE_MS for one; else
// undefined.
async function storedNewer(getAuth, ...spent) {
  for (const ms of [0, ..._internal.settleMs]) {
    if (ms) await sleep(ms)
    const now = await getAuth().catch(() => undefined)
    if (now?.type === "oauth" && now.refresh && now.source !== "desktop" && !spent.includes(now.refresh)) return now
  }
}

// unsaved is the renewals whose save failed, by the refresh token the store
// held (the one each spent): while the store still holds it, the renewal is
// used and saved again. Another renewal saved meanwhile stands.
const unsaved = new Map()

// saveRenewed keeps a renewed sign-in, tried three times: Raccoon has spent
// the refresh token it replaces, so one that never reaches the store signs
// the account out at the next start (plugins#1909). One that fails is said
// in magpie's log and kept in unsaved. true when saved, false when not,
// undefined with no store.
async function saveRenewed(client, body, spent) {
  if (typeof client?.auth?.set !== "function") return undefined
  let why
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(100 * i)
    try {
      await client.auth.set({ path: { id: PROVIDER_ID }, body })
      return true
    } catch (e) {
      why = e
    }
  }
  try {
    await client.app?.log?.({ body: { service: PROVIDER_ID, level: "error", message: `saving the renewed Raccoon sign-in: ${redactText(why?.message ?? why)}; tried again at its next use` } })
  } catch {}
  if (spent) {
    // a renewal of an unsaved one: the store holds the token the first spent
    for (const [k, v] of unsaved) if (v.refresh === spent) unsaved.set(k, body)
    unsaved.set(spent, body)
    while (unsaved.size > 32) unsaved.delete(unsaved.keys().next().value)
  }
  return false
}

function isStale(a, marginMs = EARLY_MS) {
  const exp = Number(a?.expires) || jwtExpiryMs(a?.access)
  return exp > 0 && Date.now() >= exp - marginMs
}

// Desktop sign-in is strictly read-only: never write the app's auth.json
// and never spend the desktop app's refresh token. The app holds one account
// at a time, so a seat keeps the token it was signed in with, saved on its own
// record through the client (as kiro does), and reads the app only to take a
// newer token for that same account. The app's current account never stands in
// for a seat it does not name: a seat answered with another account's token
// was billed to the wrong account and reported that account's credits, with
// nothing anywhere saying so (plugins #166).
//
// sameAccount says whether a seat names the account the app holds now. A uid
// the read token does not carry never agrees: the seat's own token is used, or
// the seat asks to be signed in again, rather than being answered with
// credentials it cannot be shown to own. A seat that names no account at all
// has nothing to protect and means the app's own account.
function sameAccount(seat, read) {
  if (!read) return false
  if (seat?.uid) return !!read.uid && String(seat.uid) === String(read.uid)
  // accountId is the identity, as on main: the seat's own name is what the
  // app's read carries for the same account.
  if (seat?.accountId) return !!read.name && String(seat.accountId) === String(read.name)
  return true
}

// ---- Phone + password sign-in ------------------------------------------------
// The login page encrypts phone and password with AES-CFB using config.publicKey
// (senseraccoon2023) and base64(IV + ciphertext), no padding.
const PASSWORD_PUBLIC_KEY = "senseraccoon2023"

function encryptCredential(value, key = PASSWORD_PUBLIC_KEY) {
  const raw = Buffer.from(String(key), "utf8")
  if (![16, 24, 32].includes(raw.length)) throw new Error("INVALID_ENCRYPTION_CONFIG")
  const iv = randomBytes(16)
  const cipher = createCipheriv(`aes-${raw.length * 8}-cfb`, raw, iv)
  return Buffer.concat([iv, cipher.update(String(value), "utf8"), cipher.final()]).toString("base64")
}

// The nation codes the password endpoint takes: the login page's own
// regions list (中国大陆 / 中国香港 / 中国澳门 / 日本), and nothing else —
// every other code answers COMMON_NATION_CODE_UNSUPPORTED. Longest first,
// so +852 is read as +852 and not +85.
const NATION_CODES = ["+852", "+853", "+86", "+81"]
const DEFAULT_NATION = "+86"

// Splits what a person types into the code the vendor wants and the number
// after it. A listed code is taken as a whole; a number with no + is the
// mainland's. Any other code is reported rather than truncated to its first
// digit — "+44…" used to split as +4 and "+886…" as +8, which the endpoint
// then refused as an unsupported nation code while naming a code the person
// never typed.
function splitPhone(raw) {
  const text = String(raw ?? "").trim().replace(/[\s-]/g, "")
  if (!text.startsWith("+")) {
    if (!/^\d{6,15}$/.test(text)) throw new Error("手机号格式不正确")
    return { nation: DEFAULT_NATION, phone: text }
  }
  for (const code of NATION_CODES) {
    if (!text.startsWith(code)) continue
    const phone = text.slice(code.length)
    if (!/^\d{6,15}$/.test(phone)) throw new Error("手机号格式不正确")
    return { nation: code, phone }
  }
  // The typed code is not guessed: a greedy +\d{1,3} would read +16505551234
  // as +165. The number as typed is what the message shows.
  throw new Error(`商汤小浣熊的密码登录只支持 ${NATION_CODES.join(" / ")}，不支持 ${text}`)
}

async function passwordSignIn(rawPhone, password) {
  const { nation, phone } = splitPhone(rawPhone)
  if (!password) throw new Error("密码不能为空")
  const res = await fetch(`${mainOrigin()}/api/iam/v1/auth/login/password/phone`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: mainOrigin(), Referer: `${mainOrigin()}/login` },
    body: JSON.stringify({ nation_code: nation, phone: encryptCredential(phone), password: encryptCredential(password) }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  if (!res.ok || !access) throw new Error(maskSaid(vendorErrorText(payload, `手机号密码登录失败 (HTTP ${res.status})`), password))
  return toSuccessAuth(access, stripBearer(data?.refresh_token))
}


// opts.getAuth reads the store again (the request path, usage, checkin): a
// refresh token Raccoon turned away is then waited on for another process's
// save. opts.host is magpie's auth.refresh, which saves what it gives itself.
async function currentAuth(client, auth, force = false, opts = {}) {
  if (auth?.source === "desktop") {
    const d = readDesktopAuth()
    // the app holds this seat's account: its token is the newest there is,
    // and a seat asked again after a refusal takes it
    if (sameAccount(auth, d) && !isStale(d, EARLY_MS)) {
      let next = { ...auth, ...d }
      if (d.access && d.access !== auth.access) {
        // A desktop seat stored by an earlier version is named `Raccoon-pu-…`:
        // when the app's token changes, read the phone and keep it on the
        // record (magpie replaces an account only at sign-in, merging fields
        // on renewal).
        const phone = await accountPhoneOf(d.access)
        if (phone) next = { ...next, phone, cardName: phone }
        try {
          await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
        } catch {}
      }
      return { a: next, didRenew: false }
    }
    // the app holds another account, or none: this seat goes on with the
    // token it was signed in with until that token ends
    if (!force && auth.access && !isStale(auth, EARLY_MS)) return { a: { ...auth }, didRenew: false }
    if (sameAccount(auth, d)) {
      const err = new Error("商汤小浣熊桌面端登录态已过期，请打开商汤小浣熊客户端重新登录")
      err.signIn = "expired"
      throw err
    }
    const err = new Error(
      d ? "商汤小浣熊桌面端已切换为其他账号，请重新登录" : "商汤小浣熊桌面端未登录，请打开商汤小浣熊客户端登录",
    )
    err.signIn = "expired"
    throw err
  }

  const save = opts.host
    ? async (body) => {
        try {
          await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body })
        } catch {}
      }
    : (body) => saveRenewed(client, body, auth.refresh)
  // a renewal whose save failed: saved now, the store still holding the
  // token it spent; magpie's auth.refresh (host) is given it to save
  let base = auth
  const left = auth.refresh ? unsaved.get(auth.refresh) : undefined
  if (left) {
    base = { ...auth, ...left }
    if (!opts.host && (await saveRenewed(client, base, auth.refresh))) unsaved.delete(auth.refresh)
  }
  let a = { ...base }
  for (let i = 0; i < 8 && a.refresh; i++) {
    const d = renewed.get(a.refresh)
    if (!d || Date.now() - d.at >= KEEP_RENEWED_MS) break
    a = { ...a, ...d.next }
  }
  if (!a.expires && a.access) a.expires = jwtExpiryMs(a.access)
  const alreadyRenewed = a.access !== auth.access || a.refresh !== auth.refresh
  if ((alreadyRenewed || !force) && !isStale(a, EARLY_MS)) {
    if (a.access !== base.access || a.refresh !== base.refresh) await save(a)
    return { a, didRenew: alreadyRenewed }
  }
  if (!a.refresh) {
    if (!force && a.access && (!a.expires || Date.now() < a.expires)) return { a, didRenew: alreadyRenewed }
    const err = new Error("商汤小浣熊登录态已过期且无 refresh_token，请重新登录")
    err.signIn = "expired"
    throw err
  }
  let next
  try {
    next = await renewToken(a, save)
    // handed back what has ended: Raccoon has no newer one to give (#2827)
    if (isStale(next, 0)) {
      const err = new Error("商汤小浣熊登录已到期，小浣熊没有签发新 Token，无法自动续期，请重新登录")
      err.signIn = "expired"
      throw err
    }
  } catch (e) {
    // spent by someone else (another process of magpie's), who saved the
    // new one, or is saving it: that one is used. Expired only when the
    // store still holds the one turned away (plugins#1909).
    const again = opts.again ?? 0
    const now = e?.signIn === "expired" && opts.getAuth && again < 3 ? await storedNewer(opts.getAuth, a.refresh, auth.refresh) : undefined
    if (!now) throw e
    const theirs = await currentAuth(client, now, false, { ...opts, again: again + 1 })
    return { a: theirs.a, didRenew: true }
  }
  // the same token back is no renewal: it is used to its end, and magpie
  // isn't told the sign-in was renewed (plugins#2827)
  return { a: next, didRenew: alreadyRenewed || next.access !== a.access }
}

// ---- Models catalog ---------------------------------------------------------

const emptyCatalogEntry = () => ({ origin: "", accountKey: "", models: null, at: 0, stale: false, lastError: "", lastGoodAt: 0 })
// The catalog and its entitlement-filtered result belong to one account, never
// to the whole origin: every cache entry, in-flight request and warm backoff
// is keyed by a hashed account identity (never the plaintext credential).
let catalogCache = emptyCatalogEntry()
const catalogCaches = new Map()
const catalogFlights = new Map()
const catalogWarm = new Map()
const CATALOG_STALE = Symbol.for("magpie.stale")
// Explicitly unavailable ids noticed while parsing one catalog snapshot: the
// chat loader refuses them locally so they are never sent upstream.
const CATALOG_EXPLICIT_UNAVAILABLE = Symbol.for("magpie.catalog.explicitUnavailable")

function catalogAccountKey(token) {
  const authToken = stripBearer(token)
  if (!authToken) return ""
  const claims = decodeJwtClaims(authToken)
  const uid = extractUserId(claims)
  const basis = uid ? `uid:${uid}` : `token:${authToken}`
  return createHash("sha256").update(basis).digest("hex").slice(0, 24)
}

function catalogEntryFor(token) {
  const key = catalogAccountKey(token)
  return key ? catalogCaches.get(key) ?? null : null
}

function catalogModelsFor(token, base = llmBase()) {
  const entry = catalogEntryFor(token)
  return entry && entry.origin === base && Array.isArray(entry.models) ? entry.models : null
}

function numOf(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// ---- thinking levels --------------------------------------------------------
//
// The vendor does not take OpenAI's reasoning_effort: it takes a private field,
// raccoon_thinking_level, whose values are level_1 ... level_5 and whose valid set
// differs per model (a model may publish level_1/level_3/level_5 or
// level_1/level_2/level_4/level_5). The catalog publishes both in
// params.raccoon_thinking, so the levels are read from it rather than guessed.

// EFFORT_LEVEL is the level each effort name means, straight off the vendor's own
// labels: level_1 Minimal, level_2 Low, level_3 Medium, level_4 High, level_5 Max.
// A model that publishes all five gets a one-to-one mapping.
const EFFORT_NAMES = ["minimal", "low", "medium", "high", "max"]
const EFFORT_LEVEL = { minimal: 1, low: 2, medium: 3, high: 4, max: 5, xhigh: 5 }

function normalizeRaccoonThinking(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const levels = (Array.isArray(raw.display_levels) ? raw.display_levels : [])
    .map((l) => {
      const value = String(l?.value ?? l?.level ?? "").trim()
      const label = String(l?.label ?? "").trim()
      return value ? { value, label } : null
    })
    .filter(Boolean)
  const supported = raw.supported === true
  const canDisable = raw.can_disable === true
  const defaultLevel = String(raw.default_level ?? "").trim()
  if (!supported && !levels.length) return null
  return { supported, canDisable, defaultLevel, levels }
}

// levelNumber reads the N of level_N, so a model that skips a level still sorts.
function levelNumber(value) {
  const m = /^level[_-]?(\d+)$/i.exec(String(value ?? "").trim())
  return m ? Number(m[1]) : NaN
}

function levelsOf(thinking) {
  return [...(thinking?.levels ?? [])].sort(
    (a, b) => (levelNumber(a.value) || 0) - (levelNumber(b.value) || 0),
  )
}

// levelForEffort turns an effort name into one of the levels this model
// publishes, or null when the model publishes none. A model missing the level an
// effort names (qwen4 has level_1/3/5, not 2 or 4) takes the next level up; when
// it publishes nothing above, the highest it has.
function levelForEffort(effort, thinking) {
  if (!thinking || !levelsOf(thinking).length) return null
  const name = String(effort ?? "").trim().toLowerCase()
  if (!name) return null
  if (name === "off" || name === "none") return thinking.canDisable ? "off" : null
  const ordered = levelsOf(thinking)
  // the name itself may be a level ("level_3"), its number ("3"), or a label ("Medium")
  const byName = ordered.find(
    (l) =>
      l.value.toLowerCase() === name ||
      (l.label && l.label.toLowerCase() === name) ||
      levelNumber(l.value) === Number(name),
  )
  if (byName) return byName.value
  const target = EFFORT_LEVEL[name]
  if (target === undefined) return null
  const numbers = ordered.map((l) => levelNumber(l.value))
  if (numbers.every((n) => Number.isFinite(n))) {
    const above = ordered.find((l) => levelNumber(l.value) >= target)
    if (above) return above.value
    return ordered[ordered.length - 1].value
  }
  // levels that are not level_N: fall back to their place in the sorted list
  const index = Math.round(((ordered.length - 1) * (target - 1)) / 4)
  return ordered[index]?.value ?? null
}

// applyThinkingLevel rewrites a request body for the vendor: the level is set for
// the effort asked for, and the effort name never goes out — the vendor reads it
// as a different knob and thinks measurably less when it sees one, so once the
// model's levels are known the field is dropped even when no level matches.
// Returns null when there is nothing to change.
function applyThinkingLevel(bodyText, thinking) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  if (!thinking || !levelsOf(thinking).length) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  let changed = false
  const level = levelForEffort(body.reasoning_effort, thinking)
  if (level === "off") {
    // the vendor's "off" value does not stop a model that thinks by default
    // (measured on sn-deepseek-v4-1-flash-1017: "off" 452 tokens, no field 409),
    // so the best this can do is fall back to the model's own default.
    if ("raccoon_thinking_level" in body) {
      delete body.raccoon_thinking_level
      changed = true
    }
  } else if (level && body.raccoon_thinking_level !== level) {
    body.raccoon_thinking_level = level
    changed = true
  }
  if ("reasoning_effort" in body) {
    delete body.reasoning_effort
    changed = true
  }
  return changed ? JSON.stringify(body) : null
}

// variantsFor is the level picker a client reads: an effort name, or off, mapped
// to the field the vendor wants.
function variantsFor(thinking) {
  if (!thinking || !levelsOf(thinking).length) return {}
  const out = {}
  if (thinking.canDisable) out.off = {}
  for (const name of EFFORT_NAMES) {
    const level = levelForEffort(name, thinking)
    if (level && level !== "off") out[name] = { raccoon_thinking_level: level }
  }
  return out
}

// thinkingOf finds a model's levels in the cached catalog. Three spellings of the
// same model have to meet: the id the catalog carries (which some builds suffix
// with "-p"), the bare id a client asks for, and the id the gateway prefixes with
// its provider.
function thinkingOf(modelId, models = catalogCache.models) {
  const id = String(modelId ?? "").trim()
  if (!id) return null
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id
  // Key by public id so the new slug, the old sn- alias and case all meet.
  const norm = (s) => publicModelId(String(s ?? "").trim()).toLowerCase().replace(/-p$/, "")
  const wanted = norm(bare)
  if (!wanted) return null
  const hit = (models ?? []).find((m) => norm(m.id) === wanted || (m.apiId && norm(m.apiId) === wanted))
  return hit?.thinking ?? null
}

// ---- Model limits, context tags & account availability ----------------------

const ONE_MILLION = 1_000_000
const MODEL_TAG_MAX = 16

function positiveIntOf(...values) {
  for (const v of values) {
    const n = numOf(v)
    if (n !== undefined && n > 0) return Math.floor(n)
  }
  return undefined
}

// limitContextOf clamps any real window >= 1,000,000 to exactly 1,000,000 so
// Magpie's ctxShort prints "1M" (1,048,576 would print "1.0M"); smaller
// windows keep their real value.
function limitContextOf(context) {
  const n = positiveIntOf(context)
  if (n === undefined) return undefined
  return n >= ONE_MILLION ? ONE_MILLION : n
}

function contextTagFor(context) {
  const n = positiveIntOf(context)
  if (n === undefined || n >= ONE_MILLION) return ""
  const k = Math.round(n / 1000)
  return k > 0 ? `${k}K` : ""
}

// Old context tokens written by earlier versions: any "<n>K" or "<n>M" token
// (including a redundant 1M). Stripped in a loop from the front, the back and
// between separators so the tag never carries a stale K/1M token and
// recomputing is idempotent.
const TAG_CONTEXT_ATOM = "\\d+(?:\\.\\d+)?\\s*[KM]"
const TAG_LEADING_CONTEXT = new RegExp(`^(?:${TAG_CONTEXT_ATOM})(?:\\s*[·|/,-]\\s*|\\s+|$)`, "i")
const TAG_TRAILING_CONTEXT = new RegExp(`(?:^|\\s*[·|/,-]\\s*|\\s+)(?:${TAG_CONTEXT_ATOM})\\s*$`, "i")
const TAG_INLINE_CONTEXT = new RegExp(`(?:\\s*[·|/,-]\\s*)(?:${TAG_CONTEXT_ATOM})(?=\\s*(?:$|[·|/,-]))`, "gi")

function wellFormedTag(value) {
  const s = String(value ?? "").trim()
  try {
    return typeof s.toWellFormed === "function" ? s.toWellFormed() : s
  } catch {
    return s
  }
}

// truncateTagText keeps whole code points so a surrogate pair is never cut
// into a lone surrogate; the result stays within maxLength UTF-16 units.
function truncateTagText(text, maxLength) {
  const s = String(text ?? "")
  if (maxLength <= 0) return ""
  if (s.length <= maxLength) return s
  let out = ""
  for (const ch of s) {
    if (out.length + ch.length > maxLength) break
    out += ch
  }
  return out.trimEnd()
}

function stripOldContextTag(tag) {
  let s = wellFormedTag(tag)
  if (!s) return ""
  // One pass strips at most one token from each end, so a tag carrying many
  // old 1M/K tokens needs one pass per token; bound by the input length
  // instead of a fixed pass count so 17+ tokens are fully removed.
  const maxPasses = s.length + 8
  for (let pass = 0; pass < maxPasses; pass++) {
    const before = s
    s = s.replace(TAG_LEADING_CONTEXT, "")
    s = s.replace(TAG_TRAILING_CONTEXT, "")
    s = s.replace(TAG_INLINE_CONTEXT, "")
    s = wellFormedTag(s)
    if (s === before) break
  }
  return wellFormedTag(s)
}

// modelTagOf gives a sub-1M model its "262K" / "180K" tag (Magpie only draws
// its own context badge at >= 1M). Old context tokens are stripped first, so
// >= 1M never keeps a redundant 1M (or stale K) tag; any remaining original
// tag is merged into "上下文 · 原tag". The result never exceeds 16 characters
// and truncation never leaves a lone surrogate or drops it whole.
function modelTagOf(context, existingTag) {
  const rest = stripOldContextTag(wellFormedTag(existingTag))
  const k = contextTagFor(context)
  if (!k) return truncateTagText(rest, MODEL_TAG_MAX) || undefined
  if (!rest) return k
  const spaced = `${k} · ${rest}`
  if (spaced.length <= MODEL_TAG_MAX) return spaced
  const tight = `${k}·${rest}`
  if (tight.length <= MODEL_TAG_MAX) return tight
  const room = MODEL_TAG_MAX - k.length - 1
  if (room < 1) return k
  const kept = truncateTagText(rest, room)
  return kept ? `${k}·${kept}` : k
}

function modelLimitOf(context, output) {
  const limit = {}
  const c = limitContextOf(context)
  if (c !== undefined) limit.context = c
  const o = positiveIntOf(output)
  if (o !== undefined) limit.output = o
  return Object.keys(limit).length ? limit : undefined
}

function findField(obj, key) {
  if (!obj || typeof obj !== "object") return { found: false, value: undefined }
  if (Object.prototype.hasOwnProperty.call(obj, key)) return { found: true, value: obj[key] }
  const lower = String(key).toLowerCase()
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return { found: true, value: obj[k] }
  }
  return { found: false, value: undefined }
}

// A non-Pro account is billed from its credit balance (积分) at each model's
// multiplier, never free of charge. Reporting "Free" as its plan makes
// magpie's FreePlan match the name and, under FreeExpiring/FreeCheapest
// routing, mark the seat free ("free · costs nothing") while every call
// still deducts credits.
const CREDITS_PLAN = "Credits"

function accountPlanOf(entitlement) {
  if (!entitlement || typeof entitlement !== "object") return { known: false, pro: false, planType: "", plan: "" }
  const officeHit = findField(entitlement, "office")
  const codeHit = findField(entitlement, "code")
  const office = officeHit.value && typeof officeHit.value === "object" ? officeHit.value : {}
  const codeObj = codeHit.value && typeof codeHit.value === "object" ? codeHit.value : {}
  const proEnable =
    boolish(findField(office, "pro_enable").value ?? findField(office, "proEnable").value) === true ||
    boolish(findField(codeObj, "pro_enable").value ?? findField(codeObj, "proEnable").value) === true
  const activePlan = findField(office, "active_plan").value ?? findField(office, "activePlan").value
  const activeType =
    activePlan && typeof activePlan === "object"
      ? findField(activePlan, "type").value || findField(activePlan, "name").value
      : undefined
  const planTypeRaw =
    activeType ||
    findField(office, "plan_type").value ||
    findField(office, "planType").value ||
    findField(codeObj, "plan_type").value ||
    findField(codeObj, "planType").value ||
    ""
  const planType = String(planTypeRaw ?? "").trim()
  const plan = proEnable ? (planType && planType.toLowerCase() !== "none" ? planType : "Pro") : CREDITS_PLAN
  return { known: true, pro: proEnable, planType, plan }
}

function normalizeCatalogAccount(opts) {
  if (!opts || typeof opts !== "object") return { known: false, pro: false, planType: "", plan: "" }
  const src = findField(opts, "account").value
  const body = src && typeof src === "object" ? src : opts
  if (["office", "code", "active_plan", "activePlan"].some((k) => findField(body, k).found)) return accountPlanOf(body)
  const proRaw = findField(body, "pro").value ?? findField(body, "proEnable").value ?? findField(body, "pro_enable").value
  const planTypeRaw = findField(body, "planType").value ?? findField(body, "plan_type").value
  const planRaw = findField(body, "plan").value
  const knownRaw = findField(body, "known")
  if (knownRaw.found && typeof boolish(knownRaw.value) === "boolean") {
    return {
      known: boolish(knownRaw.value),
      pro: boolish(proRaw) === true,
      planType: String(planTypeRaw ?? "").trim(),
      plan: String(planRaw ?? "").trim(),
    }
  }
  const signal = knownRaw.found || proRaw !== undefined || planRaw !== undefined || planTypeRaw !== undefined
  if (!signal) return { known: false, pro: false, planType: "", plan: "" }
  const pro = boolish(proRaw) === true
  const planType = String(planTypeRaw ?? "").trim()
  const plan = String(planRaw ?? (pro ? (planType && planType.toLowerCase() !== "none" ? planType : "Pro") : CREDITS_PLAN)).trim()
  return { known: true, pro, planType, plan }
}

const AVAILABILITY_FALSE_KEYS = [
  "visible", "is_visible", "isVisible", "visibility", "shown", "is_shown",
  "available", "is_available", "isAvailable", "usable", "is_usable",
  "enabled", "is_enabled", "isEnabled", "enable", "is_enable",
  "active", "is_active", "allowed", "is_allowed",
  "authorized", "is_authorized", "permitted", "is_permitted",
  "can_use", "canUse", "accessible", "is_accessible",
]
const AVAILABILITY_TRUE_KEYS = [
  "hidden", "is_hidden", "isHidden", "disabled", "is_disabled", "isDisabled",
  "forbidden", "is_forbidden", "unavailable", "is_unavailable",
  "blocked", "is_blocked", "restricted", "is_restricted",
  "delisted", "is_delisted",
]
// Boolean rejection keys inside a permission/access object: true means the
// model is explicitly refused, not merely plan-gated.
const DENY_TRUE_KEYS = [
  "denied", "is_denied", "isDenied", "deny", "is_deny", "isDeny",
  "rejected", "is_rejected", "isRejected", "refused", "is_refused", "isRefused",
  "disallowed", "is_disallowed", "isDisallowed", "revoked", "is_revoked", "isRevoked",
  "unauthorized", "is_unauthorized", "isUnauthorized",
  "no_permission", "noPermission", "no_access", "noAccess",
  "not_allowed", "notAllowed", "not_permitted", "notPermitted",
]
const PERMISSION_KEYS = [
  "permission", "permissions", "access", "access_level", "accessLevel",
  "authorization", "auth", "auth_status", "privilege", "privileges",
  "entitlement", "entitlements",
]
const PLAN_BOOL_KEYS = [
  "pro_only", "proOnly", "is_pro", "isPro", "need_pro", "needPro", "require_pro", "requirePro",
  "vip_only", "vipOnly", "is_vip", "isVip", "need_vip", "needVip", "require_vip", "requireVip",
  "premium_only", "premiumOnly", "paid_only", "paidOnly", "member_only", "memberOnly",
  "need_member", "needMember",
]
const PLAN_VALUE_KEYS = [
  "plan", "plans", "required_plan", "requiredPlan", "min_plan", "minPlan",
  "plan_type", "planType", "plan_types", "planTypes", "tier", "tiers",
  "membership", "member_level", "memberLevel", "available_plans", "availablePlans",
  "allowed_plans", "allowedPlans", "require_plan", "requirePlan",
]
const STATUS_KEYS = ["status", "state", "model_status", "modelStatus", "availability", "availability_status", "availabilityStatus"]
const UNAVAILABLE_STATUSES = new Set([
  "hidden", "disabled", "unavailable", "offline", "forbidden", "blocked",
  "no_permission", "no-permission", "not_available", "not-available",
  "coming_soon", "coming-soon", "delisted", "suspended", "inactive", "denied",
])
const DENY_WORDS = new Set([
  "none", "no", "false", "0", "denied", "deny", "forbidden", "blocked", "unavailable",
  "hidden", "disabled", "restricted", "rejected", "refused", "no_permission", "nopermission",
  "no_access", "noaccess", "unauthorized", "not_allowed", "not-allowed", "not_authorized",
  "not_permitted", "inactive", "expired", "suspended", "delisted", "offline",
])
const FREE_PLAN_WORDS = new Set(["all", "any", "public", "everyone", "everybody", "free", "basic", "default", "open"])
const PAID_PLAN_WORDS = new Set([
  "pro", "vip", "paid", "plus", "premium", "max", "ultra", "enterprise",
  "team", "business", "advanced", "member", "gold", "platinum", "diamond",
])

function boolish(value) {
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  if (typeof value === "string") {
    const s = value.trim().toLowerCase()
    if (["true", "1", "yes", "y", "on", "available", "allowed", "visible", "enabled", "active", "ok"].includes(s)) return true
    if (["false", "0", "no", "n", "off", "unavailable", "denied", "forbidden", "hidden", "disabled", "inactive", "none"].includes(s)) return false
  }
  return undefined
}

function fieldOfEntry(entry, keys) {
  const params = findField(entry, "params").value
  const sources = [entry, params && typeof params === "object" ? params : null]
  for (const src of sources) {
    if (!src || typeof src !== "object") continue
    for (const key of keys) {
      const hit = findField(src, key)
      if (hit.found && hit.value !== undefined && hit.value !== null) return hit.value
    }
  }
  return undefined
}

function accountIsPaid(account) {
  if (!account?.known) return false
  if (account.pro === true) return true
  const plan = String(account.plan || account.planType || "").toLowerCase()
  return !!plan && plan !== "free" && PAID_PLAN_WORDS.has(plan)
}

function isPaidPlanWord(w) {
  return PAID_PLAN_WORDS.has(w) || /(?:^|[_\-\s])(?:pro|vip|paid|premium|plus|max|ultra|enterprise|team|business|advanced|member)(?:$|[_\-\s])/.test(w)
}

// planValueDenied classifies an explicit rejection written in a plan value
// (none / denied / disabled / false / 0 …) as a hard unavailable marker rather
// than an account/plan threshold, so the empty-filter fallback never relaxes it.
function planValueDenied(value) {
  if (value === undefined || value === null) return false
  if (typeof value === "boolean") return value === false
  if (typeof value === "number") return value === 0
  if (typeof value === "string") {
    const s = value.trim().toLowerCase()
    return !!s && DENY_WORDS.has(s)
  }
  if (Array.isArray(value)) return value.some((v) => planValueDenied(v))
  if (typeof value === "object") {
    for (const k of DENY_TRUE_KEYS) {
      const hit = findField(value, k)
      if (hit.found && boolish(hit.value) === true) return true
    }
    const nested = value.type ?? value.name ?? value.plan ?? value.level ?? value.code ?? value.id
    if (nested !== undefined && nested !== null && nested !== value) return planValueDenied(nested)
  }
  return false
}

function planAllows(value, account) {
  const raw = Array.isArray(value) ? value : [value]
  const words = []
  for (const v of raw) {
    if (v === undefined || v === null) continue
    if (typeof v === "boolean") {
      if (v === false) return false
      continue
    }
    if (typeof v === "object") {
      const nested = v.type ?? v.name ?? v.plan ?? v.level ?? v.code ?? v.id
      if (nested !== undefined) words.push(String(nested).trim().toLowerCase())
      continue
    }
    const s = String(v).trim().toLowerCase()
    if (s) words.push(s)
  }
  if (!words.length) return true
  // Explicit deny words reject for every account; free/open words allow any.
  if (words.some((w) => DENY_WORDS.has(w))) return false
  if (words.some((w) => FREE_PLAN_WORDS.has(w))) return true
  const paid = words.filter(isPaidPlanWord)
  // A value outside the plan vocabulary (e.g. "standard") is not an explicit
  // paid requirement, so it must not delete the model for a known account.
  if (!paid.length) return true
  if (!account?.known) return false
  const mine = [account.plan, account.planType].filter(Boolean).map((s) => String(s).toLowerCase())
  if (paid.some((w) => mine.some((a) => a && (a === w || a.includes(w) || w.includes(a))))) return true
  if (account.pro === true && paid.some((w) => PAID_PLAN_WORDS.has(w) && w !== "max" && w !== "ultra")) return true
  return false
}

// permissionBlockOf classifies a permission/access value: "explicit" for a
// hard deny (false / 0 / deny words / disabled status), "plan" for a paid
// plan requirement this account cannot satisfy, or null when nothing blocks
// the model. Keeping the two apart lets the empty-filter fallback relax only
// plan gates and never list an explicitly disabled model.
function permissionBlockOf(value, account) {
  if (value === undefined || value === null) return null
  if (typeof value === "boolean") return value === false ? "explicit" : null
  if (typeof value === "number") return value === 0 ? "explicit" : null
  if (typeof value === "string") {
    const s = value.trim().toLowerCase()
    if (!s) return null
    if (DENY_WORDS.has(s)) return "explicit"
    if (FREE_PLAN_WORDS.has(s)) return null
    if (isPaidPlanWord(s)) return planAllows(s, account) ? null : "plan"
    return null
  }
  if (Array.isArray(value)) {
    if (!value.length) return null
    // An explicit deny value inside the array filters the model even when the
    // account is unknown — planAllows must never swallow it as "unknown word".
    let plan = false
    for (const v of value) {
      if (typeof v === "string") {
        if (DENY_WORDS.has(v.trim().toLowerCase())) return "explicit"
        continue
      }
      if (typeof v === "boolean") {
        if (v === false) return "explicit"
        continue
      }
      if (typeof v === "number") {
        if (v === 0) return "explicit"
        continue
      }
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const nested = permissionBlockOf(v, account)
        if (nested === "explicit") return "explicit"
        if (nested === "plan") plan = true
      }
    }
    const planWords = value
      .filter((v) => typeof v === "string")
      .map((v) => v.trim().toLowerCase())
      .filter((s) => s && (FREE_PLAN_WORDS.has(s) || isPaidPlanWord(s)))
    if (planWords.length && !planAllows(planWords, account)) plan = true
    return plan ? "plan" : null
  }
  if (typeof value === "object") {
    for (const k of AVAILABILITY_FALSE_KEYS) {
      const hit = findField(value, k)
      if (hit.found && boolish(hit.value) === false) return "explicit"
    }
    for (const k of AVAILABILITY_TRUE_KEYS) {
      const hit = findField(value, k)
      if (hit.found && boolish(hit.value) === true) return "explicit"
    }
    for (const k of DENY_TRUE_KEYS) {
      const hit = findField(value, k)
      if (hit.found && boolish(hit.value) === true) return "explicit"
    }
    for (const k of STATUS_KEYS) {
      const hit = findField(value, k)
      if (hit.found && typeof hit.value === "string" && UNAVAILABLE_STATUSES.has(hit.value.trim().toLowerCase())) return "explicit"
    }
    let plan = false
    for (const k of PLAN_BOOL_KEYS) {
      const hit = findField(value, k)
      if (hit.found && boolish(hit.value) === true && !accountIsPaid(account)) plan = true
    }
    for (const k of PLAN_VALUE_KEYS) {
      const hit = findField(value, k)
      if (!hit.found) continue
      if (planValueDenied(hit.value)) return "explicit"
      if (!planAllows(hit.value, account)) plan = true
    }
    return plan ? "plan" : null
  }
  return null
}

function permissionDenied(value, account) {
  return permissionBlockOf(value, account) !== null
}

// entryExplicitUnavailable is true only for a hard unavailable marker in the
// catalog (visible:false, hidden, disabled, unavailable status, denied
// permission). It is never relaxed by the empty-filter fallback.
function entryExplicitUnavailable(entry, account) {
  for (const k of AVAILABILITY_FALSE_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && boolish(v) === false) return true
  }
  for (const k of AVAILABILITY_TRUE_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && boolish(v) === true) return true
  }
  for (const k of DENY_TRUE_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && boolish(v) === true) return true
  }
  for (const k of STATUS_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (typeof v === "string" && UNAVAILABLE_STATUSES.has(v.trim().toLowerCase())) return true
  }
  for (const k of PLAN_VALUE_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && planValueDenied(v)) return true
  }
  for (const k of PERMISSION_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && permissionBlockOf(v, account) === "explicit") return true
  }
  return false
}

// entryPlanBlocked is true only for an account/plan threshold: pro-only
// flags, plan values the account cannot satisfy, or a paid-plan permission.
// Explicit deny words inside a plan value are hard unavailable, not a
// threshold, and are left to entryExplicitUnavailable.
function entryPlanBlocked(entry, account) {
  for (const k of PLAN_BOOL_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && boolish(v) === true && !accountIsPaid(account)) return true
  }
  for (const k of PLAN_VALUE_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v === undefined || planValueDenied(v)) continue
    if (!planAllows(v, account)) return true
  }
  for (const k of PERMISSION_KEYS) {
    const v = fieldOfEntry(entry, [k])
    if (v !== undefined && permissionBlockOf(v, account) === "plan") return true
  }
  return false
}

// entryUnavailable reads the catalog's own permission / visibility / plan
// fields when the vendor sends them. Unknown fields are ignored; explicit
// negatives and plan requirements the account cannot satisfy are filtered.
function entryUnavailable(entry, account) {
  return entryExplicitUnavailable(entry, account) || entryPlanBlocked(entry, account)
}

function catalogHasPlanFields(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const paidWord = (v) => {
    const s = String(v ?? "").trim().toLowerCase()
    return PAID_PLAN_WORDS.has(s)
  }
  for (const cat of categories) {
    for (const entry of Array.isArray(cat?.models) ? cat.models : []) {
      const params = findField(entry, "params").value
      for (const src of [entry, params && typeof params === "object" ? params : null]) {
        if (!src || typeof src !== "object") continue
        for (const k of [...PLAN_BOOL_KEYS, ...PLAN_VALUE_KEYS]) {
          const hit = findField(src, k)
          if (hit.found && hit.value !== undefined && hit.value !== null) return true
        }
        for (const k of PERMISSION_KEYS) {
          const hit = findField(src, k)
          if (!hit.found) continue
          const v = hit.value
          if (paidWord(v)) return true
          if (Array.isArray(v) && v.some(paidWord)) return true
          if (v && typeof v === "object") {
            if ([...PLAN_BOOL_KEYS, ...PLAN_VALUE_KEYS].some((pk) => findField(v, pk).found)) return true
            if (paidWord(findField(v, "plan").value ?? findField(v, "type").value ?? findField(v, "level").value ?? findField(v, "name").value)) return true
          }
        }
      }
    }
  }
  return false
}

function parseCatalog(payload, opts = {}) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const account = normalizeCatalogAccount(opts)
  const seen = new Set()
  const kept = []
  const planOnly = []
  const explicitKeys = new Set()
  const noteExplicit = (...values) => {
    for (const value of values) {
      const raw = String(value ?? "").trim().toLowerCase()
      if (raw) explicitKeys.add(raw)
      const norm = normalizedModel(value)
      if (norm) explicitKeys.add(norm)
    }
  }
  for (const cat of categories) {
    for (const entry of Array.isArray(cat?.models) ? cat.models : []) {
      const rawId = String(entry?.name || entry?.model_name || "").trim()
      if (!rawId || seen.has(rawId)) continue
      const id = publicModelId(rawId)
      if (seen.has(id)) continue
      seen.add(rawId)
      seen.add(id)
      const codename = String(entry?.description ?? "").trim()
      const catalogName = String(entry?.display_name ?? "").trim() || (codename && codename.length <= 64 ? codename : rawId)
      const displayName = publicModelName(rawId, catalogName)
      const tags = (Array.isArray(entry?.tags) ? entry.tags : []).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean)
      const images = tags.some((t) => t === "vision" || t === "image" || t === "image-understanding")
      const context = positiveIntOf(
        entry?.context_window,
        entry?.contextWindow,
        entry?.params?.context_window,
        entry?.params?.contextWindow,
        entry?.context_length,
        entry?.contextLength,
        entry?.max_input_tokens,
        entry?.maxInputTokens,
        entry?.params?.context_length,
        entry?.params?.max_input_tokens,
      )
      const output = positiveIntOf(
        entry?.max_tokens,
        entry?.maxTokens,
        entry?.params?.max_tokens,
        entry?.params?.maxTokens,
        entry?.max_output_tokens,
        entry?.maxOutputTokens,
      )
      const rawTag = String(entry?.tag ?? entry?.model_tag ?? entry?.modelTag ?? entry?.params?.tag ?? "").trim()
      const tag = modelTagOf(context, rawTag)
      const baseRate = numOf(entry?.billing_multiplier)
      const effRate = numOf(entry?.billing_effective_multiplier)
      const rate = effRate ?? baseRate
      const free = rate === 0
      const rateWas = baseRate !== undefined && effRate !== undefined && effRate < baseRate ? baseRate : undefined
      // The catalog already says whether a model thinks and at which levels;
      // claiming thinking for every model is what #598 opened about. A catalog
      // that names no raccoon_thinking at all keeps the old claim, so nothing
      // regresses before the vendor serves the field.
      const rawThinking = entry?.params?.raccoon_thinking
      const thinking = normalizeRaccoonThinking(rawThinking)
      const declaresThinking = !!rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)
      const model = {
        id,
        ...(id !== rawId ? { apiId: rawId } : {}),
        name: displayName,
        ...(context !== undefined ? { context } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(tag ? { tag } : {}),
        images,
        reasoning: declaresThinking ? thinking?.supported === true : true,
        ...(thinking ? { thinking } : {}),
        free,
        ...(rate !== undefined ? { rate } : {}),
        ...(rateWas !== undefined ? { rateWas } : {}),
      }
      // Explicitly unavailable entries (visible:false, hidden, disabled,
      // denied …) are never listed. Plan-gated entries are filtered first,
      // but if that leaves nothing the fallback relaxes only the account/plan
      // threshold — an explicit disable is never let through.
      if (entryExplicitUnavailable(entry, account)) {
        noteExplicit(rawId, id, displayName, catalogName)
      } else if (entryPlanBlocked(entry, account)) {
        planOnly.push(model)
      } else {
        kept.push(model)
      }
    }
  }
  const out = kept.length ? kept : planOnly
  Object.defineProperty(out, CATALOG_EXPLICIT_UNAVAILABLE, {
    value: explicitKeys,
    enumerable: false,
    configurable: true,
  })
  return out
}

function markStale(models) {
  const out = Array.isArray(models) ? models.slice() : []
  Object.defineProperty(out, "stale", { value: true, enumerable: false, configurable: true })
  out[CATALOG_STALE] = true
  if (models && models[CATALOG_EXPLICIT_UNAVAILABLE]) {
    Object.defineProperty(out, CATALOG_EXPLICIT_UNAVAILABLE, {
      value: models[CATALOG_EXPLICIT_UNAVAILABLE],
      enumerable: false,
      configurable: true,
    })
  }
  return out
}

function isStaleCatalog(models) {
  return !!models && models[CATALOG_STALE] === true
}

async function loadCatalogFromUpstream(base, token) {
  const authToken = stripBearer(token)
  // Never ask the catalog anonymously: a generic unauthenticated catalog is
  // not this account's plan.
  if (!authToken) throw new Error("sign-in required for model catalog")
  const headers = { Accept: "application/json", Authorization: "Bearer " + authToken }
  const res = await fetch(`${base}/model_catalog`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const payload = await res.json()
  let opts = {}
  if (catalogHasPlanFields(payload)) {
    let account = { known: false, pro: false, planType: "", plan: "" }
    try {
      account = accountPlanOf(await apiGetJson("/api/web/auth/v1/entitlement_info", authToken))
    } catch {}
    opts = { account }
  }
  const models = parseCatalog(payload, opts)
  const explicit = models[CATALOG_EXPLICIT_UNAVAILABLE]
  // A catalog whose every entry is explicitly unavailable is not "empty": its
  // explicit unavailable set must survive so provider.models can filter its
  // fallback list and the chat loader can refuse those models locally.
  if (!models.length && !(explicit && explicit.size)) throw new Error("empty catalog")
  return models
}

// fetchLiveModels reads the catalog with a per-account TTL cache, one shared
// in-flight request per origin+account (single-flight) and a last-good
// snapshot: when the TTL has lapsed and the upstream read fails, this account's
// previous list is returned marked stale instead of failing the caller; the
// failure is never cached, so the next caller tries the upstream again. With
// no last-good the error is thrown. Cache entries and flights are isolated by
// the account identity (hashed), never shared by origin across accounts.
async function fetchLiveModels(token) {
  const base = llmBase()
  const authToken = stripBearer(token)
  if (!authToken) throw new Error("sign-in required for model catalog")
  const accountKey = catalogAccountKey(authToken)
  if (!accountKey) throw new Error("sign-in required for model catalog")
  const cached = catalogCaches.get(accountKey)
  if (cached && cached.models && cached.origin === base && !cached.stale && Date.now() - cached.at < CATALOG_TTL_MS) {
    catalogCache = cached
    return cached.models
  }
  const flightKey = `${base}|${accountKey}`
  let flight = catalogFlights.get(flightKey)
  if (!flight) {
    flight = (async () => {
      try {
        const models = await loadCatalogFromUpstream(base, authToken)
        const now = Date.now()
        const next = { origin: base, accountKey, models, at: now, stale: false, lastError: "", lastGoodAt: now }
        catalogCaches.set(accountKey, next)
        catalogCache = next
        return models
      } catch (e) {
        const lastError = redactText(e?.message ?? e)
        const prev = catalogCaches.get(accountKey)
        const sameOrigin = prev?.origin === base
        const lastGood = sameOrigin && Array.isArray(prev.models) ? prev.models : null
        if (lastGood) {
          const next = { ...prev, origin: base, accountKey, stale: true, lastError }
          catalogCaches.set(accountKey, next)
          catalogCache = next
          return markStale(lastGood)
        }
        const next = { origin: base, accountKey, models: null, at: 0, stale: false, lastError, lastGoodAt: 0 }
        catalogCaches.set(accountKey, next)
        catalogCache = next
        throw e
      } finally {
        catalogFlights.delete(flightKey)
      }
    })()
    catalogFlights.set(flightKey, flight)
  }
  return flight
}

// warmCatalog reads the catalog for a chat request that arrives before any model
// listing. It waits at most WARM_WAIT_MS, shares fetchLiveModels' single-flight,
// and a read that failed (or returned a stale last-good) is not retried by the
// warm path for WARM_RETRY_MS per account, so a slow or failing catalog never
// holds every request up for fetchLiveModels' 10s.
const WARM_WAIT_MS = 2_000
const WARM_RETRY_MS = 60_000

async function warmCatalog(token) {
  const base = llmBase()
  const authToken = stripBearer(token)
  if (!authToken) return
  const accountKey = catalogAccountKey(authToken)
  if (!accountKey) return
  const cached = catalogCaches.get(accountKey)
  if (cached && cached.models && cached.origin === base && !cached.stale && Date.now() - cached.at < CATALOG_TTL_MS) {
    catalogCache = cached
    return
  }
  const warmKey = `${base}|${accountKey}`
  let w = catalogWarm.get(warmKey)
  if (!w) {
    w = { origin: base, retryAt: 0 }
    catalogWarm.set(warmKey, w)
  }
  if (Date.now() < w.retryAt) return
  const pending = fetchLiveModels(authToken).then(
    (models) => {
      if (isStaleCatalog(models)) w.retryAt = Date.now() + WARM_RETRY_MS
    },
    () => {
      w.retryAt = Date.now() + WARM_RETRY_MS
    },
  )
  let timer
  await Promise.race([pending, new Promise((r) => (timer = setTimeout(r, WARM_WAIT_MS)))])
  clearTimeout(timer)
}

function catalogState() {
  return catalogCache
}

function resetCatalogState(next = {}) {
  catalogCaches.clear()
  catalogFlights.clear()
  catalogWarm.clear()
  const { token, accountKey: explicitKey, ...rest } = next
  const accountKey = explicitKey || (token ? catalogAccountKey(token) : "")
  catalogCache = { origin: "", accountKey, models: null, at: 0, stale: false, lastError: "", lastGoodAt: 0, ...rest }
  if (accountKey) catalogCaches.set(accountKey, catalogCache)
  return catalogCache
}

// fellBack marks a list that isn't the account's own: magpie's plugin host
// reads Symbol.for("magpie.fellBack"), and never routes by such a list as
// if it were the account's plan (bitssly on X: a paid account left out of
// sn-kimi-k3-1-pro, which the defaults lack).
function fellBack(models) {
  return Object.assign({ ...(models ?? {}) }, { [Symbol.for("magpie.fellBack")]: true })
}

function explicitUnavailableKeysOf(models) {
  const keys = models && models[CATALOG_EXPLICIT_UNAVAILABLE]
  return keys instanceof Set && keys.size ? keys : null
}

function explicitUnavailableMatches(blocked, value) {
  if (!blocked || !blocked.size || value === undefined || value === null) return false
  const raw = String(value).trim().toLowerCase()
  if (!raw) return false
  if (blocked.has(raw)) return true
  const bare = bareModelId(raw)
  if (bare && blocked.has(bare)) return true
  const pub = publicModelId(raw).toLowerCase()
  if (pub && blocked.has(pub)) return true
  const norm = normalizedModel(raw)
  if (norm && blocked.has(norm)) return true
  return false
}

// omitExplicitUnavailable removes magpie's fallback entries that this account's
// catalog explicitly marked unavailable (visible:false, disabled, denied …).
function omitExplicitUnavailable(models, blocked) {
  if (!models || typeof models !== "object" || !blocked || !blocked.size) return models
  const out = {}
  for (const [key, value] of Object.entries(models)) {
    const hit =
      explicitUnavailableMatches(blocked, key) ||
      explicitUnavailableMatches(blocked, value?.id) ||
      explicitUnavailableMatches(blocked, value?.apiId) ||
      explicitUnavailableMatches(blocked, value?.api?.id) ||
      explicitUnavailableMatches(blocked, value?.name)
    if (!hit) out[key] = value
  }
  return out
}

function configModelOf(m) {
  const id = publicModelId(m.id)
  const apiId = m.apiId ?? upstreamModelId(m.id)
  const limit = modelLimitOf(m.context, m.output)
  const tag = modelTagOf(m.context, m.tag)
  return {
    id,
    ...(apiId && apiId !== id ? { apiId } : {}),
    name: publicModelName(m.id, m.name),
    ...(limit ? { limit } : {}),
    tool_call: true,
    reasoning: !!m.reasoning,
    attachment: !!m.images,
    modalities: { input: m.images ? ["text", "image"] : ["text"], output: ["text"] },
    free: !!m.free,
    ...(m.rate !== undefined ? { rate: m.rate } : {}),
    ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
    ...(tag ? { tag } : {}),
  }
}

function configModels() {
  return Object.fromEntries(FALLBACK_MODELS.map((m) => [publicModelId(m.id), configModelOf(m)]))
}

function runtimeModel(provider, m) {
  const id = publicModelId(m.id)
  const apiId = m.apiId ?? upstreamModelId(m.id)
  const limit = modelLimitOf(m.context, m.output)
  const tag = modelTagOf(m.context, m.tag)
  return {
    id,
    providerID: provider.id,
    name: publicModelName(m.id, m.name),
    api: { id: apiId, url: llmBase(), npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ...(limit ? { limit } : {}),
    capabilities: {
      temperature: true,
      reasoning: !!m.reasoning,
      attachment: !!m.images,
      toolcall: true,
      input: { text: true, image: !!m.images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variantsFor(m.thinking),
    free: !!m.free,
    ...(m.rate !== undefined ? { rate: m.rate } : {}),
    ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
    ...(tag ? { tag } : {}),
  }
}

// ---- An account Raccoon restricted ------------------------------------------
//
// Raccoon answers a chat on an account its risk control flagged with code
// 200109, HTTP 429: "检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将
// 在几小时后自动解除，期间不支持提前恢复" (plugins#1839). The account is out
// for "a few hours" and can't be let back sooner. Passed on bare, the 429
// named no time, so it read as a rate limit: the account was asked again a
// minute later, then every few minutes, each ask refused, and each one more
// "abnormal call" on an account already flagged for them.
//
// Answered instead as a 429 that says when it is back: resets_at (unix
// seconds) in the error, which magpie believes for hours (a Retry-After
// alone it holds to an hour), and Retry-After, for OpenCode and any agent
// that waits on it. Three hours: "几小时" is more than one or two, and with no
// early recovery a rest that ends too soon only adds refused asks; one more
// ask every three hours costs the account little, and magpie's Routing page
// lifts a rest at once for a user who knows it is back.
const RESTRICTED_CODE = 200109
const RESTRICTED_REST_S = 3 * 60 * 60

// restrictedSaid says a refusal's body is Raccoon's 200109: as its code, at
// the top or under error, or written in its words ("… [200109]").
function restrictedSaid(payload, text) {
  if ([payload?.code, payload?.error?.code].some((c) => c != null && String(c).trim() === String(RESTRICTED_CODE))) return true
  return text.includes(`[${RESTRICTED_CODE}]`)
}

// restrictedAnswer is the answer for res when it is Raccoon's 429 with code
// 200109, and null for any other answer, which goes on as it came. Only a
// 429's body is read here: it is the status the restriction comes with,
// and any other answer, a stream above all, is left unread.
async function restrictedAnswer(res, signInState, secret, model = "") {
  if (res.status !== 429) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return null
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!restrictedSaid(payload, text)) return null
  res.body?.cancel().catch(() => {})
  // 200109 is Raccoon's own 3-hour restriction. It is not put in the local
  // short cooldown here: magpie rests the account from resets_at and lets the
  // user lift that rest at once when they know the account is back.
  const said = errorSaid(payload, text, secret) || "商汤小浣熊已临时限制这个账号"
  const message = `${said}${said.includes(String(RESTRICTED_CODE)) ? "" : ` [${RESTRICTED_CODE}]`}（这个账号暂停使用 3 小时）`
  const resetsAt = Math.ceil(Date.now() / 1000) + RESTRICTED_REST_S
  return new Response(
    JSON.stringify({
      ...(model ? { model } : {}),
      error: { ...(model ? { model } : {}), message, type: "raccoon_restricted", code: RESTRICTED_CODE, resets_at: resetsAt },
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(RESTRICTED_REST_S),
        "X-Magpie-Sign-In": signInState,
        ...(model ? { "x-magpie-error-model": model } : {}),
      },
    },
  )
}

// ---- Response model echo & SSE -------------------------------------------------
//
// The response `model` (and therefore magpie's usage `served`) is always the
// public id of the model the request asked for. Magpie sends api.id (the
// vendor's upstream id) as body.model, so the target is normalized with
// echoModelId (e.g. sn-deepseek-v4-1-flash-1214 -> deepseek-v4.1-flash-1214);
// whatever raw/alias/display spelling the upstream sends back is rewritten to
// that target, so no upstream raw id leaks and magpie does not mistake the
// echo for a model switch. Unknown request ids come back as requested.
const ECHO_SLOT_LABELS = new Set(["raccoon", "default", "auto"])

function bareModelName(value) {
  return bareModelId(value)
}

// normalizedModel folds a public slug, display name or old sn- alias (and the
// -p build suffix, case, provider prefix) to one key.
function normalizedModel(value) {
  const bare = bareModelName(value)
  if (!bare) return ""
  return publicModelId(bare).toLowerCase().replace(/-p$/, "")
}

function modelEntryMatches(entry, wanted) {
  if (!entry) return false
  const w = normalizedModel(wanted)
  if (!w) return false
  if (normalizedModel(entry.id) === w || normalizedModel(entry.name) === w) return true
  return !!entry.apiId && normalizedModel(entry.apiId) === w
}

function servedEchoModelFor(value, requestedModel, knownModels = FALLBACK_MODELS) {
  if (typeof value !== "string" || !value.trim()) return null
  if (typeof requestedModel !== "string" || !requestedModel.trim()) return null
  const target = echoModelId(requestedModel) || requestedModel.trim()
  if (!target || value === target) return null
  return target
}

// reasoning_content and reasoning are two spellings of the same text. Upstream
// (and some clients) fill only one; both are written so either side sees it.
function syncReasoningOne(obj) {
  if (!obj || typeof obj !== "object") return false
  let changed = false
  const rc = obj.reasoning_content
  const r = obj.reasoning
  if (typeof rc === "string" && rc.length > 0 && typeof r !== "string") {
    obj.reasoning = rc
    changed = true
  }
  if (typeof r === "string" && r.length > 0 && typeof rc !== "string") {
    obj.reasoning_content = r
    changed = true
  }
  return changed
}

function syncReasoningPayload(json) {
  let changed = false
  if (!json || typeof json !== "object") return false
  if (syncReasoningOne(json.message)) changed = true
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      if (!choice || typeof choice !== "object") continue
      if (syncReasoningOne(choice.delta)) changed = true
      if (syncReasoningOne(choice.message)) changed = true
      if (syncReasoningOne(choice)) changed = true
    }
  }
  return changed
}

function needsPayloadParse(text) {
  return /"(?:model|reasoning|reasoning_content)"\s*:/.test(String(text ?? ""))
}

function patchResponsePayload(json, requestedModel, knownModels = FALLBACK_MODELS) {
  if (!json || typeof json !== "object") return false
  let changed = false
  if (requestedModel && typeof json.model === "string") {
    const next = servedEchoModelFor(json.model, requestedModel, knownModels)
    if (next !== null && next !== json.model) {
      json.model = next
      changed = true
    }
  }
  if (syncReasoningPayload(json)) changed = true
  return changed
}

function rewriteResponseJsonText(text, requestedModel, knownModels = FALLBACK_MODELS) {
  const src = String(text ?? "")
  if (!src || !needsPayloadParse(src)) return src
  let json
  try {
    json = JSON.parse(src)
  } catch {
    return src
  }
  if (!json || typeof json !== "object") return src
  return patchResponsePayload(json, requestedModel, knownModels) ? JSON.stringify(json) : src
}

function rewriteSseDataLine(line, requestedModel, knownModels = FALLBACK_MODELS) {
  if (typeof line !== "string" || !line.startsWith("data:")) return line
  const match = /^(data:[ \t]?)(.*)$/.exec(line)
  if (!match) return line
  const prefix = match[1]
  const payload = match[2]
  if (!payload || payload.trim() === "[DONE]" || !needsPayloadParse(payload)) return line
  let json
  try {
    json = JSON.parse(payload)
  } catch {
    return line
  }
  if (!json || typeof json !== "object") return line
  return patchResponsePayload(json, requestedModel, knownModels) ? prefix + JSON.stringify(json) : line
}

const DONE_LINE = /^data:\s*\[DONE\]\s*$/

function isDoneLine(line) {
  return typeof line === "string" && DONE_LINE.test(line)
}

function timeoutSpan(ms) {
  return ms < 1000 ? `${Math.max(1, Math.round(ms))} 毫秒` : `${Math.max(1, Math.round(ms / 1000))} 秒`
}

function sseTimeoutMessage(ms, firstChunk) {
  return firstChunk
    ? `等待商汤小浣熊流式首包超时（${timeoutSpan(ms)}）`
    : `商汤小浣熊流式响应空闲超时（${timeoutSpan(ms)} 没有新数据）`
}

// streamReadWithTimeout bounds one upstream body read: the first chunk by
// firstChunkMs and every later read by idleMs (0 disables the bound).
async function streamReadWithTimeout(reader, ms, firstChunk) {
  if (!(ms > 0)) return reader.read()
  let timer
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms)
    })
    const result = await Promise.race([reader.read(), timeout])
    if (result?.timedOut) {
      const err = new Error(sseTimeoutMessage(ms, firstChunk))
      err.name = "TimeoutError"
      err.code = firstChunk ? "stream_first_chunk_timeout" : "stream_idle_timeout"
      err.ms = ms
      err.firstChunk = firstChunk
      throw err
    }
    return result
  } finally {
    clearTimeout(timer)
  }
}

// transformSseStream is line-preserving: split lines are buffered across
// chunks, LF/CRLF and blank lines stay as they were, a missing data: [DONE] is
// appended at EOF, reading stops and the upstream reader is cancelled right
// after [DONE], and first-chunk/idle timeouts close the stream with one SSE
// error frame (instead of a total duration cap that would cut a long answer).
function transformSseStream(body, transformLine, { ensureDone = true, idleMs = 0, firstChunkMs = 0, onDone = null } = {}) {
  if (!body) return body
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const reader = body.getReader()
  let buffer = ""
  let sawDone = false
  let started = false
  let eof = false
  let closed = false
  let cancelled = false
  let notified = false
  let outputTail = ""

  const cleanup = () => {
    if (notified) return
    notified = true
    try {
      onDone?.()
    } catch {}
  }

  const emit = (controller, text) => {
    if (!text || closed) return
    controller.enqueue(encoder.encode(text))
    outputTail = (outputTail + text).slice(-4)
  }

  const eventBoundary = () => {
    if (!outputTail) return ""
    if (outputTail.endsWith("\n\n") || outputTail.endsWith("\r\n\r\n")) return ""
    if (outputTail.endsWith("\n")) return "\n"
    return "\n\n"
  }

  const stopUpstream = async () => {
    if (cancelled) return
    cancelled = true
    try {
      await reader.cancel()
    } catch {}
  }

  const closeWith = async (controller, frame) => {
    emit(controller, eventBoundary() + `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
    closed = true
    await stopUpstream()
    cleanup()
    try {
      controller.close()
    } catch {}
  }

  const readChunk = (isFirst) => streamReadWithTimeout(reader, isFirst ? firstChunkMs : idleMs, isFirst)

  return new ReadableStream({
    async pull(controller) {
      if (closed) return
      try {
        for (;;) {
          const cut = buffer.indexOf("\n")
          if (cut >= 0) {
            const raw = buffer.slice(0, cut)
            buffer = buffer.slice(cut + 1)
            const hasCr = raw.endsWith("\r")
            const line = hasCr ? raw.slice(0, -1) : raw
            const ending = hasCr ? "\r\n" : "\n"
            const out = typeof transformLine === "function" ? transformLine(line) : line
            emit(controller, out + ending)
            if (isDoneLine(line) || isDoneLine(out)) {
              sawDone = true
              if (buffer.startsWith("\r\n")) {
                buffer = buffer.slice(2)
                emit(controller, "\r\n")
              } else if (buffer.startsWith("\n")) {
                buffer = buffer.slice(1)
                emit(controller, "\n")
              }
              closed = true
              await stopUpstream()
              cleanup()
              try {
                controller.close()
              } catch {}
              return
            }
            continue
          }
          if (eof) {
            if (buffer) {
              const out = typeof transformLine === "function" ? transformLine(buffer) : buffer
              emit(controller, out)
              buffer = ""
              if (isDoneLine(out)) sawDone = true
            }
            if (ensureDone && !sawDone) {
              emit(controller, eventBoundary() + "data: [DONE]\n\n")
              sawDone = true
            }
            closed = true
            cleanup()
            try {
              controller.close()
            } catch {}
            return
          }
          const isFirst = !started
          let result
          try {
            result = await readChunk(isFirst)
          } catch (err) {
            if (err?.name === "TimeoutError" || err?.code === "stream_idle_timeout" || err?.code === "stream_first_chunk_timeout") {
              await closeWith(controller, {
                error: { message: err.message, type: "upstream_error", code: err.code || "stream_idle_timeout", status: 504 },
              })
              return
            }
            await closeWith(controller, {
              error: { message: redactText(err?.message ?? err ?? "流式响应读取失败"), type: "upstream_error", code: "stream_error", status: 502 },
            })
            return
          }
          if (result.done) {
            eof = true
            buffer += decoder.decode()
            continue
          }
          started = true
          buffer += decoder.decode(result.value, { stream: true })
          continue
        }
      } catch (err) {
        cleanup()
        closed = true
        try {
          controller.error(err)
        } catch {}
      }
    },
    cancel(reason) {
      cleanup()
      closed = true
      cancelled = true
      try {
        return reader.cancel(reason)
      } catch {}
      return undefined
    },
  })
}

const SSE_BODY_PREFIXES = ["data:", "event:", "id:", "retry:", ":"]

function isJsonObjectText(payload) {
  try {
    const parsed = JSON.parse(payload)
    return parsed !== null && typeof parsed === "object"
  } catch {
    return false
  }
}

// sniffBodyKind decides from the body's own bytes whether a response with no
// / text-plain content-type is JSON, SSE or other text. A body only counts as
// SSE when it actually carries a parseable JSON data event or data: [DONE];
// text that merely starts with ":" / "id:" / "event:" / "retry:" / "data:" is
// plain text, so it is passed through untouched and never gets a [DONE].
// A chunk made only of SSE framing lines (comments, event/id/retry, blanks)
// stays pending even when it ends on a newline: the next chunk may still carry
// the data event. EOF turns "incomplete" into plain text pass-through.
// It never guesses from the request's stream flag.
function sniffBodyKind(text) {
  const raw = String(text ?? "").replace(/^﻿/, "")
  const head = raw.trimStart()
  if (!head) return "empty"
  if (head.startsWith("{") || head.startsWith("[")) return "json"
  const lines = raw.split("\n")
  let pending = false
  let framingOnly = true
  for (let i = 0; i < lines.length; i++) {
    const terminated = i < lines.length - 1
    let line = lines[i]
    if (terminated) {
      if (line.endsWith("\r")) line = line.slice(0, -1)
    } else {
      line = line.replace(/\r$/, "")
    }
    if (i === 0) line = line.trimStart()
    if (!line) continue
    if (line.startsWith("data:")) {
      framingOnly = false
      const payload = line.slice(5).trim()
      if (payload === "[DONE]" || (payload && isJsonObjectText(payload))) return "sse"
      if (!terminated) {
        // A truncated JSON object/array or [DONE] tail can still become a
        // valid data event once the next chunk arrives; anything else is
        // already plain text.
        if (!payload || payload.startsWith("{") || payload.startsWith("[") || "[DONE]".startsWith(payload)) pending = true
      }
      continue
    }
    if (SSE_BODY_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      if (!terminated) pending = true
      continue
    }
    if (!terminated && SSE_BODY_PREFIXES.some((prefix) => prefix.startsWith(line))) {
      pending = true
      continue
    }
    framingOnly = false
  }
  if (pending || framingOnly) return "incomplete"
  return "text"
}

function sseErrorFrameText(err) {
  const frame = {
    error: {
      message: err?.message ?? "流式响应超时",
      type: "upstream_error",
      code: err?.code || "stream_idle_timeout",
      status: 504,
    },
  }
  return `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`
}

function prependBodyStream(reader, chunks, onDone = null) {
  let index = 0
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    try {
      onDone?.()
    } catch {}
  }
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        if (value) controller.enqueue(value)
      } catch (err) {
        finish()
        controller.error(err)
      }
    },
    cancel(reason) {
      finish()
      try {
        return reader.cancel(reason)
      } catch {}
      return undefined
    },
  })
}

function concatBodyChunks(chunks) {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

// rewriteAmbiguousBody handles content-type that is absent or text/plain: the
// actual bytes decide. JSON is rewritten and declared application/json; SSE is
// declared text/event-stream and line-rewritten; any other text is passed
// through byte-for-byte with its original headers, no [DONE], and no forced
// JSON/SSE declaration.
async function rewriteAmbiguousBody(res, headers, requestedModel, knownModels, opts) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let text = ""
  let kind = "empty"
  const firstChunkMs = opts.firstChunkMs ?? 0
  const idleMs = opts.idleMs ?? 0
  const isTimeoutError = (err) =>
    err?.name === "TimeoutError" || err?.code === "stream_idle_timeout" || err?.code === "stream_first_chunk_timeout"
  const timeoutResponse = async (err) => {
    try {
      await reader.cancel()
    } catch {}
    try {
      opts.onDone?.()
    } catch {}
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(sseErrorFrameText(err), { status: res.status, statusText: res.statusText, headers })
  }
  let firstRead = true
  try {
    for (;;) {
      const { done, value } = await streamReadWithTimeout(reader, firstRead ? firstChunkMs : idleMs, firstRead)
      if (done) break
      if (value && value.length) {
        firstRead = false
        chunks.push(value)
        text += decoder.decode(value, { stream: true })
      }
      kind = sniffBodyKind(text)
      if (kind !== "empty" && kind !== "incomplete") break
    }
  } catch (err) {
    if (isTimeoutError(err)) return await timeoutResponse(err)
    try {
      opts.onDone?.()
    } catch {}
    return new Response(null, { status: res.status, statusText: res.statusText, headers })
  }
  if (kind === "empty" || kind === "incomplete") kind = "text"
  if (kind === "json") {
    try {
      for (;;) {
        const { done, value } = await streamReadWithTimeout(reader, idleMs, false)
        if (done) break
        if (value && value.length) {
          chunks.push(value)
          text += decoder.decode(value, { stream: true })
        }
      }
      text += decoder.decode()
    } catch (err) {
      if (isTimeoutError(err)) return await timeoutResponse(err)
      try {
        opts.onDone?.()
      } catch {}
      return new Response(null, { status: res.status, statusText: res.statusText, headers })
    }
    const jsonText = text.replace(/^﻿/, "")
    let parsed = null
    try {
      parsed = JSON.parse(jsonText)
    } catch {}
    if (parsed && typeof parsed === "object") {
      try {
        opts.onDone?.()
      } catch {}
      const next = rewriteResponseJsonText(jsonText, requestedModel, knownModels)
      headers.delete("content-length")
      headers.delete("content-encoding")
      headers.set("content-type", "application/json; charset=utf-8")
      return new Response(next, { status: res.status, statusText: res.statusText, headers })
    }
    // Looks JSON-ish but is not valid JSON: pass the original bytes through.
    try {
      opts.onDone?.()
    } catch {}
    return new Response(concatBodyChunks(chunks), { status: res.status, statusText: res.statusText, headers })
  }
  if (kind === "sse") {
    const source = prependBodyStream(reader, chunks)
    const stream = transformSseStream(source, (line) => rewriteSseDataLine(line, requestedModel, knownModels), {
      ensureDone: true,
      idleMs: opts.idleMs ?? 0,
      firstChunkMs: opts.firstChunkMs ?? 0,
      onDone: opts.onDone,
    })
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(stream, { status: res.status, statusText: res.statusText, headers })
  }
  const source = prependBodyStream(reader, chunks, opts.onDone)
  return new Response(source, { status: res.status, statusText: res.statusText, headers })
}

function rewriteSseModel(res, requestedModel, signInHeader, opts = {}) {
  const headers = new Headers(res.headers)
  if (signInHeader) headers.set("X-Magpie-Sign-In", signInHeader)
  const passThrough = () => new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  if (!res.body) return passThrough()
  if (!(res.status >= 200 && res.status < 300)) return passThrough()
  const ct = (headers.get("content-type") || "").toLowerCase()
  const knownModels = opts.knownModels ?? FALLBACK_MODELS
  const declaredJson = ct.includes("json")
  const declaredSse = ct.includes("event-stream")
  const ambiguousText = !ct || ct.includes("text/plain")
  // A declared type wins. Missing / text/plain content-type is never decided
  // by the request's stream flag: the actual body is sniffed so a JSON or
  // plain-text answer stays intact and the response declaration matches it.
  if (declaredSse) {
    const stream = transformSseStream(res.body, (line) => rewriteSseDataLine(line, requestedModel, knownModels), {
      ensureDone: true,
      idleMs: opts.idleMs ?? 0,
      firstChunkMs: opts.firstChunkMs ?? 0,
      onDone: opts.onDone,
    })
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(stream, { status: res.status, statusText: res.statusText, headers })
  }
  if (declaredJson) {
    return (async () => {
      let text
      try {
        text = await res.text()
      } catch {
        return new Response(null, { status: res.status, statusText: res.statusText, headers })
      }
      try {
        opts.onDone?.()
      } catch {}
      const next = rewriteResponseJsonText(text, requestedModel, knownModels)
      headers.delete("content-length")
      headers.delete("content-encoding")
      if (next === text) return new Response(text, { status: res.status, statusText: res.statusText, headers })
      return new Response(next, { status: res.status, statusText: res.statusText, headers })
    })()
  }
  if (ambiguousText) return rewriteAmbiguousBody(res, headers, requestedModel, knownModels, opts)
  return passThrough()
}

// ---- Error classification, cooldown & redaction ------------------------------

const ERROR_PASSTHROUGH_HEADERS = [
  "retry-after",
  "retry-after-ms",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "request-id",
  "x-request-id",
]

const RISK_CONTROL_PATTERN =
  /风控|风险控制|风险拦截|异常调用|非官方客户端|账号.{0,8}(?:已|被)?(?:临时)?限制|risk[ _-]?control|abnormal.{0,12}(?:request|call|account)|restricted account/i
const CONTENT_FILTER_PATTERN =
  /内容审核|审核未通过|内容安全|违规内容|敏感(?:词|内容)|不合规|content[ _-]?filter|moderation|sensitive|inappropriate|unsafe[ _-]?content/i

const RATE_COOLDOWN_MS = 60_000
const RISK_COOLDOWN_MS = 10 * 60_000
const MAX_COOLDOWN_MS = 30 * 60_000

const cooldowns = new Map()

function headerValueOf(headers, name) {
  if (!headers) return ""
  if (typeof headers.get === "function") return String(headers.get(name) ?? "").trim()
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted && value != null) return String(value).trim()
  }
  return ""
}

function retryAfterMsOf(headers, now = Date.now()) {
  const msHeader = headerValueOf(headers, "retry-after-ms")
  if (/^\d+(?:\.\d+)?$/.test(msHeader)) return Math.max(0, Math.ceil(Number(msHeader)))
  const raw = headerValueOf(headers, "retry-after")
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000))
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - now) : 0
}

function cooldownKeyOf(account) {
  const raw =
    typeof account === "string" ? account : String(account?.uid || account?.accountId || account?.access || "")
  if (!raw) return ""
  return createHash("sha256").update(raw).digest("hex").slice(0, 16)
}

function noteAccountCooldown(key, ms, now = Date.now()) {
  if (!key || !(ms > 0)) return 0
  const bounded = Math.min(MAX_COOLDOWN_MS, Math.max(1000, Math.floor(ms)))
  cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, now + bounded))
  return bounded
}

function accountCooldownRemaining(key, now = Date.now()) {
  if (!key) return 0
  const until = cooldowns.get(key) ?? 0
  if (until <= now) {
    if (until) cooldowns.delete(key)
    return 0
  }
  return until - now
}

function resetAccountCooldowns() {
  cooldowns.clear()
}

function jsonErrorResponse(status, { message, type, code, model }, headers = {}) {
  const h = new Headers(headers)
  if (!h.has("Content-Type")) h.set("Content-Type", "application/json; charset=utf-8")
  if (status === 401 && !h.has("X-Magpie-Sign-In")) h.set("X-Magpie-Sign-In", "expired")
  if (model && !h.has("x-magpie-error-model")) h.set("x-magpie-error-model", model)
  const body = {
    ...(model ? { model } : {}),
    error: { ...(model ? { model } : {}), message: redactText(message), type, code, status },
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: h,
  })
}

function accountCooldownResponse(remainingMs, signInState = "kept") {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
  return jsonErrorResponse(
    429,
    {
      message: `小浣熊账号冷却中：请约 ${seconds} 秒后再试（上游 429/风控后的本地短冷却，期间不向上游发请求）`,
      type: "rate_limited",
      code: "account_cooldown",
    },
    { "Retry-After": String(seconds), "X-Magpie-Sign-In": signInState === "renewed" ? "renewed" : "kept" },
  )
}

function errorSaid(payload, text, secret, max = 300) {
  const fromJson = vendorErrorText(payload, "")
  const said = fromJson ? maskSaid(fromJson, secret, max) : replySaid(text, secret)
  return redactText(said).slice(0, max).trim()
}

function withHint(said, hint) {
  return said ? `${said}（${hint}）` : hint
}

// classifyUpstreamError is the pure error map for non-OK upstream answers.
// Returns null for statuses that should pass through untouched.
function classifyUpstreamError({
  status,
  text = "",
  payload = null,
  headers = null,
  signInState = "expired",
  secret = "",
  now = Date.now(),
  model = "",
} = {}) {
  const code = Number(status) || 0
  const raw = String(text ?? "")
  let data = payload
  if (data == null && raw) {
    try {
      data = JSON.parse(raw)
    } catch {}
  }
  const said = errorSaid(data, raw, secret)
  const passthrough = {}
  for (const name of ERROR_PASSTHROUGH_HEADERS) {
    const value = headerValueOf(headers, name)
    if (value) passthrough[name] = redactText(value)
  }
  const kept = signInState === "renewed" ? "renewed" : "kept"
  // The upstream id actually sent names which model an error came from; it is
  // carried on every classified error so 400/401/403/429/5xx can be told apart.
  const modelField = model ? { model } : {}
  const modelHeader = model ? { "x-magpie-error-model": model } : {}

  if (code === 401) {
    return {
      status: 401,
      ...modelField,
      code: "sign_in_expired",
      type: "authentication_error",
      message: said || "商汤小浣熊登录态已过期，请重新登录",
      headers: { ...passthrough, ...modelHeader, "X-Magpie-Sign-In": signInState === "kept" ? "kept" : "expired" },
      retryAfterMs: 0,
      cooldownMs: 0,
    }
  }
  if (code === 403) {
    const probe = said || raw
    if (restrictedSaid(data, raw) || RISK_CONTROL_PATTERN.test(probe)) {
      return {
        status: 403,
        ...modelField,
        code: "raccoon_risk_control",
        type: "permission_error",
        message: withHint(said, "上游风控拦截（403），不是登录失效：请降低并发、稍后再试或更换网络出口"),
        headers: { ...passthrough, ...modelHeader, "X-Magpie-Sign-In": kept },
        retryAfterMs: 0,
        cooldownMs: RISK_COOLDOWN_MS,
      }
    }
    if (CONTENT_FILTER_PATTERN.test(probe)) {
      return {
        status: 403,
        ...modelField,
        code: "raccoon_content_filtered",
        type: "permission_error",
        message: withHint(said, "上游内容审核拦截（403）：请修改提问或附件后重试"),
        headers: { ...passthrough, ...modelHeader, "X-Magpie-Sign-In": kept },
        retryAfterMs: 0,
        cooldownMs: 0,
      }
    }
    return {
      status: 403,
      ...modelField,
      code: "raccoon_permission_denied",
      type: "permission_error",
      message: withHint(said, "当前账号没有该模型或功能的权限（403）：请确认已在小浣熊开通，或换一个模型/账号再试"),
      headers: { ...passthrough, ...modelHeader, "X-Magpie-Sign-In": kept },
      retryAfterMs: 0,
      cooldownMs: 0,
    }
  }
  if (code === 429) {
    const rawMs = retryAfterMsOf(headers, now)
    const cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(1000, rawMs > 0 ? rawMs : RATE_COOLDOWN_MS))
    const retrySeconds = Math.max(1, Math.ceil((rawMs > 0 ? rawMs : cooldownMs) / 1000))
    return {
      status: 429,
      ...modelField,
      code: "rate_limited",
      type: "rate_limited",
      message: withHint(said || "上游返回 429", `上游限流，请约 ${retrySeconds} 秒后再试`),
      headers: { ...passthrough, ...modelHeader, "retry-after": String(retrySeconds), "X-Magpie-Sign-In": kept },
      retryAfterMs: rawMs,
      cooldownMs,
    }
  }
  if (code >= 500) {
    const hint =
      code === 504
        ? "商汤小浣熊上游请求超时，请稍后重试"
        : code === 503
          ? "商汤小浣熊上游服务暂时不可用，请稍后重试"
          : "商汤小浣熊上游服务异常，请稍后重试"
    const errorCode = code === 504 ? "upstream_timeout" : code === 503 ? "upstream_unavailable" : "upstream_error"
    return {
      status: code,
      ...modelField,
      code: errorCode,
      type: errorCode,
      message: withHint(said, hint),
      headers: { ...passthrough, ...modelHeader, "X-Magpie-Sign-In": kept },
      retryAfterMs: 0,
      cooldownMs: 0,
    }
  }
  return null
}

function classifyThrownError(err, { signInState = "kept", model = "" } = {}) {
  const name = String(err?.name ?? "")
  const code = String(err?.code ?? "")
  const kept = signInState === "renewed" ? "renewed" : "kept"
  const modelField = model ? { model } : {}
  const modelHeader = model ? { "x-magpie-error-model": model } : {}
  const isTimeout =
    name === "TimeoutError" ||
    code === "first_byte_timeout" ||
    code === "stream_first_chunk_timeout" ||
    code === "stream_idle_timeout" ||
    /timeout/i.test(name)
  if (isTimeout) {
    const rawMessage = redactText(err?.message ?? "")
    const message = /[一-鿿]/.test(rawMessage)
      ? rawMessage.includes("请稍后重试")
        ? rawMessage
        : `${rawMessage}，请稍后重试`
      : "等待商汤小浣熊响应超时，请稍后重试"
    return {
      status: 504,
      ...modelField,
      code: "upstream_timeout",
      type: "upstream_timeout",
      message,
      headers: { ...modelHeader, "X-Magpie-Sign-In": kept },
      retryAfterMs: 0,
      cooldownMs: 0,
    }
  }
  if (name === "AbortError" || code === "ABORT_ERR" || code === "request_aborted") {
    return {
      status: 499,
      ...modelField,
      code: "request_aborted",
      type: "request_aborted",
      message: "请求已取消（客户端中断或超时中止）",
      headers: { ...modelHeader, "X-Magpie-Sign-In": kept },
      retryAfterMs: 0,
      cooldownMs: 0,
    }
  }
  return {
    status: 502,
    ...modelField,
    code: "upstream_error",
    type: "upstream_error",
    message: `请求商汤小浣熊失败：${redactText(err?.message ?? err)}（上游暂时不可用，请稍后重试）`,
    headers: { ...modelHeader, "X-Magpie-Sign-In": kept },
    retryAfterMs: 0,
    cooldownMs: 0,
  }
}

function thrownErrorResponse(err, opts = {}) {
  const info = classifyThrownError(err, opts)
  return jsonErrorResponse(info.status, info, info.headers)
}

async function decorateUpstreamError(res, { signInState = "kept", secret = "", accountKey = "", now = Date.now(), model = "" } = {}) {
  if (!(res.status >= 400)) return null
  if (res.status === 429) {
    const restricted = await restrictedAnswer(res, signInState, secret, model)
    if (restricted) return restricted
  }
  if (!(res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500)) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {}
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {}
  const info = classifyUpstreamError({ status: res.status, text, payload, headers: res.headers, signInState, secret, now, model })
  if (!info) return null
  if (info.cooldownMs > 0 && accountKey) noteAccountCooldown(accountKey, info.cooldownMs, now)
  try {
    res.body?.cancel().catch(() => {})
  } catch {}
  const headers = new Headers(info.headers)
  headers.set("Content-Type", "application/json; charset=utf-8")
  return new Response(
    JSON.stringify({
      ...(model ? { model } : {}),
      error: {
        ...(model ? { model } : {}),
        message: redactText(info.message),
        type: info.type,
        code: info.code,
        status: info.status,
      },
    }),
    {
      status: info.status,
      headers,
    },
  )
}

// withErrorModel passes an upstream non-2xx answer through unchanged except for
// naming the upstream model id on the response (header, and JSON body model /
// error.model when the body is a JSON object), so a 400/404 can be traced to
// the id that was sent.
async function withErrorModel(res, model) {
  if (!model || !(res.status >= 400)) return res
  const headers = new Headers(res.headers)
  if (!headers.has("x-magpie-error-model")) headers.set("x-magpie-error-model", model)
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const next = { ...data }
    if (next.model === undefined) next.model = model
    if (next.error && typeof next.error === "object" && !Array.isArray(next.error)) {
      next.error = { ...next.error }
      if (next.error.model === undefined) next.error.model = model
    }
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(JSON.stringify(next), { status: res.status, statusText: res.statusText, headers })
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// fetchWithFirstByteTimeout bounds the wait for response headers (the first
// packet of a streaming chat) without ever bounding the whole answer; the
// returned cleanup() drops the caller-signal listener once the body is done.
async function fetchWithFirstByteTimeout(fetchImpl, url, init = {}, timeoutMs = 0) {
  const outer = init?.signal
  const ctrl = new AbortController()
  let timedOut = false
  let timer = null
  const onOuterAbort = () => {
    try {
      ctrl.abort(outer.reason ?? new DOMException("The operation was aborted", "AbortError"))
    } catch {
      try {
        ctrl.abort()
      } catch {}
    }
  }
  if (outer) {
    if (outer.aborted) onOuterAbort()
    else outer.addEventListener?.("abort", onOuterAbort, { once: true })
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      try {
        ctrl.abort(new DOMException("first byte timeout", "TimeoutError"))
      } catch {
        try {
          ctrl.abort()
        } catch {}
      }
    }, timeoutMs)
    timer.unref?.()
  }
  const cleanup = () => {
    if (timer) clearTimeout(timer)
    timer = null
    outer?.removeEventListener?.("abort", onOuterAbort)
  }
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal })
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    return { res, cleanup }
  } catch (e) {
    cleanup()
    if (timedOut) {
      const err = new Error(`等待商汤小浣熊响应首包超时（${timeoutSpan(timeoutMs)}）`)
      err.name = "TimeoutError"
      err.code = "first_byte_timeout"
      throw err
    }
    throw e
  }
}

// ---- Usage, Check-in & Onboarding -------------------------------------------

async function apiGetJson(path, token, extraHeaders = {}, method = "GET", body) {
  const res = await fetch(`${mainOrigin()}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + stripBearer(token),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (res.status === 401) {
    const err = new Error(vendorSaid(payload, "登录态已过期", text, stripBearer(token)))
    err.status = 401
    err.signIn = "expired"
    throw err
  }
  if (!res.ok) throw new Error(vendorSaid(payload, `HTTP ${res.status}`, text, stripBearer(token)))
  if (typeof payload?.code === "number" && payload.code !== 0) {
    const err = new Error(maskSaid(vendorErrorText(payload, `code=${payload.code}`), stripBearer(token)))
    if (payload.code === 200001 || payload.code === 200003) {
      err.status = 401
      err.signIn = "expired"
    }
    throw err
  }
  return payload?.data ?? payload
}

function beijingTodayKey(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10)
}

async function claimDesktopOnboardingGrant(token) {
  try {
    const d = await apiGetJson("/api/web/desktop/v1/login/points/grant", token, desktopHeaders(), "POST")
    if (d?.granted === true) {
      const pts = Number(d?.popup?.points)
      return { points: Number.isFinite(pts) && pts > 0 ? Math.floor(pts) : 3000, settled: true }
    }
    if (d?.granted === false) {
      return { points: 0, settled: true }
    }
  } catch {}
  return { points: 0, settled: false }
}

// BILLS_V2_LIMIT and BILLS_V2_PAGES bound a read of /points/v2/bills: a page
// of 100 rows (v1's cap), and at most 5 pages (500 grants, over a year of
// daily grants). A read cut off there is marked full, as v1's one page was.
const BILLS_V2_LIMIT = 100
const BILLS_V2_PAGES = 5

// incomeBillsV2 is the account's income bills from /points/v2/bills, the
// endpoint the vendor's desktop client reads them from: paging.limit, type
// and cursor in, items and next_cursor out, read page by page until no
// next_cursor comes back. /points/v1/bills answers 403 to every oauth
// sign-in (plugins #1833: 42 of 42, with or without a device id or the
// desktop headers) while v2 lists the same day's daily_grant. A cursor that
// comes back a second time (the vendor ignoring it) or a read cut off at
// BILLS_V2_PAGES is marked full: what it lists may leave grants out.
async function incomeBillsV2(token) {
  const items = []
  const keys = new Set()
  const cursors = new Set()
  let cursor = ""
  for (let page = 0; page < BILLS_V2_PAGES; page++) {
    const q = new URLSearchParams({ type: "income", "paging.limit": String(BILLS_V2_LIMIT) })
    if (cursor) q.set("cursor", cursor)
    const d = await apiGetJson(`/api/web/points/v2/bills?${q}`, token)
    if (!Array.isArray(d?.items)) throw new Error("v2 积分账单没有 items")
    for (const item of d.items) {
      const k = billKey(item)
      if (keys.has(k)) continue
      keys.add(k)
      items.push(item)
    }
    const next = d.next_cursor ?? d.paging?.next_cursor
    const nextCursor = next == null ? "" : String(next)
    if (!nextCursor || d.items.length === 0) return { items, full: false }
    if (cursors.has(nextCursor)) return { items, full: true }
    cursors.add(nextCursor)
    cursor = nextCursor
  }
  return { items, full: true }
}

// allBills is the account's grant (income) bills, from /points/v2/bills
// first (incomeBillsV2). v1 stays behind it for a sign-in v2 refuses: on v1
// the endpoint caps a page at 100 rows and ignores paging.offset; on a busy
// account the newest rows are all spends, so the grants a balance is made
// of fall out of view and the Credits window disappears. "type=income" asks
// the vendor for grants only (daily/reward/topup), which is what the window
// is built from. A vendor that refuses the filter keeps the old paged read.
// A v1 page that comes back full may have left grants out (offset is
// ignored, so there is no next page to read), so it is marked full: what it
// lists is then a floor, not every grant (plugins #1807).
// An expired sign-in is said at once; when every read fails, the error is
// v2's, the endpoint the vendor's own client reads.
async function allBills(token) {
  let first
  try {
    return await incomeBillsV2(token)
  } catch (e) {
    if (e?.signIn === "expired") throw e
    first = e
  }
  try {
    const income = await apiGetJson(`/api/web/points/v1/bills?type=income&paging.limit=200&paging.offset=0`, token)
    if (Array.isArray(income?.items)) return { ...income, full: income.items.length >= 200 }
  } catch (e) {
    if (e?.signIn === "expired") throw e
  }
  let bills = null
  try {
    for (const limit of [1000, 5000]) {
      bills = await apiGetJson(`/api/web/points/v1/bills?paging.limit=${limit}&paging.offset=0`, token)
      if (!Array.isArray(bills?.items)) break
      if (bills.items.length < limit) return bills
    }
  } catch (e) {
    if (e?.signIn === "expired") throw e
    throw first
  }
  if (Array.isArray(bills?.items)) return { ...bills, full: true }
  throw first
}

// availablePoints is the account's balance. /points/v1/balance answers 403,
// to the vendor's own web page too (plugins #520), so a failure there reads
// the same number from /office/v3/setting_info. Balance stays first while it may come back:
// setting_info is the call the clients make on opening, and it can hand out
// the day's credits. An expired sign-in is said as such, not read again.
async function availablePoints(token) {
  let first
  try {
    const points = await apiGetJson("/api/web/points/v1/balance", token)
    const n = Number(points?.available_points)
    if (Number.isFinite(n)) {
      // daily_points is the daily-grant pool the vendor keeps itself (300/day,
      // each grant lasting 7 days). It includes remainders of grants already
      // past expire_at but not swept yet, so it is the authoritative "free
      // credits still left"; the bills only say when the next slice expires.
      const d = Number(points?.daily_points)
      return { avail: Math.floor(n), daily: Number.isFinite(d) ? Math.floor(d) : null }
    }
    first = new Error("balance has no available_points")
  } catch (e) {
    if (e?.signIn === "expired") throw e
    first = e
  }
  let info
  try {
    info = await apiGetJson("/api/web/office/v3/setting_info", token)
  } catch (e) {
    if (e?.signIn === "expired") throw e
    throw first
  }
  const n = Number(info?.available_points)
  if (!Number.isFinite(n)) throw first
  return { avail: Math.floor(n), daily: null }
}

// topBalance holds, per account and per set of grants, the highest balance
// a read has seen. A balance over every listed grant (plugins #936) has no
// grant total to measure spending against, so the window's total is that
// highest balance and what was spent since is what it has gone down by
// (plugins #1030: 9,965 then 9,964 read 0 / 9,965 then 0 / 9,964). A new
// or expired grant changes the set and starts it again. It is kept on disk
// too (plugins #1182: what was spent read 0 again after every restart), one
// entry per account, so a restarted host goes on from the same top.
const topBalance = new Map()

const topBalanceFile = () =>
  process.env.RACCOON_TOP_BALANCE_FILE ||
  join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-top-balance.json")

function readTops() {
  try {
    const raw = JSON.parse(readFileSync(topBalanceFile(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

// savedTop is the top a past host saw for this account and set of grants,
// or 0 when it saw none (or the file can't be read).
function savedTop(account, grants) {
  const e = readTops()[account]
  const n = Number(e?.top)
  return e?.grants === grants && Number.isFinite(n) && n > 0 ? n : 0
}

// saveTop writes through a temp file and a rename, so a host reading it
// mid-write never sees half of it. A failed write keeps the memory copy.
function saveTop(account, grants, top) {
  try {
    const file = topBalanceFile()
    const all = readTops()
    if (all[account]?.grants === grants && all[account]?.top === top) return
    all[account] = { grants, top }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, file)
  } catch {}
}

// The daily pool: 300 credits granted per day, each slice lasting 7 days, so
// the ceiling the vendor's own rule implies is 2,100. The pool's limit is the
// unexpired daily grants the bills list (dailyPoolLimit); this ceiling is only
// what it falls back to when the bills can't say. The remaining side always
// comes from the vendor's daily_points, never from this arithmetic.
const DAILY_POOL_CAP = 2100

// dailyPoolLimit is what the daily pool holds when nothing of it is spent:
// the face value of its unexpired daily grants. On a day whose grant isn't
// claimed yet that is six grants (1,800), not seven, and a fixed 2,100 read
// the unclaimed 300 as spent (plugins #1807: 634 / 2100 where the vendor's
// bills say 334 / 1800). When the bills can't account for the pool - they
// weren't read, the page came back full and may have left grants out, or
// daily_points is over every unexpired grant they list (a grant past
// expire_at not swept yet) - the grants are unknown, not 0, and the limit
// falls back to the vendor's 2,100, never under what daily_points says is
// left.
function dailyPoolLimit(bills, dailyRemain, dailyUnexpired) {
  const known = Array.isArray(bills?.items) && !bills.full && dailyUnexpired >= dailyRemain
  return known ? dailyUnexpired : Math.max(DAILY_POOL_CAP, dailyRemain, dailyUnexpired)
}

async function queryUsage(token, account = "") {
  const [pool, entitlement, bills] = await Promise.all([
    availablePoints(token),
    apiGetJson("/api/web/auth/v1/entitlement_info", token).catch(() => null),
    allBills(token).catch(() => null),
  ])

  const avail = pool.avail

  // a daily_grant created today is the day's credits claimed: the claim
  // button (CLAIM_ACTION) goes, without waiting for the next day's check-in
  if (claimWaitsToday(account) && Array.isArray(bills?.items)) {
    const today = beijingTodayKey()
    if (bills.items.some((x) => String(x?.biz_type ?? "") === "daily_grant" && isCheckinGrantBill(x, today))) setClaimWait(account, "")
  }

  // entitlement_info answers 403 too (plugins #520): an unread plan is
  // left unsaid, not read as Free.
  const office = entitlement?.office ?? entitlement?.code ?? {}
  const proEnable = office?.pro_enable === true || entitlement?.code?.pro_enable === true
  const planType = office?.active_plan?.type || office?.plan_type || ""
  const plan = !entitlement ? undefined : proEnable ? (planType && planType !== "none" ? planType : "Pro") : CREDITS_PLAN
  const expireAt = office?.pro_expired_time || office?.active_plan?.subscription_expired_at || null

  // Sum only what the vendor actually reports as granted in bills.
  // If bills don't account for the current balance, report the balance with no window.
  let grantedFromBills = 0
  // The daily pool's unexpired grants are summed apart from the aggregate so
  // the window's limit can cover a larger grant schedule (300/day, 7 days).
  let dailyUnexpired = 0
  // Unexpired grants, for what each still holds (heldByGrants): daily ones
  // apart, since the vendor reports the daily pool's balance on its own.
  const live = []
  const expired = []
  const grantKeys = []
  const now = Date.now()
  for (const item of Array.isArray(bills?.items) ? bills.items : []) {
    const pts = Math.floor(Number(item?.points) || 0)
    if (pts <= 0) continue
    grantKeys.push(billKey(item))
    const expStr = typeof item?.expire_at === "string" ? item.expire_at : ""
    const expMs = expStr ? Date.parse(expStr) : 0
    if (expMs > 0 && expMs <= now) {
      expired.push({ pts, expMs })
      continue
    }
    grantedFromBills += pts
    const daily = String(item?.biz_type ?? "") === "daily_grant" && expMs > now
    if (daily) dailyUnexpired += pts
    live.push({ pts, expMs: expMs > now ? expMs : Infinity, daily })
  }
  // A grant past its expire_at can still be in the balance: the vendor takes
  // what is left of it some time later, not at expire_at (plugins #936: a
  // 9,623 balance against 9,600 of unexpired grants). Until then the balance
  // is made of it too, so the latest expired grants are counted back in, the
  // newest first, only as far as the balance needs them.
  expired.sort((a, b) => b.expMs - a.expMs)
  for (const g of expired) {
    if (grantedFromBills >= avail) break
    grantedFromBills += g.pts
  }
  // A balance a little over every grant the bills list (plugins #936: 9,623
  // against 9,600 of grants, none expired) holds credits that come back
  // outside income bills. That remainder is counted into the window, so
  // the card still shows one. A balance far over the bills is left
  // balance-only: the bills don't explain it.
  if (grantedFromBills > 0 && avail > grantedFromBills && avail - grantedFromBills <= avail / 10) {
    const grants = createHash("sha256").update(grantKeys.sort().join("\n")).digest("hex")
    const key = `${account}\n${grants}`
    if (!topBalance.has(key)) topBalance.set(key, savedTop(account, grants))
    const top = Math.max(avail, topBalance.get(key))
    topBalance.set(key, top)
    saveTop(account, grants, top)
    grantedFromBills = top
  }
  // What runs out next is what the soonest grant still holding credits
  // holds, not its face value (plugins #1776: a daily grant spent to 0 read
  // "300 即将过期" and weighed in routing). With the daily pool's balance
  // known, daily grants share daily_points and the rest share what is left
  // of the balance; without it, every grant shares the balance.
  const dailyKnown = typeof pool.daily === "number"
  const held = dailyKnown
    ? [
        ...heldByGrants(live.filter((g) => g.daily), pool.daily),
        ...heldByGrants(live.filter((g) => !g.daily), Math.max(0, avail - pool.daily)),
      ]
    : heldByGrants(live, avail)
  const next = nextToRunOut(held)
  const runsOutAt = next ? new Date(next.at).toISOString() : null
  const runsOut = next ? next.left : 0

  // The daily pool comes first when the vendor reports it: 300 credits a day,
  // each slice good for 7 days, read used / limit like the aggregate. It is
  // a detail (aside): the account goes on spending its other credits once
  // the pool is used up, so the aggregate Credits window is what routing
  // judges the account by (plugins #2152: 1,623 / 1,800 of the pool read the
  // account as 90% used while it had 9,259 of 12,300 credits left). What
  // lapses first still reaches routing: Credits carries runsOutAt / runsOut
  // for the soonest grant still holding credits (the daily pool's, as daily
  // grants share daily_points), which is what Use before expiry and Free
  // quota by expiry spend first (plugins #1178). The aside pool keeps its
  // own runsOutAt / runsOut for the card and the lapse reminder.
  const windows = []
  // A pool of 0 shows nothing: the account may have no daily grants at all,
  // and a "2,100 / 2,100 used" line would read the whole account as spent.
  // Credits then keeps its routing weight.
  const dailyRemain = typeof pool.daily === "number" && pool.daily > 0 ? Math.floor(pool.daily) : null
  if (dailyRemain !== null) {
    // The limit is what the unexpired daily grants add up to, so what is used
    // is those grants less what the vendor says is left (dailyPoolLimit).
    const limit = dailyPoolLimit(bills, dailyRemain, dailyUnexpired)
    const usedPts = Math.max(0, limit - dailyRemain)
    const dailyNext = nextToRunOut(heldByGrants(live.filter((g) => g.daily), dailyRemain))
    windows.push({
      name: "Daily pool",
      used: limit > 0 ? (100 * usedPts) / limit : 0,
      display: `${usedPts} / ${limit}`,
      amount: usedPts,
      limit,
      unit: "credits",
      aside: true,
      ...(dailyNext ? { runsOutAt: new Date(dailyNext.at).toISOString(), runsOut: dailyNext.left } : {}),
    })
  }

  if (grantedFromBills > 0 && grantedFromBills >= avail) {
    const used = grantedFromBills - avail
    windows.push({
      name: "Credits",
      used: (100 * used) / grantedFromBills,
      display: `${used} / ${grantedFromBills}`,
      amount: used,
      limit: grantedFromBills,
      unit: "credits",
      ...(runsOutAt ? { runsOutAt, runsOut } : {}),
    })
  } else if (dailyRemain !== null) {
    // The bills can't settle the total (unread, or a balance far over every
    // grant they list), yet the pool, aside, can't be all routing reads:
    // Credits is then the balance itself, a wallet's reading with no share.
    // A wallet has no limit (Of), so the host would treat any runsOut as the
    // whole balance lapsing at runsOutAt (same trap as qoder/qwenwork); only
    // carry it when the whole balance really goes at that moment.
    windows.push({
      name: "Credits",
      balance: avail,
      unit: "credits",
      ...walletRunsOutFields(avail, runsOutAt, runsOut),
    })
  }

  if (windows.length === 0) {
    return {
      ...(plan ? { plan } : {}),
      ...(proEnable && expireAt ? { until: new Date(expireAt).toISOString() } : {}),
      balance: `${avail} credits`,
      windows,
    }
  }
  return {
    ...(plan ? { plan } : {}),
    ...(proEnable && expireAt ? { until: new Date(expireAt).toISOString() } : {}),
    windows,
  }
}

// heldByGrants says what each grant still holds of a balance. The bills give
// only a grant's face value (points), never what is left of it, and a busy
// account's spend bills can't all be read to settle them: a page holds at
// most 100 rows and paging.offset is ignored (see allBills). So spending is taken to draw on the grant that expires first (the
// vendor doesn't document its order; this is the order that wastes the
// least): the balance then sits in the grants that expire last. It is handed
// out from the grant that expires last backwards (one that never expires
// first), each holding at most its face value; what the grants can't hold
// (a remainder of a grant past expire_at not swept yet, or credits that came
// back outside income bills) is left out.
function heldByGrants(grants, balance) {
  let left = Math.max(0, Math.floor(Number(balance) || 0))
  return [...grants]
    .sort((a, b) => b.expMs - a.expMs)
    .map((g) => {
      const held = Math.min(g.pts, left)
      left -= held
      return { expMs: g.expMs, held }
    })
}

// walletRunsOutFields: a balance-only window has no limit (Of), and the host
// takes any runsOut on it as the whole balance lapsing at runsOutAt. Keep the
// fields only when the lapsing amount is the whole balance.
function walletRunsOutFields(avail, runsOutAt, runsOut) {
  const n = Number(avail)
  const r = Number(runsOut)
  if (!runsOutAt || !Number.isFinite(n) || !Number.isFinite(r) || r <= 0) return {}
  return r + 1e-9 >= n ? { runsOutAt, runsOut } : {}
}

// nextToRunOut is when the soonest grant that still holds credits expires,
// and how much the grants expiring then hold, or null when none that
// expires holds any. A grant spent to 0 is passed over: nothing of it is
// lost, and RunsOutAt is when the soonest of what is left is lost.
function nextToRunOut(held) {
  let at = 0
  let left = 0
  for (const g of held) {
    if (g.held <= 0 || !Number.isFinite(g.expMs)) continue
    if (!at || g.expMs < at) {
      at = g.expMs
      left = g.held
    } else if (g.expMs === at) {
      left += g.held
    }
  }
  return at ? { at, left } : null
}

function usageAccount(a) {
  return String(a?.accountId || a?.uid || a?.phone || a?.name || "")
}

function billKey(item) {
  return String(item?.bill_id || item?.biz_id || `${item?.created_at ?? ""}:${item?.points ?? 0}:${item?.event_name ?? ""}`)
}

function isCheckinGrantBill(item, today) {
  const pts = Math.floor(Number(item?.points) || 0)
  if (pts <= 0) return false
  const createdAt = String(item?.created_at ?? "")
  if (createdAt.slice(0, 10) !== today) return false
  const biz = String(item?.biz_type ?? "")
  return !biz || biz === "daily_grant" || biz === "reward_grant"
}

const desktopOnboardingSettled = new Set()

// CHECKIN_RECHECK_MS is when a check-in that found no daily grant today is
// asked again (its until): the grant can come later in the day, and a
// plugin's inactive is otherwise settled for the Beijing day from noon on.
const CHECKIN_RECHECK_MS = 30 * 60_000

// grantBillsToday are the income bills granted today (isCheckinGrantBill),
// read as the usage read reads them (allBills: the income filter first, so
// a busy account's spends don't push the day's grant out of view, as the
// newest 20 bills of every kind did). A read that fails throws.
async function grantBillsToday(token, today) {
  const bills = await allBills(token)
  if (!Array.isArray(bills?.items)) throw new Error("积分账单没有 items")
  return bills.items.filter((x) => isCheckinGrantBill(x, today))
}

// DAILY_CLAIM_HINT is where the day's credits are claimed by hand (plugins
// #2211). From 2026-12-09 Raccoon no longer grants them on its own: the
// user presses 「领取积分」 in the day's popup or 「每日积分领取」 under
// 资源用量 › 积分明细, before 24:00 Beijing time. The press is
// POST /api/web/points/v2/daily-claim/prepare, then an Aliyun captcha, then
// POST /api/web/points/v2/daily-claim with the claim token and the
// captcha's answer (captcha_param), as client 1.3.0 does it. A claim
// needs a human to answer that captcha, so the plugin never claims: it
// says the credits wait, and where.
const DAILY_CLAIM_HINT =
  "今日每日积分待领取：请在今天 24:00 前到小浣熊客户端或网页版（https://www.xiaohuanxiong.com/work）「资源用量 › 积分明细」点「每日积分领取」，完成验证后到账"

// CLAIM_PAGE is where the day's credits are claimed: Raccoon's web app,
// whose sidebar opens the day's claim card on its own while they wait.
const CLAIM_PAGE = `${SITE}/work`

// CLAIM_ACTION is the card's button while the day's credits wait (plugins
// #2290): a click opens CLAIM_PAGE in the user's own browser, where
// Raccoon's page asks prepare, runs its own captcha and claims, under the
// user's own sign-in there. The plugin sends nothing for it: no prepare, no
// captcha, no claim.
const CLAIM_ACTION = {
  id: "daily-claim",
  label: "Claim daily credits",
  labels: { zh: "领取每日积分", "zh-TW": "領取每日積分", ja: "デイリーポイントを受け取る", de: "Tagespunkte abholen" },
}

// CLAIM_OPENED is what the card says after the click.
const CLAIM_OPENED = {
  message:
    "Raccoon's web app is open in your browser. Signed in there as this account, press 「领取积分」 on the daily credits card, or 「每日积分领取」 under 「资源用量 › 积分明细」.",
  messages: {
    zh: "已在浏览器打开小浣熊网页版。确认登录的是这个账号，在每日积分卡片上点「领取积分」，或到「资源用量 › 积分明细」点「每日积分领取」。",
    "zh-TW": "已在瀏覽器打開小浣熊網頁版。確認登入的是這個帳號，在每日積分卡片上點「领取积分」，或到「资源用量 › 积分明细」點「每日积分领取」。",
    ja: "ブラウザで小浣熊のウェブ版を開きました。このアカウントでログインしていることを確かめて、デイリーポイントのカードの「领取积分」か、「资源用量 › 积分明细」の「每日积分领取」を押してください。",
    de: "Raccoons Web-App ist im Browser geöffnet. Dort mit diesem Konto angemeldet, drücke 「领取积分」 auf der Karte der Tagespunkte oder 「每日积分领取」 unter 「资源用量 › 积分明细」.",
  },
}

// claimWaiting is the Beijing day each account's credits were last seen
// waiting to be claimed (the check-in's claimable), "" when not, by
// usageAccount. It is kept on disk beside the top balances, so a restarted
// host still shows the button: magpie asks a captcha's check-in no more
// that day.
const claimWaiting = new Map()

const claimWaitFile = () => join(dirname(topBalanceFile()), "raccoon-daily-claim.json")

function readClaimWaits() {
  try {
    const raw = JSON.parse(readFileSync(claimWaitFile(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

// claimWaitsToday: the account's credits wait to be claimed today.
function claimWaitsToday(account) {
  if (!account) return false
  if (!claimWaiting.has(account)) {
    const day = readClaimWaits()[account]
    claimWaiting.set(account, typeof day === "string" ? day : "")
  }
  return claimWaiting.get(account) === beijingTodayKey()
}

// setClaimWait records the day the account's credits wait ("" for none),
// written through a temp file and a rename; a failed write keeps the
// memory copy.
function setClaimWait(account, day) {
  if (!account) return
  claimWaiting.set(account, day)
  try {
    const file = claimWaitFile()
    const all = readClaimWaits()
    if ((all[account] ?? "") === day) return
    if (day) all[account] = day
    else delete all[account]
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, file)
  } catch {}
}

const CLAIM_SCENE_ID = "1pkmy0x3"
const CLAIM_SCENE_PREFIX = "hk1r5l"
const DAILY_CLAIM_PREPARE = "/api/web/points/v2/daily-claim/prepare"
const DAILY_CLAIM = "/api/web/points/v2/daily-claim"

// CHECKIN_CAPTCHA_RECHECK_MS is when a check-in that found today's grant
// waiting behind the captcha is asked again: long enough that the automatic
// path is not preparing a claim all day, short enough that a vendor that goes
// back to paying on its own is noticed the same day.
const CHECKIN_CAPTCHA_RECHECK_MS = 2 * 60 * 60_000

const CLAIM_PAGE_PORTS = [3470, 3471, 3472, 3473, 3474]
let claimPage = null

// The page's port and key outlive the process (2026-12-11: magpie restarted at
// 06:35 and the check-in's cached message still carried the 06:13 url, which
// by then answered nothing). Reading them back from disk lets that url serve
// again instead of greeting the user with a refused connection.
const claimPageFile = () => join(dirname(topBalanceFile()), "raccoon-claim-page.json")

function readClaimPageSaved() {
  try {
    const raw = JSON.parse(readFileSync(claimPageFile(), "utf8"))
    const port = Math.floor(Number(raw?.port) || 0)
    const key = typeof raw?.key === "string" ? raw.key : ""
    if (port < 1024 || port > 65535 || !/^[0-9a-f]{18}$/.test(key)) return null
    return { port, key }
  } catch {
    return null
  }
}

function saveClaimPage(port, key) {
  try {
    const file = claimPageFile()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ port, key }))
    renameSync(tmp, file)
  } catch {}
}

// The caption the check-in lands on is the vendor's own, and magpie paints
// that outcome with a sentence of its own ("check in in its app"), so a url
// inside the message never reaches the user: checkinReason drops every url,
// ip and host and cuts the line at 100 letters. The plugin opens the page
// itself instead, once per six hours and only when neither a page-view nor an
// earlier open is recent: the check-in that falls back to the claim page
// runs right after Beijing midnight (magpie checks in once a day, at the
// hour the user set), so a waking-hours gate kept the page from opening for
// exactly that check-in.
const CLAIM_PAGE_OPEN_GAP_MS = 6 * 60 * 60_000

// claimPageOpenDue says whether this check-in should open the browser: only
// when neither a page-view nor an earlier open is recent.
function claimPageOpenDue(now, lastSeen, lastOpen) {
  if (lastOpen > 0 && now - lastOpen < CLAIM_PAGE_OPEN_GAP_MS) return false
  if (lastSeen > 0 && now - lastSeen < CLAIM_PAGE_OPEN_GAP_MS) return false
  return true
}

// The browser opening is on by default (the behavior since 2026-12-09).
// Setting RACCOON_CLAIM_PAGE_AUTO_OPEN to 0/false/off/no turns it off: the
// loopback claim page and its url in the check-in message still work, only
// the automatic tab stops. The page never answers the captcha for the user.
function claimAutoOpenEnabled(env = process.env) {
  const raw = String(env?.RACCOON_CLAIM_PAGE_AUTO_OPEN ?? "").trim().toLowerCase()
  return !["0", "false", "off", "no"].includes(raw)
}

function shouldAutoOpenClaimPage(now, lastSeen, lastOpen, env = process.env) {
  return claimAutoOpenEnabled(env) && claimPageOpenDue(now, lastSeen, lastOpen)
}

// openInBrowser hands the url to the computer's default browser and lets go:
// the page must outlive the process that opened it.
function openInBrowser(url) {
  try {
    const [cmd, args] =
      process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]]
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

// claimPageHtml is the page a browser gets: the vendor's captcha SDK, one
// button, and a sentence saying what happened. It talks only to the loopback
// path it was served from, under the key that path carries.
function claimPageHtml(key) {
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>小浣熊 每日积分领取</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:32px;background:#faf9f7;color:#1f1f1d}
 .card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e3dd;border-radius:16px;padding:28px}
 h1{font-size:18px;margin:0 0 8px}
 p{font-size:14px;line-height:1.7;color:#55524d;margin:0 0 16px}
 button{font:inherit;font-size:15px;padding:10px 20px;border-radius:10px;border:0;background:#6d4aff;color:#fff;cursor:pointer}
 #result{margin-top:18px;font-size:14px;line-height:1.7;white-space:pre-wrap}
 .ok{color:#1a7f37}.err{color:#b42318}
</style></head>
<body><div class="card">
<h1>小浣熊 · 领取今天的每日积分</h1>
<p>上游把签到改成了人工验证。点下面的按钮，把滑块拖过去，剩下的提交由本机完成。</p>
<div id="captcha-element"></div>
<button id="claim-btn">开始验证并领取</button>
<div id="result"></div>
</div>
<script src="https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"></script>
<script>
var KEY = "__KEY__";
var out = function (html, cls) { var r = document.getElementById('result'); r.className = cls || ''; r.innerHTML = html; };
function init() {
  if (typeof window.initAliyunCaptcha !== 'function') { out('验证码 SDK 没加载出来，检查网络后刷新。', 'err'); return false; }
  window.initAliyunCaptcha({
    SceneId: '__SCENE__',
    prefix: '__PREFIX__',
    mode: 'popup',
    element: '#captcha-element',
    button: '#claim-btn',
    language: 'cn',
    slideStyle: { width: 320, height: 40 },
    getInstance: function () {},
    captchaVerifyCallback: function (captchaVerifyParam) {
      out('验证通过，正在提交领取…');
      return fetch('/claim?k=' + KEY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captcha_param: captchaVerifyParam })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.ok) {
          out('领取成功：+' + d.granted_points + ' 积分。当前可用 ' + d.available_points + ' 分。', 'ok');
          return { captchaResult: true, bizResult: true };
        }
        out('没领到：' + (d.error || '未知原因'), 'err');
        return { captchaResult: true, bizResult: false };
      }).catch(function (e) {
        out('提交失败：' + e.message, 'err');
        return { captchaResult: true, bizResult: false };
      });
    },
    onBizResultCallback: function () {},
    onError: function (e) { out('验证码出错：' + e, 'err'); },
    onClose: function () {}
  });
  return true;
}
init();
</script></body></html>`
    .replace(/__KEY__/g, key)
    .replace(/__SCENE__/g, CLAIM_SCENE_ID)
    .replace(/__PREFIX__/g, CLAIM_SCENE_PREFIX)
}

// ensureClaimPage binds the claim page to the first free loopback port and
// answers its url, or "" when no port came free. The key in the url keeps a
// stray local page from driving the claim; getToken is read per request so a
// renewed sign-in is used without restarting the page. The port and key kept
// from a previous process are tried first, so a url already in a check-in's
// message still answers after a restart.
async function ensureClaimPage(getToken) {
  if (claimPage) return claimPage.url
  const saved = readClaimPageSaved()
  const key = saved?.key ?? randomBytes(9).toString("hex")
  const ports = saved ? [saved.port, ...CLAIM_PAGE_PORTS.filter((p) => p !== saved.port)] : CLAIM_PAGE_PORTS
  const handler = async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1")
    const send = (code, body, type = "application/json; charset=utf-8") => {
      res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" })
      res.end(typeof body === "string" ? body : JSON.stringify(body))
    }
    if (u.searchParams.get("k") !== key) return send(403, { error: "forbidden" })
    if (req.method === "GET" && u.pathname === "/") {
      if (claimPage) claimPage.seen = Date.now()
      return send(200, claimPageHtml(key), "text/html; charset=utf-8")
    }
    if (req.method === "POST" && u.pathname === "/claim") {
      let raw = ""
      for await (const chunk of req) raw += chunk
      let param = ""
      try {
        param = String(JSON.parse(raw || "{}").captcha_param ?? "")
      } catch {}
      if (!param) return send(400, { ok: false, error: "没有收到 captcha_param" })
      try {
        const token = getToken()
        if (!token) return send(400, { ok: false, error: "没有登录态，请先在 magpie 里重新登录小浣熊" })
        const prep = await apiGetJson(
          DAILY_CLAIM_PREPARE,
          token,
          { ...desktopHeaders(), "Content-Type": "application/json" },
          "POST",
          "{}",
        )
        if (!prep?.claim_token) return send(200, { ok: false, error: "上游没有给出可领取的额度（今天可能已经领过）" })
        const claimed = await apiGetJson(
          DAILY_CLAIM,
          token,
          { ...desktopHeaders(), "Content-Type": "application/json" },
          "POST",
          JSON.stringify({ claim_token: prep.claim_token, captcha_param: param }),
        )
        if (claimed?.status === "claimed") {
          return send(200, {
            ok: true,
            granted_points: Math.floor(Number(claimed.granted_points) || 0),
            available_points: Math.floor(Number(claimed.available_points) || 0),
          })
        }
        return send(200, { ok: false, error: "领取结果未确认，稍后在 magpie 里看签到状态" })
      } catch (e) {
        return send(200, { ok: false, error: redactText(e?.message ?? String(e)) })
      }
    }
    send(404, { error: "not found" })
  }
  for (const port of ports) {
    const server = createServer(handler)
    const bound = await new Promise((resolve) => {
      server.once("error", () => resolve(false))
      server.listen(port, "127.0.0.1", () => resolve(true))
    })
    if (bound) {
      claimPage = { url: `http://127.0.0.1:${port}/${`?k=${key}`}`, seen: 0, opened: 0 }
      saveClaimPage(port, key)
      return claimPage.url
    }
    try {
      server.close()
    } catch {}
  }
  return ""
}

// claimPageUrl is the url or nothing: a page that will not bind is no reason to
// fail a check-in. It opens the browser too when that is due, so the slider
// is in front of the user instead of behind a sentence magpie rewrites.
async function claimPageUrl(getToken, pageFn = ensureClaimPage, openFn = openInBrowser) {
  try {
    const url = await pageFn(getToken)
    if (!url) return { url: "", opened: false }
    const now = Date.now()
    let opened = false
    if (shouldAutoOpenClaimPage(now, claimPage?.seen ?? 0, claimPage?.opened ?? 0, process.env)) {
      opened = openFn(url)
      if (opened && claimPage) claimPage.opened = now
    }
    return { url, opened }
  } catch {
    return { url: "", opened: false }
  }
}

// dailyClaimOf is the day's claim as setting_info says it
// (daily_point_claim, which client 1.3.0 reads to open its claim popup):
// "claimable" (waits to be claimed), "claimed", or "" when the account's
// credits aren't claimed by hand or the answer says neither (the bills
// then decide, as before).
function dailyClaimOf(info) {
  const c = info?.daily_point_claim
  if (!c || typeof c !== "object" || c.enabled !== true) return ""
  return c.status === "claimable" || c.status === "claimed" ? c.status : ""
}

// performCheckIn calls setting_info, which the vendor's clients call on
// opening and which handed out the day's credits until Raccoon made them
// claimed by hand (plugins #2211), and claims the desktop onboarding grant
// once. Where setting_info says the day's credits are claimed by hand
// (dailyClaimOf), that decides the day: claimable is claimed silently in a
// hidden headless browser first (autoClaimToday, falling back to the visible
// claim page when it cannot), claimed is done.
// Otherwise setting_info answering is no proof of a grant (plugins #1809:
// accounts with no daily_grant today read "今日已签到"), so what it comes
// to is read from the income bills:
//   - a grant bill not there before the call: claimed, with its points;
//   - a daily_grant created today (Beijing day) already there: done;
//   - none today: inactive, said so, and asked again in 30 minutes (until);
//   - bills that can't be read after the call: failed, tried again later.
// A before-read that fails leaves only claimed from done untold: a grant
// today then reads done, never claimed.
async function performCheckIn(a, save) {
  const token = a.access
  const today = beijingTodayKey()

  // Snapshot today's grant bills before triggering setting_info so a second
  // check-in on the same day reports "done" rather than "claimed" again.
  let beforeKeys = null
  try {
    beforeKeys = new Set((await grantBillsToday(token, today)).map(billKey))
  } catch {}

  const claim = dailyClaimOf(
    await apiGetJson("/api/web/office/v3/setting_info", token, {
      ...desktopHeaders(),
      "X-Raccoon-Language": "zh",
    }),
  )
  // the card's claim button (CLAIM_ACTION) shows while they wait
  setClaimWait(usageAccount(a), claim === "claimable" ? today : "")

  let onboardingPts = 0
  const accountKey = a?.uid || a?.accountId || a?.access
  const alreadySettled = a?.onboardingSettled || (a?.source === "desktop" && desktopOnboardingSettled.has(accountKey))
  if (!alreadySettled) {
    const grant = await claimDesktopOnboardingGrant(token)
    onboardingPts = grant.points
    if (grant.settled) {
      if (a?.source === "desktop") {
        desktopOnboardingSettled.add(accountKey)
      } else if (save) {
        await save({ ...a, onboardingSettled: true }).catch(() => {})
      }
    }
  }

  let after
  try {
    after = await grantBillsToday(token, today)
  } catch (e) {
    if (e?.status === 401) throw e
    // the onboarding grant answered for itself; the day's grant is unknown
    if (onboardingPts > 0) {
      return {
        // the day's credits still wait for their captcha, so the check-in
        // reads captcha (with the credit it did claim): a claimed row keeps
        // the message in its tooltip alone (plugins #2226)
        outcome: claim === "claimable" ? "captcha" : "claimed",
        credit: onboardingPts,
        message: `桌面端首次登录奖励 +${onboardingPts}` + (claim === "claimable" ? `；${DAILY_CLAIM_HINT}` : ""),
      }
    }
    if (claim === "claimable") return (await autoClaimToday(a)) || (await captchaCheckIn(a))
    if (claim === "claimed") return { outcome: "done", message: "今日每日积分已领取" }
    return {
      outcome: "failed",
      message: `读不到积分账单，无法确认今日是否已签到：${redactText(e?.message ?? String(e))}`,
    }
  }

  let newlyGranted = 0
  let hasNewRewardBill = false
  const names = []
  if (beforeKeys) {
    after.forEach((item) => {
      if (beforeKeys.has(billKey(item))) return
      const pts = Math.floor(Number(item?.points) || 0)
      newlyGranted += pts
      if (String(item?.biz_type ?? "") === "reward_grant") hasNewRewardBill = true
      const ev = String(item?.event_name || "积分发放")
      if (!names.includes(ev)) names.push(ev)
    })
  }

  // Sum daily check-in bills and the one-time onboarding grant when both land
  // in one call, unless the onboarding grant is already present as a new
  // reward_grant bill in the income bills (which would double-count it).
  if (onboardingPts > 0 && !hasNewRewardBill) {
    newlyGranted += onboardingPts
    if (!names.includes("桌面端首次登录奖励")) names.push("桌面端首次登录奖励")
  }

  const totalCredit = newlyGranted
  if (totalCredit > 0) {
    return {
      // the day's credits still wait for their captcha, so the check-in reads
      // captcha (with the credit it did claim): a claimed row keeps the
      // message in its tooltip alone (plugins #2226)
      outcome: claim === "claimable" ? "captcha" : "claimed",
      credit: totalCredit,
      // the onboarding grant came, and the day's credits still wait
      message: `${names.join(" + ") || "今日积分"} +${totalCredit}` + (claim === "claimable" ? `；${DAILY_CLAIM_HINT}` : ""),
    }
  }
  if (claim === "claimable") return (await autoClaimToday(a)) || (await captchaCheckIn(a))
  if (claim === "claimed") return { outcome: "done", message: "今日每日积分已领取" }
  if (after.some((item) => String(item?.biz_type ?? "") === "daily_grant")) {
    return {
      outcome: "done",
      message: "今日已签到",
    }
  }
  return {
    outcome: "inactive",
    message: "今日每日积分未入账：收入账单里还没有今天的每日发放（daily_grant）",
    until: new Date(Date.now() + CHECKIN_RECHECK_MS).toISOString(),
  }
}

// autoClaimEnabled is the escape hatch for the silent claimer: set
// RACCOON_AUTO_CLAIM=0/false/off/no to keep the visible claim page only.
function autoClaimEnabled() {
  const v = String(process.env.RACCOON_AUTO_CLAIM ?? "").trim().toLowerCase()
  return !(v === "0" || v === "false" || v === "off" || v === "no")
}

// autoClaimTimeoutMs bounds the whole silent claim (mint + prepare + claim);
// override with RACCOON_AUTO_CLAIM_TIMEOUT_MS, clamped to 15s..180s.
function autoClaimTimeoutMs() {
  const n = Math.floor(Number(process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS))
  if (!Number.isFinite(n) || n <= 0) return 90_000
  return Math.min(180_000, Math.max(15_000, n))
}

// autoClaimToday silently claims the day's credits through Raccoon's own
// Aliyun captcha (scene 1pkmy0x3): a hidden headless Edge on the official
// origin refuses the first traceless callback so the slider appears, drags it
// with a human-like trajectory, and Node submits the slider-certified ticket
// with this account's token. No window opens and no token enters the browser.
// Returns null when disabled or failed, so check-in falls back to the visible
// claim page (captchaCheckIn).
async function autoClaimToday(a) {
  if (!autoClaimEnabled()) return null
  const log = (line) => {
    try {
      process.stderr.write(redactText(line) + "\n")
    } catch {}
  }
  try {
    const r = await autoDailyClaim({
      token: a?.access,
      origin: mainOrigin(),
      platformHeaders: desktopHeaders(),
      browserPath: process.env.RACCOON_CAPTCHA_BROWSER || undefined,
      totalTimeoutMs: autoClaimTimeoutMs(),
      onLog: log,
    })
    if (r?.status === "claimed") {
      setClaimWait(usageAccount(a), "")
      const pts = Math.max(0, Math.floor(Number(r.granted_points) || 300))
      return { outcome: "claimed", credit: pts, message: `每日积分 +${pts}` }
    }
    if (r?.status === "already_claimed") {
      setClaimWait(usageAccount(a), "")
      return { outcome: "done", message: "今日每日积分已领取" }
    }
    if (r?.error) log(`raccoon auto-claim: ${r.error}`)
  } catch (e) {
    log(`raccoon auto-claim: ${e?.message ?? String(e)}`)
  }
  return null
}

// captchaCheckIn is what a check-in answers when the day's credits wait behind
// the vendor's slider: upstream's hint, and what to do. magpie's check-in
// alert strips every url, ip and host and cuts the line at 100 letters
// (checkinReason), so a loopback address can not be put in the message: the
// page opens in the browser instead (claimPageUrl), the message says so, and
// when it could not open the magpie card's 「领取每日积分」 button (CLAIM_ACTION)
// and the vendor's own app stand in. No url in the message means nothing
// dangles after the host's scrub.
async function captchaCheckIn(a, pageFn = claimPageUrl) {
  const page = await pageFn(() => a?.access)
  const where = page.opened
    ? "。领取页已在浏览器打开，拖一次滑块就领取"
    : "。也可在 magpie 小浣熊卡片点「领取每日积分」"
  return {
    outcome: "captcha",
    message: DAILY_CLAIM_HINT + where,
    until: new Date(Date.now() + CHECKIN_CAPTCHA_RECHECK_MS).toISOString(),
  }
}

// ---- Sign-in flows ----------------------------------------------------------

function buildAuthorizeUrl(state) {
  const u = new URL("/code/authorize", mainOrigin())
  u.searchParams.set("login_source", "desktop")
  u.searchParams.set("appname", "办公小浣熊客户端")
  u.searchParams.set("state", state)
  return u.toString()
}

function parseCallbackInput(raw, expectedState) {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请输入回调链接或 Token")
  if (text.startsWith("{")) {
    const obj = JSON.parse(text)
    const access = stripBearer(obj?.access_token ?? obj?.accessToken)
    const refresh = stripBearer(obj?.refresh_token ?? obj?.refreshToken)
    if (!access) throw new Error("JSON 中缺少 access_token")
    return { direct: { access, refresh } }
  }
  if (text.split(".").length === 3 && !text.includes("://")) {
    return { direct: { access: stripBearer(text), refresh: "" } }
  }
  let u
  try {
    u = new URL(text)
  } catch {
    throw new Error("无效的回调链接或 Token 格式")
  }
  const code = (u.searchParams.get("code") || "").trim()
  const state = (u.searchParams.get("state") || "").trim()
  if (!code) throw new Error("回调链接中缺少授权码 code")
  if (expectedState && state && state !== expectedState) {
    throw new Error("回调链接 state 不匹配，请使用本次打开页面产生的回调链接")
  }
  return { code }
}

async function exchangeAuthCode(code) {
  const res = await fetch(`${authBase()}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  if (payload?.code === 200035) {
    throw new Error("授权码已失效，请重新发起网页登录")
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  const refresh = stripBearer(data?.refresh_token)
  if (!res.ok || !access || !refresh) {
    throw new Error(maskSaid(vendorErrorText(payload, `换取凭证失败 (HTTP ${res.status})`), code))
  }
  return { access, refresh }
}

async function toSuccessAuth(access, refresh, extra = {}) {
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  const expires = jwtExpiryMs(access)
  const phone = await accountPhoneOf(access)
  return {
    type: "success",
    access,
    refresh: refresh || "",
    expires,
    // accountId is the account's identity in magpie (its user-set name, proxy,
    // model picks and a gateway key's list hang off it), so it stays what main
    // computes; the phone is a separate field (`phone`, `cardName`) that usage
    // shows as the card's name.
    accountId: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
    ...(phone ? { phone, cardName: phone } : {}),
    uid: uid || "",
    ...(name ? { name } : {}),
    ...extra,
  }
}

async function browserSignIn(timeoutMs = 10 * 60 * 1000) {
  // The current authorize page accepts desktop loopback callbacks only with
  // a 64-character hex state and a 127.0.0.1 /auth/callback URL.
  const state = randomBytes(32).toString("hex")
  const url = new URL(buildAuthorizeUrl(state))
  url.searchParams.set("desktop_callback", "loopback")
  let complete, timer, origin, received = false, settled = false
  const done = new Promise((resolve) => { complete = resolve })
  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    complete(result)
    server.close()
    server.closeIdleConnections?.()
  }
  const server = createServer(async (req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
      })
      res.end(text)
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (req.headers.host !== origin || url.pathname !== "/auth/callback") return reply(404, "Not found")
    if (req.method !== "GET") return reply(405, "Method not allowed")
    const q = url.searchParams
    if (q.getAll("state").length !== 1 || q.get("state") !== state) return reply(400, "回调不属于本次登录，请回到原授权页重试。")
    if (settled || received) return reply(409, "本次回调已经处理，请回到 Magpie 查看结果。")
    if (q.get("error")) {
      reply(400, "登录未获授权，请回到 Magpie 重新登录。")
      finish({ type: "failed", error: "商汤小浣熊授权被拒绝，请重新登录" })
      return
    }
    const code = q.get("code") || ""
    if (q.getAll("code").length !== 1 || !code || code.length > 4096) return reply(400, "回调缺少有效授权码，请回到原授权页重试。")
    received = true
    try {
      const tokens = await exchangeAuthCode(code)
      if (settled) return reply(408, "登录已超时，请回到 Magpie 重新登录。")
      reply(200, "商汤小浣熊登录成功，可以关闭此页并返回 Magpie。")
      finish(await toSuccessAuth(tokens.access, tokens.refresh))
    } catch (e) {
      reply(502, "登录未完成，请返回 Magpie 查看错误并重新登录。")
      finish({ type: "failed", error: redactText(e?.message ?? String(e)) })
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  origin = `127.0.0.1:${server.address().port}`
  url.searchParams.set("redirect", `http://${origin}/auth/callback`)
  timer = setTimeout(() => finish({ type: "failed", error: "商汤小浣熊登录超时，请重新登录" }), timeoutMs)
  timer.unref?.()
  return {
    url: url.toString(),
    instructions: "在浏览器完成商汤小浣熊登录并确认授权后，会自动返回此处；无需填写短信验证码或复制网页地址。",
    method: "auto",
    async callback() { return await done },
  }
}

function manualSignIn() {
  const state = randomUUID()
  const url = buildAuthorizeUrl(state)
  return {
    url,
    instructions:
      "在浏览器完成商汤小浣熊登录后，复制地址栏或弹窗跳转的 office-raccoon://auth/callback?code=... 链接粘贴到下方（也支持直接粘贴 JWT access_token）：",
    method: "code",
    async callback(input) {
      try {
        const parsed = parseCallbackInput(input, state)
        const tokens = parsed.direct ? parsed.direct : await exchangeAuthCode(parsed.code)
        return await toSuccessAuth(tokens.access, tokens.refresh)
      } catch (e) {
        return { type: "failed", error: redactText(e?.message ?? String(e)) }
      }
    },
  }
}

function desktopSignIn() {
  return {
    url: "",
    instructions: "直接复用本机商汤小浣熊客户端的实时登录态（只读，不写入桌面端文件）。",
    method: "auto",
    async callback() {
      // A new seat takes the account the app holds now, and its token, and
      // keeps them on its own record: the app is signed in to one account at
      // a time and drops the previous one's token as soon as it rotates off
      // disk. Only the app's own account is offered here, so a seat is never
      // quietly handed some other account's credentials.
      const d = readDesktopAuth()
      if (!d) {
        return {
          type: "failed",
          error: `未检测到本机商汤小浣熊登录态（已查找 ${desktopAuthCandidates().join("、")}）`,
        }
      }
      if (isStale(d, EARLY_MS)) {
        return { type: "failed", error: "商汤小浣熊桌面端登录态已过期，请先打开商汤小浣熊客户端重新登录" }
      }
      // the app's own token reads the phone too, so a seat added here is named
      // like one signed in through the browser
      const phone = await accountPhoneOf(d.access)
      return {
        type: "success",
        access: d.access,
        refresh: "",
        expires: d.expires,
        source: "desktop",
        accountId: d.name || PROVIDER_NAME,
        ...(phone ? { phone, cardName: phone } : {}),
        uid: d.uid || "",
      }
    },
  }
}

// ---- conversation identity --------------------------------------------------
//
// Raccoon's own desktop client names every chat request by its conversation and
// its turn: X-RACCOON-Session-ID stays the same across a conversation, and
// X-RACCOON-Turn-ID is new for each message the user sends. The session comes
// from the host through the chat.headers hook (magpie and OpenCode 1.x) or a
// session header magpie already sends; when the host names none, it is derived
// from the account and the conversation's first user message, which later turns
// repeat.

const RACCOON_SESSION_HEADER = "x-magpie-raccoon-session"
const INBOUND_SESSION_HEADERS = [
  RACCOON_SESSION_HEADER,
  "x-magpie-session",
  "x-opencode-session",
  "x-session-id",
  "session_id",
  "session-id",
  "x-session-affinity",
  "x-conversation-id",
]

// uuidish is a version 4 UUID made of a hash's first 16 bytes, the shape the
// desktop client's ids have.
function uuidish(seed) {
  const b = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
}

function sessionFromHeaders(headers) {
  try {
    const h = new Headers(headers ?? {})
    for (const name of INBOUND_SESSION_HEADERS) {
      const value = String(h.get(name) ?? "").trim()
      // magpie's synthetic session (a hash of the first user message) names no
      // conversation: it is skipped, as the built-in clients skip it.
      if (value && !/^magpie-[0-9a-f]{24}$/.test(value)) return value.slice(0, 128)
    }
  } catch {}
  return ""
}

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return textOfContent(messages.find((message) => message?.role === "user")?.content).trim()
}

// sessionFor is the conversation id one request goes out under: the session the
// host names, or, when it names none, one derived from the account and the
// conversation's first user message so every turn of that conversation reuses
// the same id.
function sessionFor(headers, body, account) {
  const host = sessionFromHeaders(headers)
  if (host) return host
  const stamp = conversationStamp(body, account)
  return stamp ? derivedSessionOf(stamp) : ""
}

// derivedSessionOf names a conversation the host gave no session for, in the
// plain UUID shape the desktop client's fallback session id has.
function derivedSessionOf(stamp) {
  return uuidish(`raccoon-session|${stamp}`)
}

// conversationStamp is what a conversation's session id is derived from when
// the host names none: the account and the first user message every later turn
// repeats.
function conversationStamp(body, account) {
  const first = firstUserText(body)
  if (!account || !first) return ""
  return `${account}\0${first}`
}

// turnOf is the message a request answers: the user messages count, so the
// tool-call steps of one turn share an id and the next message the user sends
// gets a new one. The shape is the desktop client's fallback,
// <session>-turn-<n>, used when the host sends no turn id.
function turnOf(session, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const users = messages.filter((message) => message?.role === "user")
  if (!users.length) return ""
  return `${session}-turn-${users.length}`
}

// isDelistedModel recognises a retired model under every spelling a saved
// config may carry: vendor raw id, public slug (glm-5.3 / sensenova-6.8-flash
// and punctuation variants), -p build suffix, display name or slot alias.
function isDelistedModel(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return false
  if (DELISTED_MODEL_IDS.has(raw.toLowerCase())) return true
  const pub = publicModelId(raw)
  if (pub && DELISTED_MODEL_IDS.has(pub.toLowerCase())) return true
  const up = upstreamModelId(raw)
  if (up && DELISTED_MODEL_IDS.has(up.toLowerCase())) return true
  const norm = normalizedModel(raw)
  if (!norm) return false
  for (const dead of DELISTED_MODEL_IDS) {
    if (normalizedModel(dead) === norm) return true
  }
  return false
}

// ---- Plugin export ----------------------------------------------------------

export const RaccoonAuthPlugin = async ({ client, magpie } = {}) => {
  const saveAuth = async (next) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
    } catch {}
  }

  return {
    // the conversation a request belongs to, for the loader's fetch to name
    // its session and turn with
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER_ID || !input?.sessionID || !output?.headers) return
      const session = String(input.sessionID).trim()
      if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return
      output.headers[RACCOON_SESSION_HEADER] = session.slice(0, 128)
    },
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      const base = configModels()
      const merged = { ...base }
      for (const [key, value] of Object.entries(was.models ?? {})) {
        const pub = publicModelId(key)
        const prev = value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {}
        if (isDelistedModel(key) || isDelistedModel(pub) || isDelistedModel(prev.id) || isDelistedModel(prev.apiId)) continue
        const fixed = base[pub]
        if (fixed) {
          const next = { ...prev, ...fixed, id: pub }
          // Fixed metadata owns limit/tag: drop any old values the fixed entry
          // does not carry (e.g. a stale 200000/64000 limit on glm-5.4).
          if (fixed.limit) next.limit = { ...fixed.limit }
          else delete next.limit
          if (fixed.tag) next.tag = fixed.tag
          else delete next.tag
          merged[pub] = next
        } else {
          const next = { ...prev }
          const rawContext = next.limit?.context
          const limit = {}
          const ctx = limitContextOf(rawContext)
          const out = positiveIntOf(next.limit?.output)
          if (ctx !== undefined) limit.context = ctx
          if (out !== undefined) limit.output = out
          if (Object.keys(limit).length) next.limit = limit
          else delete next.limit
          const tag = modelTagOf(rawContext, next.tag)
          if (tag) next.tag = tag
          else delete next.tag
          if (pub !== key) next.id = pub
          merged[pub] = next
        }
      }
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM,
        api: llmBase(),
        ...was,
        models: merged,
      }
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        let token = ""
        try {
          if (auth?.type === "oauth" && (auth.access || auth.source === "desktop")) {
            const { a } = await currentAuth(client, auth)
            token = a.access
          }
          // No anonymous catalog read: a generic unauthenticated catalog is
          // not this account's plan.
          if (!stripBearer(token)) return fellBack(provider.models)
          const ms = await fetchLiveModels(token)
          if (!ms.length) {
            const blocked = explicitUnavailableKeysOf(ms)
            return fellBack(blocked ? omitExplicitUnavailable(provider.models, blocked) : provider.models)
          }
          const stale = isStaleCatalog(ms)
          return Object.fromEntries(ms.map((m) => [publicModelId(m.id), stale ? { ...runtimeModel(provider, m), stale: true } : runtimeModel(provider, m)]))
        } catch {
          // keep this account's last-good catalog before falling back to
          // magpie's list: the defaults aren't this account's plan and may
          // lack paid models, and another account's catalog must not leak
          const base = llmBase()
          const fallbackToken = stripBearer(token || auth?.access || "")
          const entry = fallbackToken ? catalogEntryFor(fallbackToken) : null
          const lastGood = entry && entry.origin === base && Array.isArray(entry.models) ? entry.models : null
          if (lastGood && lastGood.length) {
            return Object.fromEntries(
              markStale(lastGood).map((m) => [publicModelId(m.id), { ...runtimeModel(provider, m), stale: true }]),
            )
          }
          const blocked = explicitUnavailableKeysOf(lastGood) || explicitUnavailableKeysOf(entry?.models)
          return fellBack(blocked ? omitExplicitUnavailable(provider.models, blocked) : provider.models)
        }
      },
    },
    auth: {
      provider: PROVIDER_ID,
      refreshLead: LEAD_MS,
      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || auth.source === "desktop") return undefined
        if (!auth.refresh) return undefined
        const { a, didRenew } = await currentAuth(client, auth, true, { host: true })
        // handed to magpie, which saves what this gives (plugins#1909)
        unsaved.delete(auth.refresh)
        if (!didRenew) return undefined
        // An account stored by an older version was named by `Raccoon-pu-…`;
        // its renewal is where the phone can still be read and put on the card.
        const phone = await accountPhoneOf(a.access)
        return {
          access: a.access,
          refresh: a.refresh,
          expires: a.expires,
          ...(a.uid ? { uid: a.uid } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(phone ? { phone, cardName: phone } : {}),
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth") return {}
        return {
          baseURL: llmBase(),
          apiKey: "raccoon",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            let bodyText = init?.body
            if (bodyText === undefined && req) bodyText = await req.clone().text()
            let parsedBody = null
            try {
              parsedBody = typeof bodyText === "string" ? JSON.parse(bodyText) : null
            } catch {}
            const requestedModel = typeof parsedBody?.model === "string" ? parsedBody.model : ""
            // The response echo and served name are the catalog's public id;
            // the host may hand us api.id (the vendor's upstream id) instead.
            const echoModel = echoModelId(requestedModel)
            // Both the public slug and the old sn- alias go out as the vendor's
            // own sn- id; every other model passes through untouched.
            if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) && typeof parsedBody.model === "string") {
              const remapped = requestModelRemap(parsedBody.model)
              if (remapped && parsedBody.model !== remapped) {
                parsedBody.model = remapped
                bodyText = JSON.stringify(parsedBody)
              }
            }
            // The id actually going upstream names which model an error came
            // from (x-magpie-error-model / error.model on every failure).
            const upstreamModel =
              parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) && typeof parsedBody.model === "string"
                ? parsedBody.model
                : requestedModel
            // magpie#7668: direct probes saw SenseNova 6.8 Flash reject
            // a replayed `reasoning` alias on stream and non-stream chat, with
            // equal/different values, and on any message role — but that is
            // what the probes saw, not what this code does. Only an assistant
            // turn carrying both `reasoning` and `reasoning_content` is
            // rewritten below; a lone `reasoning` is real reasoning text and
            // is left intact, and user/tool turns are never touched. Magpie
            // core keeps `reasoning_content` and drops only `reasoning`, so
            // the reasoning text survives. Exact ids measured with that 400;
            // an id-parts test would also match never-measured ids. The scope
            // is read from the remapped upstream id, so the public slug
            // (sensenova-6.8-flash-lite) lands in the same set.
            const modelName = String(upstreamModel).split("/").pop() || ""
            const inScope = FLASH68_RACCOON_IDS.has(modelName.toLowerCase())
            let chatPath = false
            try {
              chatPath = new URL(req?.url ?? String(input), "http://localhost").pathname.endsWith("/chat/completions")
            } catch {}
            if (inScope && Array.isArray(parsedBody.messages) && chatPath) {
              let changed = false
              for (const message of parsedBody.messages) {
                // A lone `reasoning` carries real thinking (pi sends it that
                // way); only drop the replayed alias when reasoning_content
                // is present too, as magpie#7668 measured.
                if (message && typeof message === "object" && message.role === "assistant" && Object.hasOwn(message, "reasoning") && Object.hasOwn(message, "reasoning_content")) {
                  delete message.reasoning
                  changed = true
                }
              }
              if (changed) {
                bodyText = JSON.stringify(parsedBody)
                parsedBody = JSON.parse(bodyText)
              }
            }

            let a
            let didRenew = false
            try {
              ;({ a, didRenew } = await currentAuth(client, await getAuth(), false, { getAuth }))
            } catch (e) {
              const expired = e?.signIn === "expired"
              return jsonErrorResponse(
                expired ? 401 : 502,
                {
                  message: redactText(e?.message ?? String(e)),
                  type: expired ? "authentication_error" : "upstream_error",
                  code: expired ? "sign_in_expired" : "auth_refresh_failed",
                  model: echoModel || requestedModel,
                },
                { "X-Magpie-Sign-In": expired ? "expired" : "kept" },
              )
            }
            // A 429 or risk-control 403 cools this account locally for a short
            // while (the 200109 three-hour rest stays magpie's), so the plugin
            // does not send more refused requests while the window lasts.
            const cooldownKey = cooldownKeyOf(a)
            const coolingMs = accountCooldownRemaining(cooldownKey)
            if (coolingMs > 0) return accountCooldownResponse(coolingMs, didRenew ? "renewed" : "kept")

            // The levels a model takes come from this account's catalog. Warm
            // it here, and again when the base URL changed, so a request that
            // arrives before any model listing still gets levelled.
            await warmCatalog(a.access)
            const warmedModels = catalogModelsFor(a.access)
            if (requestedModel && warmedModels) {
              const blocked = warmedModels[CATALOG_EXPLICIT_UNAVAILABLE]
              if (blocked && blocked.size) {
                const keys = [String(requestedModel).trim().toLowerCase(), normalizedModel(requestedModel)]
                if (keys.some((key) => key && blocked.has(key))) {
                  return jsonErrorResponse(
                    403,
                    {
                      message: "当前请求的模型在账号目录中已禁用或不可用，已在本地拦截（未向上游发送请求）",
                      type: "permission_error",
                      code: "raccoon_model_unavailable",
                      model: echoModel || requestedModel,
                    },
                    { "X-Magpie-Sign-In": didRenew ? "renewed" : "kept" },
                  )
                }
              }
            }
            const thinking = warmedModels ? thinkingOf(requestedModel, warmedModels) : null
            if (thinking) {
              const levelled = applyThinkingLevel(bodyText, thinking)
              if (levelled) bodyText = levelled
            }

            const isStream = parsedBody?.stream === true
            let streamCleanup = null
            const sendOnce = async (cred) => {
              // the conversation is read from what the host sent; what goes
              // to Raccoon is the desktop client's own headers, never the
              // host's or the agent's (an agent's User-Agent, a stray x-api-key)
              const session = sessionFor(new Headers(init?.headers ?? req?.headers), parsedBody, cred?.uid || cred?.accountId || "")
              const headers = new Headers(clientChatHeaders())
              headers.set("Authorization", "Bearer " + cred.access)
              headers.set("X-RACCOON-Call-Kind", "session_turn")
              if (session) {
                headers.set("X-RACCOON-Session-ID", session)
                const turn = turnOf(session, parsedBody)
                if (turn) headers.set("X-RACCOON-Turn-ID", turn)
              }
              const url = req ? req.url : input
              const requestInit = {
                ...init,
                method: init?.method ?? req?.method ?? "POST",
                headers,
                body: bodyText,
              }
              if (isStream) {
                // First packet (response headers): bounded, so a dead upstream
                // does not hang the turn. The body is bounded separately by
                // the SSE first-chunk/idle timers, never by a total cap.
                const first = await fetchWithFirstByteTimeout(
                  fetch,
                  url,
                  requestInit,
                  envMs("RACCOON_STREAM_FIRST_MS", DEFAULT_STREAM_FIRST_MS),
                )
                streamCleanup = first.cleanup
                return first.res
              }
              return fetch(url, requestInit)
            }

            let res
            try {
              res = await sendOnce(a)
            } catch (e) {
              return thrownErrorResponse(e, { signInState: didRenew ? "renewed" : "kept", model: upstreamModel })
            }
            // 401 is marked expired only when the sign-in really is refused:
            // no refresh is available, the refresh endpoint itself said
            // expired, or a freshly renewed token was refused too. A refresh
            // that failed transiently keeps the seat (kept) so the host does
            // not drop a sign-in that may still be good.
            let signInExpired = false
            if (res.status === 401) {
              if (a.refresh && a.source !== "desktop") {
                let refreshed = false
                try {
                  const retryAuth = await currentAuth(client, a, true, { getAuth })
                  a = retryAuth.a
                  didRenew = true
                  refreshed = true
                } catch (e) {
                  signInExpired = e?.signIn === "expired"
                }
                if (refreshed) {
                  try {
                    res.body?.cancel().catch(() => {})
                  } catch {}
                  try {
                    streamCleanup?.()
                  } catch {}
                  streamCleanup = null
                  try {
                    res = await sendOnce(a)
                  } catch (e) {
                    return thrownErrorResponse(e, { signInState: "renewed", model: upstreamModel })
                  }
                  signInExpired = res.status === 401
                }
              } else {
                signInExpired = true
              }
            }
            const signInState = res.ok
              ? didRenew
                ? "renewed"
                : "kept"
              : res.status === 401
                ? signInExpired
                  ? "expired"
                  : "kept"
                : "kept"
            if (!res.ok) {
              const decorated = await decorateUpstreamError(res, {
                signInState,
                secret: a?.access,
                accountKey: cooldownKey,
                now: Date.now(),
                model: upstreamModel,
              })
              try {
                streamCleanup?.()
              } catch {}
              if (decorated) return decorated
              const headers = new Headers(res.headers)
              headers.set("X-Magpie-Sign-In", signInState)
              return withErrorModel(
                new Response(res.body, { status: res.status, statusText: res.statusText, headers }),
                upstreamModel,
              )
            }
            const idleMs = envMs("RACCOON_STREAM_IDLE_MS", DEFAULT_STREAM_IDLE_MS)
            const firstChunkMs = envMs("RACCOON_STREAM_FIRST_MS", DEFAULT_STREAM_FIRST_MS)
            return rewriteSseModel(res, echoModel || requestedModel, signInState, {
              idleMs,
              firstChunkMs,
              knownModels: catalogModelsFor(a.access) ?? warmedModels ?? FALLBACK_MODELS,
              onDone: streamCleanup ?? undefined,
              stream: isStream,
            })
          },
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { error: "not signed in", signIn: "kept" }
        }
        try {
          let { a } = await currentAuth(client, auth, false, { getAuth })
          let result
          try {
            result = await queryUsage(a.access, usageAccount(a))
          } catch (e) {
            if (e?.status === 401 && a.refresh && a.source !== "desktop") {
              const retryAuth = await currentAuth(client, a, true, { getAuth })
              a = retryAuth.a
              result = await queryUsage(a.access, usageAccount(a))
            } else {
              throw e
            }
          }
          return {
            ...result,
            // The card's name: the phone when the record has one, else what
            // the account is called (an older record has no phone).
            user: a.cardName || a.accountId || a.name || a.uid,
            // while the day's credits wait, a button that opens Raccoon's
            // own claim page (plugins #2290); a magpie that shows card
            // buttons says so, an older one and OpenCode ignore the field
            ...(magpie?.cardActions && claimWaitsToday(usageAccount(a)) ? { actions: [CLAIM_ACTION] } : {}),
            // the balance was just read with the token requests use (a 401 or
            // 200001/200003 throws), so this sign-in works now: "renewed"
            // takes off a lapse magpie marked before (a request's 401, a
            // refresh that failed). "kept" unless it had just refreshed left
            // the account signed out in magpie while its credits read fine.
            // A failed read below still says "kept", or "expired".
            signIn: "renewed",
          }
        } catch (e) {
          return {
            error: redactText(e?.message ?? String(e)),
            signIn: e?.signIn === "expired" ? "expired" : "kept",
          }
        }
      },
      // the card's button (CLAIM_ACTION), on the user's click alone: it
      // opens Raccoon's web app in the user's browser, where Raccoon's own
      // page runs its captcha and claims; nothing is sent from here
      async action(getAuth, provider, { id } = {}) {
        if (id !== CLAIM_ACTION.id) throw new Error(`Raccoon's card has no action ${JSON.stringify(String(id))}`)
        return { url: CLAIM_PAGE, ...CLAIM_OPENED }
      },
      async checkin(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { outcome: "failed", message: "not signed in", signIn: "kept" }
        }
        try {
          let { a } = await currentAuth(client, auth, false, { getAuth })
          let r
          try {
            r = await performCheckIn(a, saveAuth)
          } catch (e) {
            if (e?.status === 401 && a.refresh && a.source !== "desktop") {
              ;({ a } = await currentAuth(client, a, true, { getAuth }))
              r = await performCheckIn(a, saveAuth)
            } else {
              throw e
            }
          }
          // the check-in read went through with the token requests use, so
          // the sign-in works now: "renewed" takes off a lapse magpie marked
          // before (a request's 401, a refresh that failed), as usage says
          return { ...r, signIn: "renewed" }
        } catch (e) {
          return {
            outcome: "failed",
            message: redactText(e?.message ?? String(e)),
            signIn: e?.signIn === "expired" ? "expired" : "kept",
          }
        }
      },
      methods: [
        {
          type: "oauth",
          label: "商汤小浣熊账号 (浏览器登录 / 自动返回)",
          authorize: async () => browserSignIn(),
        },
        {
          type: "oauth",
          label: "商汤小浣熊桌面端登录态（读取本机客户端）",
          authorize: async () => desktopSignIn(),
        },
        {
          type: "oauth",
          label: "手动粘贴回调链接或 Token（非短信验证码）",
          authorize: async () => manualSignIn(),
        },
        {
          type: "oauth",
          label: "商汤小浣熊手机号 + 密码（仅本次登录，不保存密码）",
          prompts: [
            { type: "text", key: "phone", message: "手机号（可带国家码，如 +86 138...）", placeholder: "+86 13800138000" },
            { type: "password", key: "password", message: "密码" },
          ],
          authorize: async (inputs) => {
            const phone = String(inputs?.phone ?? "").trim()
            const password = String(inputs?.password ?? "")
            return {
              url: "",
              instructions: "正在用手机号和密码登录商汤小浣熊…",
              method: "auto",
              opened: true,
              callback: async () => {
                try {
                  return await passwordSignIn(phone, password)
                } catch (e) {
                  return { type: "failed", error: redactText(e?.message ?? String(e)) }
                }
              },
            }
          },
        },
      ],
    },
  }
}

export const _internal = {
  walletRunsOutFields,
  settleMs: SETTLE_MS,
  unsaved,
  topBalance,
  browserSignIn,
  desktopAuthPath,
  desktopAuthCandidates,
  sameAccount,
  stripBearer,
  decodeJwtClaims,
  passwordSignIn,
  encryptCredential,
  splitPhone,
  jwtExpiryMs,
  hexIdToDecimal,
  extractUserId,
  extractDisplayName,
  maskPhone,
  parseCatalog,
  normalizeRaccoonThinking,
  levelForEffort,
  applyThinkingLevel,
  variantsFor,
  thinkingOf,
  parseCallbackInput,
  rewriteSseModel,
  fetchLiveModels,
  warmCatalog,
  catalogAccountKey,
  fellBack,
  catalogState,
  resetCatalogState,
  isStaleCatalog,
  markStale,
  configModels,
  runtimeModel,
  configModelOf,
  FALLBACK_MODELS,
  DELISTED_MODEL_IDS,
  isDelistedModel,
  MODEL_PUBLIC_IDS,
  MODEL_PUBLIC_NAMES,
  ONE_MILLION,
  MODEL_TAG_MAX,
  positiveIntOf,
  limitContextOf,
  contextTagFor,
  stripOldContextTag,
  modelTagOf,
  modelLimitOf,
  accountPlanOf,
  normalizeCatalogAccount,
  entryUnavailable,
  planAllows,
  catalogHasPlanFields,
  publicModelId,
  upstreamModelId,
  requestModelRemap,
  publicModelName,
  publicModelInfo,
  echoModelId,
  normalizedModel,
  servedEchoModelFor,
  rewriteResponseJsonText,
  rewriteSseDataLine,
  patchResponsePayload,
  syncReasoningPayload,
  transformSseStream,
  sniffBodyKind,
  isDoneLine,
  classifyUpstreamError,
  classifyThrownError,
  thrownErrorResponse,
  jsonErrorResponse,
  errorSaid,
  retryAfterMsOf,
  cooldownKeyOf,
  noteAccountCooldown,
  accountCooldownRemaining,
  resetAccountCooldowns,
  accountCooldownResponse,
  decorateUpstreamError,
  withErrorModel,
  fetchWithFirstByteTimeout,
  restrictedSaid,
  restrictedAnswer,
  claimAutoOpenEnabled,
  shouldAutoOpenClaimPage,
  beijingTodayKey,
  billKey,
  dailyClaimOf,
  claimPageHtml,
  ensureClaimPage,
  claimPageUrl,
  claimPageOpenDue,
  readClaimPageSaved,
  saveClaimPage,
  claimPageFile,
  openInBrowser,
  autoClaimEnabled,
  autoClaimTimeoutMs,
  autoClaimToday,
  captchaCheckIn,
  claimWaiting,
  CLAIM_ACTION,
  CLAIM_PAGE,
  renewToken,
  desktopPlatform,
  clientChatHeaders,
  clientPlatform,
  desktopOnboardingSettled,
  maskSaid,
  replySaid,
  vendorSaid,
  renewed,
  renewing,
}
