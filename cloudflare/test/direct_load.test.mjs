import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { backends, start, url } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { loopback, pair } from "./fixtures/service.mjs"
import { assertDirectLoad, exerciseConcurrentClaims, exerciseConcurrentWorkerChanges, exerciseDirectLoad, runLoad } from "./fixtures/load.mjs"

test("direct load gates include all responses and strict p95 limits", () => {
  const ok = { count: 100, serverErrors: 0, unexpected: 0, p95Ms: 199 }
  const result = { introspection: ok, job: { ...ok, p95Ms: 299 }, heartbeat: ok, telemetry: ok }
  assertDirectLoad(result)
  for (const [action, change] of [["introspection", { p95Ms: 200 }], ["job", { p95Ms: 300 }],
    ["heartbeat", { unexpected: 1 }], ["telemetry", { serverErrors: 1 }], ["job", { count: 0 }]])
    assert.throws(() => assertDirectLoad({ ...result, [action]: { ...ok, ...change } }), assert.AssertionError)
})

function checkLocal(backend) {
  if (backend === "mysql") {
    const local = new URL(url)
    assert.match(local.hostname, /^(localhost|127\.0\.0\.1|\[::1\])$/)
    assert.match(local.pathname, /^\/[a-zA-Z0-9_]+$/)
    assert.equal(local.search, "")
  }
}

async function loadFixture(t, backend, options) {
  checkLocal(backend)
  const fixture = await pair(t, backend, { httpDispatch: true, ...options })
  if (backend === "mysql") {
    const [server] = await fixture.sql("SELECT VERSION() AS version, @@transaction_isolation AS isolation_level")
    assert.match(server.version, /^8\./)
    assert.equal(server.isolation_level, "READ-COMMITTED")
  }
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox", "core_job_archive",
    "core_rate_limits", "core_telemetry", "core_containers", "core_remote_frames"])
    await fixture.sql("DELETE FROM " + table)
  return fixture
}

// Diagnose the loopback, Worker and database path independently of Core's
// request processing. This control is never part of the acceptance sample.
for (const [backend, skip] of backends) test("direct single-query control on " + backend, {
  skip: skip || (process.env.CORE_DIRECT_LOAD_CONTROL !== "1" && "Set CORE_DIRECT_LOAD_CONTROL=1 to profile a single query"),
}, async t => {
  checkLocal(backend)
  const { mf } = await start(t, backend)
  const endpoint = await mf.ready
  const body = JSON.stringify({ op: "query", input: ["SELECT 1 AS ready", []] })
  const decoder = new TextDecoder()
  const actions = [{
    name: "query", allowed: [200],
    request: () => loopback(endpoint, { method: "POST", body, signal: AbortSignal.timeout(20_000) }),
    validate: bytes => JSON.parse(decoder.decode(bytes)).result[0].ready === 1,
  }]
  const warmup = await runLoad(actions, { duration: 2_000 })
  const sample = await runLoad(actions, { duration: 15_000 })
  console.log(backend + " single-query control " + JSON.stringify(sample.query))
  assert.equal(warmup.query.unexpected + sample.query.unexpected, 0)
  assert.ok(sample.query.count > 0)
})

for (const [backend, skip] of backends) test("direct migration load on " + backend, {
  skip: skip || (process.env.CORE_DIRECT_LOAD !== "1" && "Set CORE_DIRECT_LOAD=1 to run the five-minute workload"), timeout: 15 * 60_000,
}, async t => {
  const fixture = await loadFixture(t, backend, { ttl: "120", extraBindings: { BLASTO_INVITE_CODES: "LOAD" } })
  const result = await exerciseDirectLoad(fixture, message => console.log(backend, message))
  console.log(backend + " mixed load results " + JSON.stringify(result))
  // Disconnected clients can leave admitted work running under waitUntil.
  // Never clear tickets to make a run look drained.
  const deadline = Date.now() + 30_000
  let pending
  do {
    const [row] = await fixture.sql("SELECT COUNT(*) AS n FROM core_auth_flows WHERE kind='reverse_activity'")
    pending = Number(row.n)
    if (!pending) break
    await sleep(250)
  } while (Date.now() < deadline)
  console.log(backend + " outstanding direct activities " + pending)
  assert.equal(pending, 0, "the workload must drain before a reverse freeze")
  assertDirectLoad(result)
})

for (const [backend, skip] of backends) test("direct migration load with concurrent claims on " + backend, {
  skip: skip || (process.env.CORE_DIRECT_LOAD !== "1" && "Set CORE_DIRECT_LOAD=1 to run concurrent claims"), timeout: 15 * 60_000,
}, async t => {
  // Registration is sequential. Keep those workers live throughout this claim-only workload.
  const fixture = await loadFixture(t, backend, { ttl: "900", requestTimeout: 180_000 })
  await exerciseConcurrentClaims(fixture, message => console.log(backend, message))
})

for (const [backend, skip] of backends) test("direct migration load with worker changes on " + backend, {
  skip: skip || (process.env.CORE_DIRECT_LOAD !== "1" && "Set CORE_DIRECT_LOAD=1 to run the overlapping worker changes"), timeout: 180_000,
}, async t => {
  const fixture = await loadFixture(t, backend, { ttl: "120" })
  await exerciseConcurrentWorkerChanges(fixture)
})
