import assert from "node:assert/strict"
import test from "node:test"

import { _internal as I } from "../index.mjs"

const thinking135 = () =>
  I.normalizeRaccoonThinking({
    supported: true,
    can_disable: true,
    default_level: "level_3",
    display_levels: [
      { value: "level_5", label: "Max" },
      { value: "level_1", label: "Minimal" },
      { value: "level_3", label: "Medium" },
    ],
  })

test("parseCatalog: categories, tags, limits, rates and thinking levels", () => {
  const out = I.parseCatalog({
    data: {
      categories: [
        {
          models: [
            {
              name: "sn-glm-5-3",
              display_name: "GLM-5-3",
              description: "vendor description",
              tags: ["Vision", " text "],
              context_window: 1000000,
              max_tokens: 99999,
              billing_multiplier: 1.5,
              billing_effective_multiplier: 0.75,
              params: {
                raccoon_thinking: {
                  supported: true,
                  can_disable: true,
                  default_level: "level_3",
                  display_levels: [
                    { value: "level_1", label: "Minimal" },
                    { value: "level_3", label: "Medium" },
                  ],
                },
              },
            },
            {
              model_name: "sn-no-think",
              description: "A caption",
              tags: ["image-understanding"],
              contextWindow: "128000",
              maxTokens: "32000",
              billing_multiplier: 0,
              params: { raccoon_thinking: { supported: false } },
            },
          ],
        },
      ],
    },
  })
  assert.equal(out.length, 2)
  const glm = out.find((m) => m.id === "glm-5.3")
  assert.equal(glm.name, "GLM-5.3")
  assert.equal(glm.context, 1000000)
  assert.equal(glm.output, 99999)
  assert.equal(glm.images, true)
  assert.equal(glm.rate, 0.75)
  assert.equal(glm.rateWas, 1.5)
  assert.equal(glm.free, false)
  assert.equal(glm.reasoning, true)
  assert.equal(glm.thinking.levels.length, 2)
  assert.equal(glm.thinking.canDisable, true)
  assert.equal(glm.thinking.defaultLevel, "level_3")

  const nt = out.find((m) => m.id === "sn-no-think")
  assert.equal(nt.name, "A caption")
  assert.equal(nt.context, 128000)
  assert.equal(nt.output, 32000)
  assert.equal(nt.images, true)
  assert.equal(nt.rate, 0)
  assert.equal(nt.free, true)
  assert.equal(nt.reasoning, false)
  assert.equal(nt.thinking, undefined)
  assert.equal(nt.tag, "128K")
})

test("parseCatalog: dedupes ids, skips unnamed entries and does not append a default model", () => {
  const payload = {
    categories: [
      { models: [{ name: "dup", context_window: 1000 }, { name: "" }, {}] },
      { models: [{ name: "dup", context_window: 5000 }, { display_name: "no-name" }] },
    ],
  }
  const out = I.parseCatalog(payload)
  assert.equal(out.filter((m) => m.id === "dup").length, 1)
  assert.equal(out[0].context, 1000)
  assert.equal(out.some((m) => m.name === "no-name"), false)
  assert.equal(out.some((m) => m.id === "raccoon-chat-ml-5-5"), false)
})

test("parseCatalog: missing or non-array payload yields no models (empty catalog is an upstream failure)", () => {
  assert.deepEqual(I.parseCatalog(null), [])
  assert.deepEqual(I.parseCatalog({ categories: "nope" }), [])
})

test("parseCatalog: model without raccoon_thinking stays reasoning=true; declared unsupported is false", () => {
  const out = I.parseCatalog({
    categories: [
      {
        models: [
          { name: "old-model" },
          { name: "no-think", params: { raccoon_thinking: { supported: false, display_levels: [] } } },
          { name: "levels-only", params: { raccoon_thinking: { supported: false, display_levels: [{ value: "level_2", label: "Low" }] } } },
        ],
      },
    ],
  })
  assert.equal(out.find((m) => m.id === "old-model").reasoning, true)
  assert.equal(out.find((m) => m.id === "no-think").reasoning, false)
  assert.equal(out.find((m) => m.id === "no-think").thinking, undefined)
  assert.equal(out.find((m) => m.id === "levels-only").reasoning, false)
  assert.equal(out.find((m) => m.id === "levels-only").thinking.levels.length, 1)
})

