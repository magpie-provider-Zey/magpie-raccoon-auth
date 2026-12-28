// raccoon-auto-claim.mjs
// Silent daily-claim captcha mint + claim for SenseTime Raccoon (xiaohuanxiong.com).
//
// Why this exists: Raccoon's daily 300 credits are claimed by hand since
// 2026-12-09. POST /api/web/points/v2/daily-claim/prepare returns a claim_token,
// then the client must answer Aliyun Captcha 2.0 scene 1pkmy0x3 (prefix
// hk1r5l) and POST /api/web/points/v2/daily-claim with
// { claim_token, captcha_param }.
//
// Scene 1pkmy0x3 is configured as TRACELESS (无痕验证). On the first click the
// SDK produces a traceless ticket in ~40ms without any challenge; Raccoon's
// backend rejects that ticket with 1000201 captcha_invalid. Returning
// { captchaResult:false, bizResult:false } from the first captchaVerifyCallback
// makes the SDK fall into its second step: a slide-to-the-right bar
// (.aliyunCaptcha-sliding-slider). Dragging the handle to the right edge with
// a dense human-like trajectory makes the SDK call captchaVerifyCallback a
// second time with the slider-certified ticket (~2.6KB, data ~1.2KB), which
// Raccoon accepts.
//
// Tested 2026-12-17 on Windows with Edge 159 --headless=new + CDP mouse events:
// 2nd attempt (91 drag points) -> cb#2 len=2598 -> daily-claim HTTP 409
// code=1000204 already_claimed (the claimed account proves acceptance).
//
// Dependencies: Node >= 22 / Bun globals (fetch, WebSocket) + node:child_process,
// node:fs, node:os, node:path. No npm packages. Runs on the official origin
// (Aliyun validates the domain) without any account credentials; the token is
// only sent from Node to the Raccoon API, never into the browser.

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { get as httpGet } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const RACCOON_CLAIM_DEFAULTS = {
  origin: "https://www.xiaohuanxiong.com",
  pagePath: "/work?lang=zh",
  sceneId: "1pkmy0x3",
  prefix: "hk1r5l",
  preparePath: "/api/web/points/v2/daily-claim/prepare",
  claimPath: "/api/web/points/v2/daily-claim",
  // Desktop UA matching the installed Edge; never leave HeadlessChrome in it.
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
  maxTries: 4,
  totalTimeoutMs: 90_000,
  sdkWaitMs: 15_000,
  instanceWaitMs: 8_000,
  sliderWaitMs: 15_000,
  sliderSettleMs: 250,
  dragResultWaitMs: 8_000,
  retrySettleMs: 700,
  apiTimeoutMs: 20_000,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Serialize browser runs: two concurrent check-ins must not fight over a
// captcha instance (and Aliyun scores concurrent sessions worse).
let chain = Promise.resolve()
function withLock(fn) {
  const p = chain.then(fn, fn)
  chain = p.then(
    () => {},
    () => {},
  )
  return p
}

// Resolve the Edge/Chrome binary. Edge is on every Windows 10/11 box.
export function findBrowser(explicit) {
  const candidates = [
    explicit,
    process.env.RACCOON_CAPTCHA_BROWSER,
    process.env.EDGE_PATH,
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c
    } catch {}
  }
  throw new Error("raccoon-auto-claim: no Chromium/Edge binary found (set RACCOON_CAPTCHA_BROWSER)")
}

// ---- page scripts -----------------------------------------------------------

function buildSetupJs(o) {
  const prefix = JSON.stringify(o.prefix)
  return `(() => {
    window.__calls = 0; window.__param = ''; window.__done = false;
    window.__err = ''; window.__sdkReady = false; window.__sdkLoading = false;
    window.__inst = false; window.__sliderSeen = false;
    for (const id of ['capbtn', 'cap']) { const el = document.getElementById(id); if (el) el.remove(); }
    const btn = document.createElement('button');
    btn.id = 'capbtn'; btn.textContent = 'claim';
    btn.style.cssText = 'position:fixed;left:220px;top:300px;z-index:2147483647;width:120px;height:40px;background:#f00;color:#fff';
    document.body.appendChild(btn);
    const host = document.createElement('div');
    host.id = 'cap'; host.style.cssText = 'position:fixed;left:220px;top:350px;z-index:2147483647';
    document.body.appendChild(host);
    window.AliyunCaptchaConfig = {region: 'cn', prefix: ${prefix}};
    window.__sliderTimer = setInterval(() => {
      const el = document.getElementById('aliyunCaptcha-sliding-slider') || document.querySelector('.aliyunCaptcha-sliding-slider');
      if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) window.__sliderSeen = true; }
    }, 100);
    return true;
  })()`
}

