import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

const bucket = owner => "telemetry:" + createHash("sha256").update(owner).digest("hex")

for (const [backend, skip] of backends) test("database telemetry admission and batches, on " + backend, { skip }, async t => {
  const { call, ok } = await start(t, backend)
  const owner = unique("telemetry"), peer = unique("telemetry"), another = unique("telemetry")
  const now = 60_000, events = { events: [{ message: "Healthy request", status_code: 200 }] }
  const query = (sql, params) => ok("query", [sql, params])
  const send = (owner, input = {}) => ok("telemetry", { owner, now, body: events, ...input })
  const windows = owner => query("SELECT window_start, count FROM core_rate_limits WHERE bucket=? ORDER BY window_start", [bucket(owner)])
  const batches = owner => query("SELECT owner_user_id, received_at, status, payload FROM core_telemetry WHERE owner_user_id=?", [owner])
  const error = { message: "Could not save data for user@example.test", exception_class: "SaveError", status_code: 500,
    user_id: "raw-telemetry-user", session_id: "raw-telemetry-session", attributes: { authorization: "raw-telemetry-token" } }
  const dedup = await send(owner, { body: { events: [{ ...error, occurrences: 2 }, { ...error, occurrences: 3 },
    { message: "A healthy record", status_code: 200 }] } })
  assert.equal(dedup.status, 200)
  assert.equal(dedup.body.item.occurrences, 5)
  const [stored] = await batches(owner)
  assert.deepEqual([stored.owner_user_id, Number(stored.received_at), stored.status], [owner, now, "processed"])
  assert.doesNotMatch(stored.payload, /user@example\.test|raw-telemetry|healthy record/)
  const canonical = JSON.parse(stored.payload)
  assert.deepEqual(canonical.seen, [2, 3])
  assert.equal(canonical.events.length, 2)
  assert.match(canonical.events[0].fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(canonical.events[0].fingerprint, canonical.events[1].fingerprint)
  assert.deepEqual((await windows(owner)).map(row => [Number(row.window_start), Number(row.count)]), [[now, 1]])

  // Two full tenants leave a third tenant room. Concurrent requests share the one remaining slot.
  await ok("run", ["UPDATE core_rate_limits SET count=19 WHERE bucket=? AND window_start=?", [bucket(owner), now]])
  await ok("run", ["INSERT INTO core_rate_limits (bucket, window_start, count) VALUES (?,?,?)", [bucket(peer), now, 20]])
  const race = await Promise.all(Array.from({ length: 6 }, () => send(owner)))
  assert.deepEqual(race.map(reply => reply.status).sort(), [200, 429, 429, 429, 429, 429])
  const limited = race.find(reply => reply.status === 429)
  assert.deepEqual([limited.body.code, limited.body.retry_after, limited.retryAfter], ["rate_limited", 10, "10"])
  assert.equal((await send(peer)).status, 429)
  assert.equal((await send(another)).status, 200)
  assert.equal((await batches(owner)).length, 2)
  assert.equal(Number((await windows(owner))[0].count), 20)
  assert.equal((await send(owner, { now: now + 9001 })).retryAfter, "1")
  assert.equal((await send(owner, { now: now + 10000 })).status, 200)

  const malformed = unique("telemetry")
  assert.equal((await send(malformed, { body: { events: "not an array" } })).status, 400)
  assert.equal(Number((await windows(malformed))[0].count), 1)
  assert.deepEqual(await batches(malformed), [])

  const failed = unique("telemetry")
  const refusal = await call("telemetry", { owner: failed, now, body: { events: [error] }, rollback: true })
  assert.equal(refusal.status, 409)
  assert.deepEqual(await windows(failed), [])
  assert.deepEqual(await batches(failed), [])

  const large = unique("telemetry"), trace = "line of plain log text ".repeat(1375) + "é😀"
  const input = { events: Array.from({ length: 16 }, () => ({ ...error, stack_trace: trace })) }
  assert.equal((await send(large, { body: input, saved: { max_stack_bytes: 32768 } })).status, 200)
  const [record] = await batches(large)
  assert.match(record.payload, /^chunks:[a-f0-9]{64}:\d+$/)
  const [, object, count] = record.payload.split(":")
  const parts = await query("SELECT part, data FROM core_object_chunks WHERE object_hash=? ORDER BY part", [object])
  assert.equal(parts.length, Number(count))
  assert.ok(parts.every(({ data }) => data.isWellFormed()))
  const restored = JSON.parse(parts.map(({ data }) => data).join(""))
  assert.equal(restored.events.length, 16)
  assert.equal(JSON.parse(restored.events[0].detail).stack_trace, trace)
})
