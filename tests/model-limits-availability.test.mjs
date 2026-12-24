import assert from "node:assert/strict"
import test from "node:test"

import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"
import { modelOf } from "../opencode2.mjs"

const BASE = "https://llm.test/api/web/llm/v2"
const originalBase = process.env.RACCOON_LLM_BASE_URL
const originalFetch = globalThis.fetch

const idKey = (v) => String(v ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

function fakeJwt(claims) {
  return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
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

const one = (over = {}) => ({
  name: "sn-test",
  display_name: "Test",
  context_window: 1_000_000,
  max_tokens: 100_000,
  ...over,
})

test("limits: >= 1,000,000 clamps limit.context to 1,000,000; < 1M keeps the real value with a K tag", () => {
  const models = I.parseCatalog({
    categories: [
      {
        models: [
          one({ name: "sn-a", context_window: 1_048_576 }),
          one({ name: "sn-b", context_window: 1_050_000 }),
          one({ name: "sn-c", context_window: 1_000_000 }),
          one({ name: "sn-d", context_window: 259_000 }),
          one({ name: "sn-e", context_window: 400_000 }),
          one({ name: "sn-f", context_window: 116_000 }),
          one({ name: "sn-g", context_window: 40_000 }),
        ],
      },
    ],
  })
  const by = (id) => models.find((m) => m.id === id)
  for (const id of ["sn-a", "sn-b", "sn-c"]) {
    const rm = I.runtimeModel({ id: "raccoon" }, by(id))
    assert.equal(rm.limit.context, 1_000_000)
    assert.equal("tag" in rm, false)
  }
  const expected = { "sn-d": [259_000, "259K"], "sn-e": [400_000, "400K"], "sn-f": [116_000, "116K"], "sn-g": [40_000, "40K"] }
  for (const [id, [context, tag]] of Object.entries(expected)) {
    const rm = I.runtimeModel({ id: "raccoon" }, by(id))
    assert.equal(rm.limit.context, context)
    assert.equal(rm.tag, tag)
    assert.ok(rm.tag.length <= I.MODEL_TAG_MAX)
  }
  assert.equal(by("sn-a").context, 1_048_576, "raw context stays available on the parsed entry")
})

test("limits: missing context/output are not guessed (no limit field)", () => {
  const out = I.parseCatalog({ categories: [{ models: [{ name: "sn-nolimit" }] }] })
  assert.equal(out.length, 1)
  assert.equal("context" in out[0], false)
  assert.equal("output" in out[0], false)
  assert.equal("tag" in out[0], false)
  const rm = I.runtimeModel({ id: "raccoon" }, out[0])
  assert.equal("limit" in rm, false)
  const onlyContext = I.runtimeModel({ id: "raccoon" }, { id: "sn-x", context: 128_000, reasoning: true })
  assert.deepEqual(onlyContext.limit, { context: 128_000 })
  assert.equal(onlyContext.tag, "128K")
})

test("tags: existing tag merges with the context tag, stays <= 16 chars and is idempotent", () => {
  assert.equal(I.modelTagOf(180_000, "new"), "180K · new")
  assert.equal(I.modelTagOf(400_000, "beta"), "400K · beta")
  assert.equal(I.modelTagOf(180_000, "180K · new"), "180K · new")
  assert.equal(I.modelTagOf(262_144, "256K · new"), "262K · new")
  assert.equal(I.modelTagOf(262_144, "180K · new"), "262K · new")
  assert.equal(I.modelTagOf(1_000_000, "new"), "new")
  assert.equal(I.modelTagOf(1_000_000, "180K"), undefined)
  assert.equal(I.modelTagOf(1_000_000, "1M"), undefined)
  assert.equal(I.modelTagOf(1_000_000, "1M · beta"), "beta")
  assert.equal(I.modelTagOf(1_000_000, "beta · 1M"), "beta")
  assert.equal(I.modelTagOf(1_000_000, "256K · beta"), "beta")
  assert.equal(I.modelTagOf(180_000, "1M · new"), "180K · new")
  assert.equal(I.modelTagOf(262_144, "beta · 256K"), "262K · beta")
  assert.equal(I.modelTagOf(180_000, "very-long-original-tag").length <= 16, true)
  assert.equal(I.modelTagOf(180_000, "very-long-original-tag").startsWith("180K"), true)
  // Truncation keeps whole code points: the emoji cannot fit in one unit, so
  // it is dropped whole instead of leaving a lone high surrogate.
  const emojiTag = I.modelTagOf(180_000, "a".repeat(10) + "😀")
  assert.equal(emojiTag.length <= 16, true)
  assert.equal(emojiTag.startsWith("180K·aaaaaaaaaa"), true)
  assert.equal(/[\uD800-\uDFFF]/.test(emojiTag.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false)
  assert.equal(emojiTag.isWellFormed(), true)
  const parsed = I.parseCatalog({
    categories: [{ models: [one({ name: "sn-sensenova-6-8-flash-lite", context_window: 262_144, tag: "beta" })] }],
  })
  assert.equal(parsed[0].tag, "262K · beta")
  const rm = I.runtimeModel({ id: "raccoon" }, parsed[0])
  assert.equal(rm.tag, "262K · beta")
})

test("tags: old context tokens strip in a loop from both ends; no-K tags are clipped to 16", () => {
  assert.equal(I.stripOldContextTag("1M · 180K · beta"), "beta")
  assert.equal(I.stripOldContextTag("1M 180K 256K beta"), "beta")
  assert.equal(I.stripOldContextTag("beta · 1M · 256K"), "beta")
  assert.equal(I.stripOldContextTag("beta 180K 256K"), "beta")
  assert.equal(I.stripOldContextTag("1M · 1M"), "")
  assert.equal(I.stripOldContextTag("beta · 256K · gamma"), "beta · gamma")
  assert.equal(I.modelTagOf(1_000_000, "1M · 180K · 256K · beta"), "beta")
  assert.equal(I.modelTagOf(1_000_000, "beta · 1M · 180K · 256K"), "beta")
  assert.equal(I.modelTagOf(1_000_000, "1M · 1M"), undefined)
  assert.equal(I.modelTagOf(262_144, "1M · 180K · beta"), "262K · beta")
  assert.equal(I.modelTagOf(180_000, "beta · 256K · 180K"), "180K · beta")
  assert.equal(I.modelTagOf(256_000, "1M · 180K"), "256K")
  assert.equal(I.modelTagOf(256_000, "256K"), "256K")

  // More than 16 old tokens still strip completely, keeping the original tag.
  const many = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "1M" : "180K"))
  assert.equal(I.stripOldContextTag(`${many.join(" ")} beta`), "beta")
  assert.equal(I.stripOldContextTag(`beta ${many.join(" ")}`), "beta")
  assert.equal(I.stripOldContextTag(`${many.join(" · ")} · beta`), "beta")
  assert.equal(I.stripOldContextTag(`beta · ${many.join(" · ")} · gamma`), "beta · gamma")
  assert.equal(I.stripOldContextTag(Array(17).fill("1M").join(" · ")), "")
  assert.equal(I.modelTagOf(1_000_000, `${many.join(" · ")} · beta`), "beta")
  assert.equal(I.modelTagOf(180_000, `1M · ${many.join(" · ")} · new`), "180K · new")
  // No K tag (>= 1M or unknown context): existing tag is still clipped to 16.
  assert.equal(I.modelTagOf(1_000_000, "very-long-original-tag").length <= 16, true)
  assert.equal(I.modelTagOf(1_000_000, "very-long-original-tag"), "very-long-origin")
  assert.equal(I.modelTagOf(undefined, "very-long-original-tag").length, 16)
  const noKEmoji = I.modelTagOf(1_000_000, "a".repeat(10) + "😀" + "b".repeat(10))
  assert.equal(noKEmoji.length <= 16, true)
  assert.equal(noKEmoji.isWellFormed(), true)
  assert.equal(/[\uD800-\uDFFF]/.test(noKEmoji.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false)
})

test("public ids: every catalog model has a clean slug, display name contains it and raw id stays in apiId", () => {
  for (const [raw, pub] of Object.entries(I.MODEL_PUBLIC_IDS)) {
    assert.notEqual(raw, pub)
    assert.equal(I.publicModelId(raw), pub)
    assert.equal(I.upstreamModelId(pub), raw)
    assert.equal(I.requestModelRemap(pub), raw)
    assert.equal(I.requestModelRemap(raw), raw)
    assert.equal(I.echoModelId(raw), pub)
    const name = I.MODEL_PUBLIC_NAMES[raw]
    assert.ok(name, `display name for ${raw}`)
    assert.equal(idKey(name).includes(idKey(pub)), true, `${name} should spell ${pub}`)
    assert.equal(name.includes(raw), false, `${name} should not expose ${raw}`)
  }
  const parsed = I.parseCatalog({
    categories: [{ models: Object.keys(I.MODEL_PUBLIC_IDS).map((id) => one({ name: id, display_name: "whatever" })) }],
  })
  assert.equal(parsed.length, Object.keys(I.MODEL_PUBLIC_IDS).length)
  for (const m of parsed) {
    assert.equal(idKey(m.name).includes(idKey(m.id)), true, `${m.name} should spell ${m.id}`)
    assert.equal(m.apiId, I.upstreamModelId(m.id))
    assert.equal(m.name.includes(m.apiId), false)
  }
})

test("fallback models: current catalog only, live 512K limits, sub-1M get tags", () => {
  const ids = I.FALLBACK_MODELS.map((m) => m.id)
  for (const dead of I.DELISTED_MODEL_IDS) assert.equal(ids.includes(dead), false, `${dead} is delisted`)
  for (const id of ["raccoon-090dd3", "sn-minimax-m4", "sn-glm-5-4", "sn-sensenova-6-9-flash", "sn-deepseek-v4-1-flash-1017"]) {
    assert.equal(ids.includes(id), true, `${id} is in the current catalog`)
  }
  const cfg = I.configModels()
  assert.equal("raccoon-chat" in cfg, false)
  assert.equal(cfg["sensenova-6.8-flash-lite"].limit.context, 262_144)
  assert.equal(cfg["sensenova-6.8-flash-lite"].limit.output, 65_536)
  assert.equal(cfg["sensenova-6.8-flash-lite"].tag, "262K")
  assert.equal(cfg["qwen4-max"].limit.context, 512_000)
  assert.equal(cfg["qwen4-max"].tag, "512K")
  assert.equal(cfg["glm-5.4"].limit.context, 512_000)
  assert.equal(cfg["glm-5.4"].limit.output, 100_000)
  assert.equal(cfg["glm-5.4"].tag, "512K")
  assert.equal(cfg["glm-5.4"].attachment, true)
  assert.equal(cfg["minimax-m4"].rate, 0.75)
  assert.equal(cfg["glm-5.3-flash"].attachment, true)
  assert.deepEqual(cfg["glm-5.3-flash"].modalities.input, ["text", "image"])
  for (const [key, m] of Object.entries(cfg)) {
    assert.equal(key, I.publicModelId(key))
    assert.equal(idKey(m.name).includes(idKey(key)), true, `${m.name} should spell ${key}`)
  }
})

test("availability: explicit hidden/visible/available/permission/status negatives are filtered", () => {
  const out = I.parseCatalog({
    categories: [
      {
        models: [
          one({ name: "sn-ok" }),
          one({ name: "sn-hidden", visible: false }),
          one({ name: "sn-hidden2", hidden: true }),
          one({ name: "sn-unavail", available: false }),
          one({ name: "sn-denied", permission: "denied" }),
          one({ name: "sn-disabled", status: "disabled" }),
          one({ name: "sn-forbidden", access: { allowed: false } }),
          one({ name: "sn-flag", is_available: "false" }),
        ],
      },
    ],
  })
  assert.deepEqual(out.map((m) => m.id), ["sn-ok"])

  // Field names and boolean strings are matched case-insensitively.
  const casedPayload = {
    categories: [
      {
        models: [
          one({ name: "sn-hidden-case", Visible: "FALSE" }),
          one({ name: "sn-ok-case" }),
          one({ name: "sn-pro-case", PRO_ONLY: "true" }),
        ],
      },
    ],
  }
  assert.deepEqual(I.parseCatalog(casedPayload).map((m) => m.id), ["sn-ok-case"])
  assert.deepEqual(
    I.parseCatalog(casedPayload, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }).map((m) => m.id),
    ["sn-ok-case", "sn-pro-case"],
  )
})

test("availability: plan/pro fields filter against the account; unknown account is conservative; empty result falls back", () => {
  const payload = {
    categories: [
      {
        models: [
          one({ name: "sn-free", plan: "free" }),
          one({ name: "sn-pro", plan: "pro" }),
          one({ name: "sn-pro-only", pro_only: true }),
        ],
      },
    ],
  }
  const free = I.parseCatalog(payload, { account: { known: true, pro: false, plan: "Free" } })
  assert.deepEqual(free.map((m) => m.id), ["sn-free"])
  const pro = I.parseCatalog(payload, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } })
  assert.deepEqual(pro.map((m) => m.id), ["sn-free", "sn-pro", "sn-pro-only"])
  const unknown = I.parseCatalog(payload)
  assert.deepEqual(unknown.map((m) => m.id), ["sn-free"])

  // If the plan filter leaves nothing, only the account/plan threshold is
  // relaxed: plan-gated models come back rather than an empty list.
  const onlyPro = { categories: [{ models: [one({ name: "sn-pro", plan: "pro" })] }] }
  const fell = I.parseCatalog(onlyPro, { account: { known: true, pro: false, plan: "Free" } })
  assert.deepEqual(fell.map((m) => m.id), ["sn-pro"])
  assert.equal(I.accountPlanOf({ Office: { Pro_Enable: "true", Active_Plan: { Type: "Pro" } } }).pro, true)
})

