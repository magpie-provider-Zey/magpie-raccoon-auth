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
  assert.equal(I.servedEchoModelFor("sn-test-model", "sn-test-model"), null)
  assert.equal(I.servedEchoModelFor("SN-TEST-MODEL", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("raccoon/sn-test-model", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor(" sn-test-model ", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("default", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("raccoon", "sn-test-model"), "sn-test-model")
})

test("servedEchoModelFor: always rewrites to the requested public id; empty inputs stay null", () => {
  assert.equal(I.servedEchoModelFor("Test-Model", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("sn-test-model", "Test-Model"), "Test-Model")
  assert.equal(I.servedEchoModelFor("raccoon-8c4485", "Raccoon-Work"), "raccoon-work")
  assert.equal(I.servedEchoModelFor("gpt-4o", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("sn-deepseek-v5-0", "sn-test-model"), "sn-test-model")
  assert.equal(I.servedEchoModelFor("", "sn-test-model"), null)
  assert.equal(I.servedEchoModelFor(123, "sn-test-model"), null)
  assert.equal(I.servedEchoModelFor("sn-test-model", ""), null)
})

test("rewriteResponseJsonText: rewrites known echo and double-writes reasoning", () => {
  const input = JSON.stringify({
    model: "Test-Model",
    choices: [{ message: { role: "assistant", content: "", reasoning_content: "think" } }],
  })
  const out = JSON.parse(I.rewriteResponseJsonText(input, "sn-test-model"))
  assert.equal(out.model, "sn-test-model")
  assert.equal(out.choices[0].message.reasoning, "think")
  assert.equal(out.choices[0].message.reasoning_content, "think")
})

test("rewriteResponseJsonText / rewriteSseDataLine: apiId request echoes the catalog public id; any other echo rewritten", () => {
  const apiId = "sn-deepseek-v4-1-flash-1214"
  const jsonIn = JSON.stringify({ model: apiId, choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(jsonIn, apiId)).model, "deepseek-v4.1-flash-1214")
  const displayIn = JSON.stringify({ model: "DeepSeek V4.1 Flash 1214", choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(displayIn, apiId)).model, "deepseek-v4.1-flash-1214")
  const line = `data: ${JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ delta: { content: "x" } }] })}`
  assert.equal(JSON.parse(I.rewriteSseDataLine(line, "sn-kimi-k3-1-pro").slice(6)).model, "kimi-k3.1-pro")
  const swapIn = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  assert.equal(JSON.parse(I.rewriteResponseJsonText(swapIn, apiId)).model, "deepseek-v4.1-flash-1214")
})

test("rewriteSseModel JSON: apiId request echoes the catalog public id", async () => {
  const body = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    "sn-kimi-k3-1-pro",
    "kept",
  )
  const out = await res.json()
  assert.equal(out.model, "kimi-k3.1-pro")
})

test("rewriteResponseJsonText: any response model is rewritten to the requested public id; lone reasoning gets reasoning_content", () => {
  const input = JSON.stringify({ model: "mystery-model", choices: [{ message: { reasoning: "r" } }] })
  const out = JSON.parse(I.rewriteResponseJsonText(input, "sn-test-model"))
  assert.equal(out.model, "sn-test-model")
  assert.equal(out.choices[0].message.reasoning_content, "r")
  const publicOut = JSON.parse(I.rewriteResponseJsonText(input, "sn-qwen4-max"))
  assert.equal(publicOut.model, "qwen4-max")
})

test("rewriteResponseJsonText: invalid JSON, missing payload or no target keys is returned untouched", () => {
  assert.equal(I.rewriteResponseJsonText("not-json", "sn-test-model"), "not-json")
  assert.equal(I.rewriteResponseJsonText("", "sn-test-model"), "")
  const plain = JSON.stringify({ choices: [{ message: { content: "hi" } }] })
  assert.equal(I.rewriteResponseJsonText(plain, "sn-test-model"), plain)
})

test("rewriteSseDataLine: rewrites known echo, unknown echo, DONE and non-data lines", () => {
  const line = 'data: {"model":"Test-Model","choices":[{"delta":{"reasoning":"x"}}]}'
  const out = I.rewriteSseDataLine(line, "sn-test-model")
  assert.equal(out.startsWith("data: "), true)
  const obj = JSON.parse(out.slice(6))
  assert.equal(obj.model, "sn-test-model")
  assert.equal(obj.choices[0].delta.reasoning_content, "x")

  const unknown = 'data: {"model":"gpt-4o","choices":[{"delta":{}}]}'
  assert.equal(JSON.parse(I.rewriteSseDataLine(unknown, "sn-test-model").slice(6)).model, "sn-test-model")
  assert.equal(I.rewriteSseDataLine("data: [DONE]", "sn-test-model"), "data: [DONE]")
  assert.equal(I.rewriteSseDataLine("event: message", "sn-test-model"), "event: message")
  assert.equal(I.rewriteSseDataLine('data: {"broken"', "sn-test-model"), 'data: {"broken"')
})

test("rewriteSseModel JSON: sets sign-in header, removes length, rewrites model to requested public id", async () => {
  const body = JSON.stringify({ model: "unknown-x", choices: [{ message: { content: "ok" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": String(body.length) } }),
    "sn-test-model",
    "renewed",
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-magpie-sign-in"), "renewed")
  assert.equal(res.headers.get("content-length"), null)
  const out = await res.json()
  assert.equal(out.model, "sn-test-model")
})

test("rewriteSseModel JSON: known echo rewritten and reasoning double-written", async () => {
  const body = JSON.stringify({ model: "Test-Model", choices: [{ message: { reasoning_content: "a" } }] })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    "sn-test-model",
    "kept",
  )
  const out = await res.json()
  assert.equal(out.model, "sn-test-model")
  assert.equal(out.choices[0].message.reasoning, "a")
})

test("rewriteSseModel non-2xx: preserves status and body, only adds sign-in header", async () => {
  const body = JSON.stringify({ error: { message: "bad" } })
  const res = await I.rewriteSseModel(
    new Response(body, { status: 403, headers: { "content-type": "application/json" } }),
    "sn-test-model",
    "kept",
  )
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(await res.text(), body)
})

test("rewriteSseModel SSE: preserves CRLF/LF and blank lines across chunk splits", async () => {
  const raw =
    'data: {"model":"Test-Model","choices":[{"delta":{"reasoning_content":"思"}}]}\r\n' +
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
  const res = await I.rewriteSseModel(sseResponse(streamFrom(chunks)), "sn-test-model", "kept")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("content-length"), null)
  const text = await res.text()
  assert.equal(text.includes("data: [DONE]"), true)
  const lines = text.split(/\r\n|\n/)
  const first = lines.find((l) => l.includes("sn-test-model"))
  assert.ok(first)
  const firstObj = JSON.parse(first.slice(6))
  assert.equal(firstObj.model, "sn-test-model")
  assert.equal(firstObj.choices[0].delta.reasoning, "思")
  assert.equal(lines.some((l) => l === ""), true)
  assert.equal(text.includes("\r\n\r\n"), true)
  assert.equal(text.includes('"model":"unknown-model"'), false)
  const second = lines.find((l) => l.includes('"content":"x"'))
  assert.ok(second)
  assert.equal(JSON.parse(second.slice(6)).model, "sn-test-model")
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
  const full = encoder.encode('data: {"model":"Test-Model","choices":[{"delta":{"content":"你好"}}]}')
  const split = 20
  const chunks = [full.slice(0, split), full.slice(split)]
  const stream = I.transformSseStream(streamFrom(chunks), (l) => I.rewriteSseDataLine(l, "sn-test-model"), {
    ensureDone: true,
  })
  const text = await new Response(stream).text()
  assert.equal(text.includes("你好"), true)
  assert.equal(text.includes('"model":"sn-test-model"'), true)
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

test("rewriteSseModel: missing content-type JSON and SSE echo to public id and response declaration matches body", async () => {
  const enc = new TextEncoder()
  const jsonBody = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })
  const sseBody = 'data: {"model":"sn-kimi-k3-1-pro","choices":[{"delta":{"content":"hi"}}]}\n\n'

  const jsonRes = await I.rewriteSseModel(
    new Response(enc.encode(jsonBody), { status: 200 }),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: false },
  )
  assert.match(jsonRes.headers.get("content-type") || "", /application\/json/)
  const jsonOut = await jsonRes.json()
  assert.equal(jsonOut.model, "kimi-k3.1-pro")
  assert.equal(JSON.stringify(jsonOut).includes("sn-kimi-k3-1-pro"), false)

  const sseRes = await I.rewriteSseModel(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(sseBody))
          controller.close()
        },
      }),
      { status: 200 },
    ),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: true },
  )
  assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/)
  const sseOut = await sseRes.text()
  assert.equal(sseOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(sseOut.includes("sn-kimi-k3-1-pro"), false)
  assert.equal(sseOut.includes("data: [DONE]"), true)

  // Absent content-type and no stream flag: sniff the actual body.
  const sniffSse = await I.rewriteSseModel(new Response(enc.encode(sseBody), { status: 200 }), "sn-kimi-k3-1-pro", "kept")
  assert.match(sniffSse.headers.get("content-type") || "", /text\/event-stream/)
  const sniffSseOut = await sniffSse.text()
  assert.equal(sniffSseOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(sniffSseOut.includes("sn-kimi-k3-1-pro"), false)
  const sniffJson = await I.rewriteSseModel(new Response(enc.encode(jsonBody), { status: 200 }), "sn-kimi-k3-1-pro", "kept")
  assert.match(sniffJson.headers.get("content-type") || "", /application\/json/)
  assert.equal((await sniffJson.json()).model, "kimi-k3.1-pro")
})

