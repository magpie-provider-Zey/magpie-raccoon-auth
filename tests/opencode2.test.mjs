import assert from "node:assert/strict"
import test from "node:test"

import { wrapFetch } from "../opencode2.mjs"

test("wrapFetch keeps a Request's method and signal when init.body overrides its body", async () => {
  const seen = []
  const controller = new AbortController()
  const wrapped = wrapFetch(
    async (url, init) => {
      seen.push({ url, method: init.method, signal: init.signal, body: init.body, headers: new Headers(init.headers) })
      return new Response("{}")
    },
    "https://base.invalid/v1",
    async () => ({ baseURL: "https://real.invalid/v1", key: "sk-live", headers: { "x-extra": "1" } }),
  )
  const req = new Request("https://base.invalid/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer opencode2-v1-key", "content-type": "application/json" },
    body: JSON.stringify({ old: true }),
    signal: controller.signal,
  })
  await wrapped(req, { body: JSON.stringify({ old: false }) })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, "https://real.invalid/v1/chat/completions")
  assert.equal(seen[0].method, "POST")
  // Node's Request.signal is a derived signal: it follows the caller's
  // controller instead of being the same object
  assert.ok(seen[0].signal instanceof AbortSignal)
  assert.equal(seen[0].signal.aborted, false)
  controller.abort()
  assert.equal(seen[0].signal.aborted, true)
  assert.equal(seen[0].body, JSON.stringify({ old: false }))
  assert.equal(seen[0].headers.get("authorization"), "Bearer sk-live")
  assert.equal(seen[0].headers.get("content-type"), "application/json")
  assert.equal(seen[0].headers.get("x-extra"), "1")

  // init.method and init.signal still win over the Request's
  const override = new AbortController()
  await wrapped(
    new Request("https://base.invalid/v1/items/1", { method: "POST", body: "a", signal: controller.signal }),
    { method: "PUT", body: "b", signal: override.signal },
  )
  assert.equal(seen[1].method, "PUT")
  assert.equal(seen[1].signal, override.signal)
  assert.equal(seen[1].body, "b")
})

test("wrapFetch: a Request without init.body keeps its own body; a GET takes none", async () => {
  const seen = []
  const wrapped = wrapFetch(
    async (url, init) => {
      seen.push({ method: init.method, body: init.body })
      return new Response("{}")
    },
    "https://base.invalid/v1",
    async () => ({ baseURL: "https://base.invalid/v1", key: "k" }),
  )
  await wrapped(new Request("https://base.invalid/v1/chat", { method: "POST", body: "hello" }))
  assert.equal(seen[0].method, "POST")
  assert.equal(seen[0].body, "hello")
  await wrapped(new Request("https://base.invalid/v1/models", { method: "GET" }))
  assert.equal(seen[1].method, "GET")
  assert.equal(seen[1].body, undefined)
})
