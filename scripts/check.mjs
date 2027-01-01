// Static checks + test-suite guard for the locally polished raccoon plugin.
// Run: node scripts/check.mjs   (exit 0 only when every check and all tests pass)

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8")
const exists = (rel) => existsSync(path.join(ROOT, rel))
const plugin = await import(pathToFileURL(path.join(ROOT, "index.mjs")).href)
const I = plugin._internal

let failed = 0
const pass = (title) => console.log(`PASS ${title}`)
const fail = (title) => {
  failed++
  console.log(`FAIL ${title}`)
}

function check(title, fn) {
  try {
    const problem = fn()
    if (problem) fail(`${title}：${problem}`)
    else pass(title)
  } catch (e) {
    fail(`${title}：${e?.message ?? e}`)
  }
}

const pkg = JSON.parse(read("package.json"))

check("package.json 有 scripts.test 与 scripts.check", () => {
  if (!pkg.scripts?.test) return "缺少 scripts.test"
  if (!pkg.scripts?.check) return "缺少 scripts.check"
  return ""
})

check("package.json.files 覆盖入口、src/、tests/、scripts/ 与文档", () => {
  const files = Array.isArray(pkg.files) ? pkg.files : []
  const required = ["index.mjs", "auto-claim.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "CHANGELOG.md", "NOTICE.md", "src/", "scripts/", "tests/"]
  const missing = required.filter((entry) => !files.includes(entry))
  return missing.length ? `缺少 ${missing.join(", ")}` : ""
})

check("必需文件和测试文件存在", () => {
  const required = ["index.mjs", "auto-claim.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "CHANGELOG.md", "NOTICE.md", "src/redact.mjs", "scripts/check.mjs"]
  const missing = required.filter((rel) => !exists(rel))
  if (missing.length) return `缺少 ${missing.join(", ")}`
  const testFiles = readdirSync(path.join(ROOT, "tests")).filter((name) => name.endsWith(".test.mjs"))
  if (testFiles.length < 4) return `tests/ 只有 ${testFiles.length} 个测试文件`
  return ""
})

check("全部 .mjs 通过 node --check", () => {
  const files = []
  for (const dir of [".", "src", "scripts", "tests"]) {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      if (name.endsWith(".mjs")) files.push(dir === "." ? name : `${dir}/${name}`)
    }
  }
  const bad = []
  for (const rel of files) {
    const res = spawnSync(process.execPath, ["--check", path.join(ROOT, rel)], { encoding: "utf8" })
    if (res.status !== 0) bad.push(rel)
  }
  return bad.length ? `语法检查失败：${bad.join(", ")}` : ""
})

check("旧 claim-page 标记与新行为标记都在 index.mjs", () => {
  const text = read("index.mjs")
  const markers = [
    "function claimPageOpenDue",
    "async function ensureClaimPage",
    "1pkmy0x3",
    "from \"node:child_process\"",
    "const DAILY_CLAIM_PREPARE",
    "function readClaimPageSaved",
    "claimAutoOpenEnabled",
    "RACCOON_CLAIM_PAGE_AUTO_OPEN",
    "servedEchoModelFor",
    "transformSseStream",
    "rewriteSseDataLine",
    "classifyUpstreamError",
    "classifyThrownError",
    "retryAfterMsOf",
    "noteAccountCooldown",
    "accountCooldownResponse",
    "fetchWithFirstByteTimeout",
    "RACCOON_STREAM_IDLE_MS",
    "fetchLiveModels",
    "isStaleCatalog",
    "redactText",
    "MODEL_PUBLIC_IDS",
    "MODEL_PUBLIC_NAMES",
    "ONE_MILLION",
    "MODEL_TAG_MAX",
    "DELISTED_MODEL_IDS",
    "function limitContextOf",
    "function contextTagFor",
    "function modelTagOf",
    "function modelLimitOf",
    "function entryUnavailable",
    "function planAllows",
    "function accountPlanOf",
    "const CREDITS_PLAN = \"Credits\"",
    "function catalogHasPlanFields",
    "function publicModelId",
    "function upstreamModelId",
    "function requestModelRemap",
    "function publicModelInfo",
    "function echoModelId",
    "function withErrorModel",
    "autoDailyClaim",
    "function autoClaimToday",
    "RACCOON_AUTO_CLAIM",
  ]
  const missing = markers.filter((marker) => !text.includes(marker))
  return missing.length ? `缺少标记 ${missing.join(", ")}` : ""
})

check("非 Pro 账号套餐名是 Credits，不再以 Free 兜底", () => {
  const text = read("index.mjs")
  if (!text.includes('const CREDITS_PLAN = "Credits"')) return "缺少 CREDITS_PLAN"
  if (/:\s*"Free"/.test(text)) return '仍有 : "Free" 作为账号计划兜底'
  return ""
})

check("auto-claim 的 Edge 防重启参数与 CDP 清理标记都在", () => {
  const text = read("auto-claim.mjs")
  const markers = [
    "--edge-skip-compat-layer-relaunch",
    "--disable-sync",
    "function browserArgs",
    "function attachTarget",
    "function closeBrowser",
    "Browser.close",
    "EXIT_GRACE_MS",
  ]
  const missing = markers.filter((marker) => !text.includes(marker))
  return missing.length ? `缺少标记 ${missing.join(", ")}` : ""
})

check("非测试文件里没有真实凭据、完整手机号或明文日志", () => {
  const scanned = ["index.mjs", "auto-claim.mjs", "opencode.mjs", "opencode2.mjs", "package.json", "README.md", "CHANGELOG.md", "NOTICE.md", "src/redact.mjs", "scripts/check.mjs"]
  const offences = []
  for (const rel of scanned) {
    if (!exists(rel)) continue
    const text = read(rel)
    if (/eyJ[A-Za-z0-9_-]{20,}\./.test(text)) offences.push(`${rel}: JWT 字面量`)
    if (/\bBearer\s+[A-Za-z0-9._~+/=-]{30,}/.test(text)) offences.push(`${rel}: Bearer 字面量`)
    if (/\bBasic\s+[A-Za-z0-9+/=]{30,}/.test(text)) offences.push(`${rel}: Basic 字面量`)
    const phones = [...text.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)]
      .map((m) => m[0])
      .filter((n) => n !== "13800138000" && n !== "16505551234")
    if (phones.length) offences.push(`${rel}: 完整手机号 ${phones[0]}`)
    if (/\bconsole\.log\(/.test(text) && rel !== "scripts/check.mjs") offences.push(`${rel}: console.log`)
  }
  return offences.length ? offences.join("; ") : ""
})

check("README 写明了测试命令、超时/开关环境变量与已知限制", () => {
  const text = read("README.md")
  const need = ["node --test", "node scripts/check.mjs", "RACCOON_STREAM_FIRST_MS", "RACCOON_STREAM_IDLE_MS", "RACCOON_CLAIM_PAGE_AUTO_OPEN", "RACCOON_AUTO_CLAIM", "RACCOON_CAPTCHA_BROWSER", "RACCOON_AUTO_CLAIM_TIMEOUT_MS", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "raccoon-work", "180K", "262K", "1M", "权限", "回显", "已知限制"]
  const missing = need.filter((word) => !text.includes(word))
  return missing.length ? `README 缺少 ${missing.join(", ")}` : ""
})

check("模型元数据：公开 id 含于显示名、1M 归一、<1M tag ≤16 字、无已下线兜底", () => {
  const idKey = (v) => String(v ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
  for (const [raw, pub] of Object.entries(I.MODEL_PUBLIC_IDS)) {
    const name = I.MODEL_PUBLIC_NAMES[raw]
    if (!name) return `${raw} 缺少显示名`
    if (!idKey(name).includes(idKey(pub))) return `${raw} 的显示名 ${name} 不含公开 id ${pub}`
    if (name.toLowerCase().includes(raw.toLowerCase())) return `${raw} 的显示名泄漏 raw id`
  }
  const ids = new Set(I.FALLBACK_MODELS.map((m) => m.id))
  for (const dead of ["raccoon-8c4485", "raccoon-chat-ml-5-5", "sn-kimi-k3", "sn-deepseek-v4-1-flash", "sn-glm-5-3", "sn-sensenova-6-8-flash"]) {
    if (ids.has(dead)) return `兜底目录仍含已下线 ${dead}`
  }
  const sample = I.parseCatalog({
    categories: [
      {
        models: [
          { name: "sn-x1", context_window: 1048576, max_tokens: 100000 },
          { name: "sn-x2", context_window: 180000, max_tokens: 80000 },
        ],
      },
    ],
  })
  const big = I.runtimeModel({ id: "raccoon" }, sample[0])
  if (big.limit?.context !== 1000000) return `1,048,576 未归一为 1,000,000（实际 ${big.limit?.context}）`
  const small = I.runtimeModel({ id: "raccoon" }, sample[1])
  if (small.limit?.context !== 180000 || small.tag !== "180K") return `180,000 的 limit/tag 不对（${small.limit?.context}/${small.tag}）`
  if (String(small.tag ?? "").length > 16) return "tag 超过 16 字"
  const missing = I.runtimeModel({ id: "raccoon" }, I.parseCatalog({ categories: [{ models: [{ name: "sn-x3" }] }] })[0])
  if ("limit" in missing) return "缺 context/output 时仍写了 limit"
  return ""
})

check("测试套件通过且 0 失败、至少 40 项", () => {
  const res = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  })
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`
  const tests = Number(/^# tests (\d+)/m.exec(out)?.[1] ?? -1)
  const passed = Number(/^# pass (\d+)/m.exec(out)?.[1] ?? -1)
  const failedTests = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? -1)
  if (res.status !== 0) return `node --test exit ${res.status}（pass ${passed} / fail ${failedTests}）`
  if (failedTests !== 0) return `有 ${failedTests} 项测试失败`
  if (passed < 40) return `只有 ${passed} 项通过，低于 40 项门槛`
  if (tests !== passed) return `tests ${tests} 与 pass ${passed} 不一致`
  console.log(`  tests=${tests} pass=${passed} fail=${failedTests} exit=${res.status}`)
  return ""
})

console.log(failed === 0 ? "CHECK_OK" : `CHECK_FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
