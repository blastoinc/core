import assert from "node:assert/strict"
import test from "node:test"
import { Response } from "miniflare"
import { backends, start } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"

const jobs = "blasto-core-jobs", telemetry = "blasto-core-telemetry"

for (const [backend, skip] of backends) test("queue deliveries use durable outbox leases on " + backend, { skip }, async t => {
  let sent = 0, busy = false, hold
  const { ok } = await start(t, backend, {
    bindings: { BLASTO_SERVE_FROM: "database", EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_EMAIL_API_TOKEN: "fixture", EMAIL_FROM: "core@example.test" },
    outbound: async request => {
      if (!request.url.endsWith("/email/sending/send")) return Response.error()
      sent++
      if (hold) { hold.entered.resolve(); await hold.release.promise }
      return Response.json({ success: !busy }, { status: busy ? 503 : 200 })
    },
  })
  const run = (sql, params = []) => ok("run", [sql, params])
  // Other serial MySQL suites can leave saved mail and connector settings under their fixture key.
  for (const table of [...TABLES, "core_outbox"]) await run("DELETE FROM " + table)
  const expected = { frozen_at: Date.now(), object_id: "fixture" }
  await run("INSERT INTO core_meta (k,v) VALUES ('legacy_object_id',?),('moved',?)", [
    JSON.stringify("fixture"), JSON.stringify({ state: "verified", ...expected })])
  const queue = async () => ok("outboxQueue", { key: crypto.randomUUID(),
    effect: { topic: "email", payload: { to: "reader@example.test", kind: "notification", message: "Review this task" } } })
  const deliver = (queue, ids) => ok("outboxDelivery", { queue, ids })
  const id = await queue()

  const attachment = crypto.randomUUID()
  assert.deepEqual(await ok("outboxPublish", { rows: [{ id, topic: "email" }, { id: attachment, topic: "intake-upload" }] }),
    { jobs: [{ body: { id } }], telemetry: [{ body: { id: attachment } }] })
  assert.deepEqual(await ok("outboxPublish", { minute: true }), { jobs: [{ body: { id } }], telemetry: [] })
  assert.equal(sent, 0)
  const { acknowledged, ...other } = await deliver(telemetry, [id, "invalid"])
  assert.deepEqual(acknowledged.toSorted(), [id, "invalid"].toSorted())
  assert.deepEqual(other, { retried: [], dead: [] })
  assert.equal(sent, 0)
  assert.deepEqual(await deliver(jobs, [id, id]), { acknowledged: [id, id], retried: [], dead: [] })
  await deliver(jobs, [id])
  assert.equal(sent, 1)

  const expired = await queue()
  await run("UPDATE core_outbox SET status='leased',lease_owner='earlier',lease_until=? WHERE id=?", [Date.now() + 60000, expired])
  const held = await deliver(jobs, [expired])
  assert.equal(held.retried[0][0], expired)
  assert.equal(sent, 1)
  await run("UPDATE core_outbox SET lease_until=1 WHERE id=?", [expired])
  await Promise.all([deliver(jobs, [expired]), deliver(jobs, [expired])])
  assert.equal(sent, 2)
  assert.deepEqual(await ok("query", ["SELECT id FROM core_outbox WHERE id=?", [expired]]), [])

  const retry = await queue()
  busy = true
  const retried = await deliver(jobs, [retry, retry])
  assert.deepEqual(retried.acknowledged, [])
  assert.deepEqual(retried.retried.map(([id]) => id), [retry, retry])
  assert.ok(retried.retried.every(([, delay]) => delay > 0 && delay <= 60))
  assert.equal(sent, 3)
  await run("UPDATE core_outbox SET attempts=5,lease_until=1 WHERE id=?", [retry])
  assert.deepEqual(await deliver(jobs, [retry, retry]), { acknowledged: [retry, retry], retried: [], dead: [{ id: retry }] })
  assert.equal(sent, 3)
  await run("DELETE FROM core_outbox WHERE id=?", [retry])

  busy = false
  const active = await queue(), later = await queue()
  hold = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  const delivering = deliver(jobs, [active])
  const freeze = () => ok("reverseFreeze", { expected, id: "queue-freeze" })
  try {
    await Promise.race([hold.entered.promise, delivering.then(() => assert.fail("provider did not pause"))])
    const draining = await freeze()
    assert.deepEqual([draining.state, draining.in_flight], ["draining", 1])
    assert.deepEqual(await deliver(jobs, [later]), { acknowledged: [], retried: [[later, 60]], dead: [] })
  } finally { hold.release.resolve() }
  assert.deepEqual((await delivering).acknowledged, [active])
  assert.equal((await freeze()).state, "frozen")
  assert.deepEqual(await deliver(jobs, [later]), { acknowledged: [], retried: [[later, 60]], dead: [] })
  assert.equal(sent, 4)
  await run("DELETE FROM core_outbox WHERE id=?", [later])
  await run("DELETE FROM core_meta WHERE k IN ('moved','legacy_object_id','reverse_frozen')")
})
