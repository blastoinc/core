import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"
import { source, TABLES } from "./fixtures/legacy_source.mjs"

for (const [backend, skip] of backends) test("verified frozen reverse projection round-trips legacy state on " + backend, { skip }, async t => {
  const { ok, call } = await start(t, backend)
  const run = (text, params = []) => ok("run", [text, params])
  const tables = [...TABLES, "core_node_live", "core_job_live", "core_job_archive", "core_outbox", "core_telemetry",
    "core_rate_limits", "core_remote_frames", "core_containers"]
  for (const table of tables) await run("DELETE FROM " + table)
  await run("DROP TABLE IF EXISTS foreman_checkpoints")
  const saved = source(), payload = "x".repeat(550_000)
  saved.doc.queues.default.t1.prompt = payload
  const history = Object.fromEntries(Array.from({ length: 42 }, (_, i) => [`archive-${i}`, { status: "stopped" }]))
  history["archive-large"] = { status: "completed", prompt: payload, depends_on: ["t1"], events: [{ type: "tool", text: payload }] }
  const { t1, t2 } = saved.doc.queues.default
  saved.doc.queues.default = { t1, ...history, t2 }
  saved.pending.push(...Array.from({ length: 41 }, (_, i) => ({ id: `extra-${i}`, worker: "w-a", kind: "task", data: "{}" })))
  saved.live = { at: 1_700_000_000_000, synced: { "w-a": { last_heartbeat: 1_700_000_000 } }, partials: { n1: { l1: "working" } } }
  const movedAt = saved.live.at - 1
  saved.credentials.cutover = { frozen: true, frozen_at: movedAt }
  saved.doc.queues.default["2"] = { status: "waiting", prompt: "first" }
  saved.doc.queues.default["1"] = { status: "waiting", prompt: "second" }
  const syncSizes = [saved.workers, saved.jobs, saved.events, saved.pending].map(rows => {
    rows[0].data = JSON.stringify({ ...JSON.parse(rows[0].data), payload })
    return rows[0].data.length
  })
  saved.live.synced["w-a"].payload = payload
  syncSizes.push(JSON.stringify(saved.live.synced["w-a"]).length)
  await ok("legacyWrite", { source: saved })
  await run("UPDATE core_jobs SET created_at=1000 WHERE project_id='default' AND task_id='2'")
  await run("UPDATE core_jobs SET created_at=1001 WHERE project_id='default' AND task_id='1'")
  const [{ data }] = await ok("query", ["SELECT data FROM core_sync_events WHERE id=5", []])
  const [, originalHash, parts] = data.split(":")
  const randomHash = createHash("sha256").update(crypto.randomUUID()).digest("hex")
  await run("UPDATE core_object_chunks SET object_hash=? WHERE object_hash=?", [randomHash, originalHash])
  await run("UPDATE core_sync_events SET data=? WHERE id=5", ["chunks:" + randomHash + ":" + parts])
  const freeze = { id: unique("test-freeze"), object_id: saved.object_id, frozen_at: saved.live.at + 1 }
  const mark = { ...freeze, state: "frozen", in_flight: 0, dialect: backend, forward_frozen_at: movedAt }
  await run("INSERT INTO core_meta (k,v) VALUES (?,?)", ["moved",
    JSON.stringify({ state: "verified", object_id: saved.object_id, frozen_at: movedAt })])

  const refusal = async (input, reason) => {
    const result = await call("reverseSnapshot", input)
    assert.deepEqual([result.status, result.error, result.retryAfter], [503, "storage_unavailable", "5"])
    assert.equal(result.cause, "reverse snapshot " + reason)
  }
  const unfrozen = "requires a drained direct freeze for the verified destination"
  await refusal({ freeze }, unfrozen)
  await run("INSERT INTO core_meta (k,v) VALUES (?,?)", ["reverse_frozen", JSON.stringify({ ...mark, in_flight: 1 })])
  await refusal({ freeze }, unfrozen)
  await run("UPDATE core_meta SET v=?,revision=revision+1 WHERE k='reverse_frozen'", [JSON.stringify({ ...mark, forward_frozen_at: movedAt + 1 })])
  await refusal({ freeze }, unfrozen)
  await run("UPDATE core_meta SET v=?,revision=revision+1 WHERE k='reverse_frozen'", [JSON.stringify(mark)])
  await refusal({ freeze: { ...freeze, object_id: "different-object" } }, unfrozen)
  await run("INSERT INTO core_auth_flows (kind,id,data) VALUES ('reverse_activity','in-progress','{}')")
  await refusal({ freeze }, "still has active database operations")
  await run("DELETE FROM core_auth_flows WHERE kind='reverse_activity'")
  await refusal({ freeze, changeMarker: true }, "changed freeze generation during the read")

  const result = await ok("reverseSnapshot", { freeze })
  assert.equal(result.target, saved.object_id)
  assert.equal(result.promptSize, payload.length)
  assert.equal(result.eventCount, 2)
  assert.deepEqual(result.syncSizes, syncSizes)
  assert.deepEqual(result.taskOrder, ["1", "2", "t1", ...Object.keys(history), "t2", "t9"])
  assert.deepEqual(result.commands, saved.pending.map(row => row.id))
  assert.deepEqual(result.workerIds, saved.workers.map(row => row.id).sort())
  assert.deepEqual(result.eventIds, saved.events.map(row => row.id))
  assert.deepEqual(result.objectParts, Object.keys(saved.kv).filter(key => key.startsWith("object:")).sort())
  assert.deepEqual(result.liveWorkers, ["w-a"])
  assert.deepEqual(result.liveJobs, ["n1"])
  assert.deepEqual(result.credentialKeys, Object.keys(saved.credentials).filter(key => saved.credentials[key] !== null).sort())
  const counts = Object.fromEntries(result.checks.map(check => [check.table, check.count]))
  assert.equal(counts.core_worker_commands, 43)
  assert.equal(counts.core_jobs, 6 + Object.keys(history).length)
  assert.ok(counts.core_object_chunks >= 8)
  assert.ok(result.checks.every(check => /^[a-f0-9]{64}$/.test(check.sha256)))
  // The freeze can overtake cron after a terminal transition, a requeue or a deletion.
  for (const task of ["archive-large", "t2", "deleted"])
    await run("INSERT INTO core_job_live (project_id,task_id,lease_id,partial,updated_at) VALUES ('default',?,'stale','discard',1)", [task])
  assert.equal(counts.core_job_live, 1)
  assert.deepEqual((await ok("reverseSnapshot", { freeze })).checks, result.checks)
  assert.equal((await ok("query", ["SELECT task_id FROM core_job_live WHERE lease_id='stale'", []])).length, 3)

  // A row that still parses but no longer matches its indexed content must block the projection.
  await run("UPDATE core_nodes SET drained=0 WHERE id='n1'")
  await refusal({ freeze }, "does not round-trip core_nodes")
  await run("UPDATE core_nodes SET drained=1 WHERE id='n1'")
  await run("ALTER TABLE core_owner ADD COLUMN unmapped_field TEXT")
  try { await refusal({ freeze }, "has an unmapped column in core_owner") }
  finally { await run("ALTER TABLE core_owner DROP COLUMN unmapped_field") }
  const columns = "project_id,task_id,tenant_id,owner_user_id,status,node_id,lease_id,lease_expires_at,created_at,updated_at,finished_at,revision,data"
  const histories = "project_id='default' AND task_id LIKE 'archive-%'"
  await run(`INSERT INTO core_job_archive (${columns},archived_at) SELECT ${columns}, ? FROM core_jobs WHERE ${histories}`, [freeze.frozen_at])
  await refusal({ freeze }, "has a job key in both active and archive storage")
  await run("DELETE FROM core_jobs WHERE " + histories)
  const restored = await ok("reverseSnapshot", { freeze })
  assert.deepEqual(restored.checks, result.checks)
  assert.deepEqual(restored.taskOrder, result.taskOrder)
  assert.deepEqual(restored.archive, { promptSize: payload.length, eventSize: payload.length, dependsOn: ["t1"] })
  await run("UPDATE core_job_archive SET status='running' WHERE project_id='default' AND task_id='archive-large'")
  await refusal({ freeze }, "has a nonterminal archive job")
  await run("UPDATE core_job_archive SET status='completed' WHERE project_id='default' AND task_id='archive-large'")
  await run("DELETE FROM core_job_dependencies WHERE project_id='default' AND task_id='archive-large'")
  await refusal({ freeze }, "has a different count for core_job_dependencies")
  await run("INSERT INTO core_job_dependencies (project_id,task_id,depends_on) VALUES ('default','archive-large','t1')")
  const objectHash = createHash("sha256").update("unowned checkpoint fixture").digest("hex")
  const unowned = `chunks:${objectHash}:2`
  const rawParts = ['{\n  "record": ', '{ "object_key": "historic.json" }, "storage": { "objects": "local", "prefix": "legacy/" }\n}\n']
  await run("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,0,?),(?,1,?)",
    [objectHash, rawParts[0], objectHash, rawParts[1]])
  await run("INSERT INTO core_checkpoints (id,owner_user_id,scope_id,created_at,object_key,data) VALUES (?,?,?,?,?,?)",
    ["history-only", "", "legacy", 1, "historic.json", unowned])
  await refusal({ freeze }, "has an unmapped record in core_checkpoints")
  await run("CREATE TABLE foreman_checkpoints (id VARCHAR(128) PRIMARY KEY, data TEXT NOT NULL)")
  const legacy = { id: "checkpoint-history", data: ' { "historic":  true } \n' }
  await run("INSERT INTO foreman_checkpoints (id,data) VALUES (?,?)", [legacy.id, legacy.data])
  await refusal({ freeze }, "has legacy checkpoint history without a restore mapping")

  // Forward projection hashes checkpoint text as UTF-8, even when every character fits in one Latin-1 byte.
  const name = "legacy/historic.json", contents = "café"
  const localHash = createHash("sha256").update("object:" + name).digest("hex")
  await run("INSERT INTO core_objects (object_key,backend,size_bytes,sha256,created_at) VALUES (?,'local',?,?,1)",
    [name, Buffer.byteLength(contents), createHash("sha256").update(contents).digest("hex")])
  await run("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,0,?)", [localHash, contents])

  const frameId = "fixture-frame", frameHash = createHash("sha256").update("remote-frame:" + frameId).digest("hex")
  await run("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,0,?)", [frameHash, '{"image":"fixture"}'])
  await run("INSERT INTO core_remote_frames (session_id,seq,updated_at,data) VALUES (?,4,1,'chunks:1')", [frameId])
  await run("INSERT INTO core_rate_limits (bucket,window_start,count) VALUES ('fixture-limit',1,3)")
  await run("INSERT INTO core_telemetry (id,owner_user_id,received_at,status,payload) VALUES ('completed-telemetry','owner',1,'processed','{}')")
  await run("INSERT INTO core_containers (node_id,status,updated_at) VALUES ('fixture-container','running',1)")
  await run("INSERT INTO core_outbox (id,topic,dedupe_key,status,due_at,payload) VALUES ('unfinished-effect','email','fixture-effect','pending',1,'{}')")
  const unfinished = await call("reversePlan", { freeze })
  assert.deepEqual([unfinished.status, unfinished.error], [503, "storage_unavailable"])
  await run("UPDATE core_outbox SET status='dead' WHERE id='unfinished-effect'")

  const plan = await ok("reversePlan", { freeze })
  assert.deepEqual(plan.sidecar.foreman_checkpoints, [legacy])
  assert.deepEqual(plan.sidecar.core_checkpoints.map(({ id, owner_user_id, data }) => ({ id, owner_user_id, data })),
    [{ id: "history-only", owner_user_id: "", data: unowned }])
  assert.deepEqual(await ok("query", ["SELECT checkpoint_id FROM core_checkpoint_heads WHERE checkpoint_id=?", ["history-only"]]), [])
  assert.deepEqual(plan.sidecar.core_object_chunks.map(row => row.data), [...rawParts, '{"image":"fixture"}'])
  assert.deepEqual(plan.sidecar.core_remote_frames.map(row => row.session_id), [frameId])
  assert.deepEqual(plan.sidecar.core_rate_limits.map(row => row.count), [3])
  assert.deepEqual(plan.sidecar.core_telemetry.map(row => row.id), ["completed-telemetry"])
  assert.deepEqual(plan.sidecar.core_containers.map(row => row.node_id), ["fixture-container"])
  assert.deepEqual(plan.sidecar.core_outbox.map(row => row.status), ["dead"])
  assert.deepEqual([plan.stable, plan.newSalt, plan.wrongTarget, plan.wrongSecret, plan.outOfOrder, plan.tampered, plan.wrongReceipt],
    [true, true, true, true, true, true, true])
  assert.equal(plan.replay, "duplicate")
  assert.equal(plan.receipt.next_page, plan.count)
  assert.match(plan.receipt.last_sha256, /^[a-f0-9]{64}$/)

  // Leave no mock-sealed values behind for Worker suites that use a real vault.
  for (const table of tables) await run("DELETE FROM " + table)
  await run("DROP TABLE foreman_checkpoints")
})
