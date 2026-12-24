import assert from "node:assert/strict"
import test from "node:test"

import { _internal as I } from "../index.mjs"
import { redactHeaders, redactText } from "../src/redact.mjs"

test("redactText: masks Bearer, Basic, JWT, keys, token fields and phone numbers", () => {
  const bearer = redactText("call failed: Bearer abcdef1234567890")
  assert.equal(bearer.includes("abcdef1234567890"), false)
  assert.equal(bearer.includes("Bearer [REDACTED]"), true)

  const basic = redactText("Authorization: Basic dXNlcjpwYXNzd29yZA==")
  assert.equal(basic.includes("dXNlcjpwYXNzd29yZA=="), false)
  assert.equal(basic.includes("[REDACTED]"), true)

  const jwt = redactText("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl")
  assert.equal(jwt.includes("eyJhbGciOiJIUzI1NiJ9"), false)
  assert.equal(jwt.includes("[REDACTED_JWT]"), true)

  assert.equal(redactText("key sk-supersecret1234567890").includes("supersecret"), false)
  assert.equal(redactText("https://x.test/?access_token=abc123&x=1").includes("abc123"), false)
  assert.equal(redactText('{"refresh_token":"tok-123456"}').includes("tok-123456"), false)
  assert.equal(redactText("Authorization: rawtoken123").includes("rawtoken123"), false)
  assert.equal(redactText("secret=topsecret").includes("topsecret"), false)
})

test("redactText: masks Chinese mobile numbers with and without country code", () => {
  assert.equal(redactText("手机号 13800138000"), "手机号 138****8000")
  assert.equal(redactText("+86 13800138000"), "138****8000")
  assert.equal(redactText("0086-13800138000"), "138****8000")
  assert.equal(redactText("短号 1234567890 不变"), "短号 1234567890 不变")
  assert.equal(redactText("plain text 2026-12-17"), "plain text 2026-12-17")
  assert.equal(redactText(null), "")
})

test("redactHeaders: redacts sensitive header names and values", () => {
  const out = redactHeaders({
    Authorization: "Bearer abcdef123456",
    "X-Api-Key": "somekey",
    "Content-Type": "application/json",
    "X-Note": "phone 13800138000",
  })
  assert.equal(out.Authorization, "[REDACTED]")
  assert.equal(out["X-Api-Key"], "[REDACTED]")
  assert.equal(out["Content-Type"], "application/json")
  assert.equal(out["X-Note"], "phone 138****8000")
  const fromHeaders = redactHeaders(new Headers({ Cookie: "sid=abc", Accept: "text/plain" }))
  assert.equal(fromHeaders.cookie, "[REDACTED]")
  assert.equal(fromHeaders.accept, "text/plain")
})

test("maskSaid: decodes entities, collapses whitespace, masks secret/JWT/phone and truncates", () => {
  const said = I.maskSaid("  &lt;b&gt;Bad&lt;/b&gt;   Bearer abcdef123456 eyJaaaaaa.bbbbbb.cccc 13800138000  ", "abcdef123456")
  assert.equal(said.includes("abcdef123456"), false)
  assert.equal(said.includes("eyJaaaaaa"), false)
  assert.equal(said.includes("13800138000"), false)
  assert.equal(said.includes("138****8000"), true)
  assert.equal(said.includes("  "), false)
  assert.equal(I.maskSaid("", "x"), "")
  assert.equal(I.maskSaid("abcdefgh", "abcdefgh", 4).endsWith("…"), true)
})

test("maskSaid: masks percent-encoded and JSON-escaped forms of the secret", () => {
  const secret = "ab/cd+ef=gh"
  const encoded = encodeURIComponent(secret)
  const said = I.maskSaid(`echo ${encoded} and ${JSON.stringify(secret).slice(1, -1)}`, secret)
  assert.equal(said.includes(encoded), false)
  assert.equal(said.includes(JSON.stringify(secret).slice(1, -1)), false)
})

