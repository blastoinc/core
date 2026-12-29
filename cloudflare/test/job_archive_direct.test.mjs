import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("the job archive moves an eligible batch, on " + backend, { skip }, async t => {
  const { call, ok } = await start(t, backend)
  const prefix = unique("archive"), project = "default", current = prefix, now = Date.UTC(2026, 7, 2), cutoff = now - 7 * 86_400_000
  const prereq = prefix + "-prereq", stopped = prefix + "-stopped", raced = prefix + "-race", old = prefix + "-old"
  const dataHash = createHash("sha256").update(prefix).digest("hex")
  const job = (id, status, finished, { updated = finished ?? 0, data } = {}) => ({
    sql: "INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, finished_at, data) " +
      "VALUES (?,?,?,?,?,?,?,?,?)",
    params: [project, id, current, current, status, updated, updated, finished,
      data ?? JSON.stringify({ project, id, task_id: id, status, owner_user_id: current, events: [] })],
  })
  const query = (sql, params = []) => ok("query", [sql, params])
  const archived = () => query("SELECT task_id, finished_at, revision, data, archived_at FROM core_job_archive " +
    "WHERE project_id=? AND task_id LIKE ? ORDER BY finished_at, task_id", [project, prefix + "%"])
  const marker = async () => Number((await query("SELECT revision FROM core_changes WHERE project_id=?", [project]))[0]?.revision ?? 0)
  const route = (url, body, token) => call("route", { url, body, token, current, method: "POST" })
  const api = async (...args) => {
    const response = await route(...args)
    assert.equal(response.status, 200, JSON.stringify(response))
    assert.equal(response.result.status, 200, JSON.stringify(response.result))
    return response.result.body
  }

  const bulk = Array.from({ length: 24 }, (_, i) => prefix + "-bulk-" + i)
  const onlyAtBoundary = prefix + "-boundary", waiting = prefix + "-waiting", needsStopped = prefix + "-needs-stopped"
  await api("/api/tasks/submit", { id: waiting, prompt: "Run once the old task finishes", depends_on: [prereq] })
  await ok("atomic", [job(raced, "completed", cutoff - 2000), job(prereq, "completed", cutoff - 1000, { data: "chunks:" + dataHash + ":1" }),
    job(stopped, "stopped", cutoff - 999), job(old, "completed", null, { updated: cutoff - 998 }),
    job(onlyAtBoundary, "stopped", cutoff), job(prefix + "-unknown", "completed", null),
    job(prefix + "-active", "review", cutoff - 1000), job(prefix + "-blocked", "blocked", cutoff - 1000),
    ...bulk.map((id, i) => job(id, "completed", cutoff - 900 + i)),
    { sql: "INSERT INTO core_object_chunks (object_hash, part, data) VALUES (?,?,?)", params: [dataHash, 0,
      JSON.stringify({ project, id: prereq, task_id: prereq, status: "completed", owner_user_id: current, events: [], depends_on: [old] })] },
    { sql: "INSERT INTO core_job_events (project_id, task_id, event_key, created_at, data) VALUES (?,?,?,?,?)",
      params: [project, prereq, "000000000000", cutoff - 1000, JSON.stringify({ message: "kept" })] },
    { sql: "INSERT INTO core_job_dependencies (project_id, task_id, depends_on) VALUES (?,?,?)", params: [project, prereq, old] },
    { sql: "INSERT INTO core_job_live (project_id, task_id, lease_id, partial, updated_at) VALUES (?,?,?,?,?)",
      params: [project, prereq, "old-lease", "done", cutoff - 1000] },
  ])
  // A stale candidate makes the first atomic write fail and reload the batch.
  const before = await marker()
  assert.equal(await ok("archive", { now, change: { project, task: raced, status: "paused" } }), 25)
  assert.equal(await marker(), before + 1)
  const first = await archived()
  assert.deepEqual(first.map(row => row.task_id), [prereq, stopped, old, ...bulk.slice(0, 22)])
  assert.deepEqual([first[0].data, Number(first[0].finished_at), Number(first[0].archived_at)],
    ["chunks:" + dataHash + ":1", cutoff - 1000, now])
  assert.equal(Number(first[2].finished_at), cutoff - 998)
  assert.deepEqual(await query("SELECT task_id FROM core_job_live WHERE project_id=? AND task_id=?", [project, prereq]), [])
  const moving = { project, task: bulk[23], current }
  const { detail, reads } = await ok("jobDuringArchive", { ...moving, now })
  assert.equal(reads, 2)
  assert.equal(detail.source, "archive")
  assert.equal(detail.job.task_id, moving.task)
  const archivedKey = { project, task: prereq, current }
  const saved = await ok("jobDuringArchive", archivedKey)
  assert.equal(saved.detail.source, "archive")
  assert.equal(saved.detail.job.task_id, prereq)
  assert.deepEqual(saved.detail.job.events, [{ message: "kept" }])
  assert.equal((await ok("jobDuringArchive", { ...archivedKey, current: "other" })).detail, null)
  assert.equal(await marker(), before + 2)
  assert.equal(await ok("archive", { now }), 0)
  assert.deepEqual((await query("SELECT task_id FROM core_jobs WHERE project_id=? AND task_id LIKE ? ORDER BY task_id", [project, prefix + "%"]))
    .map(row => row.task_id), [prefix + "-active", prefix + "-blocked", onlyAtBoundary, raced, prefix + "-unknown", waiting])

  // Normal submission and claim can resolve an older dependency without rewriting its archived children.
  await api("/api/tasks/submit", { id: needsStopped, prompt: "Wait for the stopped task", depends_on: [stopped] })
  const reused = await route("/api/tasks/submit", { id: prereq, prompt: "Reuse an archived ID" })
  assert.equal(reused.status, 409)
  const { token } = await api("/api/nodes/tokens", {})
  const worker = prefix + "-worker"
  await api("/api/nodes/register", { node_id: worker, providers: ["codex"] }, token)
  const lease = await api("/api/nodes/" + worker + "/claim", {}, token)
  assert.equal(lease.task.task_id, waiting)
  await api("/api/nodes/" + worker + "/complete", { lease_id: lease.lease_id, status: "completed" }, token)
  const [done] = await query("SELECT finished_at, updated_at FROM core_jobs WHERE project_id=? AND task_id=?", [project, waiting])
  assert.ok(Number(done.finished_at) > 0)
  assert.equal(Number(done.finished_at), Number(done.updated_at))
  assert.equal((await api("/api/nodes/" + worker + "/claim", {}, token)).task, null)
  await api("/api/jobs/" + onlyAtBoundary + "/resume", {})
  assert.equal((await query("SELECT finished_at FROM core_jobs WHERE project_id=? AND task_id=?", [project, onlyAtBoundary]))[0].finished_at, null)
  assert.equal((await query("SELECT data FROM core_job_events WHERE project_id=? AND task_id=?", [project, prereq]))[0].data,
    JSON.stringify({ message: "kept" }))
  assert.deepEqual(await query("SELECT depends_on FROM core_job_dependencies WHERE project_id=? AND task_id=?", [project, prereq]), [{ depends_on: old }])
  assert.equal((await query("SELECT data FROM core_object_chunks WHERE object_hash=?", [dataHash])).length, 1)
})