test("rewriteSseModel: missing/text-plain content-type sniffs body instead of request stream flag", async () => {
  const enc = new TextEncoder()
  const jsonBody = JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "ok" } }] })

  // stream:true + missing content-type but JSON body: JSON wins, no [DONE].
  const streamJson = await I.rewriteSseModel(new Response(enc.encode(jsonBody), { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    stream: true,
  })
  assert.match(streamJson.headers.get("content-type") || "", /application\/json/)
  const streamJsonText = await streamJson.text()
  assert.equal(streamJsonText.includes("data: [DONE]"), false)
  const streamJsonOut = JSON.parse(streamJsonText)
  assert.equal(streamJsonOut.model, "kimi-k3.1-pro")
  assert.equal(streamJsonText.includes("sn-kimi-k3-1-pro"), false)

  // text/plain + stream:true but JSON body: still rewritten to application/json.
  const plainJson = await I.rewriteSseModel(
    new Response(enc.encode(jsonBody), { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: true },
  )
  assert.match(plainJson.headers.get("content-type") || "", /application\/json/)
  assert.equal((await plainJson.json()).model, "kimi-k3.1-pro")

  // Missing content-type plain text passes through untouched, no [DONE], no forced type.
  for (const stream of [true, false]) {
    const plainBody = "plain text answer, not JSON"
    const plainRes = await I.rewriteSseModel(new Response(enc.encode(plainBody), { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
      stream,
    })
    const ct = (plainRes.headers.get("content-type") || "").toLowerCase()
    assert.equal(ct.includes("json"), false)
    assert.equal(ct.includes("event-stream"), false)
    const plainOut = await plainRes.text()
    assert.equal(plainOut, plainBody)
    assert.equal(plainOut.includes("data: [DONE]"), false)
  }

  // Non-stream text/plain plain text keeps text/plain and body bytes.
  const plainRes = await I.rewriteSseModel(
    new Response(enc.encode("plain text answer, not JSON"), {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: false },
  )
  assert.match(plainRes.headers.get("content-type") || "", /^text\/plain/i)
  const plainTextOut = await plainRes.text()
  assert.equal(plainTextOut, "plain text answer, not JSON")
  assert.equal(plainTextOut.includes("[DONE]"), false)

  // text/plain with an actual SSE body is sniffed as SSE.
  const sseBody = 'data: {"model":"sn-kimi-k3-1-pro","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
  const textSse = await I.rewriteSseModel(
    new Response(enc.encode(sseBody), { status: 200, headers: { "content-type": "text/plain" } }),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: true },
  )
  assert.match(textSse.headers.get("content-type") || "", /text\/event-stream/)
  const textSseOut = await textSse.text()
  assert.equal(textSseOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(textSseOut.includes("sn-kimi-k3-1-pro"), false)
  assert.equal(textSseOut.includes("data: [DONE]"), true)

  // A text body that merely starts with "{" but is not valid JSON stays untouched.
  const braceText = "{not json} just text"
  const braceRes = await I.rewriteSseModel(new Response(enc.encode(braceText), { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    stream: true,
  })
  assert.equal((braceRes.headers.get("content-type") || "").toLowerCase().includes("json"), false)
  assert.equal(await braceRes.text(), braceText)
})

test("rewriteSseModel: plain text that merely starts with SSE prefixes stays plain text, no [DONE]", async () => {
  const enc = new TextEncoder()
  // A chunk made only of SSE framing lines (even ending on a newline) stays
  // pending: a later chunk may still carry the data event. EOF turns it into
  // plain text, which then passes through byte-for-byte.
  assert.equal(I.sniffBodyKind(": plain note\n"), "incomplete")
  assert.equal(I.sniffBodyKind("event: birthday\n"), "incomplete")
  assert.equal(I.sniffBodyKind("id: 42\n"), "incomplete")
  assert.equal(I.sniffBodyKind("retry: 1000\n\n"), "incomplete")
  assert.equal(I.sniffBodyKind(": plain note\nsecond line"), "text")
  assert.equal(I.sniffBodyKind("id: 42\nname: foo"), "text")
  assert.equal(I.sniffBodyKind("data: hello world"), "text")
  assert.equal(I.sniffBodyKind('data: {"a":1}\n\n'), "sse")
  assert.equal(I.sniffBodyKind("data: [DONE]\n\n"), "sse")
  assert.equal(I.sniffBodyKind('data: {"a":'), "incomplete")
  const plainBodies = [
    ": a plain note",
    ": plain note\nsecond line",
    ": keepalive\n",
    "id: 42",
    "id: 42\nname: foo",
    "event: birthday",
    "retry: 1000",
    "data: hello world",
    "data: not json\n\n",
    'data: {"broken"',
  ]
  for (const plainBody of plainBodies) {
    for (const headers of [{}, { "content-type": "text/plain; charset=utf-8" }]) {
      for (const stream of [true, false]) {
        const res = await I.rewriteSseModel(new Response(enc.encode(plainBody), { status: 200, headers }), "sn-kimi-k3-1-pro", "kept", {
          stream,
          firstChunkMs: 500,
          idleMs: 500,
        })
        const ct = (res.headers.get("content-type") || "").toLowerCase()
        assert.equal(ct.includes("event-stream"), false, `${plainBody} must not be declared SSE`)
        assert.equal(ct.includes("json"), false, `${plainBody} must not be declared JSON`)
        const out = await res.text()
        assert.equal(out, plainBody, `${plainBody} must pass through byte-for-byte`)
        assert.equal(out.includes("[DONE]"), false, `${plainBody} must not get [DONE]`)
      }
    }
  }

  // A body with a JSON data event (or data: [DONE]) is still SSE and gets
  // its model normalized and a [DONE].
  const jsonEvent = 'data: {"model":"sn-kimi-k3-1-pro","choices":[{"delta":{"content":"hi"}}]}\n\n'
  const sse = await I.rewriteSseModel(new Response(enc.encode(jsonEvent), { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    stream: true,
    firstChunkMs: 500,
    idleMs: 500,
  })
  assert.match(sse.headers.get("content-type") || "", /text\/event-stream/)
  const sseOut = await sse.text()
  assert.equal(sseOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(sseOut.includes("sn-kimi-k3-1-pro"), false)
  assert.equal(sseOut.includes("data: [DONE]"), true)

  // Comment/event framing before the JSON data event is still SSE.
  const framed = ': keepalive\n\nevent: message\nid: 1\ndata: {"model":"sn-kimi-k3-1-pro","choices":[]}\n\n'
  const framedRes = await I.rewriteSseModel(new Response(enc.encode(framed), { status: 200 }), "sn-kimi-k3-1-pro", "kept")
  assert.match(framedRes.headers.get("content-type") || "", /text\/event-stream/)
  const framedOut = await framedRes.text()
  assert.equal(framedOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(framedOut.includes("sn-kimi-k3-1-pro"), false)

  // data: [DONE] alone is enough to classify as SSE.
  const doneOnly = await I.rewriteSseModel(new Response(enc.encode("data: [DONE]\n\n"), { status: 200 }), "sn-kimi-k3-1-pro", "kept")
  assert.match(doneOnly.headers.get("content-type") || "", /text\/event-stream/)
  assert.equal(await doneOnly.text(), "data: [DONE]\n\n")

  // An SSE body split mid-prefix / mid-JSON is buffered until parseable.
  const splitChunks = ["da", 'ta: {"model":"sn-kimi-k3-1-pro",', '"choices":[{"delta":{"content":"hi"}}]}\n\n']
  const split = await I.rewriteSseModel(new Response(streamFrom(splitChunks), { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    firstChunkMs: 500,
    idleMs: 500,
  })
  assert.match(split.headers.get("content-type") || "", /text\/event-stream/)
  const splitOut = await split.text()
  assert.equal(splitOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(splitOut.includes("sn-kimi-k3-1-pro"), false)
  assert.equal(splitOut.trimEnd().endsWith("data: [DONE]"), true)
})

test("rewriteAmbiguousBody: first chunk only keepalive/SSE framing stays pending and a later data JSON chunk is normalized", async () => {
  const chunks = [
    ": keepalive\n",
    ': keepalive2\nevent: message\nid: 1\nretry: 100\n\ndata: {"model":"sn-kimi-k3-1-pro","choices":[{"delta":{"content":"hi"}}]}\n\n',
  ]
  for (const headers of [{}, { "content-type": "text/plain; charset=utf-8" }]) {
    const res = await I.rewriteSseModel(
      new Response(streamFrom(chunks), { status: 200, headers }),
      "sn-kimi-k3-1-pro",
      "kept",
      { stream: true, firstChunkMs: 500, idleMs: 500 },
    )
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
    const text = await res.text()
    assert.equal(text.includes(": keepalive\n"), true)
    assert.equal(text.includes('"model":"kimi-k3.1-pro"'), true)
    assert.equal(text.includes("sn-kimi-k3-1-pro"), false)
    assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  }

  // A blank-line first chunk is framing too, not text.
  const blankFirst = await I.rewriteSseModel(
    new Response(streamFrom(["\n", 'data: {"model":"sn-kimi-k3-1-pro","choices":[]}\n\n']), { status: 200 }),
    "sn-kimi-k3-1-pro",
    "kept",
    { stream: true, firstChunkMs: 500, idleMs: 500 },
  )
  assert.match(blankFirst.headers.get("content-type") || "", /text\/event-stream/)
  const blankOut = await blankFirst.text()
  assert.equal(blankOut.includes('"model":"kimi-k3.1-pro"'), true)
  assert.equal(blankOut.includes("sn-kimi-k3-1-pro"), false)
})

test("rewriteAmbiguousBody: hanging first read hits first-chunk timeout and returns the timeout error frame", async () => {
  const hooks = { hang: true }
  const hanging = new ReadableStream({
    pull() {
      return new Promise(() => {})
    },
    cancel() {
      hooks.cancelled = true
    },
  })
  const res = await I.rewriteSseModel(new Response(hanging, { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    firstChunkMs: 25,
    idleMs: 500,
    stream: true,
  })
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
  const text = await res.text()
  assert.equal(text.includes('"code":"stream_first_chunk_timeout"'), true)
  assert.equal(text.includes("首包超时"), true)
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(hooks.cancelled, true)
})

test("rewriteAmbiguousBody: incomplete SSE chunk that hangs hits idle timeout with the error frame", async () => {
  const hooks = { hang: true }
  const body = streamFrom(['data: {"model":"sn-kimi-k3-1-pro"'], hooks)
  const res = await I.rewriteSseModel(new Response(body, { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    firstChunkMs: 500,
    idleMs: 25,
    stream: true,
  })
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
  const text = await res.text()
  assert.equal(text.includes('"code":"stream_idle_timeout"'), true)
  assert.equal(text.includes("空闲超时"), true)
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  assert.equal(hooks.cancelled, true)
})

test("rewriteAmbiguousBody: JSON body that hangs after its first chunk hits idle timeout with the error frame", async () => {
  const hooks = { hang: true }
  const body = streamFrom(['{"model":"sn-kimi-k3-1-pro","choices":['], hooks)
  const res = await I.rewriteSseModel(new Response(body, { status: 200 }), "sn-kimi-k3-1-pro", "kept", {
    firstChunkMs: 500,
    idleMs: 25,
  })
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
  const text = await res.text()
  assert.equal(text.includes('"code":"stream_idle_timeout"'), true)
  assert.equal(text.includes("空闲超时"), true)
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true)
  assert.equal(hooks.cancelled, true)
})

test("rewriteSseModel: JSON and SSE echo preserve every usage field unchanged", async () => {
  const usage = {
    prompt_tokens: 123,
    completion_tokens: 45,
    total_tokens: 168,
    prompt_tokens_details: { cached_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 12 },
    input_tokens: 100,
    output_tokens: 68,
  }
  const keys = Object.keys(usage)

  const jsonBody = JSON.stringify({
    id: "chatcmpl-1",
    model: "sn-kimi-k3-1-pro",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
    usage,
  })
  for (const headers of [{ "content-type": "application/json" }, {}]) {
    const jsonRes = await I.rewriteSseModel(
      new Response(jsonBody, { status: 200, headers }),
      "sn-kimi-k3-1-pro",
      "kept",
      { stream: true },
    )
    const out = await jsonRes.json()
    assert.equal(out.model, "kimi-k3.1-pro")
    assert.deepEqual(out.usage, usage)
    assert.deepEqual(Object.keys(out.usage), keys)
    for (const key of keys) assert.deepEqual(out.usage[key], usage[key])
  }

  const sseBody = [
    `data: ${JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [{ index: 0, delta: { content: "hi" } }] })}`,
    "",
    `data: ${JSON.stringify({ model: "sn-kimi-k3-1-pro", choices: [], usage })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  for (const headers of [{ "content-type": "text/event-stream; charset=utf-8" }, {}]) {
    const sseRes = await I.rewriteSseModel(new Response(sseBody, { status: 200, headers }), "sn-kimi-k3-1-pro", "kept")
    const text = await sseRes.text()
    assert.equal(text.includes("sn-kimi-k3-1-pro"), false)
    const frames = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
      .map((line) => JSON.parse(line.slice(6)))
    assert.equal(frames[0].model, "kimi-k3.1-pro")
    const final = frames.find((frame) => frame.usage)
    assert.ok(final)
    assert.deepEqual(final.usage, usage)
    assert.deepEqual(Object.keys(final.usage), keys)
    for (const key of keys) assert.deepEqual(final.usage[key], usage[key])
  }
})