test("replySaid: empty for JSON or blank; strips HTML script/style and tags", () => {
  assert.equal(I.replySaid('{"message":"hi"}', "sec"), "")
  assert.equal(I.replySaid("   ", "sec"), "")
  const html = I.replySaid("<html><script>alert(1)</script><title>Bad Gateway</title><p>13800138000</p></html>", "sec")
  assert.equal(html.includes("alert"), false)
  assert.equal(html.includes("<"), false)
  assert.equal(html.includes("Bad Gateway"), true)
  assert.equal(html.includes("138****8000"), true)
})

test("vendorSaid: prefers JSON message, appends body text, redacts both", () => {
  const out = I.vendorSaid({ message: "bad Bearer secret123456" }, "HTTP 400", "plain body 13800138000", "secret123456")
  assert.equal(out.includes("secret123456"), false)
  assert.equal(out.includes("13800138000"), false)
  assert.equal(out.includes("HTTP 400"), false)
  const fallback = I.vendorSaid({}, "HTTP 500", "", "x")
  assert.equal(fallback, "HTTP 500")
  const withBody = I.vendorSaid({}, "HTTP 500", "upstream broke", "x")
  assert.equal(withBody, "HTTP 500：upstream broke")
})

test("errorSaid: JSON message or body summary, redacted and clipped", () => {
  const fromJson = I.errorSaid({ message: "no auth Bearer tok1234567 13800138000" }, "", "tok1234567", 200)
  assert.equal(fromJson.includes("tok1234567"), false)
  assert.equal(fromJson.includes("138****8000"), true)
  const fromHtml = I.errorSaid(null, "<b>denied</b> 13800138000", "", 200)
  assert.equal(fromHtml, "denied 138****8000")
  assert.equal(I.errorSaid({ message: "x".repeat(300) }, "", "", 20).length, 20)
})

test("retryAfterMsOf: seconds, decimals, HTTP date, retry-after-ms and invalid values", () => {
  assert.equal(I.retryAfterMsOf({ "Retry-After": "120" }), 120000)
  assert.equal(I.retryAfterMsOf(new Headers({ "retry-after": "1.5" })), 1500)
  assert.equal(I.retryAfterMsOf({ "retry-after-ms": "250" }), 250)
  assert.equal(I.retryAfterMsOf({ "Retry-After": "soon" }), 0)
  assert.equal(I.retryAfterMsOf(null), 0)
  const now = Date.UTC(2026, 11, 17, 10, 0, 0)
  const date = new Date(now + 45_000).toUTCString()
  assert.equal(I.retryAfterMsOf({ "Retry-After": date }, now), 45_000)
  const past = new Date(now - 30_000).toUTCString()
  assert.equal(I.retryAfterMsOf({ "Retry-After": past }, now), 0)
})

test("classifyUpstreamError 401: expired by default, kept when refresh failed transiently, redacted", () => {
  const expired = I.classifyUpstreamError({
    status: 401,
    text: JSON.stringify({ code: 200003, message: "过期 Bearer secret123456" }),
  })
  assert.equal(expired.status, 401)
  assert.equal(expired.code, "sign_in_expired")
  assert.equal(expired.type, "authentication_error")
  assert.equal(expired.headers["X-Magpie-Sign-In"], "expired")
  assert.equal(expired.message.includes("secret123456"), false)

  const kept = I.classifyUpstreamError({ status: 401, text: "", signInState: "kept" })
  assert.equal(kept.headers["X-Magpie-Sign-In"], "kept")
  assert.match(kept.message, /登录态已过期/)
})