test("availability: empty-filter fallback never resurrects explicit hidden/disabled/denied models (sn-hidden)", () => {
  const hiddenOnly = {
    categories: [
      {
        models: [
          one({ name: "sn-hidden", visible: false }),
          one({ name: "sn-hidden2", hidden: true }),
          one({ name: "sn-hidden3", status: "disabled" }),
          one({ name: "sn-hidden4", permission: "denied" }),
          one({ name: "sn-hidden5", disabled: "TRUE" }),
          one({ name: "sn-hidden6", VISIBLE: "False" }),
          one({ name: "sn-hidden7", Status: "DISABLED" }),
          one({ name: "sn-hidden8", access: "DENIED" }),
        ],
      },
    ],
  }
  assert.deepEqual(I.parseCatalog(hiddenOnly).map((m) => m.id), [])
  assert.deepEqual(
    I.parseCatalog(hiddenOnly, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }).map((m) => m.id),
    [],
  )

  // Hidden models never enter the empty-filter fallback; only plan-gated ones
  // are relaxed back in.
  const mixed = {
    categories: [
      {
        models: [
          one({ name: "sn-hidden", visible: false }),
          one({ name: "sn-pro", plan: "pro" }),
          one({ name: "sn-hidden-disabled", status: "disabled" }),
          one({ name: "sn-hidden-denied", permission: "denied" }),
        ],
      },
    ],
  }
  assert.deepEqual(
    I.parseCatalog(mixed, { account: { known: true, pro: false, plan: "Free" } }).map((m) => m.id),
    ["sn-pro"],
  )
  assert.deepEqual(I.parseCatalog(mixed).map((m) => m.id), ["sn-pro"])
  assert.deepEqual(
    I.parseCatalog(mixed, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }).map((m) => m.id),
    ["sn-pro"],
  )

  // Boolean fields and keys are case-insensitive, and a hidden model next to a
  // normal one is simply filtered without falling back.
  const cased = {
    categories: [
      {
        models: [
          one({ name: "sn-hidden-case", Hidden: "TRUE" }),
          one({ name: "sn-ok-case" }),
          one({ name: "sn-pro-case", PRO_ONLY: "True" }),
        ],
      },
    ],
  }
  assert.deepEqual(I.parseCatalog(cased).map((m) => m.id), ["sn-ok-case"])
  assert.deepEqual(
    I.parseCatalog(cased, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }).map((m) => m.id),
    ["sn-ok-case", "sn-pro-case"],
  )
})

