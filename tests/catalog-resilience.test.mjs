import assert from "node:assert/strict"
import test from "node:test"

import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"

const BASE = "https://llm.test/api/web/llm/v2"
const originalBase = process.env.RACCOON_LLM_BASE_URL
const originalFetch = globalThis.fetch

const payload = (id = "sn-test-model", name = "Test-Model") => ({
  data: { categories: [{ models: [{ name: id, display_name: name, context_window: 1000, max_tokens: 100 }] }] },
})

function setup() {
  process.env.RACCOON_LLM_BASE_URL = BASE
  I.resetCatalogState()
}
function restore() {
  if (originalBase === undefined) delete process.env.RACCOON_LLM_BASE_URL
  else process.env.RACCOON_LLM_BASE_URL = originalBase
  globalThis.fetch = originalFetch
  I.resetCatalogState()
}

test("fetchLiveModels: concurrent calls share one request (single-flight) and TTL serves cache", async () => {
  setup()
  let calls = 0
  let authHeader = ""
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  globalThis.fetch = async (url, init) => {
    calls++
    assert.equal(String(url), `${BASE}/model_catalog`)
    authHeader = init?.headers?.Authorization ?? init?.headers?.authorization ?? ""
    await gate
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
  try {
    const p1 = I.fetchLiveModels("tok-123")
    const p2 = I.fetchLiveModels("tok-123")
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(calls, 1)
    release()
    const [a, b] = await Promise.all([p1, p2])
    assert.equal(a, b)
    assert.equal(calls, 1)
    assert.equal(authHeader, "Bearer tok-123")
    assert.equal(a.some((m) => m.id === "sn-test-model"), true)
    const c = await I.fetchLiveModels("tok-123")
    assert.equal(c, a)
    assert.equal(calls, 1)
    assert.equal(I.isStaleCatalog(c), false)
  } finally {
    restore()
  }
})

test("fetchLiveModels: TTL-expired upstream failure returns last-good marked stale; later success refreshes", async () => {
  setup()
  let calls = 0
  let mode = "ok-old"
  globalThis.fetch = async () => {
    calls++
    if (mode === "fail") return new Response("down", { status: 503 })
    if (mode === "ok-new") return new Response(JSON.stringify(payload("sn-new", "New Model")), { status: 200 })
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
  try {
    const first = await I.fetchLiveModels("t")
    assert.equal(calls, 1)
    assert.equal(I.isStaleCatalog(first), false)
    I.catalogState().at = 0
    mode = "fail"
    const stale = await I.fetchLiveModels("t")
    assert.equal(calls, 2)
    assert.equal(I.isStaleCatalog(stale), true)
    assert.equal(stale.stale, true)
    assert.equal(stale.some((m) => m.id === "sn-test-model"), true)
    assert.equal(I.catalogState().stale, true)
    assert.equal(I.catalogState().lastError, "HTTP 503")

    mode = "ok-new"
    const fresh = await I.fetchLiveModels("t")
    assert.equal(calls, 3)
    assert.equal(I.isStaleCatalog(fresh), false)
    assert.equal(fresh.some((m) => m.id === "sn-new"), true)
    assert.equal(I.catalogState().stale, false)
    assert.equal(I.catalogState().lastError, "")
  } finally {
    restore()
  }
})

test("fetchLiveModels: first failure throws and is not cached", async () => {
  setup()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response("nope", { status: 500 })
  }
  try {
    await assert.rejects(() => I.fetchLiveModels("t"), /HTTP 500/)
    assert.equal(calls, 1)
    assert.equal(I.catalogState().models, null)
    assert.equal(I.catalogState().at, 0)
    assert.equal(I.catalogState().lastError, "HTTP 500")
    await assert.rejects(() => I.fetchLiveModels("t"), /HTTP 500/)
    assert.equal(calls, 2)
  } finally {
    restore()
  }
})

test("fetchLiveModels: last-good from another origin is never served", async () => {
  setup()
  I.resetCatalogState({
    origin: "https://elsewhere.test/v2",
    models: [{ id: "old-model", name: "old" }],
    at: 0,
    lastGoodAt: 1,
    token: "t",
  })
  globalThis.fetch = async () => new Response("bad", { status: 502 })
  try {
    await assert.rejects(() => I.fetchLiveModels("t"), /HTTP 502/)
    assert.equal(I.catalogState().models, null)
    assert.equal(I.catalogState().origin, BASE)
  } finally {
    restore()
  }
})

test("fetchLiveModels: empty catalog and invalid payload are failures, not cached", async () => {
  setup()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    if (calls === 1) return new Response(JSON.stringify({ data: { categories: [] } }), { status: 200 })
    return new Response("not json", { status: 200 })
  }
  try {
    await assert.rejects(() => I.fetchLiveModels("t"), /empty catalog/)
    assert.equal(calls, 1)
    assert.equal(I.catalogState().models, null)
    I.resetCatalogState()
    await assert.rejects(() => I.fetchLiveModels("t2"), SyntaxError)
    assert.equal(calls, 2)
    assert.equal(I.catalogState().models, null)
  } finally {
    restore()
  }
})