test("classifyUpstreamError 403: splits risk control, content filter and permission", () => {
  const risk = I.classifyUpstreamError({ status: 403, text: "检测到异常调用或非官方客户端访问，账号已临时限制使用" })
  assert.equal(risk.code, "raccoon_risk_control")
  assert.equal(risk.status, 403)
  assert.equal(risk.headers["X-Magpie-Sign-In"], "kept")
  assert.equal(risk.cooldownMs, 600_000)
  assert.match(risk.message, /风控/)

  const risk200109 = I.classifyUpstreamError({ status: 403, payload: { code: 200109 } })
  assert.equal(risk200109.code, "raccoon_risk_control")

  const content = I.classifyUpstreamError({ status: 403, text: "内容审核未通过：包含敏感内容" })
  assert.equal(content.code, "raccoon_content_filtered")
  assert.equal(content.cooldownMs, 0)
  assert.match(content.message, /内容审核/)

  const permission = I.classifyUpstreamError({ status: 403, text: "无权限访问该模型" })
  assert.equal(permission.code, "raccoon_permission_denied")
  assert.equal(permission.cooldownMs, 0)
  assert.match(permission.message, /权限/)
  assert.equal(permission.headers["X-Magpie-Sign-In"], "kept")
})

test("classifyUpstreamError 429: seconds, HTTP date, default and cooldown cap", () => {
  const seconds = I.classifyUpstreamError({
    status: 429,
    headers: { "Retry-After": "120" },
    payload: { message: "slow down Bearer secret123456" },
    secret: "secret123456",
  })
  assert.equal(seconds.code, "rate_limited")
  assert.equal(seconds.status, 429)
  assert.equal(seconds.headers["retry-after"], "120")
  assert.equal(seconds.headers["X-Magpie-Sign-In"], "kept")
  assert.equal(seconds.cooldownMs, 120_000)
  assert.match(seconds.message, /请约 120 秒后再试/)
  assert.equal(seconds.message.includes("secret123456"), false)

  const now = Date.UTC(2026, 11, 17, 10, 0, 0)
  const date = new Date(now + 45_000).toUTCString()
  const byDate = I.classifyUpstreamError({ status: 429, headers: { "Retry-After": date }, now })
  assert.equal(byDate.headers["retry-after"], "45")
  assert.equal(byDate.cooldownMs, 45_000)

  const bare = I.classifyUpstreamError({ status: 429 })
  assert.equal(bare.headers["retry-after"], "60")
  assert.equal(bare.cooldownMs, 60_000)

  const huge = I.classifyUpstreamError({ status: 429, headers: { "Retry-After": "99999" } })
  assert.equal(huge.cooldownMs, 1_800_000)
  assert.equal(huge.headers["retry-after"], "99999")
})

test("classifyUpstreamError 5xx: Chinese hints and preserved status; other statuses pass through", () => {
  const s503 = I.classifyUpstreamError({ status: 503, text: "<html>Service Unavailable</html>" })
  assert.equal(s503.status, 503)
  assert.equal(s503.code, "upstream_unavailable")
  assert.match(s503.message, /暂时不可用/)
  assert.equal(s503.headers["X-Magpie-Sign-In"], "kept")

  const s504 = I.classifyUpstreamError({ status: 504 })
  assert.equal(s504.code, "upstream_timeout")
  assert.match(s504.message, /超时/)

  const s500 = I.classifyUpstreamError({ status: 500, text: "boom" })
  assert.equal(s500.code, "upstream_error")
  assert.match(s500.message, /异常/)

  assert.equal(I.classifyUpstreamError({ status: 400, text: "bad request" }), null)
  assert.equal(I.classifyUpstreamError({ status: 404, text: "not found" }), null)
})

test("classifyThrownError: timeout, abort and generic network errors in Chinese", () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  const t = I.classifyThrownError(timeout)
  assert.equal(t.status, 504)
  assert.equal(t.code, "upstream_timeout")
  assert.match(t.message, /超时/)
  assert.match(t.message, /请稍后重试/)

  const chinese = Object.assign(new Error("等待商汤小浣熊响应首包超时（2 秒）"), { name: "TimeoutError" })
  assert.equal(I.classifyThrownError(chinese).message, "等待商汤小浣熊响应首包超时（2 秒），请稍后重试")

  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" })
  const a = I.classifyThrownError(abort)
  assert.equal(a.status, 499)
  assert.equal(a.code, "request_aborted")
  assert.match(a.message, /请求已取消/)

  const network = I.classifyThrownError(new Error("connect failed Bearer secret123456"))
  assert.equal(network.status, 502)
  assert.equal(network.message.includes("secret123456"), false)
  assert.match(network.message, /上游暂时不可用/)

  const kept = I.classifyThrownError(new Error("x"), { signInState: "kept" })
  assert.equal(kept.headers["X-Magpie-Sign-In"], "kept")
})