const LOAD_SDK_JS = `(() => {
  if (window.__sdkLoading) return true;
  window.__sdkLoading = true;
  const s = document.createElement('script');
  s.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  s.onload = () => { window.__sdkReady = true; };
  s.onerror = () => { window.__err = 'sdk_load_failed'; };
  document.head.appendChild(s);
  return true;
})()`

function buildInitJs(o) {
  const scene = JSON.stringify(o.sceneId)
  return `(() => {
    try {
      window.initAliyunCaptcha({
        SceneId: ${scene}, mode: 'popup', element: '#cap', button: '#capbtn', language: 'cn',
        slideStyle: {width: 320, height: 40},
        getInstance(instance) { window.__inst = !!instance; },
        captchaVerifyCallback(param) {
          window.__calls++;
          // First callback is the TRACELESS ticket: refuse it to force the slider.
          // Only the callback after the slider has actually been shown is accepted.
          if (!window.__sliderSeen) {
            return Promise.resolve({captchaResult: false, bizResult: false});
          }
          window.__param = param; window.__done = true;
          return Promise.resolve({captchaResult: true, bizResult: true});
        },
        onBizResultCallback() {},
        onError(e) { window.__err = String(e); },
        onClose() {},
      });
      return true;
    } catch (e) { window.__err = String(e); return false; }
  })()`
}

const FIND_SLIDER_JS = `(() => {
  const pick = (id, cls) => document.getElementById(id) || document.querySelector(cls);
  const el = pick('aliyunCaptcha-sliding-slider', '.aliyunCaptcha-sliding-slider');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r || r.width <= 0 || r.height <= 0) return null;
  const track = pick('aliyunCaptcha-sliding-text-box', '.aliyunCaptcha-sliding-text-box')
    || pick('aliyunCaptcha-sliding-body', '.aliyunCaptcha-sliding-body')
    || pick('aliyunCaptcha-sliding-wrapper', '.aliyunCaptcha-sliding-wrapper');
  const tr = track ? track.getBoundingClientRect() : null;
  let dist = 320;
  if (tr && tr.width > 0) dist = (tr.x + tr.width) - (r.x + r.width);
  if (!(dist > 0)) return null;
  return { sx: r.x + r.width / 2, sy: r.y + r.height / 2, dist: dist };
})()`

// Human drag trajectory: easeInOutCubic, 3-cycle sine wobble on y, a short
// pause past 55%, small final correction, ~90-115 mousemove points over
// 800-1200ms (dense enough that the slider ticket data is accepted by the
// upstream verifier; a sparse 30-point drag produces a ticket that is rejected).
export function humanDragSteps(sx, sy, dist, rand = Math.random) {
  const rnd = (a, b) => a + rand() * (b - a)
  const totalMS = Math.floor(rnd(800, 1200))
  let elapsed = 0
  let pending = 0
  let paused = false
  const steps = []
  for (;;) {
    const p = Math.min(1, elapsed / totalMS)
    let e
    if (p < 0.5) e = 4 * p * p * p
    else {
      const q = -2 * p + 2
      e = 1 - (q * q * q) / 2
    }
    let x = sx + dist * e
    if (p > 0.96) x = rand() < 0.5 ? sx + dist : sx + dist - rnd(0.5, 1.5)
    const y = sy + Math.sin(p * Math.PI * 3) * rnd(0.6, 1.8)
    let delayMS = pending
    if (!paused && p > 0.55) {
      paused = true
      delayMS += Math.floor(rnd(35, 75))
    }
    steps.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, delay: delayMS })
    if (p >= 1) break
    pending = Math.floor(rnd(7, 13))
    elapsed += pending
  }
  return steps
}

// ---- CDP plumbing -----------------------------------------------------------

