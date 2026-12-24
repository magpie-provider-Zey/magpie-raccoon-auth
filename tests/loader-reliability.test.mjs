import assert from "node:assert/strict"
import test from "node:test"

import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"

const BASE = "https://llm.test/api/web/llm/v2"
const originalBase = process.env.RACCOON_LLM_BASE_URL
const originalFetch = globalThis.fetch
const originalFirst = process.env.RACCOON_STREAM_FIRST_MS
const originalIdle = process.env.RACCOON_STREAM_IDLE_MS

const catalogPayload = {
  data: {
    categories: [
      {
        models: [
          {
            name: "sn-test-model",
            display_name: "Test-Model",
            context_window: 1000000,
            max_tokens: 100000,
            params: {
              raccoon_thinking: {
                supported: true,
                can_disable: true,
                display_levels: [
                  { value: "level_1", label: "Minimal" },
                  { value: "level_2", label: "Low" },
                  { value: "level_3", label: "Medium" },
                  { value: "level_4", label: "High" },
                  { value: "level_5", label: "Max" },
                ],
              },
            },
          },
        ],
      },
    ],
  },
}

function fakeJwt(claims) {
  return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
}

function setup() {
  process.env.RACCOON_LLM_BASE_URL = BASE
  delete process.env.RACCOON_STREAM_FIRST_MS
  delete process.env.RACCOON_STREAM_IDLE_MS
  I.resetAccountCooldowns()
  I.renewed.clear()
  I.renewing.clear()
  I.unsaved.clear()
  I.resetCatalogState({
    origin: BASE,
    models: I.parseCatalog(catalogPayload),
    at: Date.now(),
    lastGoodAt: Date.now(),
    token: authOf().access,
  })
}

function restore() {
  if (originalBase === undefined) delete process.env.RACCOON_LLM_BASE_URL
  else process.env.RACCOON_LLM_BASE_URL = originalBase
  if (originalFirst === undefined) delete process.env.RACCOON_STREAM_FIRST_MS
  else process.env.RACCOON_STREAM_FIRST_MS = originalFirst
  if (originalIdle === undefined) delete process.env.RACCOON_STREAM_IDLE_MS
  else process.env.RACCOON_STREAM_IDLE_MS = originalIdle
  globalThis.fetch = originalFetch
  I.resetCatalogState()
  I.resetAccountCooldowns()
  I.renewed.clear()
  I.renewing.clear()
  I.unsaved.clear()
}

function authOf(extra = {}) {
  return {
    type: "oauth",
    access: fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }),
    refresh: "refresh-1",
    expires: Date.now() + 3600_000,
    uid: "u1",
    accountId: "acct-1",
    source: "browser",
    ...extra,
  }
}

function makeClient() {
  const saved = []
  return {
    saved,
    client: {
      auth: {
        set: async (arg) => {
          saved.push(arg)
        },
      },
      app: { log: async () => {} },
    },
  }
}

async function makeLoader(auth, client = makeClient().client) {
  const plugin = await RaccoonAuthPlugin({ client, magpie: {} })
  const loader = await plugin.auth.loader(async () => auth)
  return { loader, plugin }
}

function chatRequest(model = "sn-test-model", extra = {}) {
  return new Request(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }], ...extra }),
  })
}

const jsonResponse = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })

test("loader: JSON chat rewrites known echo, double-writes reasoning and sends desktop headers", async () => {
  setup()
  let seenHeaders = null
  let chatCalls = 0
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `${BASE}/chat/completions`)
    chatCalls++
    seenHeaders = init.headers
    return jsonResponse({ model: "Test-Model", choices: [{ message: { role: "assistant", content: "", reasoning_content: "think" } }] })
  }
  try {
    const auth = authOf()
    const { loader } = await makeLoader(auth)
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.equal(body.model, "sn-test-model")
    assert.equal(body.choices[0].message.reasoning, "think")
    assert.equal(chatCalls, 1)
    assert.equal(seenHeaders.get("authorization"), "Bearer " + auth.access)
    assert.equal(seenHeaders.get("x-client-name"), "@raccoon/office-desktop")
    assert.equal(seenHeaders.get("x-client-version"), "v1.3.0")
    assert.notEqual(seenHeaders.get("x-raccoon-session-id"), null)
  } finally {
    restore()
  }
})

