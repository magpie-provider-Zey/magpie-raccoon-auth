import assert from "node:assert/strict"
import { createDecipheriv } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { _internal as I } from "../index.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const fakeJwt = (claims) => `eyJhbGciOiJIUzI1NiJ9.${b64url(claims)}.c2ln`

test("stripBearer, decodeJwtClaims, jwtExpiryMs and identity helpers", () => {
  assert.equal(I.stripBearer("Bearer abc.def.ghi"), "abc.def.ghi")
  assert.equal(I.stripBearer(" bearer  tok "), "tok")
  assert.equal(I.stripBearer(null), "")
  const claims = I.decodeJwtClaims(fakeJwt({ sub: "u1", exp: 1700000000, name: "Alice" }))
  assert.equal(claims.sub, "u1")
  assert.equal(I.jwtExpiryMs(fakeJwt({ exp: 1700000000 })), 1700000000000)
  assert.equal(I.jwtExpiryMs("bad"), 0)
  assert.equal(I.decodeJwtClaims("not-a-jwt"), null)
  assert.equal(I.decodeJwtClaims("a.%%%.c"), null)
  assert.equal(I.decodeJwtClaims(fakeJwt(["array"])), null)
  assert.equal(I.hexIdToDecimal("0x1a"), "26")
  assert.equal(I.hexIdToDecimal("0xFF"), "255")
  assert.equal(I.hexIdToDecimal("xyz"), "")
  assert.equal(I.hexIdToDecimal(""), "")
  assert.equal(I.extractUserId({ sid: "0x10", iss: "0x20", sub: "sub1" }), "16")
  assert.equal(I.extractUserId({ sub: "sub1", id: "id1" }), "sub1")
  assert.equal(I.extractUserId({ user_id: "u9" }), "u9")
  assert.equal(I.extractUserId(null), "")
  assert.equal(I.extractDisplayName({ name: " Alice " }), "Alice")
  assert.equal(I.extractDisplayName({}), "")
})

test("splitPhone: accepts listed nation codes, default mainland and rejects others", () => {
  assert.deepEqual(I.splitPhone("13800138000"), { nation: "+86", phone: "13800138000" })
  assert.deepEqual(I.splitPhone("138-0013-8000"), { nation: "+86", phone: "13800138000" })
  assert.deepEqual(I.splitPhone("+86 13800138000"), { nation: "+86", phone: "13800138000" })
  assert.deepEqual(I.splitPhone("+852 12345678"), { nation: "+852", phone: "12345678" })
  assert.deepEqual(I.splitPhone("+85312345678"), { nation: "+853", phone: "12345678" })
  assert.deepEqual(I.splitPhone("+8112345678"), { nation: "+81", phone: "12345678" })
  assert.throws(() => I.splitPhone("+4412345678"), /只支持.*不支持 \+4412345678/)
  assert.throws(() => I.splitPhone("12345"), /手机号格式不正确/)
  assert.throws(() => I.splitPhone("+86123"), /手机号格式不正确/)
  assert.throws(() => I.splitPhone(""), /手机号格式不正确/)
})

test("encryptCredential: AES-CFB roundtrip, random IV and invalid key length", () => {
  const key = "senseraccoon2023"
  const enc1 = I.encryptCredential("13800138000")
  const enc2 = I.encryptCredential("13800138000")
  assert.notEqual(enc1, enc2)
  const raw = Buffer.from(enc1, "base64")
  const decipher = createDecipheriv("aes-128-cfb", Buffer.from(key, "utf8"), raw.subarray(0, 16))
  const plain = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8")
  assert.equal(plain, "13800138000")
  const enc32 = I.encryptCredential("pw", "0123456789abcdef0123456789abcdef")
  const raw32 = Buffer.from(enc32, "base64")
  const dec32 = createDecipheriv("aes-256-cfb", Buffer.from("0123456789abcdef0123456789abcdef", "utf8"), raw32.subarray(0, 16))
  assert.equal(Buffer.concat([dec32.update(raw32.subarray(16)), dec32.final()]).toString("utf8"), "pw")
  assert.throws(() => I.encryptCredential("pw", "short"), /INVALID_ENCRYPTION_CONFIG/)
})

test("sameAccount: matches uid, falls back to accountId vs read name, and protects unknown identities", () => {
  assert.equal(I.sameAccount({ uid: "1" }, { uid: "1" }), true)
  assert.equal(I.sameAccount({ uid: "1" }, { uid: "2" }), false)
  assert.equal(I.sameAccount({ uid: "1" }, { uid: "" }), false)
  assert.equal(I.sameAccount({ accountId: "Alice" }, { name: "Alice" }), true)
  assert.equal(I.sameAccount({ accountId: "Alice" }, { name: "Bob" }), false)
  assert.equal(I.sameAccount({}, { uid: "1" }), true)
  assert.equal(I.sameAccount({ uid: "1" }, null), false)
})