test("loader: explicitly disabled/unavailable models are blocked locally and never sent upstream", async () => {
  setup()
  I.resetCatalogState({
    origin: BASE,
    models: I.parseCatalog({
      data: {
        categories: [
          {
            models: [
              one({ name: "sn-ok", display_name: "Ok Model", plan: "free" }),
              one({ name: "sn-glm-5-4", display_name: "GLM-5.4", visible: false }),
              one({ name: "sn-glm-5-3", display_name: "GLM-5.3", status: "disabled" }),
            ],
          },
        ],
      },
    }),
    at: Date.now(),
    lastGoodAt: Date.now(),
    token: authOf().access,
  })
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response(JSON.stringify({ model: "sn-ok", choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  const chat = (model) =>
    new Request(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
  try {
    const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const loader = await plugin.auth.loader(async () => authOf())
    for (const blockedModel of ["glm-5.4", "sn-glm-5-4", "GLM-5.4", "raccoon/sn-glm-5-4", "glm-5.3", "sn-glm-5-3"]) {
      const res = await loader.fetch(chat(blockedModel))
      assert.equal(res.ok, false, `${blockedModel} must be blocked locally`)
      assert.equal(res.status, 403)
      const body = await res.json()
      assert.equal(body.error.code, "raccoon_model_unavailable")
      assert.equal(JSON.stringify(body).includes("sn-glm"), false, `${blockedModel} response must not leak a raw id`)
      assert.equal(calls, 0, `${blockedModel} must not reach upstream`)
    }
    // A model the catalog lists as available still goes upstream.
    const ok = await loader.fetch(chat("sn-ok"))
    assert.equal(ok.status, 200)
    assert.equal(calls, 1)
    assert.equal((await ok.json()).model, "sn-ok")
  } finally {
    restore()
  }
})

test("catalog: no anonymous fetch, and entitlement filters pro-only models for the account", async () => {
  setup()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response(JSON.stringify({ data: { categories: [] } }), { status: 200 })
  }
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = { id: "raccoon", models: { fallback: { id: "fallback" } } }
    const out = await plugin.provider.models(provider, {})
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.equal(calls, 0)
    await assert.rejects(() => I.fetchLiveModels(""), /sign-in required/)
    assert.equal(calls, 0)
  } finally {
    restore()
  }
})

test("catalog: entitlement_info decides plan-gated entries; pro account sees them, free account does not", async () => {
  setup()
  const payload = {
    data: {
      categories: [
        {
          models: [
            one({ name: "sn-free", display_name: "Free Model", plan: "free" }),
            one({ name: "sn-pro", display_name: "Pro Model", plan: "pro" }),
          ],
        },
      ],
    },
  }
  let proEnable = false
  let calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).endsWith("/model_catalog")) return new Response(JSON.stringify(payload), { status: 200 })
    if (String(url).includes("/entitlement_info")) {
      return new Response(JSON.stringify({ office: { pro_enable: proEnable, active_plan: { type: proEnable ? "Pro" : "none" } } }), { status: 200 })
    }
    return new Response("unexpected", { status: 500 })
  }
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = { id: "raccoon", models: {} }
    const free = await plugin.provider.models(provider, { auth: authOf() })
    assert.deepEqual(Object.keys(free), ["sn-free"])
    assert.equal(calls.some((u) => u.includes("/entitlement_info")), true)

    I.resetCatalogState()
    proEnable = true
    const pro = await plugin.provider.models(provider, { auth: authOf() })
    assert.deepEqual(Object.keys(pro).sort(), ["sn-free", "sn-pro"])
  } finally {
    restore()
  }
})

