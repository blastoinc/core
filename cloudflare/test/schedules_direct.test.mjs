import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("a database schedule slot runs once on " + backend, { skip }, async t => {
  const { ok } = await start(t, backend)
  const id = unique("schedule"), now = Date.now(), past = now - 60_000, future = now + 3_600_000
  const project = "default"
  const seed = (name, at, status = "active") => ({ id: id + "-" + name, status, project, owner_user_id: "owner", owner_created_at: null,
    name, task: { prompt: "Run the saved task" }, trigger: { kind: "daily", time: "06:00", timezone: "UTC" }, source: { kind: "core" },
    next_run_at: new Date(at).toISOString(), created_at: new Date(past).toISOString(), updated_at: new Date(past).toISOString(), last_run: null })
  const active = seed("active", past), revised = seed("revised", past), suspended = seed("suspended", past)
  const paused = seed("paused", past, "paused"), later = seed("later", future)
  const run = (sql, params) => ok("run", [sql, params])
  const query = (sql, params) => ok("query", [sql, params])
  const insert = "INSERT INTO core_schedules (id, owner_user_id, project_id, status, next_run_at, data) VALUES (?,?,?,?,?,?)"
  for (const record of [active, revised, suspended, paused, later])
    await run(insert, [record.id, record.owner_user_id, project, record.status, Date.parse(record.next_run_at), JSON.stringify(record)])
  const due = async () => (await ok("dueSchedules", now)).filter(slot => slot.id.startsWith(id))
  const pending = await due()
  assert.deepEqual(pending.map(slot => slot.id), [active.id, revised.id, suspended.id])
  const dispatch = (slot, valid = true) => ok("runScheduleSlot", { slot, valid })
  const slot = pending[0]
  // Scoping the unit to a schedule must keep unrelated records out of its parsed state.
  const broken = id + "-broken"
  await run(insert, [broken, "owner", project, "paused", null, "invalid JSON"])
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => dispatch(slot)))
    .finally(() => run("DELETE FROM core_schedules WHERE id=?", [broken]))
  const [winner] = outcomes.filter(Boolean)
  assert.equal(outcomes.filter(Boolean).length, 1)
  assert.equal(winner.status, "submitted")
  assert.equal(winner.schedule_id, active.id)
  const runs = id => query("SELECT run_key, data FROM core_schedule_runs WHERE schedule_id=?", [id])
  assert.deepEqual((await runs(active.id)).map(record => record.run_key),
    [createHash("sha256").update(JSON.stringify(["schedule-run", active.id, past])).digest("hex")])
  assert.deepEqual(await query("SELECT status FROM core_jobs WHERE project_id=? AND task_id=?", [project, winner.job_id]), [{ status: "waiting" }])
  const [advanced] = await query("SELECT next_run_at, revision FROM core_schedules WHERE id=?", [active.id])
  assert.ok(Number(advanced.next_run_at) > now)
  assert.equal(Number(advanced.revision), 1)

  // READ COMMITTED may see a due record and the winning attempt's history in different reads.
  await run("UPDATE core_schedules SET next_run_at=?, data=? WHERE id=?", [past, JSON.stringify(active), active.id])
  assert.equal(await dispatch(slot), null)
  assert.equal((await runs(active.id)).length, 1)
  await run("UPDATE core_schedules SET next_run_at=?, data=? WHERE id=?", [future, JSON.stringify(seed("active", future)), active.id])

  const different = past + 10
  revised.next_run_at = new Date(different).toISOString()
  await run("UPDATE core_schedules SET next_run_at=?, data=?, revision=revision+1 WHERE id=?", [different, JSON.stringify(revised), revised.id])
  assert.equal(await dispatch(pending[1]), null)
  assert.equal((await runs(revised.id)).length, 0)
  assert.equal((await dispatch((await due()).find(slot => slot.id === revised.id))).status, "submitted")

  const refused = await dispatch(pending[2], false)
  assert.equal(refused.status, "failed")
  assert.equal(refused.error, "license_suspended")
  assert.equal(refused.job_id, null)
  assert.deepEqual(await due(), [])
})
