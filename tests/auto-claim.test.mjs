import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import test from "node:test"

import { RACCOON_CLAIM_DEFAULTS as D, _internal as A, humanDragSteps } from "../auto-claim.mjs"
import { _internal as I } from "../index.mjs"

const seeded = (seed) => {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

test("auto-claim defaults: official origin, scene/prefix, desktop UA without HeadlessChrome", () => {
  assert.equal(D.origin, "https://www.xiaohuanxiong.com")
  assert.equal(D.sceneId, "1pkmy0x3")
  assert.equal(D.prefix, "hk1r5l")
  assert.match(D.preparePath, /^\/api\/web\/points\/v2\/daily-claim\/prepare$/)
  assert.match(D.claimPath, /^\/api\/web\/points\/v2\/daily-claim$/)
  assert.doesNotMatch(D.userAgent, /HeadlessChrome/i)
  assert.match(D.userAgent, /(Edg|Chrome|Firefox)\//)
  assert.ok(D.maxTries >= 1 && D.maxTries <= 5)
  assert.ok(D.totalTimeoutMs >= 30_000 && D.totalTimeoutMs <= 120_000)
})

test("humanDragSteps: dense human-like drag reaches the far end in 800-1200ms", () => {
  for (const seed of [1, 7, 42, 20261217]) {
    const rnd = seeded(seed)
    let total = 0
    const steps = humanDragSteps(100, 200, 320, rnd)
    assert.ok(steps.length >= 70 && steps.length <= 140, `steps=${steps.length}`)
    let maxX = -Infinity
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      assert.ok(s.x >= 100 && s.x <= 420.5, `x=${s.x}`)
      assert.ok(s.y >= 197 && s.y <= 203, `y=${s.y}`)
      assert.ok(s.delay >= 0 && s.delay <= 90, `delay=${s.delay}`)
      if (i > 0) assert.ok(s.x >= steps[i - 1].x - 2.5, "x moves forward")
      maxX = Math.max(maxX, s.x)
      total += s.delay
    }
    assert.ok(maxX >= 414, `maxX=${maxX}`)
    assert.ok(total >= 700 && total <= 1300, `total=${total}`)
  }
})

test("page scripts load the Aliyun SDK, force the slider on the first callback, and locate it", () => {
  const setup = A.buildSetupJs(D)
  assert.match(setup, /AliyunCaptchaConfig/)
  assert.match(setup, /prefix: "hk1r5l"/)
  assert.match(setup, /aliyunCaptcha-sliding-slider/)
  const init = A.buildInitJs(D)
  assert.match(init, /SceneId: "1pkmy0x3"/)
  assert.match(init, /if \(!window\.__sliderSeen\)/)
  assert.match(init, /captchaResult: false, bizResult: false/)
  assert.match(init, /window\.__param = param/)
  assert.match(init, /captchaResult: true, bizResult: true/)
  assert.match(A.FIND_SLIDER_JS, /aliyunCaptcha-sliding-slider/)
  assert.match(A.FIND_SLIDER_JS, /dist = /)
  assert.match(A.LOAD_SDK_JS, /o\.alicdn\.com\/captcha-frontend\/aliyunCaptcha\/AliyunCaptcha\.js/)
})

test("auto-claim switches: on by default, env off values, timeout default and clamp", () => {
  const keys = ["RACCOON_AUTO_CLAIM", "RACCOON_AUTO_CLAIM_TIMEOUT_MS"]
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  try {
    delete process.env.RACCOON_AUTO_CLAIM
    assert.equal(I.autoClaimEnabled(), true)
    for (const off of ["0", "false", "OFF", " no "]) {
      process.env.RACCOON_AUTO_CLAIM = off
      assert.equal(I.autoClaimEnabled(), false)
    }
    process.env.RACCOON_AUTO_CLAIM = "1"
    assert.equal(I.autoClaimEnabled(), true)

    delete process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS
    assert.equal(I.autoClaimTimeoutMs(), 90_000)
    process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS = "1000"
    assert.equal(I.autoClaimTimeoutMs(), 15_000)
    process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS = "999999"
    assert.equal(I.autoClaimTimeoutMs(), 180_000)
    process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS = "45000"
    assert.equal(I.autoClaimTimeoutMs(), 45_000)
    process.env.RACCOON_AUTO_CLAIM_TIMEOUT_MS = "abc"
    assert.equal(I.autoClaimTimeoutMs(), 90_000)
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
})

test("autoClaimToday bails out without browser when disabled or when the account has no token", async () => {
  const saved = process.env.RACCOON_AUTO_CLAIM
  try {
    process.env.RACCOON_AUTO_CLAIM = "0"
    assert.equal(await I.autoClaimToday({ access: "fake-token" }), null)
    delete process.env.RACCOON_AUTO_CLAIM
    assert.equal(await I.autoClaimToday({}), null)
    assert.equal(await I.autoClaimToday(null), null)
  } finally {
    if (saved === undefined) delete process.env.RACCOON_AUTO_CLAIM
    else process.env.RACCOON_AUTO_CLAIM = saved
  }
})

test("check-in falls back from silent auto-claim to the visible claim page", () => {
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  const calls = src.match(/return \(await autoClaimToday\(a\)\) \|\| \(await captchaCheckIn\(a\)\)/g) ?? []
  assert.equal(calls.length, 2)
  assert.match(src, /import \{ autoDailyClaim \} from "\.\/auto-claim\.mjs"/)
  assert.match(src, /function autoClaimToday\(a\)/)
})

test("browser args: Edge compat-layer relaunch stays off and a fresh profile stays off sync", () => {
  const args = A.browserArgs(D, 9461, "C:\\tmp\\raccoon-profile")
  assert.ok(args.includes("--headless=new"))
  assert.ok(args.includes("--remote-debugging-port=9461"))
  assert.ok(args.includes("--user-data-dir=C:\\tmp\\raccoon-profile"))
  assert.ok(args.includes("--edge-skip-compat-layer-relaunch"))
  assert.ok(args.includes("--disable-sync"))
  assert.ok(args.includes("--user-agent=" + D.userAgent))
  assert.ok(args.includes("about:blank"))
})

test("attachTarget: an exited spawn pid does not fail while the browser still answers on its port", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/x" }]))
    } else {
      res.writeHead(404)
      res.end("{}")
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  try {
    const ws = await A.attachTarget(port, { spawnError: null, exitedAt: Date.now() - 60_000 })
    assert.equal(ws, "ws://127.0.0.1:1/devtools/page/x")
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("attachTarget: an exited pid with no target behind it fails fast", async () => {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const t0 = Date.now()
  await assert.rejects(
    () => A.attachTarget(port, { spawnError: null, exitedAt: Date.now() - 10_000 }),
    /browser exited before debugging target appeared/,
  )
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`)
  await assert.rejects(
    () => A.attachTarget(port, { spawnError: new Error("ENOENT"), exitedAt: 0 }),
    /browser failed to start: ENOENT/,
  )
})
