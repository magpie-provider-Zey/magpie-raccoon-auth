import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"

const originalFetch = globalThis.fetch
const originalTop = process.env.RACCOON_TOP_BALANCE_FILE
const originalAuto = process.env.RACCOON_AUTO_CLAIM

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const fakeJwt = (claims) => `eyJhbGciOiJIUzI1NiJ9.${b64url(claims)}.c2ln`

function setup() {
  I.renewed.clear()
  I.renewing.clear()
  I.unsaved.clear()
  I.resetAccountCooldowns()
  const dir = mkdtempSync(join(tmpdir(), "raccoon-renewed-"))
  process.env.RACCOON_TOP_BALANCE_FILE = join(dir, "top.json")
  process.env.RACCOON_AUTO_CLAIM = "0"
  return dir
}

function restore(prevFetch, dir) {
  globalThis.fetch = prevFetch
  if (originalTop === undefined) delete process.env.RACCOON_TOP_BALANCE_FILE
  else process.env.RACCOON_TOP_BALANCE_FILE = originalTop
  if (originalAuto === undefined) delete process.env.RACCOON_AUTO_CLAIM
  else process.env.RACCOON_AUTO_CLAIM = originalAuto
  I.renewed.clear()
  I.renewing.clear()
  I.unsaved.clear()
  if (dir) rmSync(dir, { recursive: true, force: true })
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

function signIn(leftSec) {
  const t = fakeJwt({ iss: "xiaohuanxiong.com/iam", name: "Mason", sub: "u1", exp: Math.floor(Date.now() / 1000) + leftSec })
  return { type: "oauth", access: t, refresh: t, expires: Math.floor(Date.now() / 1000) * 1000 + leftSec * 1000, uid: "u1", accountId: "acct-1", source: "browser" }
}

test("renewToken: the same token back is no renewal — nothing saved, auth.refresh gives none", async () => {
  const dir = setup()
  let refreshCalls = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      refreshCalls++
      const { refresh_token } = JSON.parse(init.body)
      return json({ code: 0, data: { access_token: refresh_token, refresh_token } })
    }
    throw new Error(`unexpected ${url}`)
  }
  try {
    const saved = []
    const hooks = await RaccoonAuthPlugin({ client: { auth: { set: async ({ body }) => saved.push(body) } } })
    const auth = signIn(240)
    assert.equal(await hooks.auth.refresh(auth), undefined)
    assert.equal(refreshCalls, 1)
    assert.deepEqual(saved, [])
  } finally {
    restore(originalFetch, dir)
  }
})

test("renewToken: an expired token handed back as-is ends the sign-in as expired", async () => {
  const dir = setup()
  const settle = [...I.settleMs]
  I.settleMs.length = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      const { refresh_token } = JSON.parse(init.body)
      return json({ code: 0, data: { access_token: refresh_token, refresh_token } })
    }
    throw new Error(`unexpected ${url}`)
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const over = signIn(-5)
    const why = await hooks.auth.refresh(over).then(() => null, (e) => e)
    assert.equal(why?.signIn, "expired")
    assert.match(why.message, /请重新登录/)
  } finally {
    I.settleMs.push(...settle)
    restore(originalFetch, dir)
  }
})

test("usage: a clean read says renewed, so magpie's signed-out mark goes; a failed read keeps it", async () => {
  const dir = setup()
  let balanceOk = true
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/points/v1/balance")) {
      return balanceOk ? json({ code: 0, data: { available_points: 500 } }) : new Response("busy", { status: 503 })
    }
    if (u.includes("/entitlement_info")) return json({ code: 0, data: {} })
    if (u.includes("/points/v2/bills")) return json({ code: 0, data: { items: [], next_cursor: "" } })
    if (u.includes("/setting_info")) return new Response("busy", { status: 503 })
    throw new Error(`unexpected ${u}`)
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: {} })
    const auth = signIn(3600)
    const ok = await hooks.auth.usage(async () => auth)
    assert.equal(ok.error, undefined)
    assert.equal(ok.signIn, "renewed")
    assert.match(String(ok.balance), /500/)

    balanceOk = false
    const failed = await hooks.auth.usage(async () => auth)
    assert.ok(failed.error)
    assert.equal(failed.signIn, "kept")

    const expired = signIn(-5)
    const gone = await hooks.auth.usage(async () => ({ ...expired, refresh: "" }))
    assert.equal(gone.signIn, "expired")
  } finally {
    restore(originalFetch, dir)
  }
})

