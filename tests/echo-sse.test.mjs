import assert from "node:assert/strict"
import test from "node:test"

import { _internal as I } from "../index.mjs"

const encoder = new TextEncoder()

function streamFrom(chunks, hooks = {}) {
  let index = 0
  return new ReadableStream({
    pull(controller) {
      hooks.pulls = (hooks.pulls ?? 0) + 1
      if (index < chunks.length) {
        const chunk = chunks[index++]
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk)
      } else if (hooks.hang) {
        return new Promise(() => {})
      } else {
        controller.close()
      }
    },
    cancel(reason) {
      hooks.cancelled = true
      hooks.cancelReason = reason
    },
  })
}

const sseResponse = (body, status = 200, extra = {}) =>
  new Response(body, { status, headers: { "content-type": "text/event-stream; charset=utf-8", ...extra } })

test("servedEchoModelFor: equivalent echo, provider prefix, case and slot labels", () => {
  assert.equal(I.servedEchoModelFor("sn-glm-5-3", "sn-glm-5-3"), null)
  assert.equal(I.servedEchoModelFor("SN-GLM-5-3", "sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.servedEchoModelFor("raccoon/sn-glm-5-3", "sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.servedEchoModelFor(" sn-glm-5-3 ", "sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.servedEchoModelFor("default", "sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.servedEchoModelFor("raccoon", "sn-glm-5-3"), "sn-glm-5-3")
})

test("servedEchoModelFor: known catalog id/name pair rewrites; unknown or real swap passes through", () => {
  assert.equal(I.servedEchoModelFor("GLM-5-3", "sn-glm-5-3"), "sn-glm-5-3")
  assert.equal(I.servedEchoModelFor("sn-glm-5-3", "GLM-5-3"), "GLM-5-3")
  assert.equal(I.servedEchoModelFor("raccoon-8c4485", "Raccoon-Work"), "Raccoon-Work")
  assert.equal(I.servedEchoModelFor("gpt-4o", "sn-glm-5-3"), null)
  assert.equal(I.servedEchoModelFor("sn-deepseek-v5-0", "sn-glm-5-3"), null)
  assert.equal(I.servedEchoModelFor("", "sn-glm-5-3"), null)
  assert.equal(I.servedEchoModelFor(123, "sn-glm-5-3"), null)
  assert.equal(I.servedEchoModelFor("sn-glm-5-3", ""), null)
})

test("rewriteResponseJsonText: rewrites known echo and double-writes reasoning", () => {
  const input = JSON.stringify({
    model: "GLM-5-3",
    choices: [{ message: { role: "assistant", content: "", reasoning_content: "think" } }],
  })
  const out = JSON.parse(I.rewriteResponseJsonText(input, "sn-glm-5-3"))
  assert.equal(out.model, "sn-glm-5-3")
  assert.equal(out.choices[0].message.reasoning, "think")
  assert.equal(out.choices[0].message.reasoning_content, "think")
})

test("rewriteResponseJsonText / rewriteSseDataLine: apiId request echoes the catalog public id; real swap passes", () => {
  const apiId = "sn-deepseek-v4-1-flash-1214"
  const jsonIn = JSON.stringify({ model: apiId, choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(jsonIn, apiId)).model, "deepseek-v4.1-flash-1214")
  const displayIn = JSON.stringify({ model: "DeepSeek V4.1 Flash 1214", choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(displayIn, apiId)).model, "deepseek-v4.1-flash-1214")
  const line = `data: ${JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ delta: { content: "x" } }] })}`
  assert.equal(JSON.parse(I.rewriteSseDataLine(line, "sn-kimi-k3-1-pro").slice(6)).model, "kimi-k3.1-pro")
  const swapIn = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(swapIn, apiId)).model, "sn-kimi-k3-1-pro")
})

test("rewriteSseModel JSON: apiId request echoes the catalog public id, unknown stays", async () => {
  const body = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    "sn-kimi-k3-1-pro",
    "kept",
  )
  const out = await res.json()
  assert.equal(out.model, "kimi-k3.1-pro")
})

test("rewriteResponseJsonText: unknown model stays visible; lone reasoning gets reasoning_content", () => {
  const input = JSON.stringify({ model: "mystery-model", choices: [{ message: { reasoning: "r" } }] })
  const out = JSON.parse(I.rewriteResponseJsonText(input, "sn-glm-5-3"))
  assert.equal(out.model, "mystery-model")
  assert.equal(out.choices[0].message.reasoning_content, "r")
})

test("rewriteResponseJsonText: invalid JSON, missing payload or no target keys is returned untouched", () => {
  assert.equal(I.rewriteResponseJsonText("not-json", "sn-glm-5-3"), "not-json")
  assert.equal(I.rewriteResponseJsonText("", "sn-glm-5-3"), "")
  const plain = JSON.stringify({ choices: [{ message: { content: "hi" } }] })
  assert.equal(I.rewriteResponseJsonText(plain, "sn-glm-5-3"), plain)
})