test("normalizeRaccoonThinking: rejects non-objects and empty declarations", () => {
  assert.equal(I.normalizeRaccoonThinking(null), null)
  assert.equal(I.normalizeRaccoonThinking("yes"), null)
  assert.equal(I.normalizeRaccoonThinking([]), null)
  assert.equal(I.normalizeRaccoonThinking({}), null)
  assert.equal(I.normalizeRaccoonThinking({ supported: false, display_levels: [] }), null)
  const t = I.normalizeRaccoonThinking({ supported: true, display_levels: [{ level: "level_2" }, { value: "" }, null] })
  assert.deepEqual(t.levels, [{ value: "level_2", label: "" }])
  assert.equal(t.canDisable, false)
  assert.equal(t.defaultLevel, "")
})

test("levelForEffort: rounds up to the next published level and clamps at the top", () => {
  const t = thinking135()
  assert.equal(I.levelForEffort("minimal", t), "level_1")
  assert.equal(I.levelForEffort("low", t), "level_3")
  assert.equal(I.levelForEffort("medium", t), "level_3")
  assert.equal(I.levelForEffort("high", t), "level_5")
  assert.equal(I.levelForEffort("max", t), "level_5")
  const t1245 = I.normalizeRaccoonThinking({
    supported: true,
    display_levels: ["level_1", "level_2", "level_4", "level_5"].map((v) => ({ value: v })),
  })
  assert.equal(I.levelForEffort("minimal", t1245), "level_1")
  assert.equal(I.levelForEffort("low", t1245), "level_2")
  assert.equal(I.levelForEffort("medium", t1245), "level_4")
  assert.equal(I.levelForEffort("high", t1245), "level_4")
  assert.equal(I.levelForEffort("max", t1245), "level_5")
})

test("levelForEffort: off/none, explicit level names, labels, numbers and unknown efforts", () => {
  const t = thinking135()
  assert.equal(I.levelForEffort("off", t), "off")
  assert.equal(I.levelForEffort("none", t), "off")
  const noOff = I.normalizeRaccoonThinking({ supported: true, display_levels: [{ value: "level_1" }] })
  assert.equal(I.levelForEffort("off", noOff), null)
  assert.equal(I.levelForEffort("level_5", t), "level_5")
  assert.equal(I.levelForEffort("Medium", t), "level_3")
  assert.equal(I.levelForEffort("5", t), "level_5")
  assert.equal(I.levelForEffort("banana", t), null)
  assert.equal(I.levelForEffort("", t), null)
  assert.equal(I.levelForEffort("low", null), null)
  assert.equal(I.levelForEffort("low", { supported: true, levels: [] }), null)
})

test("levelForEffort: non-level_N names fall back to their sorted position", () => {
  const t = I.normalizeRaccoonThinking({
    supported: true,
    display_levels: [{ value: "low", label: "Low" }, { value: "high", label: "High" }, { value: "xtreme", label: "Max" }],
  })
  assert.equal(I.levelForEffort("minimal", t), "low")
  assert.equal(I.levelForEffort("medium", t), "high")
  assert.equal(I.levelForEffort("max", t), "xtreme")
})

test("applyThinkingLevel: sets the level, drops reasoning_effort and preserves other fields", () => {
  const t = thinking135()
  const body = { model: "sn-glm-5-3", messages: [], reasoning_effort: "high", temperature: 0.2 }
  const out = JSON.parse(I.applyThinkingLevel(JSON.stringify(body), t))
  assert.equal(out.raccoon_thinking_level, "level_5")
  assert.equal("reasoning_effort" in out, false)
  assert.equal(out.temperature, 0.2)
  assert.equal(out.model, "sn-glm-5-3")
})

test("applyThinkingLevel: unchanged body, invalid input and missing thinking return null", () => {
  const t = thinking135()
  assert.equal(I.applyThinkingLevel("", t), null)
  assert.equal(I.applyThinkingLevel("not json", t), null)
  assert.equal(I.applyThinkingLevel("[]", t), null)
  assert.equal(I.applyThinkingLevel(JSON.stringify({ raccoon_thinking_level: "level_5" }), t), null)
  assert.equal(I.applyThinkingLevel(JSON.stringify({ reasoning_effort: "high" }), null), null)
  assert.equal(I.applyThinkingLevel(JSON.stringify({ reasoning_effort: "high" }), { supported: true, levels: [] }), null)
})