class CdpPage {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 1
    this.pending = new Map()
    this.ready = new Promise((ok, fail) => {
      this.ws.addEventListener("open", ok, { once: true })
      this.ws.addEventListener("error", () => fail(new Error("cdp ws error")), { once: true })
    })
    this.ws.addEventListener("message", (e) => {
      let m
      try {
        m = JSON.parse(e.data)
      } catch {
        return
      }
      if (m.id && this.pending.has(m.id)) {
        const { ok, fail } = this.pending.get(m.id)
        this.pending.delete(m.id)
        if (m.error) fail(new Error(`cdp ${m.error.message || JSON.stringify(m.error)}`))
        else ok(m.result)
      }
    })
  }
  send(method, params = {}) {
    return new Promise((ok, fail) => {
      const id = this.seq++
      this.pending.set(id, { ok, fail })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        this.pending.delete(id)
        fail(e)
      }
    })
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (r?.exceptionDetails) {
      throw new Error("page eval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || "error").slice(0, 200))
    }
    return r?.result?.value
  }
  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

// browserArgs is the hidden browser's command line. Edge on Windows can
// re-launch itself into a new process and exit the one spawn returned
// (msRelaunchNoCompatLayer), losing that pid's debugging port and handing
// the browser to a new pid; --edge-skip-compat-layer-relaunch is what
// Playwright passes to stop it. --disable-sync keeps a fresh profile from
// opening Edge's sync confirmation page instead of about:blank.
function browserArgs(o, port, profile) {
  return [
    "--headless=new",
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + profile,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--edge-skip-compat-layer-relaunch",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1280,900",
    "--lang=zh-CN",
    "--user-agent=" + o.userAgent,
    "about:blank",
  ]
}

function localJson(port, path = "/json/list") {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: "127.0.0.1", port, path, timeout: 2000 }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        body += chunk
        if (body.length > 1_000_000) req.destroy()
      })
      res.on("end", () => {
        try {
          resolve(JSON.parse(body))
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on("timeout", () => req.destroy(new Error("cdp list timeout")))
    req.on("error", reject)
  })
}

// attachTarget waits for the page target of the browser on port. state
// carries what the spawned process did: spawnError, and exitedAt when it
// exited. Edge can hand a fresh profile to a new process and exit the first
// pid while the browser still comes up on the same port, so an exited child
// is only taken as a dead browser once no target has answered for
// EXIT_GRACE_MS after it went.
const ATTACH_POLL_MS = 300
const ATTACH_TRIES = 75
const EXIT_GRACE_MS = 5000

function attachTarget(port, state = {}) {
  return new Promise((resolve, reject) => {
    void (async () => {
      for (let i = 0; i < ATTACH_TRIES; i++) {
        if (state.spawnError) {
          return reject(new Error("browser failed to start: " + (state.spawnError.message || String(state.spawnError))))
        }
        try {
          const list = await localJson(port)
          const target = Array.isArray(list) ? list.find((x) => x.type === "page") : null
          if (target?.webSocketDebuggerUrl) return resolve(target.webSocketDebuggerUrl)
        } catch {}
        if (state.exitedAt && Date.now() - state.exitedAt > EXIT_GRACE_MS) {
          return reject(new Error("browser exited before debugging target appeared"))
        }
        await sleep(ATTACH_POLL_MS)
      }
      reject(new Error("browser debugging target did not appear"))
    })()
  })
}

// closeBrowser asks the browser listening on port to quit through DevTools
// (Browser.close). When Edge re-launched itself the pid spawn returned is
// not the browser's, so taskkill on it kills nothing and the browser keeps
// its port and profile; Browser.close finds the browser by its port instead.
async function closeBrowser(port) {
  let ver = null
  try {
    ver = await localJson(port, "/json/version")
  } catch {
    return false
  }
  const wsUrl = ver?.webSocketDebuggerUrl
  if (!wsUrl) return false
  try {
    const ws = new WebSocket(wsUrl)
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500)
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer)
          resolve(true)
        },
        { once: true },
      )
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer)
          resolve(false)
        },
        { once: true },
      )
    })
    if (!opened) {
      try {
        ws.close()
      } catch {}
      return false
    }
    try {
      ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    } catch {}
    await sleep(350)
    try {
      ws.close()
    } catch {}
    return true
  } catch {
    return false
  }
}

// ---- captcha mint -----------------------------------------------------------

