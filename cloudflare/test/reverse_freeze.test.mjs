import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Response } from "miniflare"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("reverse freeze waits for direct activities on " + backend, { skip }, async t => {
  const pauses = new Map(["foreground", "background", "nested"].map(name => [name,
    { entered: Promise.withResolvers(), release: Promise.withResolvers() }]))
  const { call, ok } = await start(t, backend, { outbound: async request => {
    const pause = pauses.get(new URL(request.url).pathname.slice(1))
    assert.ok(pause)
    pause.entered.resolve()
    await pause.release.promise
    return new Response("complete")
  } })
  const run = (sql, params = []) => ok("run", [sql, params])
  const object_id = unique("forward-object"), expected = { object_id, frozen_at: Date.now() - 1000 }
  const id = unique("reverse"), freeze = (args = {}) => ok("reverseFreeze", { expected, id, ...args })
  async function verified() {
    await run("DELETE FROM core_meta WHERE k IN ('moved','legacy_object_id','reverse_frozen')")
    await run("DELETE FROM core_auth_flows WHERE kind='reverse_activity'")
    await run("INSERT INTO core_meta(k,v) VALUES (?,?),(?,?)", [
      "legacy_object_id", JSON.stringify(object_id), "moved", JSON.stringify({ state: "verified", ...expected }),
    ])
  }
  async function blocked(operation, params) {
    const answer = await call(operation, params)
    assert.deepEqual([answer.status, answer.error, answer.retryAfter], [503, "storage_unavailable", "5"])
  }

  await verified()
  await blocked("reverseFreeze", { id })
  await blocked("reverseFreeze", { expected: { ...expected, frozen_at: expected.frozen_at + 1 }, id })
  await blocked("reverseActivity", { expected: { ...expected, object_id: "elsewhere" }, kind: "request" })
  assert.equal(await ok("reverseCancelledWait", { expected }), "cancelled")
  assert.deepEqual(await ok("query", ["SELECT id FROM core_auth_flows WHERE kind='reverse_activity'", []]), [])
  const first = ok("reverseActivity", { expected, kind: "request", foreground: "foreground" })
  try {
    await Promise.race([pauses.get("foreground").entered.promise, first.then(() => assert.fail("foreground completed without release"))])
    assert.deepEqual(await ok("reverseActivity", { expected, kind: "scheduled", background: "background", nested: "nested" }), { admitted: true })
    await pauses.get("background").entered.promise
    const draining = await freeze()
    assert.deepEqual([draining.state, draining.in_flight], ["draining", 2])
    await blocked("reverseActivity", { kind: "queue", expected })
    assert.equal((await call("reverseFreeze", { expected, id: "different-attempt" })).status, 409)
    pauses.get("foreground").release.resolve()
    assert.deepEqual(await first, { admitted: true })
    assert.equal((await freeze()).in_flight, 1)
    pauses.get("background").release.resolve()
    await pauses.get("nested").entered.promise
    assert.equal((await freeze()).in_flight, 1)
    pauses.get("nested").release.resolve()
    let frozen
    for (let i = 0; i < 30; i++) {
      frozen = await freeze()
      if (frozen.state === "frozen") break
      await sleep(20)
    }
    assert.deepEqual(frozen, { state: "frozen", id, object_id, dialect: backend, in_flight: 0,
      forward_frozen_at: expected.frozen_at, frozen_at: frozen.frozen_at })
    assert.ok(frozen.frozen_at > expected.frozen_at)
    assert.deepEqual(await freeze(), frozen)
    await blocked("reverseActivity", { kind: "request", expected })
  } finally {
    for (const { release } of pauses.values()) release.resolve()
  }

  await verified()
  await ok("reverseActivity", { expected, kind: "request" })
  const openGate = () => ok("query", ["SELECT v,revision FROM core_meta WHERE k='reverse_frozen'"])
  const beforeConcurrent = await openGate()
  const concurrent = await Promise.all(Array.from({ length: 8 }, () =>
    ok("reverseActivity", { expected, kind: "request" })))
  assert.deepEqual(concurrent, Array(8).fill({ admitted: true }))
  assert.deepEqual(await openGate(), beforeConcurrent)
  await blocked("reverseRacingActivity", { expected, id })
  assert.equal((await freeze()).state, "frozen")

  await verified()
  await blocked("reverseRacingFreeze", { expected, id })
  assert.deepEqual(await ok("query", ["SELECT k FROM core_meta WHERE k='reverse_frozen'", []]), [])

  await verified()
  await ok("reverseActivity", { expected, kind: "queue", uncertain: true })
  const started = await freeze()
  assert.deepEqual([started.state, started.in_flight], ["draining", 1])
  const later = await freeze({ now: started.started_at + 86_400_000 })
  assert.deepEqual(later, started)
  await blocked("reverseActivity", { expected, kind: "scheduled" })
  await run("DELETE FROM core_auth_flows WHERE kind='reverse_activity'")
})
