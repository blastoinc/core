import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { backends, start, unique } from "./fixtures/direct.mjs"
import { alias } from "./fixtures/sql.mjs"

const { text } = buildSync({ entryPoints: ["src/db/dashboard_rows.ts"], bundle: true, format: "esm", write: false, alias }).outputFiles[0]
const { dashboardNodes, dashboardSyncWorkers, projectJobs, syncedProjectJobs } =
  await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))

async function collect(load, limit) {
  const all = []
  let after
  do {
    const { rows, next } = await load({ after, limit })
    assert.ok(rows.length <= limit)
    assert.ok(next === undefined || next !== after)
    all.push(...rows)
    after = next
  } while (after !== undefined)
  return all
}

for (const [backend, skip] of backends) test("dashboard reads are scoped and paginated, on " + backend, { skip }, async t => {
  const { ok } = await start(t, backend)
  const run = (sql, params) => ok("run", [sql, params])
  const store = { dialect: backend, query: (sql, params) => ok("query", [sql, params]) }
  const tenant = unique("dashboard"), projectId = tenant + "-project", otherProject = tenant + "-other"
  const nodeId = tenant + "-Machine", otherNode = tenant + "-machine"
  // The underscores and percent escapes are part of saved IDs. Keep the case of the escape as saved, too.
  const prefix = "user_sync:" + tenant + "%2F_own/"
  const workerId = prefix + "worker", anotherWorker = prefix + "worker-2"
  const otherWorker = prefix.replace("%2F_", "%2f_") + "worker"
  const unscopedWorker = tenant + "-owner-worker"
  const workerIds = [workerId, anotherWorker, otherWorker, unscopedWorker]
  const payload = "chunks:test-marker:2"

  try {
    for (const [project, id, owner, status] of [[projectId, "a", "sam", "running"], [projectId, "b", "Sam", "running"],
      [projectId, "c", "sam", "waiting"], [otherProject, "b", "sam", "running"]]) {
      await run("INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, data) VALUES (?,?,?,?,?,?,?,?)",
        [project, id, tenant, owner, status, 1, 1, payload])
      await run("INSERT INTO core_sync_jobs (id, project_id, worker_id, owner_user_id, data) VALUES (?,?,?,?,?)",
        [project + "/" + id, project, workerId, owner, payload])
    }
    for (const id of [nodeId, otherNode])
      await run("INSERT INTO core_nodes (id, tenant_id, owner_user_id, role, data) VALUES (?,?,?,?,?)", [id, tenant, "sam", "worker", payload])
    for (const id of workerIds)
      await run("INSERT INTO core_sync_workers (id, seen, data) VALUES (?,?,?)", [id, "2026-01-01T00:00:00Z", payload])
    for (const [id, data] of [[nodeId, '{"regular":true}'], [workerId, '{"regular":false}'], ["sync:" + workerId, '{"sync":true}']])
      await run("INSERT INTO core_node_live (node_id, last_heartbeat, data) VALUES (?,?,?)", [id, 1767225600000, data])

    await t.test("regular and synced jobs page within the caller's project and owner scope", async () => {
      const mine = { projectId, ownerId: "sam" }, allOwners = { projectId, ownerId: null }
      const first = await projectJobs(store, mine, { limit: 1 })
      assert.deepEqual([first.rows[0].task_id, first.rows[0].data, first.next], ["a", payload, "a"])
      const second = await projectJobs(store, mine, { limit: 1, after: first.next })
      assert.deepEqual([second.rows.map(row => row.task_id), second.next], [["c"], undefined])
      const all = await collect(page => projectJobs(store, allOwners, page), 1)
      assert.deepEqual(all.map(row => row.task_id), ["a", "b", "c"])
      assert.deepEqual((await projectJobs(store, { ...mine, status: "running" }, { limit: 10 })).rows.map(r => r.task_id), ["a"])
      const synced = await collect(page => syncedProjectJobs(store, mine, page), 1)
      assert.deepEqual(synced.map(row => [row.id, row.data]), [[projectId + "/a", payload], [projectId + "/c", payload]])
      await assert.rejects(projectJobs(store, mine, { limit: 0 }), RangeError)
    })

    await t.test("nodes page across a full, exact allowlist and include their live reports", async () => {
      const missing = Array.from({ length: 254 }, (_, index) => tenant + "-unreported-" + index)
      const scope = { nodeIds: [...missing, otherNode, nodeId] }
      const nodes = await collect(page => dashboardNodes(store, scope, page), 1)
      assert.deepEqual(nodes.map(row => [row.id, row.data, row.live_data]), [[nodeId, payload, '{"regular":true}'], [otherNode, payload, null]])
      // An allowlisted spelling does not admit another spelling of the same node ID.
      const one = await dashboardNodes(store, { nodeIds: [...missing, otherNode] }, { limit: 5 })
      assert.deepEqual(one.rows.map(row => row.id), [otherNode])
      assert.deepEqual(await dashboardNodes(store, { nodeIds: [] }, { limit: 5 }), { rows: [] })
    })

    await t.test("sync worker pages respect the exact ownership prefix and optional node allowlist", async () => {
      const mine = { nodeIds: null, scope: { prefix, include: true } }
      const synced = await collect(page => dashboardSyncWorkers(store, mine, page), 1)
      assert.deepEqual(synced.map(row => [row.id, row.seen, row.live_data]), [
        [workerId, "2026-01-01T00:00:00Z", '{"sync":true}'], [anotherWorker, "2026-01-01T00:00:00Z", null],
      ])
      const allowed = await dashboardSyncWorkers(store, { ...mine, nodeIds: [anotherWorker, otherWorker] }, { limit: 10 })
      assert.deepEqual(allowed.rows.map(row => row.id), [anotherWorker])
      const owner = await dashboardSyncWorkers(store, { nodeIds: workerIds, scope: { prefix: "user_sync:", include: false } }, { limit: 10 })
      assert.deepEqual(owner.rows.map(row => row.id), [unscopedWorker])
    })
  } finally {
    await run("DELETE FROM core_jobs WHERE project_id IN (?,?)", [projectId, otherProject])
    await run("DELETE FROM core_sync_jobs WHERE project_id IN (?,?)", [projectId, otherProject])
    await run("DELETE FROM core_nodes WHERE tenant_id=?", [tenant])
    await run("DELETE FROM core_sync_workers WHERE id IN (?,?,?,?)", workerIds)
    await run("DELETE FROM core_node_live WHERE node_id IN (?,?,?)", [nodeId, workerId, "sync:" + workerId])
  }
})