test("loader: response model is rewritten to the requested public id even when upstream names another model", async () => {
  setup()
  globalThis.fetch = async () =>
    jsonResponse({ model: "mystery-model-99", choices: [{ message: { role: "assistant", content: "x" } }] })
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest())
    const body = await res.json()
    assert.equal(body.model, "sn-test-model")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  } finally {
    restore()
  }
})

test("loader: streaming SSE rewrites echo, double-writes reasoning and appends [DONE]", async () => {
  setup()
  const enc = new TextEncoder()
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            enc.encode('data: {"model":"Test-Model","choices":[{"delta":{"reasoning_content":"step"}}]}\n\n'),
          )
          controller.close()
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sn-test-model", { stream: true }))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const text = await res.text()
    assert.equal(text.includes('"model":"sn-test-model"'), true)
    assert.equal(text.includes('"reasoning":"step"'), true)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("loader: 401 renews once, retries and reports X-Magpie-Sign-In: renewed", async () => {
  setup()
  const oldAccess = fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 100 })
  const newAccess = fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 7200 })
  let chatCalls = 0
  let refreshCalls = 0
  const { client, saved } = makeClient()
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      refreshCalls++
      assert.equal(JSON.parse(init.body).refresh_token, "refresh-1")
      return jsonResponse({ data: { access_token: newAccess, refresh_token: "refresh-2" } })
    }
    chatCalls++
    if (init.headers.get("authorization") === "Bearer " + oldAccess) {
      return jsonResponse({ message: "登录已过期" }, 401)
    }
    assert.equal(init.headers.get("authorization"), "Bearer " + newAccess)
    return jsonResponse({ model: "sn-test-model", choices: [{ message: { content: "ok" } }] })
  }
  try {
    const auth = authOf({ access: oldAccess, refresh: "refresh-1" })
    const { loader } = await makeLoader(auth, client)
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-magpie-sign-in"), "renewed")
    assert.equal(refreshCalls, 1)
    assert.equal(chatCalls, 2)
    assert.equal(
      saved.some((s) => s.body.access === newAccess && s.body.refresh === "refresh-2"),
      true,
    )
  } finally {
    restore()
  }
})

test("loader: 401 with a transient refresh failure stays kept (seat not dropped)", async () => {
  setup()
  let chatCalls = 0
  let refreshCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/refresh")) {
      refreshCalls++
      return new Response("refresh backend down", { status: 500 })
    }
    chatCalls++
    return jsonResponse({ message: "expired" }, 401)
  }
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.equal(body.error.code, "sign_in_expired")
    assert.equal(chatCalls, 1)
    assert.equal(refreshCalls, 1)
  } finally {
    restore()
  }
})

test("loader: 401 with refresh refused marks X-Magpie-Sign-In: expired", async () => {
  setup()
  const settle = [...I.settleMs]
  I.settleMs.length = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/refresh")) return jsonResponse({ message: "invalid refresh" }, 401)
      return jsonResponse({ message: "expired" }, 401)
    }
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.equal((await res.json()).error.code, "sign_in_expired")
  } finally {
    I.settleMs.push(...settle)
    restore()
  }
})

test("loader: locally expired sign-in with no refresh token answers 401 expired", async () => {
  setup()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return jsonResponse({})
  }
  try {
    const auth = authOf({ refresh: "", expires: 1 })
    const { loader } = await makeLoader(auth)
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    const body = await res.json()
    assert.equal(body.error.code, "sign_in_expired")
    assert.match(body.error.message, /登录态已过期/)
    assert.equal(calls, 0)
  } finally {
    restore()
  }
})