test("config hook: migrates old raw keys to public ids, refreshes limits/tags, drops delisted and clamps dynamic limits", async () => {
  setup()
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const cfg = {
      provider: {
        raccoon: {
          models: {
            "sn-deepseek-v4-1-flash-1214": { id: "sn-deepseek-v4-1-flash-1214", name: "old", limit: { context: 500_000, output: 1 }, tag: "500K" },
            "sn-sensenova-6-8-flash-lite": { limit: { context: 256_000, output: 63_999 }, tag: "old" },
            "sn-glm-5-3": { limit: { context: 1_000_000, output: 100_000 } },
            "sn-glm-5-4": { limit: { context: 200_000, output: 64_000 }, tag: "200K" },
            "sn-dynamic": { limit: { context: 1_048_576, output: 50_000 }, tag: "beta" },
            "sn-dynamic-small": { limit: { context: 300_000, output: 50_000 }, tag: "beta" },
          },
        },
      },
    }
    await plugin.config(cfg)
    const models = cfg.provider.raccoon.models
    assert.equal("sn-deepseek-v4-1-flash-1214" in models, false)
    assert.equal(models["deepseek-v4.1-flash-1214"].limit.context, 512_000)
    assert.equal(models["deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash 1214")
    assert.equal(models["deepseek-v4.1-flash-1214"].tag, "512K")
    assert.equal(models["sensenova-6.8-flash-lite"].limit.context, 262_144)
    assert.equal(models["sensenova-6.8-flash-lite"].limit.output, 65_536)
    assert.equal(models["sensenova-6.8-flash-lite"].tag, "262K")
    assert.equal("sn-glm-5-3" in models, false)
    assert.equal(models["glm-5.4"].limit.context, 512_000)
    assert.equal(models["glm-5.4"].limit.output, 100_000)
    assert.equal(models["glm-5.4"].tag, "512K")
    assert.equal(models["sn-dynamic"].limit.context, 1_000_000)
    assert.equal(models["sn-dynamic"].tag, "beta")
    assert.equal(models["sn-dynamic-small"].limit.context, 300_000)
    assert.equal(models["sn-dynamic-small"].tag, "300K · beta")
  } finally {
    restore()
  }
})

