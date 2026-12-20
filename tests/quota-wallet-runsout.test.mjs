import test from "node:test"
import assert from "node:assert/strict"

import { _internal } from "../index.mjs"

test("walletRunsOutFields：部分到期不写 runsOutAt/runsOut，整笔到期才写", () => {
  const at = "2026-12-28T16:03:38.000Z"
  assert.deepEqual(_internal.walletRunsOutFields(5000, at, 278), {}, "部分到期不写，避免宿主把整笔余额当成到期")
  assert.deepEqual(_internal.walletRunsOutFields(5000, at, 5000), { runsOutAt: at, runsOut: 5000 })
  assert.deepEqual(_internal.walletRunsOutFields(5000, at, 5000.000000001), { runsOutAt: at, runsOut: 5000.000000001 })
  assert.deepEqual(_internal.walletRunsOutFields(5000, null, 5000), {})
  assert.deepEqual(_internal.walletRunsOutFields(0, at, 0), {})
})