test("applyThinkingLevel: off removes the level field and still strips reasoning_effort", () => {
  const t = thinking135()
  const out = I.applyThinkingLevel(JSON.stringify({ raccoon_thinking_level: "level_5", reasoning_effort: "off" }), t)
  assert.deepEqual(JSON.parse(out), {})
  const noLevel = I.applyThinkingLevel(JSON.stringify({ reasoning_effort: "off" }), t)
  assert.deepEqual(JSON.parse(noLevel), {})
  const unknownEffort = I.applyThinkingLevel(JSON.stringify({ reasoning_effort: "banana" }), t)
  assert.deepEqual(JSON.parse(unknownEffort), {})
})

test("variantsFor: lists only the levels the model publishes", () => {
  const v = I.variantsFor(thinking135())
  assert.deepEqual(v, {
    off: {},
    minimal: { raccoon_thinking_level: "level_1" },
    low: { raccoon_thinking_level: "level_3" },
    medium: { raccoon_thinking_level: "level_3" },
    high: { raccoon_thinking_level: "level_5" },
    max: { raccoon_thinking_level: "level_5" },
  })
  assert.deepEqual(I.variantsFor(null), {})
  const v2 = I.variantsFor(I.normalizeRaccoonThinking({ supported: true, display_levels: [{ value: "level_2" }] }))
  assert.equal("off" in v2, false)
  assert.equal(v2.low.raccoon_thinking_level, "level_2")
})

test("thinkingOf: matches provider prefix, -p suffix and case; returns null for misses", () => {
  const t = thinking135()
  const models = [{ id: "sn-qwen4-max", thinking: t }, { id: "sn-sensenova-6-8-flash-p", thinking: null }]
  assert.equal(I.thinkingOf("sn-qwen4-max", models), t)
  assert.equal(I.thinkingOf("raccoon/sn-qwen4-max", models), t)
  assert.equal(I.thinkingOf("SN-QWEN4-MAX-P", models), t)
  assert.equal(I.thinkingOf("sn-sensenova-6-8-flash", models), null)
  assert.equal(I.thinkingOf("", models), null)
  assert.equal(I.thinkingOf(null, models), null)
})

test("maskPhone: masks common phone formats and rejects short digit runs", () => {
  assert.equal(I.maskPhone("13800138000"), "138****8000")
  assert.equal(I.maskPhone("+86 13800138000"), "138****8000")
  assert.equal(I.maskPhone("0086-13800138000"), "138****8000")
  assert.equal(I.maskPhone("86 138 0013 8000"), "138****8000")
  assert.equal(I.maskPhone("1234567890"), "")
  assert.equal(I.maskPhone(""), "")
  assert.equal(I.maskPhone(null), "")
})

test("configModels and runtimeModel: capability shape, thinking variants and rates", () => {
  const cfg = I.configModels()
  assert.equal(cfg["sensenova-6.8-flash-lite"].free, true)
  assert.equal(cfg["sensenova-6.8-flash-lite"].rateWas, 0.5)
  assert.deepEqual(cfg["sensenova-6.8-flash-lite"].modalities.input, ["text", "image"])
  assert.equal(cfg["sensenova-6.8-flash-lite"].tag, "262K")
  assert.deepEqual(cfg["glm-5.3-flash"].modalities.input, ["text", "image"])
  assert.equal("raccoon-chat" in cfg, false)
  assert.equal(cfg["glm-5.4"].tag, "512K")
  assert.deepEqual(cfg["glm-5.4"].modalities.input, ["text", "image"])
  const provider = { id: "raccoon" }
  const rm = I.runtimeModel(provider, {
    id: "sn-glm-5-3",
    name: "GLM-5-3",
    context: 1000000,
    output: 100000,
    images: true,
    reasoning: true,
    free: false,
    rate: 0.75,
    thinking: thinking135(),
  })
  assert.equal(rm.providerID, "raccoon")
  assert.equal(rm.api.url.includes("/api/web/llm/v2"), true)
  assert.equal(rm.capabilities.attachment, true)
  assert.equal(rm.capabilities.input.image, true)
  assert.equal(rm.limit.context, 1000000)
  assert.equal(rm.variants.high.raccoon_thinking_level, "level_5")
  assert.equal(rm.rate, 0.75)
})