test("config hook: delisted models are dropped by public slug, raw id and spelling variants", async () => {
  setup()
  try {
    const plugin = await RaccoonAuthPlugin({ client: {} })
    const cfg = {
      provider: {
        raccoon: {
          models: {
            "glm-5.3": { limit: { context: 1_000_000 }, tag: "1M" },
            "sensenova-6.8-flash": { limit: { context: 1_000_000 } },
            "sensenova-6.8.flash": { limit: { context: 1_000_000 } },
            "kimi-k3": { limit: { context: 1_000_000 } },
            "deepseek-v4.1-flash": { limit: { context: 1_000_000 } },
            "sn-sensenova-6-8-flash": { limit: { context: 1_000_000 } },
            "glm-5.3-p": { limit: { context: 1_000_000 } },
            "glm-5.3-flash": { limit: { context: 1_000_000 }, tag: "1M" },
            "raccoon-chat": { limit: { context: 180_000 }, tag: "180K" },
            "raccoon-chat-ml-5-5": { limit: { context: 180_000 } },
          },
        },
      },
    }
    await plugin.config(cfg)
    const models = cfg.provider.raccoon.models
    for (const dead of [
      "glm-5.3",
      "sensenova-6.8-flash",
      "sensenova-6.8.flash",
      "kimi-k3",
      "deepseek-v4.1-flash",
      "sn-sensenova-6-8-flash",
      "glm-5.3-p",
      "raccoon-chat",
      "raccoon-chat-ml-5-5",
    ]) {
      assert.equal(dead in models, false, `${dead} should be migrated out`)
    }
    assert.equal(I.isDelistedModel("glm-5.3"), true)
    assert.equal(I.isDelistedModel("sn-glm-5-3"), true)
    assert.equal(I.isDelistedModel("sensenova-6.8.flash"), true)
    assert.equal(I.isDelistedModel("raccoon-chat-ml-5-5"), true)
    assert.equal(I.isDelistedModel("raccoon-chat"), true)
    assert.equal(I.isDelistedModel("glm-5.3-flash"), false)
    assert.equal(I.isDelistedModel("sensenova-6.8-flash-lite"), false)
    assert.equal(models["glm-5.3-flash"].name, "GLM-5.3-Flash")
    assert.equal(models["glm-5.3-flash"].limit.context, 512_000)
    assert.equal(models["glm-5.3-flash"].tag, "512K")
  } finally {
    restore()
  }
})

