import assert from "node:assert/strict"
import test from "node:test"

import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"

const BASE = "https://llm.test/api/web/llm/v2"
const originalBase = process.env.RACCOON_LLM_BASE_URL
const originalFirst = process.env.RACCOON_STREAM_FIRST_MS
const originalIdle = process.env.RACCOON_STREAM_IDLE_MS
const originalFetch = globalThis.fetch

const levels = [
  { value: "level_1", label: "Minimal" },
  { value: "level_2", label: "Low" },
  { value: "level_3", label: "Medium" },
  { value: "level_4", label: "High" },
  { value: "level_5", label: "Max" },
]

const catalogPayload = {
  data: {
    categories: [
      {
        models: [
          {
            name: "sn-deepseek-v4-1-flash-1214",
            display_name: "DeepSeek-V4.1-Flash-1214",
            tags: ["text"],
            context_window: 1000000,
            max_tokens: 100000,
            billing_multiplier: 0.5,
            billing_effective_multiplier: 0.25,
            params: { raccoon_thinking: { supported: true, can_disable: true, display_levels: levels } },
          },
          {
            name: "sn-kimi-k3-1-pro",
            display_name: "Kimi-K3.1-Pro",
            tags: ["Vision"],
            context_window: 1000000,
            max_tokens: 100000,
            billing_multiplier: 1,
            params: { raccoon_thinking: { supported: true, can_disable: false, display_levels: levels } },
          },
          {
            name: "sn-glm-5-3",
            display_name: "GLM-5-3",
            context_window: 1000000,
            max_tokens: 100000,
            params: { raccoon_thinking: { supported: true, display_levels: levels } },
          },
        ],
      },
    ],
  },
}

function fakeJwt(claims) {
  return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
}

function authOf() {
  return {
    type: "oauth",
    access: fakeJwt({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }),
    refresh: "refresh-1",
    expires: Date.now() + 3600_000,
    uid: "u1",
    accountId: "acct-1",
    source: "browser",
  }
}

function setup() {
  process.env.RACCOON_LLM_BASE_URL = BASE
  delete process.env.RACCOON_STREAM_FIRST_MS
  delete process.env.RACCOON_STREAM_IDLE_MS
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
}

const chatRequest = (model, extra = {}) =>
  new Request(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }], ...extra }),
  })

const jsonResponse = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })

async function makeLoader() {
  const client = { auth: { set: async () => {} }, app: { log: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client, magpie: {} })
  return plugin.auth.loader(async () => authOf())
}