test("usage: a non-Pro account reports plan Credits, not Free, and plan gating stays unchanged", async () => {
  const dir = setup()
  const entitlement = {
    code: 0,
    data: {
      office: { pro_enable: false, pro_expired_time: "2025-05-06T08:00:00+08:00", active_plan: { type: "none" } },
      code: { pro_enable: false, active_plan: { type: "none" } },
    },
  }
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/points/v1/balance")) return json({ code: 0, data: { available_points: 500 } })
    if (u.includes("/entitlement_info")) return json(entitlement)
    if (u.includes("/points/v2/bills")) return json({ code: 0, data: { items: [], next_cursor: "" } })
    if (u.includes("/setting_info")) return json({ code: 0, data: {} })
    throw new Error(`unexpected ${u}`)
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: {} })
    const out = await hooks.auth.usage(async () => signIn(3600))
    assert.equal(out.error, undefined)
    // magpie's provider.FreePlan matches any plan name containing "free";
    // under FreeExpiring/FreeCheapest routing that marked this paid-by-credits
    // seat "free · costs nothing" while every call still spent credits.
    assert.equal(out.plan, "Credits")
    assert.equal(/free/i.test(String(out.plan)), false)
    assert.equal(I.accountPlanOf({ office: { pro_enable: false, active_plan: { type: "none" } } }).plan, "Credits")
    assert.equal(I.accountPlanOf({ office: { pro_enable: true } }).plan, "Pro")
    assert.equal(I.normalizeCatalogAccount({ pro: false, planType: "none" }).plan, "Credits")
    const acct = { known: true, pro: false, plan: "Credits", planType: "" }
    assert.equal(I.planAllows("standard", acct), true)
    assert.equal(I.planAllows("free", acct), true)
    assert.equal(I.planAllows("pro", acct), false)
  } finally {
    restore(originalFetch, dir)
  }
})

test("checkin: a claimed day whose credits still wait reads captcha with the credit claimed", async () => {
  const dir = setup()
  const today = I.beijingTodayKey()
  let mode = "onboarding"
  let billReads = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/setting_info")) return json({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable" } } })
    if (u.includes("/login/points/grant")) return json({ code: 0, data: { granted: mode === "onboarding", popup: { points: 3000 } } })
    if (u.includes("/points/v2/bills")) {
      billReads++
      const items = mode === "bill" && billReads >= 2
        ? [{ bill_id: "b1", biz_type: "daily_grant", points: 300, event_name: "每日积分", created_at: `${today} 10:00:00` }]
        : []
      return json({ code: 0, data: { items, next_cursor: "" } })
    }
    if (u.includes("/entitlement_info")) return json({ code: 0, data: {} })
    throw new Error(`unexpected ${u} ${init?.method}`)
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const base = { ...signIn(3600), onboardingSettled: false }

    // the desktop onboarding grant came, the day's credits still wait
    const r1 = await hooks.auth.checkin(async () => base)
    assert.equal(r1.outcome, "captcha")
    assert.equal(r1.credit, 3000)
    assert.match(r1.message, /待领取/)
    assert.equal(r1.signIn, "renewed")

    // a daily grant bill came, the day's credits still wait
    mode = "bill"
    billReads = 0
    const r2 = await hooks.auth.checkin(async () => ({ ...signIn(3600), onboardingSettled: true }))
    assert.equal(r2.outcome, "captcha")
    assert.equal(r2.credit, 300)
    assert.match(r2.message, /待领取/)
  } finally {
    restore(originalFetch, dir)
  }
})

test("checkin: failure carries kept, or expired when the sign-in is gone", async () => {
  const dir = setup()
  let status = 500
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/points/v2/bills")) return json({ code: 0, data: { items: [], next_cursor: "" } })
    if (u.includes("/setting_info")) return new Response("no", { status })
    throw new Error(`unexpected ${u}`)
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: {} })
    const auth = { ...signIn(3600), refresh: "" }
    const failed = await hooks.auth.checkin(async () => auth)
    assert.equal(failed.outcome, "failed")
    assert.equal(failed.signIn, "kept")

    status = 401
    const gone = await hooks.auth.checkin(async () => auth)
    assert.equal(gone.outcome, "failed")
    assert.equal(gone.signIn, "expired")

    const out = await hooks.auth.checkin(async () => ({ type: "oauth" }))
    assert.equal(out.outcome, "failed")
    assert.equal(out.signIn, "kept")
  } finally {
    restore(originalFetch, dir)
  }
})