test("loader: stream and non-stream echo the requested public id and never leak the raw id", async () => {
  setup()
  I.resetCatalogState({
    origin: BASE,
    models: I.parseCatalog({
      data: {
        categories: [
          {
            models: [
              one({ name: "sn-qwen4-max", display_name: "Qwen4-Max", context_window: 1_000_000 }),
              one({ name: "sn-sensenova-6-8-flash-lite", display_name: "SenseNova-6.8-Flash-Lite", context_window: 262_144 }),
            ],
          },
        ],
      },
    }),
    at: Date.now(),
    lastGoodAt: Date.now(),
    token: authOf().access,
  })
  const enc = new TextEncoder()
  const seen = []
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body)
    seen.push(parsed.model)
    if (parsed.stream) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(`data: {"model":"${parsed.model}","choices":[{"delta":{"content":"hi"}}]}\n\n`),
            )
            controller.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    }
    return new Response(JSON.stringify({ model: parsed.model, choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const loader = await plugin.auth.loader(async () => authOf())
    const req = (model, stream) =>
      new Request(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
      })
    const jsonRes = await loader.fetch(req("qwen4-max", false))
    assert.equal(seen[0], "sn-qwen4-max")
    const jsonBody = await jsonRes.json()
    assert.equal(jsonBody.model, "qwen4-max")
    assert.equal(JSON.stringify(jsonBody).includes("sn-qwen4-max"), false)

    const sseRes = await loader.fetch(req("sn-sensenova-6-8-flash-lite", true))
    assert.equal(seen[1], "sn-sensenova-6-8-flash-lite")
    const text = await sseRes.text()
    assert.equal(text.includes('"model":"sensenova-6.8-flash-lite"'), true)
    assert.equal(text.includes("sn-sensenova-6-8-flash-lite"), false)
  } finally {
    restore()
  }
})

test("opencode2 modelOf: limits only written when present (no guessed 128000/8192)", () => {
  const provider = { baseURL: BASE, npm: "@ai-sdk/openai-compatible" }
  const bare = modelOf("raccoon", provider, "sn-nolimit", { name: "No Limit", api: { id: "sn-nolimit" } })
  assert.equal("limit" in bare, false)
  const full = modelOf("raccoon", provider, "qwen4-max", {
    name: "Qwen4-Max",
    api: { id: "sn-qwen4-max" },
    limit: { context: 1_000_000, output: 100_000 },
  })
  assert.deepEqual(full.limit, { context: 1_000_000, output: 100_000 })
})

test("availability: permissionDenied arrays filter explicit deny values for unknown accounts; out-of-vocab plan values are kept", () => {
  const payload = {
    categories: [
      {
        models: [
          one({ name: "sn-array-deny", permission: ["denied"] }),
          one({ name: "sn-array-forbidden", access: ["forbidden"] }),
          one({ name: "sn-array-none", permissions: ["none"] }),
          one({ name: "sn-array-free", permission: ["free"] }),
          one({ name: "sn-array-pro", permission: ["pro"] }),
          one({ name: "sn-plan-standard", plan: "standard" }),
          one({ name: "sn-plan-pro", plan: "pro" }),
          one({ name: "sn-plan-none", plan: "none" }),
        ],
      },
    ],
  }
  const unknown = I.parseCatalog(payload)
  assert.deepEqual(unknown.map((m) => m.id), ["sn-array-free", "sn-plan-standard"])
  const free = I.parseCatalog(payload, { account: { known: true, pro: false, plan: "Free", planType: "" } })
  assert.deepEqual(free.map((m) => m.id), ["sn-array-free", "sn-plan-standard"])
  const pro = I.parseCatalog(payload, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } })
  assert.deepEqual(pro.map((m) => m.id), ["sn-array-free", "sn-array-pro", "sn-plan-standard", "sn-plan-pro"])

  assert.equal(I.planAllows("standard", { known: true, pro: false, plan: "Free", planType: "" }), true)
  assert.equal(I.planAllows("standard", { known: true, pro: true, plan: "Pro", planType: "Pro" }), true)
  assert.equal(I.planAllows("none", { known: true, pro: false, plan: "Free", planType: "" }), false)
  assert.equal(I.planAllows("pro", { known: true, pro: false, plan: "Free", planType: "" }), false)
  assert.equal(I.planAllows("pro", { known: false }), false)
})