test("parseCallbackInput: JSON pair, raw JWT, callback URL and failure paths", () => {
  assert.deepEqual(I.parseCallbackInput('{"access_token":"Bearer a.b.c","refresh_token":"r1"}'), {
    direct: { access: "a.b.c", refresh: "r1" },
  })
  assert.deepEqual(I.parseCallbackInput("a.b.c"), { direct: { access: "a.b.c", refresh: "" } })
  assert.deepEqual(I.parseCallbackInput("office-raccoon://auth/callback?code=abc&state=st", "st"), { code: "abc" })
  assert.throws(() => I.parseCallbackInput(""), /请输入回调链接或 Token/)
  assert.throws(() => I.parseCallbackInput('{"refresh_token":"r"}'), /缺少 access_token/)
  assert.throws(() => I.parseCallbackInput("office-raccoon://auth/callback?state=st", "st"), /缺少授权码/)
  assert.throws(() => I.parseCallbackInput("office-raccoon://auth/callback?code=abc&state=other", "st"), /state 不匹配/)
  assert.throws(() => I.parseCallbackInput("not a url"), /无效的回调链接/)
  assert.throws(() => I.parseCallbackInput("{bad json"), SyntaxError)
})

test("desktopAuthCandidates: env override, Windows and macOS layout order", () => {
  assert.deepEqual(I.desktopAuthCandidates("H", "win32", { RACCOON_BOX_AGENT_CONFIG_DIR: " C:/custom " }), [
    join("C:/custom", "auth.json"),
  ])
  const win = I.desktopAuthCandidates("H", "win32", { APPDATA: "A" })
  assert.equal(win[0], join("H", ".office-raccoon", "agent", "config", "auth.json"))
  assert.equal(win[1], join("A", "office-raccoon", "agent", "config", "auth.json"))
  assert.equal(win[2], join("H", ".box-agent", "config", "auth.json"))
  const mac = I.desktopAuthCandidates("H", "darwin", {})
  assert.equal(mac[0], join("H", "Library", "Application Support", "office-raccoon", "agent", "config", "auth.json"))
  assert.equal(mac[1], join("H", ".box-agent", "config", "auth.json"))
})

test("renewToken: concurrent callers share one refresh (single-flight) and cache the result", async () => {
  I.renewing.clear()
  I.renewed.clear()
  const original = globalThis.fetch
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  globalThis.fetch = async (url) => {
    calls++
    assert.match(String(url), /\/refresh$/)
    await gate
    const access = fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600, name: "Alice" })
    return new Response(JSON.stringify({ data: { access_token: access, refresh_token: "r2" } }), { status: 200 })
  }
  try {
    const saved = []
    const auth = { refresh: "r1", access: "old", expires: 1, uid: "u1" }
    const p1 = I.renewToken(auth, async (b) => saved.push(b))
    const p2 = I.renewToken(auth, async (b) => saved.push(b))
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(calls, 1)
    release()
    const [one, two] = await Promise.all([p1, p2])
    assert.equal(one.access, two.access)
    assert.equal(one.refresh, "r2")
    assert.equal(one.uid, "u1")
    assert.equal(saved.length, 2)
    const three = await I.renewToken(auth, async () => {})
    assert.equal(calls, 1)
    assert.equal(three.access, one.access)
  } finally {
    globalThis.fetch = original
  }
})

test("renewToken: 4xx marks expired, failure is not cached and message is redacted", async () => {
  I.renewing.clear()
  I.renewed.clear()
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    if (calls === 1) {
      return new Response(JSON.stringify({ message: "refresh refused refresh-secret-123456" }), { status: 400 })
    }
    const access = fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600 })
    return new Response(JSON.stringify({ data: { access_token: access, refresh_token: "r3" } }), { status: 200 })
  }
  try {
    const auth = { refresh: "refresh-secret-123456", access: "old" }
    await assert.rejects(
      () => I.renewToken(auth),
      (err) => {
        assert.equal(err.signIn, "expired")
        assert.equal(err.message.includes("refresh-secret-123456"), false)
        assert.match(err.message, /刷新 Token 失败/)
        return true
      },
    )
    assert.equal(I.renewing.has("refresh-secret-123456"), false)
    assert.equal(I.renewed.has("refresh-secret-123456"), false)
    const next = await I.renewToken(auth)
    assert.equal(calls, 2)
    assert.equal(next.refresh, "r3")
  } finally {
    globalThis.fetch = original
  }
})