test("warmCatalog: shares single-flight, backs off after failure and after stale last-good", async () => {
  setup()
  let calls = 0
  let mode = "ok"
  globalThis.fetch = async () => {
    calls++
    if (mode === "fail") return new Response("down", { status: 503 })
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
  try {
    await Promise.all([I.warmCatalog("t"), I.warmCatalog("t")])
    assert.equal(calls, 1)
    assert.equal(I.catalogState().stale, false)

    I.catalogState().at = 0
    mode = "fail"
    await I.warmCatalog("t")
    assert.equal(calls, 2)
    assert.equal(I.catalogState().stale, true)
    await I.warmCatalog("t")
    assert.equal(calls, 2)
    await I.fetchLiveModels("t")
    assert.equal(calls, 3)
  } finally {
    restore()
  }
})

test("fellBack marks the magpie fallback symbol on a shallow copy", () => {
  const base = { a: { id: "a" } }
  const fb = I.fellBack(base)
  assert.equal(fb[Symbol.for("magpie.fellBack")], true)
  assert.notEqual(fb, base)
  assert.equal(fb.a, base.a)
  assert.equal(I.fellBack(null)[Symbol.for("magpie.fellBack")], true)
})

test("provider.models falls back to last-good stale catalog when auth fails, else fellBack", async () => {
  setup()
  I.resetCatalogState({
    origin: BASE,
    models: I.parseCatalog(payload()),
    at: Date.now(),
    lastGoodAt: Date.now(),
    token: "tok",
  })
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = { id: "raccoon", models: { fallback: { id: "fallback" } } }
    const expiredAuth = { type: "oauth", access: "tok", refresh: "", expires: 1 }
    const stale = await plugin.provider.models(provider, { auth: expiredAuth })
    assert.equal(stale["sn-test-model"].stale, true)
    assert.equal(stale["sn-test-model"].name, "Test-Model")

    I.resetCatalogState()
    const fell = await plugin.provider.models(provider, { auth: expiredAuth })
    assert.equal(fell[Symbol.for("magpie.fellBack")], true)
    assert.deepEqual(fell.fallback, { id: "fallback" })
  } finally {
    restore()
  }
})

test("provider.models marks stale last-good runtime models with stale: true", async () => {
  setup()
  let mode = "ok"
  globalThis.fetch = async () => {
    if (mode === "fail") return new Response("down", { status: 503 })
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = { id: "raccoon", models: {} }
    const auth = { type: "oauth", access: "tok", expires: Date.now() + 3600_000 }
    const live = await plugin.provider.models(provider, { auth })
    assert.equal(live["sn-test-model"].stale, undefined)
    I.catalogState().at = 0
    mode = "fail"
    const stale = await plugin.provider.models(provider, { auth })
    assert.equal(stale["sn-test-model"].stale, true)
    assert.equal(stale["sn-test-model"].name, "Test-Model")
  } finally {
    restore()
  }
})

test("fetchLiveModels: last-good is isolated per account, never shared across accounts by origin", async () => {
  setup()
  let mode = "ok"
  globalThis.fetch = async (url, init) => {
    const auth = String(init?.headers?.Authorization ?? init?.headers?.authorization ?? "")
    if (mode === "fail-pro" && auth.includes("tok-pro")) return new Response("down", { status: 503 })
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
  try {
    const free = await I.fetchLiveModels("tok-free")
    assert.equal(free.some((m) => m.id === "sn-test-model"), true)
    mode = "fail-pro"
    await assert.rejects(() => I.fetchLiveModels("tok-pro"), /HTTP 503/)
    assert.equal(I.catalogState().models, null)
    const freeAgain = await I.fetchLiveModels("tok-free")
    assert.equal(freeAgain.some((m) => m.id === "sn-test-model"), true)
  } finally {
    restore()
  }
})