test("catalog: free/pro accounts are isolated in cache and flights (sequential and concurrent)", async () => {
  setup()
  const payload = {
    data: {
      categories: [
        {
          models: [
            one({ name: "sn-free", display_name: "Free Model", plan: "free" }),
            one({ name: "sn-pro", display_name: "Pro Model", plan: "pro" }),
          ],
        },
      ],
    },
  }
  const roles = new Map()
  let catalogCalls = []
  let entitlementCalls = []
  let gate = null
  const makeToken = (sub) => fakeJwt({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })
  globalThis.fetch = async (url, init) => {
    const auth = String(init?.headers?.Authorization ?? init?.headers?.authorization ?? "")
    const token = auth.replace(/^Bearer\s+/i, "")
    const role = roles.get(token) ?? "other"
    if (String(url).endsWith("/model_catalog")) {
      catalogCalls.push(role)
      if (gate) await gate
      return new Response(JSON.stringify(payload), { status: 200 })
    }
    if (String(url).includes("/entitlement_info")) {
      entitlementCalls.push(role)
      const pro = role === "pro"
      return new Response(JSON.stringify({ office: { pro_enable: pro, active_plan: { type: pro ? "Pro" : "none" } } }), { status: 200 })
    }
    return new Response("unexpected", { status: 500 })
  }
  try {
    const freeToken = makeToken("free-1")
    const proToken = makeToken("pro-1")
    roles.set(freeToken, "free")
    roles.set(proToken, "pro")
    const free = await I.fetchLiveModels(freeToken)
    assert.deepEqual(free.map((m) => m.id), ["sn-free"])
    const pro = await I.fetchLiveModels(proToken)
    assert.deepEqual(pro.map((m) => m.id), ["sn-free", "sn-pro"])
    const freeAgain = await I.fetchLiveModels(freeToken)
    assert.deepEqual(freeAgain.map((m) => m.id), ["sn-free"])
    assert.equal(catalogCalls.length, 2)
    assert.equal(entitlementCalls.length, 2)
    const cached = JSON.stringify(I.catalogState())
    assert.equal(cached.includes(freeToken), false)
    assert.equal(cached.includes(proToken), false)

    // Concurrent free and pro requests must not merge into one origin flight.
    I.resetCatalogState()
    catalogCalls = []
    entitlementCalls = []
    let release
    gate = new Promise((resolve) => {
      release = resolve
    })
    const freeToken2 = makeToken("free-2")
    const proToken2 = makeToken("pro-2")
    roles.set(freeToken2, "free")
    roles.set(proToken2, "pro")
    const pFree = I.fetchLiveModels(freeToken2)
    const pPro = I.fetchLiveModels(proToken2)
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(catalogCalls.length, 2)
    release()
    const [free2, pro2] = await Promise.all([pFree, pPro])
    assert.deepEqual(free2.map((m) => m.id), ["sn-free"])
    assert.deepEqual(pro2.map((m) => m.id), ["sn-free", "sn-pro"])
    assert.deepEqual([...catalogCalls].sort(), ["free", "pro"])
    assert.deepEqual([...entitlementCalls].sort(), ["free", "pro"])
  } finally {
    restore()
  }
})

test("loader: missing content-type JSON/SSE are echoed to the public id with matching declaration", async () => {
  setup()
  I.resetCatalogState({
    origin: BASE,
    models: I.parseCatalog({
      data: {
        categories: [{ models: [one({ name: "sn-kimi-k3-1-pro", display_name: "Kimi K3.1 Pro" })] }],
      },
    }),
    at: Date.now(),
    lastGoodAt: Date.now(),
    token: authOf().access,
  })
  const enc = new TextEncoder()
  const seen = []
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body)
    seen.push(parsed.model)
    if (parsed.stream) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(`data: {"model":"${parsed.model}","choices":[{"delta":{"content":"hi"}}]}\n\n`),
            )
            controller.close()
          },
        }),
        { status: 200 },
      )
    }
    return new Response(
      enc.encode(JSON.stringify({ model: parsed.model, choices: [{ message: { content: "ok" } }] })),
      { status: 200 },
    )
  }
  try {
    const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const loader = await plugin.auth.loader(async () => authOf())
    const req = (model, stream) =>
      new Request(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
      })
    const jsonRes = await loader.fetch(req("kimi-k3.1-pro", false))
    assert.equal(seen[0], "sn-kimi-k3-1-pro")
    assert.match(jsonRes.headers.get("content-type") || "", /application\/json/)
    const jsonBody = await jsonRes.json()
    assert.equal(jsonBody.model, "kimi-k3.1-pro")
    assert.equal(JSON.stringify(jsonBody).includes("sn-kimi-k3-1-pro"), false)

    const sseRes = await loader.fetch(req("kimi-k3.1-pro", true))
    assert.equal(seen[1], "sn-kimi-k3-1-pro")
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/)
    const text = await sseRes.text()
    assert.equal(text.includes('"model":"kimi-k3.1-pro"'), true)
    assert.equal(text.includes("sn-kimi-k3-1-pro"), false)
    assert.equal(text.includes("data: [DONE]"), true)
  } finally {
    restore()
  }
})