test("cooldown store: notes, reports remaining, expires, caps and resets", () => {
  I.resetAccountCooldowns()
  const key = I.cooldownKeyOf("account-a")
  assert.equal(key.length, 16)
  assert.equal(key.includes("account-a"), false)
  assert.equal(I.cooldownKeyOf({ uid: "u1" }), I.cooldownKeyOf("u1"))
  assert.equal(I.cooldownKeyOf({}), "")
  assert.equal(I.accountCooldownRemaining(key, 1000), 0)

  assert.equal(I.noteAccountCooldown(key, 5_000, 1000), 5_000)
  assert.equal(I.accountCooldownRemaining(key, 1_200), 4_800)
  assert.equal(I.accountCooldownRemaining(key, 6_001), 0)
  assert.equal(I.noteAccountCooldown(key, 99_000_000, 0), 1_800_000)
  assert.equal(I.noteAccountCooldown("", 5_000), 0)
  I.resetAccountCooldowns()
  assert.equal(I.accountCooldownRemaining(key, 1), 0)
})

test("accountCooldownResponse and jsonErrorResponse build redacted JSON responses", async () => {
  const cool = I.accountCooldownResponse(4_500, "renewed")
  assert.equal(cool.status, 429)
  assert.equal(cool.headers.get("retry-after"), "5")
  assert.equal(cool.headers.get("x-magpie-sign-in"), "renewed")
  const body = await cool.json()
  assert.equal(body.error.code, "account_cooldown")
  assert.equal(body.error.status, 429)
  assert.match(body.error.message, /冷却/)

  const expired = I.jsonErrorResponse(401, { message: "bad Bearer secret123456", type: "authentication_error", code: "sign_in_expired" })
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await expired.json()).error.message.includes("secret123456"), false)
})

test("restrictedSaid: recognises 200109 by code at top/under error or in text words", () => {
  assert.equal(I.restrictedSaid({ code: 200109 }, ""), true)
  assert.equal(I.restrictedSaid({ code: "200109" }, ""), true)
  assert.equal(I.restrictedSaid({ error: { code: 200109 } }, ""), true)
  assert.equal(I.restrictedSaid({}, "blocked [200109]"), true)
  assert.equal(I.restrictedSaid({ code: 200108 }, "other"), false)
  assert.equal(I.restrictedSaid(null, ""), false)
})

test("restrictedAnswer: 200109 gives 429 + Retry-After 10800 + resets_at + redacted words", async () => {
  const res = new Response(
    JSON.stringify({ code: 200109, message: "账号已限制 Bearer secret123456 13800138000" }),
    { status: 429, headers: { "content-type": "application/json" } },
  )
  const before = Math.ceil(Date.now() / 1000)
  const out = await I.restrictedAnswer(res, "kept", "secret123456")
  assert.ok(out)
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "10800")
  assert.equal(out.headers.get("x-magpie-sign-in"), "kept")
  const body = await out.json()
  assert.equal(body.error.code, 200109)
  assert.equal(body.error.type, "raccoon_restricted")
  assert.ok(body.error.resets_at >= before + 10800)
  assert.equal(body.error.message.includes("secret123456"), false)
  assert.equal(body.error.message.includes("13800138000"), false)
  assert.match(body.error.message, /3 小时/)

  const notRestricted = await I.restrictedAnswer(new Response("nope", { status: 429 }), "kept", "")
  assert.equal(notRestricted, null)
  const not429 = await I.restrictedAnswer(new Response('{"code":200109}', { status: 403 }), "kept", "")
  assert.equal(not429, null)
})