/**
 * Mint a slider-certified Aliyun captchaVerifyParam in a hidden headless
 * browser on the official Raccoon origin. No account credentials go to the
 * browser. Returns the JSON string to submit as `captcha_param`.
 *
 * @param {Partial<typeof RACCOON_CLAIM_DEFAULTS> & { browserPath?: string, onLog?: (s: string) => void }} opts
 * @returns {Promise<{ param: string, attempts: number }>}
 */
export async function mintCaptchaParam(opts = {}) {
  const o = { ...RACCOON_CLAIM_DEFAULTS, ...opts }
  const log = typeof o.onLog === "function" ? o.onLog : () => {}
  const browserPath = findBrowser(o.browserPath)
  return await withLock(() => mintLocked(o, browserPath, log))
}

async function mintLocked(o, browserPath, log) {
  const profile = mkdtempSync(join(tmpdir(), "raccoon-claim-captcha-"))
  const port = 9400 + Math.floor(Math.random() * 500)
  const args = browserArgs(o, port, profile)
  const child = spawn(browserPath, args, { stdio: "ignore", windowsHide: true })
  const state = { spawnError: null, exitedAt: 0 }
  child.on("error", (e) => {
    state.spawnError = e
  })
  child.on("exit", () => {
    if (!state.exitedAt) state.exitedAt = Date.now()
  })
  let page = null
  const cleanup = async () => {
    try {
      page?.close()
    } catch {}
    // Close the browser by its port first: Edge may have re-launched itself
    // under a new pid, and child.pid alone would leave the browser, its port
    // and its profile behind.
    const closed = await closeBrowser(port)
    if (closed) await sleep(250)
    try {
      if (child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    } catch {}
    try {
      child.kill()
    } catch {}
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    } catch {}
  }

  const deadline = Date.now() + o.totalTimeoutMs
  try {
    const wsUrl = await attachTarget(port, state)
    page = new CdpPage(wsUrl)
    await page.ready
    await page.send("Page.enable")
    await page.send("Runtime.enable")

    const mouse = (type, x, y, button = "none", buttons = 0, clickCount = 0) =>
      page.send("Input.dispatchMouseEvent", { type, x, y, button, buttons, clickCount })
    const clickAt = async (x, y) => {
      await mouse("mouseMoved", x, y)
      await mouse("mousePressed", x, y, "left", 1, 1)
      await sleep(25 + Math.random() * 35)
      await mouse("mouseReleased", x, y, "left", 0, 1)
    }
    const waitFor = async (expr, timeoutMs, step = 150) => {
      const until = Math.min(deadline, Date.now() + timeoutMs)
      while (Date.now() < until) {
        try {
          if (await page.eval(expr)) return true
        } catch {}
        await sleep(step)
      }
      return false
    }
    const dragHuman = async (g) => {
      const rnd = (a, b) => a + Math.random() * (b - a)
      await mouse("mouseMoved", g.sx - rnd(20, 40), g.sy + rnd(-6, 6))
      await sleep(Math.floor(rnd(60, 140)))
      await mouse("mouseMoved", g.sx + rnd(-1, 1), g.sy + rnd(-1, 1))
      await sleep(Math.floor(rnd(40, 120)))
      await mouse("mousePressed", g.sx, g.sy, "left", 1, 1)
      await sleep(Math.floor(rnd(40, 100)))
      const steps = humanDragSteps(g.sx, g.sy, g.dist)
      let lastX = g.sx
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i]
        if (i > 0 && st.delay > 0) await sleep(st.delay)
        await mouse("mouseMoved", st.x, st.y, "left", 1, 0)
        lastX = st.x
      }
      await sleep(Math.floor(rnd(30, 90)))
      await mouse("mouseReleased", lastX, g.sy, "left", 0, 1)
      return steps.length
    }

    let lastError = "captcha mint failed"
    for (let attempt = 1; attempt <= o.maxTries; attempt++) {
      if (Date.now() >= deadline - 1500) {
        lastError = "total timeout"
        break
      }
      try {
        const nav = await page.send("Page.navigate", { url: o.origin + o.pagePath })
        if (nav?.errorText) throw new Error("navigate: " + nav.errorText)
        // Wait for a usable document. The SPA may redirect /work -> /work/home.
        if (!(await waitFor("document.readyState !== 'loading' && !!document.body", 12_000))) {
          throw new Error("page body never appeared")
        }
        await page.eval(buildSetupJs(o))
        await page.eval(LOAD_SDK_JS)
        if (!(await waitFor("window.__sdkReady === true", o.sdkWaitMs))) {
          const err = await page.eval("window.__err || ''")
          throw new Error("captcha SDK failed to load" + (err ? ": " + err : ""))
        }
        const initOk = await page.eval(buildInitJs(o))
        if (initOk !== true) throw new Error("initAliyunCaptcha threw")
        if (!(await waitFor("window.__inst === true", o.instanceWaitMs))) {
          throw new Error("captcha instance never became ready")
        }
        await sleep(400)
        const rect = JSON.parse(await page.eval("JSON.stringify(document.getElementById('capbtn').getBoundingClientRect())"))
        const bx = rect.x + rect.width / 2
        const by = rect.y + rect.height / 2
        await clickAt(bx, by)

        // First callback refuses the traceless ticket -> SDK renders the slider.
        let geom = null
        const sliderUntil = Math.min(deadline, Date.now() + o.sliderWaitMs)
        let reclicked = false
        while (Date.now() < sliderUntil) {
          const g = await page.eval(FIND_SLIDER_JS)
          if (g && g.dist > 0) {
            geom = g
            break
          }
          if (!reclicked && Date.now() > sliderUntil - 12_000 && (await page.eval("window.__calls")) === 0) {
            reclicked = true
            await clickAt(bx, by)
          }
          await sleep(150)
        }
        if (!geom) throw new Error("slider did not appear")
        // Let the popup settle, then re-read geometry so the drag starts at
        // the handle's final (non-animating) position.
        await page.eval("window.__sliderSeen = true")
        await sleep(o.sliderSettleMs)
        const settled = await page.eval(FIND_SLIDER_JS)
        if (settled && settled.dist > 0) geom = settled
        const nsteps = await dragHuman(geom)

        const dragStart = Date.now()
        let dragOk = false
        while (Date.now() < Math.min(deadline, dragStart + o.dragResultWaitMs)) {
          if (await page.eval("window.__done === true")) {
            dragOk = true
            break
          }
          // A rejected drag makes the SDK reset/close the slider within 1-2s;
          // stop waiting early instead of burning the full 8s (a successful
          // callback normally arrives well under 3s).
          if (Date.now() - dragStart > 3000 && !(await page.eval(FIND_SLIDER_JS))) break
          await sleep(150)
        }
        if (!dragOk) {
          const dbg = await page.eval(
            "JSON.stringify({calls:window.__calls,sliderSeen:window.__sliderSeen,err:window.__err})",
          )
          throw new Error("slider not accepted after drag (" + nsteps + " steps) " + dbg)
        }
        const param = String((await page.eval("window.__param")) || "")
        if (param.length < 100 || !param.startsWith("{")) throw new Error("empty captcha param")
        log(`raccoon-auto-claim: captcha minted on attempt ${attempt} (${nsteps} drag steps, ${param.length} chars)`)
        return { param, attempts: attempt }
      } catch (e) {
        lastError = String(e?.message || e)
        log(`raccoon-auto-claim: attempt ${attempt} failed: ${lastError.slice(0, 160)}`)
        if (attempt < o.maxTries) {
          const left = deadline - Date.now()
          if (left > o.retrySettleMs + 2000) await sleep(o.retrySettleMs)
        }
      }
    }
    throw new Error(lastError)
  } finally {
    await cleanup()
  }
}