test("loader: generic 429 is decorated, Retry-After kept, and a local cooldown blocks the next call", async () => {
  setup()
  let chatCalls = 0
  globalThis.fetch = async () => {
    chatCalls++
    return jsonResponse({ message: "too many requests Bearer secret123456" }, 429, { "retry-after": "120" })
  }
  try {
    const { loader } = await makeLoader(authOf())
    const first = await loader.fetch(chatRequest())
    assert.equal(first.status, 429)
    assert.equal(first.headers.get("retry-after"), "120")
    assert.equal(first.headers.get("x-magpie-sign-in"), "kept")
    const firstBody = await first.json()
    assert.equal(firstBody.error.code, "rate_limited")
    assert.equal(firstBody.error.message.includes("secret123456"), false)
    assert.match(firstBody.error.message, /120 秒/)

    const second = await loader.fetch(chatRequest())
    assert.equal(second.status, 429)
    const secondBody = await second.json()
    assert.equal(secondBody.error.code, "account_cooldown")
    assert.equal(second.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(chatCalls, 1)
  } finally {
    restore()
  }
})

test("loader: 200109 restriction keeps its 3h resets_at/Retry-After and is not locally cooled", async () => {
  setup()
  let chatCalls = 0
  globalThis.fetch = async () => {
    chatCalls++
    return jsonResponse({ code: 200109, message: "检测到异常调用，账号已临时限制使用" }, 429)
  }
  try {
    const { loader } = await makeLoader(authOf())
    const first = await loader.fetch(chatRequest())
    assert.equal(first.status, 429)
    assert.equal(first.headers.get("retry-after"), "10800")
    const body = await first.json()
    assert.equal(body.error.code, 200109)
    assert.equal(body.error.type, "raccoon_restricted")
    assert.ok(body.error.resets_at > Math.floor(Date.now() / 1000) + 10000)

    const second = await loader.fetch(chatRequest())
    assert.equal(second.status, 429)
    assert.equal((await second.json()).error.code, 200109)
    assert.equal(chatCalls, 2)
  } finally {
    restore()
  }
})

test("loader: 403 splits content filter (no cooldown) and risk control (10m cooldown)", async () => {
  setup()
  let mode = "content"
  let chatCalls = 0
  globalThis.fetch = async () => {
    chatCalls++
    if (mode === "content") return jsonResponse({ message: "内容审核未通过：违规内容" }, 403)
    return jsonResponse({ message: "检测到异常调用，账号已临时限制使用" }, 403)
  }
  try {
    const { loader } = await makeLoader(authOf())
    const content = await loader.fetch(chatRequest())
    assert.equal(content.status, 403)
    const contentBody = await content.json()
    assert.equal(contentBody.error.code, "raccoon_content_filtered")
    assert.match(contentBody.error.message, /内容审核/)
    const contentAgain = await loader.fetch(chatRequest())
    assert.equal((await contentAgain.json()).error.code, "raccoon_content_filtered")
    assert.equal(chatCalls, 2)

    mode = "risk"
    const risk = await loader.fetch(chatRequest())
    assert.equal(risk.status, 403)
    assert.equal((await risk.json()).error.code, "raccoon_risk_control")
    assert.equal(chatCalls, 3)
    const blocked = await loader.fetch(chatRequest())
    assert.equal(blocked.status, 429)
    assert.equal((await blocked.json()).error.code, "account_cooldown")
    assert.equal(chatCalls, 3)
  } finally {
    restore()
  }
})

test("loader: 5xx answers with a redacted Chinese hint and kept sign-in", async () => {
  setup()
  globalThis.fetch = async () => new Response("Service Unavailable 13800138000", { status: 503 })
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest())
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.equal(body.error.code, "upstream_unavailable")
    assert.match(body.error.message, /暂时不可用/)
    assert.equal(body.error.message.includes("13800138000"), false)
  } finally {
    restore()
  }
})

test("loader: SSE idle timeout closes a stalled stream with an error frame and [DONE]", async () => {
  setup()
  process.env.RACCOON_STREAM_IDLE_MS = "30"
  process.env.RACCOON_STREAM_FIRST_MS = "2000"
  const enc = new TextEncoder()
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode('data: {"model":"sn-test-model","choices":[{"delta":{"reasoning_content":"a"}}]}\n\n'))
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sn-test-model", { stream: true }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.equal(text.includes('"reasoning":"a"'), true)
    assert.equal(text.includes("stream_idle_timeout"), true)
    assert.equal(text.includes("空闲超时"), true)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("loader: ambiguous missing-content-type body that hangs closes with an idle timeout error frame", async () => {
  setup()
  process.env.RACCOON_STREAM_IDLE_MS = "30"
  process.env.RACCOON_STREAM_FIRST_MS = "2000"
  const enc = new TextEncoder()
  let sent = false
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(enc.encode('{"model":"sn-test-model","choices":['))
            return
          }
          return new Promise(() => {})
        },
      }),
      { status: 200 },
    )
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sn-test-model", { stream: true }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.equal(text.includes("stream_idle_timeout"), true)
    assert.equal(text.includes("空闲超时"), true)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("loader: streaming first-byte timeout answers 504 with Chinese message", async () => {
  setup()
  process.env.RACCOON_STREAM_FIRST_MS = "25"
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")))
    })
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sn-test-model", { stream: true }))
    assert.equal(res.status, 504)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.equal(body.error.code, "upstream_timeout")
    assert.match(body.error.message, /首包超时/)
    assert.match(body.error.message, /请稍后重试/)
  } finally {
    restore()
  }
})

