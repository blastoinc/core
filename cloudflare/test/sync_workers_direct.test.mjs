import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("sync snapshots and commands, on " + backend, { skip }, async t => {
  const { call, ok } = await start(t, backend)
  const project = unique("sync")
  const first = { project, worker: project + "/one", owner: "owner" }
  const second = { project, worker: "user_sync:member/" + project + "/two", owner: "member" }
  const summary = { version: "1.2.3", max_jobs: 2, paused: false, providers: {} }
  const job = (task_id, status = "running") => ({ task_id, status })
  const control = action => ({ kind: "control", data: { action, id: "ignored" } })
  const heartbeat = (scope, fields = {}) => ({ scope, write: {
    seen: "2026-10-01T10:00:00Z", summary, jobs: [], events: [], ack: [], eventLimit: 2000, ...fields,
  } })
  const sync = (scope, fields) => ok("syncHeartbeat", heartbeat(scope, fields))
  const query = (sql, params) => ok("query", [sql, params])
  const jobs = () => query("SELECT id, owner_user_id, data, revision FROM core_sync_jobs WHERE project_id=? ORDER BY id", [project])
  const events = () => query("SELECT e.data FROM core_sync_events AS e JOIN core_sync_jobs AS j ON e.job_id=j.id WHERE j.project_id=? ORDER BY e.id", [project])

  const one = await sync(first, { jobs: [job("a"), job("b")], commands: [control("pause"), control("resume")],
    events: [{ task_id: "b", value: 1 }, { task_id: "unreported", value: 0 }, { task_id: "a", value: 2 }] })
  const two = await sync(second, { jobs: [job("private")], commands: [control("pause")] })
  assert.deepEqual(one.pending.commands.map(({ action }) => action), ["pause", "resume"])
  assert.deepEqual(one.pending, one.stored)
  assert.ok(one.pending.commands.every(({ id }) => id !== "ignored"))
  assert.deepEqual((await events()).map(({ data }) => JSON.parse(data).value), [1, 2])
  assert.equal((await sync(first, { jobs: [job("a"), job("b")] })).writes, 0)

  // An acknowledged ID has meaning only for the worker that received it.
  const ack = await sync(first, { jobs: [job("a", "completed")], ack: [one.pending.commands[0].id, two.pending.commands[0].id] })
  assert.deepEqual(ack.pending.commands, [one.pending.commands[1]])
  assert.deepEqual(ack.pending, ack.stored)
  assert.deepEqual((await sync(second, { jobs: [job("private")] })).pending.commands, two.pending.commands)
  assert.deepEqual((await events()).map(({ data }) => JSON.parse(data).value), [2])
  assert.deepEqual((await jobs()).map(row => [row.id, row.owner_user_id, JSON.parse(row.data).status]), [
    [project + "/a", "owner", "completed"], [project + "/private", "member", "running"],
  ])

  const collision = await call("syncHeartbeat", heartbeat(first, { jobs: [job("private")] }))
  assert.equal(collision.status, 409)
  const stolen = await call("syncHeartbeat", heartbeat({ ...first, owner: "member" }))
  assert.equal(stolen.status, 409)
  assert.equal((await jobs()).length, 2)

  // A producer that queued a command after a snapshot started makes that snapshot fail in full.
  const stale = await call("syncHeartbeat", { ...heartbeat(first, { jobs: [job("a", "blocked")],
    events: [{ task_id: "a", value: 3 }], ack: [one.pending.commands[1].id] }), beforeCommands: [control("pause")] })
  assert.equal(stale.status, 409)
  assert.deepEqual((await events()).map(({ data }) => JSON.parse(data).value), [2])
  assert.equal(JSON.parse((await jobs())[0].data).status, "completed")
  const fresh = await sync(first, { jobs: [job("a", "completed")] })
  assert.deepEqual(fresh.pending.commands.map(command => command.action), ["resume", "pause"])

  const batch = { ...first, worker: project + "/batch" }
  const many = Array.from({ length: 110 }, (_, index) => job("bulk-" + index))
  const queued = await sync(batch, { jobs: many, commands: many.map(() => control("pause")) })
  assert.equal(queued.pending.commands.length, 110)
  await sync(batch, { jobs: many.map(({ task_id }) => job(task_id, "completed")), ack: queued.pending.commands.map(({ id }) => id) })
  assert.deepEqual((await sync(batch, { jobs: [job("bulk-0", "completed")] })).pending.commands, [])
  assert.deepEqual((await query("SELECT id FROM core_sync_jobs WHERE worker_id=?", [batch.worker])).map(row => row.id), [project + "/bulk-0"])

  const split = { ...first, worker: project + "/split" }, task = "split-data", large = "😀".repeat(260000)
  const splitJob = { ...job(task), note: large }, splitSummary = { ...summary, providers: { local: large } }
  const chunks = await sync(split, { jobs: [splitJob], summary: splitSummary, events: [{ task_id: task, detail: large }],
    commands: [{ kind: "append", data: { task_id: task, text: large } }] })
  assert.equal(chunks.pending.appends[0].text.length, large.length)
  const pointers = await query("SELECT data FROM core_sync_workers WHERE id=? UNION ALL " +
    "SELECT data FROM core_sync_jobs WHERE id=? UNION ALL SELECT data FROM core_sync_events WHERE job_id=? UNION ALL " +
    "SELECT data FROM core_worker_commands WHERE worker_id=?", [split.worker, project + "/" + task, project + "/" + task, split.worker])
  assert.equal(pointers.length, 4)
  for (const { data } of pointers) assert.match(data, /^chunks:[0-9a-f]{64}:2$/)
  assert.equal((await sync(split, { jobs: [splitJob], summary: splitSummary })).writes, 0)
  assert.deepEqual((await sync(split, { ack: chunks.pending.appends.map(item => item.id) })).pending.appends, [])
  for (const { data } of pointers)
    assert.deepEqual(await query("SELECT part FROM core_object_chunks WHERE object_hash=?", [data.split(":")[1]]), [])
})