test("rewriteSseDataLine: rewrites known echo, passes unknown, DONE and non-data lines", () => {
  const line = 'data: {"model":"GLM-5-3","choices":[{"delta":{"reasoning":"x"}}]}'
  const out = I.rewriteSseDataLine(line, "sn-glm-5-3")
  assert.equal(out.startsWith("data: "), true)
  const obj = JSON.parse(out.slice(6))
  assert.equal(obj.model, "sn-glm-5-3")
  assert.equal(obj.choices[0].delta.reasoning_content, "x")

  const unknown = 'data: {"model":"gpt-4o","choices":[{"delta":{}}]}'
  assert.equal(I.rewriteSseDataLine(unknown, "sn-glm-5-3"), unknown)
  assert.equal(I.rewriteSseDataLine("data: [DONE]", "sn-glm-5-3"), "data: [DONE]")
  assert.equal(I.rewriteSseDataLine("event: message", "sn-glm-5-3"), "event: message")
  assert.equal(I.rewriteSseDataLine('data: {"broken"', "sn-glm-5-3"), 'data: {"broken"')
})

test("rewriteSseModel JSON: sets sign-in header, removes length, keeps unknown model", async () => {
  const body = JSON.stringify({ model: "unknown-x", choices: [{ message: { content: "ok" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": String(body.length) } }),
    "sn-glm-5-3",
    "renewed",
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-magpie-sign-in"), "renewed")
  assert.equal(res.headers.get("content-length"), null)
  const out = await res.json()
  assert.equal(out.model, "unknown-x")
})

test("rewriteSseModel JSON: known echo rewritten and reasoning double-written", async () => {
  const body = JSON.stringify({ model: "GLM-5-3", choices: [{ message: { reasoning_content: "a" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    "sn-glm-5-3",
    "kept",
  )
  const out = await res.json()
  assert.equal(out.model, "sn-glm-5-3")
  assert.equal(out.choices[0].message.reasoning, "a")
})

test("rewriteSseModel non-2xx: preserves status and body, only adds sign-in header", async () => {
  const body = JSON.stringify({ error: { message: "bad" } })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 403, headers: { "content-type": "application/json" } }),
    "sn-glm-5-3",
    "kept",
  )
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(await res.text(), body)
})

test("rewriteSseModel SSE: preserves CRLF/LF and blank lines across chunk splits", async () => {
  const raw =
    'data: {"model":"GLM-5-3","choices":[{"delta":{"reasoning_content":"思"}}]}\r\n' +
    "\r\n" +
    'data: {"model":"unknown-model","choices":[{"delta":{"content":"x"}}]}\n' +
    "\n"
  const cuts = [17, 60, 61, 100, raw.length]
  const chunks = []
  let prev = 0
  for (const cut of cuts) {
    chunks.push(raw.slice(prev, cut))
    prev = cut
  }
  const res = await I.rewriteSseModel(sseResponse(streamFrom(chunks)), "sn-glm-5-3", "kept")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("content-length"), null)
  const text = await res.text()
  assert.equal(text.includes("data: [DONE]"), true)
  const lines = text.split(/\r\n|\n/)
  const first = lines.find((l) => l.includes("sn-glm-5-3"))
  assert.ok(first)
  const firstObj = JSON.parse(first.slice(6))
  assert.equal(firstObj.model, "sn-glm-5-3")
  assert.equal(firstObj.choices[0].delta.reasoning, "思")
  assert.equal(lines.some((l) => l === ""), true)
  assert.equal(text.includes("\r\n\r\n"), true)
  assert.equal(text.includes('"model":"unknown-model"'), true)
})

test("transformSseStream: appends missing [DONE] at EOF", async () => {
  const out = await new Response(streamFrom(['data: {"a":1}\n\n'])).text()
  assert.equal(out, 'data: {"a":1}\n\n')
  const transformed = I.transformSseStream(streamFrom(['data: {"a":1}\n\n']), (l) => l, { ensureDone: true })
  const text = await new Response(transformed).text()
  assert.equal(text, 'data: {"a":1}\n\ndata: [DONE]\n\n')
  assert.equal(I.isDoneLine("data: [DONE]"), true)
  assert.equal(I.isDoneLine("data: {x}"), false)
})

test("transformSseStream: existing [DONE] is kept once and reading stops/cancels upstream", async () => {
  const hooks = {}
  const chunks = ['data: {"a":1}\n\ndata: [DONE]\n\ndata: after-done\n\n', "data: second-pull\n\n"]
  const stream = I.transformSseStream(streamFrom(chunks, hooks), (l) => l, { ensureDone: true })
  const text = await new Response(stream).text()
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
  assert.equal(text.includes("after-done"), false)
  assert.equal(text.includes("second-pull"), false)
  assert.equal(hooks.cancelled, true)
  assert.equal(text, 'data: {"a":1}\n\ndata: [DONE]\n\n')
})

test("transformSseStream: trailing line without newline and unicode split across byte chunks", async () => {
  const encoder = new TextEncoder()
  const full = encoder.encode('data: {"model":"GLM-5-3","choices":[{"delta":{"content":"你好"}}]}')
  const split = 20
  const chunks = [full.slice(0, split), full.slice(split)]
  const stream = I.transformSseStream(streamFrom(chunks), (l) => I.rewriteSseDataLine(l, "sn-glm-5-3"), {
    ensureDone: true,
  })
  const text = await new Response(stream).text()
  assert.equal(text.includes("你好"), true)
  assert.equal(text.includes('"model":"sn-glm-5-3"'), true)
  assert.equal(text.endsWith("data: [DONE]\n\n"), true)
})

test("transformSseStream: idle timeout emits one SSE error frame and [DONE]", async () => {
  const hooks = { hang: true }
  const stream = I.transformSseStream(
    streamFrom(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'], hooks),
    (l) => l,
    { ensureDone: true, idleMs: 25 },
  )
  const text = await new Response(stream).text()
  assert.equal(text.includes("空闲超时"), true)
  assert.equal(text.includes('"code":"stream_idle_timeout"'), true)
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
  assert.equal(hooks.cancelled, true)
})

test("transformSseStream: first-chunk timeout reports stream_first_chunk_timeout", async () => {
  const hooks = { hang: true }
  const stream = I.transformSseStream(streamFrom([], hooks), (l) => l, { ensureDone: true, firstChunkMs: 20 })
  const text = await new Response(stream).text()
  assert.equal(text.includes("流式首包超时"), true)
  assert.equal(text.includes('"code":"stream_first_chunk_timeout"'), true)
  assert.equal(text.endsWith("data: [DONE]\n\n"), true)
})

test("transformSseStream: upstream read error closes with a redacted error frame", async () => {
  const body = new ReadableStream({
    pull() {
      throw new Error("upstream failed Bearer secretvalue123")
    },
  })
  const stream = I.transformSseStream(body, (l) => l, { ensureDone: true })
  const text = await new Response(stream).text()
  assert.equal(text.includes("stream_error"), true)
  assert.equal(text.includes("secretvalue123"), false)
  assert.equal(text.includes("[REDACTED]"), true)
  assert.equal(text.endsWith("data: [DONE]\n\n"), true)
})

test("transformSseStream: onDone fires once after normal completion and after cancellation", async () => {
  let calls = 0
  const stream = I.transformSseStream(streamFrom(['data: {"a":1}\n\n']), (l) => l, {
    ensureDone: true,
    onDone: () => calls++,
  })
  await new Response(stream).text()
  assert.equal(calls, 1)

  let cancelCalls = 0
  const hooks = { hang: true }
  const hanging = I.transformSseStream(streamFrom([], hooks), (l) => l, {
    ensureDone: true,
    onDone: () => cancelCalls++,
  })
  const reader = hanging.getReader()
  const pending = reader.read()
  setTimeout(() => reader.cancel("bye"), 5)
  await pending.catch(() => {})
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(cancelCalls, 1)
})

test("fetchWithFirstByteTimeout: timeout rejects with first_byte_timeout Chinese message", async () => {
  const fakeFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")))
    })
  await assert.rejects(
    () => I.fetchWithFirstByteTimeout(fakeFetch, "http://localhost", {}, 15),
    (err) => {
      assert.equal(err.code, "first_byte_timeout")
      assert.equal(err.name, "TimeoutError")
      assert.match(err.message, /首包超时/)
      return true
    },
  )
})

test("fetchWithFirstByteTimeout: caller abort stays AbortError, success returns response and cleanup", async () => {
  const ctrl = new AbortController()
  const fakeFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")))
    })
  const p = I.fetchWithFirstByteTimeout(fakeFetch, "http://localhost", { signal: ctrl.signal }, 5_000)
  ctrl.abort()
  await assert.rejects(p, (err) => {
    assert.equal(err.name !== "TimeoutError", true)
    assert.equal(err.code !== "first_byte_timeout", true)
    return true
  })
  const okFetch = async () => new Response("ok")
  let cleaned = false
  const { res, cleanup } = await I.fetchWithFirstByteTimeout(okFetch, "http://localhost", {}, 5_000)
  assert.equal(await res.text(), "ok")
  cleanup()
  cleanup()
  cleaned = true
  assert.equal(cleaned, true)
})
