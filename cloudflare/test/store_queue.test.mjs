import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"

const { text } = buildSync({ entryPoints: ["src/db/store_queue.ts"], bundle: true, write: false, format: "esm" }).outputFiles[0]
const { storeQueue } = await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))

test("store operations wait before opening a connection and release their place on failure", async () => {
  const reports = storeQueue(4), reads = storeQueue(4), env = {}
  const release = Promise.withResolvers(), occupied = Promise.withResolvers()
  let active = 0, peak = 0, started = 0
  const all = Promise.allSettled(Array.from({ length: 100 }, (_, i) => reports(env, async () => {
    started++
    peak = Math.max(peak, ++active)
    if (active === 4) occupied.resolve()
    try {
      await release.promise
      if (i === 0) throw new Error("fixture failure")
      return i
    } finally { active-- }
  })))
  await occupied.promise
  try {
    assert.equal(await reads(env, async () => "read"), "read")
    assert.equal(await reports({}, async () => "other"), "other")
    assert.equal(started, 4)
  } finally { release.resolve() }
  const results = await all
  assert.equal(results[0].reason.message, "fixture failure")
  assert.deepEqual(results.slice(1).map(result => result.value), Array.from({ length: 99 }, (_, i) => i + 1))
  assert.equal(peak, 4)
  assert.equal(active, 0)
})