test("decorateUpstreamError: 429 notes cooldown; 200109 does not; 403 risk notes 10m; 500 decorates; 400 null", async () => {
  I.resetAccountCooldowns()
  const key = I.cooldownKeyOf("acct-1")
  const now = 1_000_000
  const r429 = new Response(JSON.stringify({ message: "slow" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "120" },
  })
  const d429 = await I.decorateUpstreamError(r429, { signInState: "kept", accountKey: key, now })
  assert.equal(d429.status, 429)
  assert.equal(d429.headers.get("retry-after"), "120")
  assert.equal((await d429.json()).error.code, "rate_limited")
  assert.equal(I.accountCooldownRemaining(key, now + 1), 119_999)
  I.resetAccountCooldowns()

  const r200109 = new Response(JSON.stringify({ code: 200109, message: "账号已临时限制使用" }), {
    status: 429,
    headers: { "content-type": "application/json" },
  })
  const d200109 = await I.decorateUpstreamError(r200109, { signInState: "kept", accountKey: key, now })
  assert.equal(d200109.status, 429)
  const b200109 = await d200109.json()
  assert.equal(b200109.error.code, 200109)
  assert.equal(d200109.headers.get("retry-after"), "10800")
  assert.equal(I.accountCooldownRemaining(key, now + 1), 0)

  const r403 = new Response("检测到异常调用，账号已临时限制使用", { status: 403 })
  const d403 = await I.decorateUpstreamError(r403, { signInState: "kept", accountKey: key, now })
  assert.equal(d403.status, 403)
  assert.equal((await d403.json()).error.code, "raccoon_risk_control")
  assert.equal(I.accountCooldownRemaining(key, now + 1), 599_999)
  I.resetAccountCooldowns()

  const r500 = new Response("upstream broke", { status: 500 })
  const d500 = await I.decorateUpstreamError(r500, { signInState: "kept", accountKey: key, now })
  assert.equal(d500.status, 500)
  assert.match((await d500.json()).error.message, /异常/)

  const r400 = new Response("bad", { status: 400 })
  assert.equal(await I.decorateUpstreamError(r400, { signInState: "kept", accountKey: key, now }), null)
  assert.equal(await r400.text(), "bad")
})

test("thrownErrorResponse: builds status, headers and redacted Chinese body", async () => {
  const err = Object.assign(new Error("Timeout Bearer secret123456"), { name: "TimeoutError" })
  const res = I.thrownErrorResponse(err, { signInState: "kept" })
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.json()
  assert.equal(body.error.code, "upstream_timeout")
  assert.equal(body.error.message.includes("secret123456"), false)
})

test("classifyUpstreamError/decorateUpstreamError/withErrorModel: the upstream model id rides on errors", async () => {
  const c403 = I.classifyUpstreamError({ status: 403, text: "无权限访问该模型", model: "sn-x" })
  assert.equal(c403.model, "sn-x")
  assert.equal(c403.headers["x-magpie-error-model"], "sn-x")
  const thrown = I.classifyThrownError(new Error("connect failed"), { model: "sn-x" })
  assert.equal(thrown.model, "sn-x")
  assert.equal(thrown.headers["x-magpie-error-model"], "sn-x")

  const res = await I.decorateUpstreamError(new Response("upstream broke", { status: 500 }), {
    signInState: "kept",
    model: "sn-x",
  })
  assert.equal(res.headers.get("x-magpie-error-model"), "sn-x")
  const body = await res.json()
  assert.equal(body.model, "sn-x")
  assert.equal(body.error.model, "sn-x")

  const passthrough = await I.withErrorModel(
    new Response(JSON.stringify({ error: { message: "nope" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    }),
    "sn-y",
  )
  assert.equal(passthrough.headers.get("x-magpie-error-model"), "sn-y")
  const pbody = await passthrough.json()
  assert.equal(pbody.model, "sn-y")
  assert.equal(pbody.error.model, "sn-y")
  assert.equal(pbody.error.message, "nope")

  const plain = await I.withErrorModel(new Response("plain", { status: 400 }), "sn-z")
  assert.equal(plain.headers.get("x-magpie-error-model"), "sn-z")
  assert.equal(await plain.text(), "plain")
})
