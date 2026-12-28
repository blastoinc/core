import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"
import { source, TABLES } from "./fixtures/legacy_source.mjs"

for (const [backend, skip] of backends) test("verified frozen reverse projection round-trips legacy state on " + backend, { skip }, async t => {
  const { ok, call } = await start(t, backend)
  const run = (text, params = []) => ok("run", [text, params])
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_job_archive", "foreman_checkpoints"])
    await run("DELETE FROM " + table)
  const saved = source(), payload = "x".repeat(550_000)
  saved.doc.queues.default.t1.prompt = payload
  saved.pending.push(...Array.from({ length: 41 }, (_, i) => ({ id: `extra-${i}`, worker: "w-a", kind: "task", data: "{}" })))
  saved.live = { at: 1_700_000_000_000, synced: { "w-a": { last_heartbeat: 1_700_000_000 } }, partials: { n1: { l1: "working" } } }
  await ok("legacyWrite", { source: saved })
  const freeze = { id: unique("test-freeze"), object_id: saved.object_id, frozen_at: saved.live.at + 1 }
  const mark = { ...freeze, state: "frozen", in_flight: 0, dialect: backend }
  await run("INSERT INTO core_meta (k,v) VALUES (?,?)", ["moved",
    JSON.stringify({ state: "verified", object_id: saved.object_id, frozen_at: saved.live.at - 1 })])

  const refusal = async (input, reason) => {
    const result = await call("reverseSnapshot", input)
    assert.deepEqual([result.status, result.error, result.retryAfter], [503, "storage_unavailable", "5"])
    assert.equal(result.cause, "reverse snapshot " + reason)
  }
  const unfrozen = "requires a drained direct freeze for the verified destination"
  await refusal({ freeze }, unfrozen)
  await run("INSERT INTO core_meta (k,v) VALUES (?,?)", ["reverse_frozen", JSON.stringify({ ...mark, in_flight: 1 })])
  await refusal({ freeze }, unfrozen)
  await run("UPDATE core_meta SET v=?,revision=revision+1 WHERE k='reverse_frozen'", [JSON.stringify(mark)])
  await refusal({ freeze: { ...freeze, object_id: "different-object" } }, unfrozen)
  await refusal({ freeze, changeMarker: true }, "changed freeze generation during the read")

  const result = await ok("reverseSnapshot", { freeze })
  assert.equal(result.target, saved.object_id)
  assert.equal(result.promptSize, payload.length)
  assert.equal(result.eventCount, 2)
  assert.deepEqual(result.taskOrder, ["t1", "t2", "t9"])
  assert.deepEqual(result.commands, saved.pending.map(row => row.id))
  assert.deepEqual(result.workerIds, saved.workers.map(row => row.id).sort())
  assert.deepEqual(result.eventIds, saved.events.map(row => row.id))
  assert.deepEqual(result.objectParts, Object.keys(saved.kv).filter(key => key.startsWith("object:")).sort())
  assert.deepEqual(result.liveWorkers, ["w-a"])
  assert.deepEqual(result.liveJobs, ["n1"])
  assert.deepEqual(result.credentialKeys, Object.keys(saved.credentials).filter(key => saved.credentials[key] !== null).sort())
  const counts = Object.fromEntries(result.checks.map(check => [check.table, check.count]))
  assert.equal(counts.core_worker_commands, 43)
  assert.equal(counts.core_jobs, 4)
  assert.ok(counts.core_object_chunks >= 4)
  assert.ok(result.checks.every(check => /^[a-f0-9]{64}$/.test(check.sha256)))
  assert.deepEqual((await ok("reverseSnapshot", { freeze })).checks, result.checks)

  // A row that still parses but no longer matches its indexed content must block the projection.
  await run("UPDATE core_nodes SET drained=0 WHERE id='n1'")
  await refusal({ freeze }, "does not round-trip core_nodes")
  await run("UPDATE core_nodes SET drained=1 WHERE id='n1'")
  await run("ALTER TABLE core_owner ADD COLUMN unmapped_field TEXT")
  try { await refusal({ freeze }, "has an unmapped column in core_owner") }
  finally { await run("ALTER TABLE core_owner DROP COLUMN unmapped_field") }
  await run("INSERT INTO core_job_archive (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,data,archived_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?)", ["default", "archive-only", saved.tenant, "owner", "completed", 1, 2, "{}", 3])
  await refusal({ freeze }, "has records in core_job_archive")
  await run("DELETE FROM core_job_archive WHERE project_id='default' AND task_id='archive-only'")
  await run("INSERT INTO core_checkpoints (id,owner_user_id,scope_id,created_at,data) VALUES (?,?,?,?,?)",
    ["history-only", "", "legacy", 1, "{}"])
  await refusal({ freeze }, "has an unmapped record in core_checkpoints")
  await run("DELETE FROM core_checkpoints WHERE id='history-only'")
  await run("INSERT INTO foreman_checkpoints (id,data) VALUES (?,?)", ["checkpoint-history", "{}"])
  await refusal({ freeze }, "has legacy checkpoint history without a restore mapping")
  await run("DELETE FROM foreman_checkpoints WHERE id='checkpoint-history'")
})