test("renewToken: 5xx does not mark expired; missing access token marks expired", async () => {
  I.renewing.clear()
  I.renewed.clear()
  const original = globalThis.fetch
  let mode = "500"
  globalThis.fetch = async () => {
    if (mode === "500") return new Response("server down", { status: 500 })
    return new Response(JSON.stringify({ data: { refresh_token: "r-new" } }), { status: 200 })
  }
  try {
    await assert.rejects(
      () => I.renewToken({ refresh: "r-x", access: "old" }),
      (err) => {
        assert.equal(err.signIn, undefined)
        return true
      },
    )
    mode = "200"
    await assert.rejects(
      () => I.renewToken({ refresh: "r-x", access: "old" }),
      (err) => {
        assert.equal(err.signIn, "expired")
        assert.match(err.message, /未返回新 Token/)
        return true
      },
    )
  } finally {
    globalThis.fetch = original
  }
})

test("dailyClaimOf: only enabled daily_point_claim with claimable/claimed", () => {
  assert.equal(I.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimable" } }), "claimable")
  assert.equal(I.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimed" } }), "claimed")
  assert.equal(I.dailyClaimOf({ daily_point_claim: { enabled: true, status: "other" } }), "")
  assert.equal(I.dailyClaimOf({ daily_point_claim: { enabled: false, status: "claimable" } }), "")
  assert.equal(I.dailyClaimOf({ daily_point_claim: null }), "")
  assert.equal(I.dailyClaimOf(null), "")
})

test("beijingTodayKey: crosses the day at 16:00 UTC", () => {
  assert.equal(I.beijingTodayKey(Date.UTC(2026, 11, 17, 15, 59, 59)), "2026-12-17")
  assert.equal(I.beijingTodayKey(Date.UTC(2026, 11, 17, 16, 0, 0)), "2026-12-18")
})

test("claimPageOpenDue: any hour, six-hour gaps since open or view", () => {
  const at = (utcHour, utcMinute = 0) => Date.UTC(2026, 11, 17, utcHour, utcMinute)
  // the check-in after Beijing midnight (16:00 UTC) is the one that falls
  // back to the claim page, so no hour gate stands in its way
  assert.equal(I.claimPageOpenDue(at(16, 10)), true)
  assert.equal(I.claimPageOpenDue(at(21, 0)), true)
  assert.equal(I.claimPageOpenDue(at(14, 59)), true)
  const now = at(22, 0)
  const sixHours = 6 * 60 * 60 * 1000
  assert.equal(I.claimPageOpenDue(now, now - sixHours + 1, 0), false)
  assert.equal(I.claimPageOpenDue(now, 0, now - sixHours + 1), false)
  assert.equal(I.claimPageOpenDue(now, now - sixHours, now - sixHours), true)
  assert.equal(I.claimPageOpenDue(now, 0, 0), true)
})

test("claimAutoOpenEnabled: default on, explicit env off values disable", () => {
  assert.equal(I.claimAutoOpenEnabled({}), true)
  assert.equal(I.claimAutoOpenEnabled({ RACCOON_CLAIM_PAGE_AUTO_OPEN: "1" }), true)
  assert.equal(I.claimAutoOpenEnabled({ RACCOON_CLAIM_PAGE_AUTO_OPEN: "true" }), true)
  for (const off of ["0", "false", "off", "no", " OFF "]) {
    assert.equal(I.claimAutoOpenEnabled({ RACCOON_CLAIM_PAGE_AUTO_OPEN: off }), false)
  }
  const due = Date.UTC(2026, 11, 17, 22, 0)
  assert.equal(I.shouldAutoOpenClaimPage(due, 0, 0, {}), true)
  assert.equal(I.shouldAutoOpenClaimPage(due, 0, 0, { RACCOON_CLAIM_PAGE_AUTO_OPEN: "0" }), false)
  assert.equal(I.shouldAutoOpenClaimPage(Date.UTC(2026, 11, 17, 16, 10), 0, 0, {}), true)
  assert.equal(I.shouldAutoOpenClaimPage(Date.UTC(2026, 11, 17, 16, 10), 0, Date.UTC(2026, 11, 17, 15, 0), {}), false)
})

test("captchaCheckIn: reports captcha honestly and its text survives magpie's checkinReason", async () => {
  let calls = 0
  const opened = await I.captchaCheckIn({ access: "tok" }, async (getToken) => {
    calls++
    assert.equal(getToken(), "tok")
    return { url: "http://127.0.0.1:3470/?k=abcdef0123456789ab", opened: true }
  })
  assert.equal(calls, 1)
  assert.equal(opened.outcome, "captcha")
  assert.match(opened.message, /今日每日积分待领取/)
  assert.match(opened.message, /领取页已在浏览器打开/)
  assert.ok(Date.parse(opened.until) > Date.now())

  const notOpened = await I.captchaCheckIn({ access: "tok" }, async () => ({
    url: "http://127.0.0.1:3470/?k=abcdef0123456789ab",
    opened: false,
  }))
  assert.equal(notOpened.outcome, "captcha")
  assert.match(notOpened.message, /也可在 magpie 小浣熊卡片点「领取每日积分」/)

  const noPage = await I.captchaCheckIn({ access: "tok" }, async () => ({ url: "", opened: false }))
  assert.equal(noPage.outcome, "captcha")
  assert.match(noPage.message, /也可在 magpie 小浣熊卡片点「领取每日积分」/)

  // magpie's check-in alert drops every url, ip and host and cuts the line at
  // 100 letters (checkinReason): after that scrub the message must have
  // nothing dangling and must lose none of its hint.
  for (const out of [opened, notOpened, noPage]) {
    assert.equal(/127\.0\.0\.1|localhost|[?&]k=|领取页：/.test(out.message), false, out.message)
    const scrubbed = out.message
      .replace(/["'“‘(（<]?[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>“”‘’（）()，。；：、！？]*["'”’)）>]?/g, "")
      .replace(/\s+/g, " ")
      .trim()
    assert.ok([...scrubbed].length <= 100, `runes=${[...scrubbed].length}: ${scrubbed}`)
    assert.match(scrubbed, /今日每日积分待领取/)
  }
})

test("claimPageUrl: auto-open switch off never calls the browser; stub page still returns url", async () => {
  const previous = process.env.RACCOON_CLAIM_PAGE_AUTO_OPEN
  process.env.RACCOON_CLAIM_PAGE_AUTO_OPEN = "0"
  try {
    let opened = 0
    const page = await I.claimPageUrl(
      () => "tok",
      async () => "http://127.0.0.1:3470/?k=abcdef0123456789ab",
      () => {
        opened++
        return true
      },
    )
    assert.deepEqual(page, { url: "http://127.0.0.1:3470/?k=abcdef0123456789ab", opened: false })
    assert.equal(opened, 0)
    const empty = await I.claimPageUrl(() => "tok", async () => "", () => true)
    assert.deepEqual(empty, { url: "", opened: false })
    const broken = await I.claimPageUrl(
      () => "tok",
      async () => {
        throw new Error("boom")
      },
      () => true,
    )
    assert.deepEqual(broken, { url: "", opened: false })
  } finally {
    if (previous === undefined) delete process.env.RACCOON_CLAIM_PAGE_AUTO_OPEN
    else process.env.RACCOON_CLAIM_PAGE_AUTO_OPEN = previous
  }
})

test("claimPageHtml: contains loopback key, scene ids and SDK; contains no token", () => {
  const html = I.claimPageHtml("abcdef0123456789ab")
  assert.equal(html.includes('KEY = "abcdef0123456789ab"'), true)
  assert.equal(html.includes("1pkmy0x3"), true)
  assert.equal(html.includes("hk1r5l"), true)
  assert.equal(html.includes("AliyunCaptcha.js"), true)
  assert.equal(html.includes("fetch('/claim?k=' + KEY"), true)
  assert.equal(html.includes("Bearer"), false)
  assert.equal(html.includes("access_token"), false)
})

test("claim page port/key persistence: saves, validates and rejects malformed files", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-claim-"))
  const previous = process.env.RACCOON_TOP_BALANCE_FILE
  process.env.RACCOON_TOP_BALANCE_FILE = join(dir, "top.json")
  try {
    assert.equal(I.claimPageFile(), join(dir, "raccoon-claim-page.json"))
    assert.equal(I.readClaimPageSaved(), null)
    I.saveClaimPage(3470, "0123456789abcdef01")
    assert.deepEqual(I.readClaimPageSaved(), { port: 3470, key: "0123456789abcdef01" })

    writeFileSync(join(dir, "raccoon-claim-page.json"), JSON.stringify({ port: 80, key: "0123456789abcdef01" }))
    assert.equal(I.readClaimPageSaved(), null)
    writeFileSync(join(dir, "raccoon-claim-page.json"), JSON.stringify({ port: 3470, key: "short" }))
    assert.equal(I.readClaimPageSaved(), null)
    writeFileSync(join(dir, "raccoon-claim-page.json"), "not json")
    assert.equal(I.readClaimPageSaved(), null)
  } finally {
    if (previous === undefined) delete process.env.RACCOON_TOP_BALANCE_FILE
    else process.env.RACCOON_TOP_BALANCE_FILE = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
