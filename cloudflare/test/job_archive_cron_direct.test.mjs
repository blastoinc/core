import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("only the verified database archives jobs by the hour, on " + backend, { skip }, async t => {
  const { ok, mf } = await start(t, backend, { bindings: { BLASTO_SERVE_FROM: "database" } })
  const now = Date.UTC(2026, 7, 2), finished = now - 8 * 86_400_000, id = unique("archive-cron")
  const run = (sql, params = []) => ok("run", [sql, params])
  const size = async table => (await ok("query", ["SELECT task_id FROM " + table + " WHERE project_id=? AND task_id=?", ["default", id]])).length
  await run("DELETE FROM core_meta WHERE k IN ('moved','legacy_object_id','reverse_frozen')")
  await run("INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, finished_at, data) VALUES (?,?,?,?,?,?,?,?,?)",
    ["default", id, "owner", "owner", "completed", finished, finished, finished, JSON.stringify({ project: "default", task_id: id,
      id, status: "completed", owner_user_id: "owner", events: [] })])

  const worker = await mf.getWorker()
  await worker.scheduled({ cron: "0 * * * *", scheduledTime: now })
  assert.equal(await size("core_jobs"), 1)
  assert.equal(await size("core_job_archive"), 0)

  await run("INSERT INTO core_meta (k,v) VALUES ('legacy_object_id',?),('moved',?)", [JSON.stringify("fixture"), JSON.stringify({ state: "verified", frozen_at: now, object_id: "fixture" })])
  await worker.scheduled({ cron: "* * * * *", scheduledTime: now })
  assert.equal(await size("core_jobs"), 1)
  assert.equal(await size("core_job_archive"), 0)
  await worker.scheduled({ cron: "0 * * * *", scheduledTime: now })
  assert.equal(await size("core_jobs"), 0)
  assert.equal(await size("core_job_archive"), 1)
})