test("loader: caller abort answers 499 request_aborted", async () => {
  setup()
  process.env.RACCOON_STREAM_FIRST_MS = "5000"
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")))
    })
  try {
    const { loader } = await makeLoader(authOf())
    const ctrl = new AbortController()
    const pending = loader.fetch(chatRequest("sn-test-model", { stream: true }), { signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 10)
    const res = await pending
    assert.equal(res.status, 499)
    const body = await res.json()
    assert.equal(body.error.code, "request_aborted")
    assert.match(body.error.message, /请求已取消/)
  } finally {
    restore()
  }
})

test("loader: 400/404 upstream errors carry the upstream model id on header and JSON body", async () => {
  setup()
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body).model)
    return jsonResponse({ error: { message: "model not found", type: "invalid_request_error" } }, 404)
  }
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sensenova-6.8-flash-lite"))
    assert.equal(res.status, 404)
    assert.equal(seen[0], "sn-sensenova-6-8-flash-lite")
    assert.equal(res.headers.get("x-magpie-error-model"), "sn-sensenova-6-8-flash-lite")
    const body = await res.json()
    assert.equal(body.model, "sn-sensenova-6-8-flash-lite")
    assert.equal(body.error.model, "sn-sensenova-6-8-flash-lite")
    assert.equal(body.error.message, "model not found")
  } finally {
    restore()
  }
})

test("loader: non-JSON 400 passes through with the upstream model id header", async () => {
  setup()
  globalThis.fetch = async () => new Response("bad request", { status: 400, headers: { "content-type": "text/plain" } })
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("sn-qwen4-max"))
    assert.equal(res.status, 400)
    assert.equal(res.headers.get("x-magpie-error-model"), "sn-qwen4-max")
    assert.equal(await res.text(), "bad request")
  } finally {
    restore()
  }
})

test("loader: decorated 429/403/5xx errors carry the upstream model id", async () => {
  setup()
  globalThis.fetch = async () => jsonResponse({ message: "too many requests" }, 429, { "retry-after": "5" })
  try {
    const { loader } = await makeLoader(authOf())
    const res = await loader.fetch(chatRequest("glm-5.4"))
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("x-magpie-error-model"), "sn-glm-5-4")
    const body = await res.json()
    assert.equal(body.model, "sn-glm-5-4")
    assert.equal(body.error.model, "sn-glm-5-4")
  } finally {
    restore()
  }
})

test("loader: reasoning alias scope matches the remapped public slug", async () => {
  setup()
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body))
    return jsonResponse({ model: "sn-sensenova-6-8-flash-lite", choices: [{ message: { content: "ok" } }] })
  }
  try {
    const { loader } = await makeLoader(authOf())
    const withAlias = {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", reasoning: "r", reasoning_content: "r" },
      ],
    }
    await loader.fetch(chatRequest("sensenova-6.8-flash-lite", withAlias))
    assert.equal(seen[0].model, "sn-sensenova-6-8-flash-lite")
    assert.equal("reasoning" in seen[0].messages[1], false)
    assert.equal(seen[0].messages[1].reasoning_content, "r")

    await loader.fetch(chatRequest("qwen4-max", withAlias))
    assert.equal(seen[1].model, "sn-qwen4-max")
    assert.equal(seen[1].messages[1].reasoning, "r")
    assert.equal(seen[1].messages[1].reasoning_content, "r")
  } finally {
    restore()
  }
})