test("availability: plan:none/denied/disabled and permission:{denied:true} are explicit unavailable, never relaxed by empty fallback", () => {
  const deniedModels = [
    one({ name: "sn-x-none", plan: "none" }),
    one({ name: "sn-x-denied", plan: "denied" }),
    one({ name: "sn-x-disabled", plan: "disabled" }),
    one({ name: "sn-x-false", plan: false }),
    one({ name: "sn-x-zero", plan: 0 }),
    one({ name: "sn-x-perm", permission: { denied: true } }),
    one({ name: "sn-x-perm-case", permission: { Denied: "TRUE" } }),
    one({ name: "sn-x-perm-nested", permission: { plan: "none" } }),
  ]
  const onlyDenied = { categories: [{ models: deniedModels }] }
  for (const opts of [{}, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }]) {
    const out = I.parseCatalog(onlyDenied, opts)
    assert.deepEqual(out, [])
    const explicit = out[Symbol.for("magpie.catalog.explicitUnavailable")]
    for (const id of [
      "sn-x-none",
      "sn-x-denied",
      "sn-x-disabled",
      "sn-x-false",
      "sn-x-zero",
      "sn-x-perm",
      "sn-x-perm-case",
      "sn-x-perm-nested",
    ]) {
      assert.equal(explicit.has(id), true, `${id} should be remembered as explicitly unavailable`)
    }
    assert.equal(I.entryUnavailable(deniedModels[0], opts.account), true)
    assert.equal(I.entryUnavailable(deniedModels[5], opts.account), true)
  }
  const mixed = {
    categories: [
      {
        models: [
          ...deniedModels,
          one({ name: "sn-x-ok", plan: "free" }),
          one({ name: "sn-x-pro", plan: "pro" }),
        ],
      },
    ],
  }
  assert.deepEqual(I.parseCatalog(mixed).map((m) => m.id), ["sn-x-ok"])
  assert.deepEqual(
    I.parseCatalog(mixed, { account: { known: true, pro: false, plan: "Free" } }).map((m) => m.id),
    ["sn-x-ok"],
  )
  assert.deepEqual(
    I.parseCatalog(mixed, { account: { known: true, pro: true, plan: "Pro", planType: "Pro" } }).map((m) => m.id),
    ["sn-x-ok", "sn-x-pro"],
  )
})

test("catalog: all-explicit-unavailable catalog keeps its explicit set; provider fallback excludes it and loader blocks locally", async () => {
  setup()
  const onlyHidden = {
    data: {
      categories: [{ models: [one({ name: "sn-glm-5-4", display_name: "GLM-5.4", visible: false })] }],
    },
  }
  let catalogCalls = 0
  let chatCalls = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/model_catalog")) {
      catalogCalls++
      return new Response(JSON.stringify(onlyHidden), { status: 200 })
    }
    chatCalls++
    return new Response(JSON.stringify({ model: "sn-glm-5-4", choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    const auth = authOf()
    const live = await I.fetchLiveModels(auth.access)
    assert.deepEqual(live, [])
    const explicit = live[Symbol.for("magpie.catalog.explicitUnavailable")]
    assert.equal(explicit instanceof Set, true)
    assert.equal(explicit.has("sn-glm-5-4"), true)
    assert.equal(explicit.has("glm-5.4"), true)
    assert.equal(catalogCalls, 1)

    const plugin = await RaccoonAuthPlugin({ client: {} })
    const provider = {
      id: "raccoon",
      models: {
        "glm-5.4": { id: "glm-5.4", name: "GLM-5.4" },
        "other-model": { id: "other-model", name: "Other" },
      },
    }
    const listed = await plugin.provider.models(provider, { auth })
    assert.equal(listed[Symbol.for("magpie.fellBack")], true)
    assert.equal("glm-5.4" in listed, false)
    assert.equal("other-model" in listed, true)

    // Fresh state: the loader itself warms the all-explicit catalog, then
    // refuses the model locally without sending a chat request upstream.
    I.resetCatalogState()
    catalogCalls = 0
    chatCalls = 0
    const loaderPlugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } } })
    const loader = await loaderPlugin.auth.loader(async () => authOf())
    const chat = (model) =>
      new Request(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
      })
    for (const blockedModel of ["glm-5.4", "sn-glm-5-4", "GLM-5.4"]) {
      const res = await loader.fetch(chat(blockedModel))
      assert.equal(res.status, 403, `${blockedModel} must be blocked locally`)
      const body = await res.json()
      assert.equal(body.error.code, "raccoon_model_unavailable")
      assert.equal(JSON.stringify(body).includes("sn-glm"), false)
    }
    assert.equal(catalogCalls, 1)
    assert.equal(chatCalls, 0)
  } finally {
    restore()
  }
})