test("model id helpers: public slug, upstream id, aliases and unknown pass-through", () => {
  assert.equal(I.publicModelId("sn-deepseek-v4-1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.publicModelId("SN-DEEPSEEK-V4-1-FLASH-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.publicModelId("sn-kimi-k3-1-pro"), "kimi-k3.1-pro")
  assert.equal(I.publicModelId("raccoon/sn-kimi-k3-1-pro"), "kimi-k3.1-pro")
  assert.equal(I.publicModelId("deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.publicModelId("sn-glm-5-3"), "glm-5.3")

  assert.equal(I.upstreamModelId("deepseek-v4.1-flash-1214"), "sn-deepseek-v4-1-flash-1214")
  assert.equal(I.upstreamModelId("raccoon/Kimi-K3.1-Pro"), "sn-kimi-k3-1-pro")
  assert.equal(I.upstreamModelId("sn-kimi-k3-1-pro"), "sn-kimi-k3-1-pro")
  assert.equal(I.upstreamModelId("sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.upstreamModelId(""), "")

  assert.equal(I.requestModelRemap("deepseek-v4.1-flash-1214"), "sn-deepseek-v4-1-flash-1214")
  assert.equal(I.requestModelRemap("sn-kimi-k3-1-pro"), "sn-kimi-k3-1-pro")
  assert.equal(I.requestModelRemap("raccoon/kimi-k3.1-pro"), "sn-kimi-k3-1-pro")
  assert.equal(I.requestModelRemap("sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.requestModelRemap("mystery-model"), null)
  assert.equal(I.requestModelRemap(null), null)

  assert.equal(I.echoModelId("sn-deepseek-v4-1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.echoModelId("SN-KIMI-K3-1-PRO"), "kimi-k3.1-pro")
  assert.equal(I.echoModelId("raccoon/sn-kimi-k3-1-pro"), "kimi-k3.1-pro")
  assert.equal(I.echoModelId("kimi-k3.1-pro"), "kimi-k3.1-pro")
  assert.equal(I.echoModelId("sn-glm-5-3"), "glm-5.3")
  assert.equal(I.echoModelId("mystery-model"), "mystery-model")
  assert.equal(I.echoModelId(""), "")
  assert.equal(I.echoModelId(null), "")
})

test("parseCatalog: remapped ids expose clean slug, apiId, chosen display name and same metadata", () => {
  const out = I.parseCatalog(catalogPayload)
  const ds = out.find((m) => m.id === "deepseek-v4.1-flash-1214")
  assert.ok(ds)
  assert.equal(ds.apiId, "sn-deepseek-v4-1-flash-1214")
  assert.equal(ds.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(ds.context, 1000000)
  assert.equal(ds.output, 100000)
  assert.equal(ds.images, false)
  assert.equal(ds.reasoning, true)
  assert.equal(ds.free, false)
  assert.equal(ds.rate, 0.25)
  assert.equal(ds.rateWas, 0.5)
  assert.equal(ds.thinking.levels.length, 5)
  assert.equal(ds.thinking.canDisable, true)

  const kimi = out.find((m) => m.id === "kimi-k3.1-pro")
  assert.ok(kimi)
  assert.equal(kimi.apiId, "sn-kimi-k3-1-pro")
  assert.equal(kimi.name, "Kimi K3.1 Pro")
  assert.equal(kimi.images, true)
  assert.equal(kimi.free, false)
  assert.equal(kimi.thinking.canDisable, false)

  assert.equal(out.some((m) => m.id === "sn-deepseek-v4-1-flash-1214"), false)
  assert.equal(out.some((m) => m.id === "sn-kimi-k3-1-pro"), false)
  const glm = out.find((m) => m.id === "glm-5.3")
  assert.equal(glm.name, "GLM-5.3")
  assert.equal(glm.apiId, "sn-glm-5-3")
  assert.equal(out.some((m) => m.id === "raccoon-chat-ml-5-5"), false)
})

test("parseCatalog: dedupes an upstream id and its public slug", () => {
  const out = I.parseCatalog({
    categories: [
      {
        models: [
          { name: "sn-kimi-k3-1-pro", display_name: "Kimi-K3.1-Pro", context_window: 1000 },
          { name: "kimi-k3.1-pro", display_name: "duplicate", context_window: 2000 },
        ],
      },
    ],
  })
  assert.equal(out.filter((m) => m.id === "kimi-k3.1-pro").length, 1)
  assert.equal(out.find((m) => m.id === "kimi-k3.1-pro").context, 1000)
})

test("thinkingOf matches the public slug, the old sn- alias, prefix and case", () => {
  const models = I.parseCatalog(catalogPayload)
  const dsThinking = models.find((m) => m.id === "deepseek-v4.1-flash-1214").thinking
  assert.equal(I.thinkingOf("deepseek-v4.1-flash-1214", models), dsThinking)
  assert.equal(I.thinkingOf("raccoon/deepseek-v4.1-flash-1214", models), dsThinking)
  assert.equal(I.thinkingOf("sn-deepseek-v4-1-flash-1214", models), dsThinking)
  assert.equal(I.thinkingOf("SN-DEEPSEEK-V4-1-FLASH-1214", models), dsThinking)
  assert.equal(I.thinkingOf("raccoon/sn-kimi-k3-1-pro", models).canDisable, false)
  assert.equal(I.thinkingOf("kimi-k3.1-pro", models).canDisable, false)
  assert.equal(I.thinkingOf("sn-kimi-k3", models), null)
})

test("runtimeModel: public id and display name, api.id kept on the upstream sn- id", () => {
  const models = I.parseCatalog(catalogPayload)
  const ds = models.find((m) => m.id === "deepseek-v4.1-flash-1214")
  const rm = I.runtimeModel({ id: "raccoon" }, ds)
  assert.equal(rm.id, "deepseek-v4.1-flash-1214")
  assert.equal(rm.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(rm.api.id, "sn-deepseek-v4-1-flash-1214")
  assert.equal(rm.limit.context, 1000000)
  assert.equal(rm.limit.output, 100000)
  assert.equal(rm.capabilities.reasoning, true)
  assert.equal(rm.capabilities.attachment, false)
  assert.equal(rm.variants.high.raccoon_thinking_level, "level_4")
  assert.equal(rm.rate, 0.25)
  assert.equal(rm.rateWas, 0.5)
  assert.equal(rm.free, false)

  const fromUpstream = I.runtimeModel({ id: "raccoon" }, { id: "sn-kimi-k3-1-pro", name: "Kimi-K3.1-Pro", context: 1000, output: 100, images: true, reasoning: true })
  assert.equal(fromUpstream.id, "kimi-k3.1-pro")
  assert.equal(fromUpstream.name, "Kimi K3.1 Pro")
  assert.equal(fromUpstream.api.id, "sn-kimi-k3-1-pro")
  assert.equal(fromUpstream.capabilities.input.image, true)
})

test("configModels keys are all public ids and current models stay put", () => {
  const cfg = I.configModels()
  for (const key of Object.keys(cfg)) assert.equal(key, I.publicModelId(key))
  assert.equal(cfg["glm-5.3-flash"].name, "GLM-5.3-Flash")
  assert.equal(cfg["sensenova-6.8-flash-lite"].free, true)
  assert.equal(cfg["glm-5.4"].name, "GLM-5.4")
  assert.equal("sn-glm-5-3" in cfg, false)
  assert.equal("sn-sensenova-6-8-flash" in cfg, false)
})

test("servedEchoModelFor echoes the catalog public id for public slug, old sn- alias, apiId and display name", () => {
  const models = I.parseCatalog(catalogPayload)
  assert.equal(I.servedEchoModelFor("sn-kimi-k3-1-pro", "kimi-k3.1-pro"), "kimi-k3.1-pro")
  // Gateway body.model is api.id (the upstream sn- id): both the raw echo and
  // the display name come back as the catalog public id, never the alias.
  assert.equal(I.servedEchoModelFor("sn-kimi-k3-1-pro", "sn-kimi-k3-1-pro"), "kimi-k3.1-pro")
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "sn-deepseek-v4-1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.servedEchoModelFor("kimi-k3.1-pro", "sn-kimi-k3-1-pro"), null)
  assert.equal(I.servedEchoModelFor("raccoon/sn-deepseek-v4-1-flash-1214", "deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.servedEchoModelFor("Kimi K3.1 Pro", "kimi-k3.1-pro"), "kimi-k3.1-pro")
  assert.equal(I.servedEchoModelFor("kimi-k3.1-pro", "Kimi K3.1 Pro"), null)
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "DeepSeek V4.1 Flash 1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "deepseek-v4.1-flash-1214", models), "deepseek-v4.1-flash-1214")
  // Any upstream model string is rewritten to the requested public id.
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "sn-deepseek-v4-1-flash"), "deepseek-v4.1-flash")
  assert.equal(I.servedEchoModelFor("sn-kimi-k3", "kimi-k3.1-pro"), "kimi-k3.1-pro")
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "kimi-k3.1-pro"), "kimi-k3.1-pro")
  assert.equal(I.servedEchoModelFor("sn-kimi-k3-1-pro", "sn-deepseek-v4-1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(I.servedEchoModelFor("sn-deepseek-v4-1-flash-1214", "sn-kimi-k3-1-pro"), "kimi-k3.1-pro")
})

test("loader: public id goes out as the upstream sn- id and sn echo comes back as public id", async () => {
  setup()
  let seenBody = null
  globalThis.fetch = async (url, init) => {
    seenBody = JSON.parse(init.body)
    return jsonResponse({ model: "sn-deepseek-v4-1-flash-1214", choices: [{ message: { role: "assistant", content: "ok" } }] })
  }
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("deepseek-v4.1-flash-1214"))
    assert.equal(res.status, 200)
    assert.equal(seenBody.model, "sn-deepseek-v4-1-flash-1214")
    const body = await res.json()
    assert.equal(body.model, "deepseek-v4.1-flash-1214")
  } finally {
    restore()
  }
})

test("loader: old sn- alias still maps upstream and echoes the catalog public id", async () => {
  setup()
  let seenBody = null
  globalThis.fetch = async (url, init) => {
    seenBody = JSON.parse(init.body)
    return jsonResponse({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  }
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("raccoon/sn-kimi-k3-1-pro"))
    assert.equal(seenBody.model, "sn-kimi-k3-1-pro")
    const body = await res.json()
    assert.equal(body.model, "kimi-k3.1-pro")
  } finally {
    restore()
  }
})

test("loader: alias request with public id echo stays the catalog public id", async () => {
  setup()
  globalThis.fetch = async () => jsonResponse({ model: "kimi-k3.1-pro", choices: [{ message: { content: "ok" } }] })
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("sn-kimi-k3-1-pro"))
    const body = await res.json()
    assert.equal(body.model, "kimi-k3.1-pro")
  } finally {
    restore()
  }
})

test("loader: gateway apiId input echoes the catalog public id (non-stream)", async () => {
  setup()
  const seen = []
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body)
    seen.push(parsed.model)
    return jsonResponse({ model: parsed.model, choices: [{ message: { content: "ok" } }] })
  }
  try {
    const loader = await makeLoader()
    const dsRes = await loader.fetch(chatRequest("sn-deepseek-v4-1-flash-1214"))
    assert.equal(seen[0], "sn-deepseek-v4-1-flash-1214")
    assert.equal((await dsRes.json()).model, "deepseek-v4.1-flash-1214")
    const kimiRes = await loader.fetch(chatRequest("sn-kimi-k3-1-pro"))
    assert.equal(seen[1], "sn-kimi-k3-1-pro")
    assert.equal((await kimiRes.json()).model, "kimi-k3.1-pro")
  } finally {
    restore()
  }
})

test("loader: gateway apiId input echoes the catalog public id (stream)", async () => {
  setup()
  const enc = new TextEncoder()
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            enc.encode('data: {"model":"sn-kimi-k3-1-pro","choices":[{"delta":{"content":"hi"}}]}\n\n'),
          )
          controller.close()
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("sn-kimi-k3-1-pro", { stream: true }))
    const text = await res.text()
    assert.equal(text.includes('"model":"kimi-k3.1-pro"'), true)
    assert.equal(text.includes('"model":"sn-kimi-k3-1-pro"'), false)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("loader: a response naming another model is rewritten to the requested public id", async () => {
  setup()
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body).model)
    return jsonResponse({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "swapped" } }] })
  }
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("sn-deepseek-v4-1-flash-1214"))
    assert.equal(seen[0], "sn-deepseek-v4-1-flash-1214")
    const body = await res.json()
    assert.equal(body.model, "deepseek-v4.1-flash-1214")
  } finally {
    restore()
  }
})