// ---- claim orchestration ----------------------------------------------------

async function postJson(url, headers, body, timeoutMs) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json = {}
  try {
    json = JSON.parse(text) ?? {}
  } catch {}
  return { http: res.status, json }
}

/**
 * Prepare -> mint captcha -> claim. Retries the whole mint when the backend
 * answers 1000201 captcha_invalid; treats 1000204 / HTTP 409 as already
 * claimed; retries once on an expired claim_token.
 *
 * @param {{
 *   token: string,
 *   origin?: string,
 *   platformHeaders?: Record<string,string>,
 *   browserPath?: string,
 *   totalTimeoutMs?: number,
 *   maxTries?: number,
 *   onLog?: (s: string) => void,
 * }} opts
 * @returns {Promise<{ ok: boolean, status: "claimed"|"already_claimed"|"failed", granted_points?: number, available_points?: number, attempts?: number, http?: number, code?: number, message?: string, error?: string }>}
 */
export async function autoDailyClaim(opts) {
  const o = { ...RACCOON_CLAIM_DEFAULTS, ...opts }
  const log = typeof o.onLog === "function" ? o.onLog : () => {}
  const token = String(o.token || "").replace(/^Bearer\s+/i, "").trim()
  if (!token) return { ok: false, status: "failed", error: "missing access token" }

  const base = String(o.origin || RACCOON_CLAIM_DEFAULTS.origin).replace(/\/+$/, "")
  const headers = {
    Accept: "application/json",
    Authorization: "Bearer " + token,
    "X-Client-Platform": process.platform === "darwin" ? "desktop-mac" : "desktop-windows",
    "X-Client-Version": "v1.0.0",
    "Content-Type": "application/json",
    ...(o.platformHeaders || {}),
  }
  const deadline = Date.now() + o.totalTimeoutMs
  let lastError = ""

  for (let attempt = 1; attempt <= o.maxTries; attempt++) {
    if (Date.now() >= deadline - 3000) {
      lastError = lastError || "total timeout"
      break
    }
    let minted
    try {
      minted = await mintCaptchaParam({
        ...o,
        maxTries: 1, // the outer loop owns the total attempt budget
        totalTimeoutMs: Math.max(15_000, Math.min(o.totalTimeoutMs, deadline - Date.now() - 1500)),
        onLog: log,
      })
    } catch (e) {
      lastError = String(e?.message || e)
      continue
    }

    // prepare right before claim: the claim_token is fresh and the minted
    // captcha param is still hot (single-use, short-lived).
    let prep
    try {
      prep = await postJson(base + o.preparePath, headers, {}, o.apiTimeoutMs)
    } catch (e) {
      lastError = "prepare: " + String(e?.message || e)
      continue
    }
    const prepJson = prep.json || {}
    if (prepJson.code === 1000204 || /already/i.test(String(prepJson.message || ""))) {
      return { ok: true, status: "already_claimed", http: prep.http, code: prepJson.code, message: prepJson.message, attempts: attempt }
    }
    const claimToken = prepJson?.data?.claim_token
    if (prep.http !== 200 || prepJson.code !== 0 || !claimToken) {
      return {
        ok: false,
        status: "failed",
        http: prep.http,
        code: prepJson.code,
        message: String(prepJson.message || ""),
        error: "prepare did not return a claim_token",
        attempts: attempt,
      }
    }

    let claimed
    try {
      claimed = await postJson(
        base + o.claimPath,
        headers,
        { claim_token: claimToken, captcha_param: minted.param },
        o.apiTimeoutMs,
      )
    } catch (e) {
      lastError = "claim: " + String(e?.message || e)
      continue
    }
    const cj = claimed.json || {}
    const data = cj.data || {}
    if (claimed.http === 200 && cj.code === 0 && data.status === "claimed") {
      return {
        ok: true,
        status: "claimed",
        granted_points: Math.floor(Number(data.granted_points) || 0),
        available_points: Math.floor(Number(data.available_points) || 0),
        http: claimed.http,
        code: cj.code,
        attempts: attempt,
      }
    }
    if (cj.code === 1000204 || /already/i.test(String(cj.message || ""))) {
      return { ok: true, status: "already_claimed", http: claimed.http, code: cj.code, message: cj.message, attempts: attempt }
    }
    if (cj.code === 1000201 || /captcha_invalid/i.test(String(cj.message || ""))) {
      lastError = "captcha_invalid (1000201)"
      log(`raccoon-auto-claim: captcha rejected on attempt ${attempt}, minting again`)
      continue
    }
    return {
      ok: false,
      status: "failed",
      http: claimed.http,
      code: cj.code,
      message: String(cj.message || ""),
      error: lastError || "claim failed",
      attempts: attempt,
    }
  }
  return { ok: false, status: "failed", error: lastError || "claim failed" }
}

// Exposed for unit tests.
export const _internal = { buildSetupJs, buildInitJs, FIND_SLIDER_JS, LOAD_SDK_JS, browserArgs, attachTarget, closeBrowser }