test("loader: thinking levels reach both the public slug and the old alias; capabilities untouched", async () => {
  setup()
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body))
    return jsonResponse({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  }
  try {
    const loader = await makeLoader()
    await loader.fetch(chatRequest("kimi-k3.1-pro", { reasoning_effort: "high" }))
    await loader.fetch(chatRequest("sn-kimi-k3-1-pro", { reasoning_effort: "high" }))
    assert.equal(seen.length, 2)
    for (const body of seen) {
      assert.equal(body.model, "sn-kimi-k3-1-pro")
      assert.equal(body.raccoon_thinking_level, "level_4")
      assert.equal("reasoning_effort" in body, false)
    }
    const models = I.parseCatalog(catalogPayload)
    assert.equal(models.find((m) => m.id === "kimi-k3.1-pro").reasoning, true)
    assert.equal(models.find((m) => m.id === "kimi-k3.1-pro").images, true)
  } finally {
    restore()
  }
})

test("loader: streaming SSE echoes the public id when upstream sends the sn- id", async () => {
  setup()
  const enc = new TextEncoder()
  let seenBody = null
  globalThis.fetch = async (url, init) => {
    seenBody = JSON.parse(init.body)
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            enc.encode('data: {"model":"sn-deepseek-v4-1-flash-1214","choices":[{"delta":{"content":"hi"}}]}\n\n'),
          )
          controller.close()
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  }
  try {
    const loader = await makeLoader()
    const res = await loader.fetch(chatRequest("deepseek-v4.1-flash-1214", { stream: true }))
    assert.equal(seenBody.model, "sn-deepseek-v4-1-flash-1214")
    const text = await res.text()
    assert.equal(text.includes('"model":"deepseek-v4.1-flash-1214"'), true)
    assert.equal(text.includes('"model":"sn-deepseek-v4-1-flash-1214"'), false)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("provider.models lists the public ids, keeps api.id upstream and does not list old alias", async () => {
  setup()
  globalThis.fetch = async () => new Response(JSON.stringify(catalogPayload), { status: 200 })
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = { id: "raccoon", models: {} }
    const auth = { type: "oauth", access: "tok", expires: Date.now() + 3600_000 }
    const models = await plugin.provider.models(provider, { auth })
    assert.ok(models["deepseek-v4.1-flash-1214"])
    assert.ok(models["kimi-k3.1-pro"])
    assert.equal("sn-deepseek-v4-1-flash-1214" in models, false)
    assert.equal("sn-kimi-k3-1-pro" in models, false)
    const ds = models["deepseek-v4.1-flash-1214"]
    assert.equal(ds.id, "deepseek-v4.1-flash-1214")
    assert.equal(ds.name, "DeepSeek V4.1 Flash 1214")
    assert.equal(ds.api.id, "sn-deepseek-v4-1-flash-1214")
    assert.equal(ds.capabilities.reasoning, true)
    assert.equal(ds.variants.medium.raccoon_thinking_level, "level_3")
    assert.ok(models["glm-5.3"])
  } finally {
    restore()
  }
})
