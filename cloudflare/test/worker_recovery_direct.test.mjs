import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"

for (const [backend, skip] of backends) test("worker recovery stays within one write's limits on " + backend, { skip }, async t => {
  const { ok } = await start(t, backend)
  const prefix = unique("recovery"), now = Date.now(), old = now - 3_600_000
  const run = (sql, params = []) => ok("run", [sql, params])
  const query = (sql, params = []) => ok("query", [sql, params])
  for (const table of [...TABLES, "core_node_live", "core_job_live"]) await run("DELETE FROM " + table)
  const node = id => ({
    sql: "INSERT INTO core_nodes (id,tenant_id,owner_user_id,role,health,last_heartbeat,data) VALUES (?,'owner','owner','worker','healthy',?,?)",
    params: [id, old, JSON.stringify({ node_id: id, role: "worker", health: "healthy", last_heartbeat: old / 1000 })],
  })
  const job = (id, nodeId, expires) => ({
    sql: "INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,node_id,lease_id,lease_expires_at,created_at,updated_at,data) " +
      "VALUES ('default',?,'owner','owner','running',?,?,?,?,?,?)",
    params: [id, nodeId, id, expires, old, old, JSON.stringify({ id, task_id: id, project: "default", owner_user_id: "owner",
      status: "running", node_id: nodeId, lease_id: id, lease_expires_at: expires / 1000, events: [] })],
  })
  const stored = () => query("SELECT task_id,node_id,lease_id,status,data FROM core_jobs WHERE task_id LIKE ? ORDER BY task_id", [prefix + "%"])
  const workers = () => query("SELECT id,health,drained FROM core_nodes WHERE id LIKE ? ORDER BY id", [prefix + "%"])
  try {
    await ok("atomic", Array.from({ length: 50 }, (_, i) => node(prefix + "-stale-" + i)))
    await ok("atomic", Array.from({ length: 50 }, (_, i) => job(prefix + "-expired-" + i, prefix + "-recent", old)))
    await ok("recoverWorkers", now)
    const expired = await stored()
    assert.equal(expired.length, 50)
    for (const row of expired) {
      assert.deepEqual([row.status, row.node_id, row.lease_id], ["waiting", null, null])
      assert.deepEqual(JSON.parse(row.data).lost_lease, { lease_id: row.task_id, node_id: prefix + "-recent", at: old / 1000 })
    }
    assert.equal((await workers()).filter(row => row.health === "offline" && Number(row.drained) === 1).length, 50)

    const busy = prefix + "-busy"
    await ok("atomic", [node(busy), ...Array.from({ length: 53 }, (_, i) => job(prefix + "-busy-" + i, busy, now + 3_600_000))])
    const busyJobs = async () => (await stored()).filter(row => row.task_id.startsWith(busy + "-"))
    const busyNode = async () => {
      const row = (await workers()).find(row => row.id === busy)
      return [row.health, Number(row.drained)]
    }
    await ok("recoverWorkers", now + 1000)
    assert.equal((await busyJobs()).filter(row => row.status === "running").length, 3)
    assert.deepEqual(await busyNode(), ["offline", 0])
    await ok("recoverWorkers", now + 2000)
    assert.equal((await busyJobs()).filter(row => row.status === "running").length, 0)
    assert.deepEqual(await busyNode(), ["offline", 1])
    assert.ok((await busyJobs()).every(row => JSON.parse(row.data).lost_lease?.node_id === busy))
  } finally {
    await run("DELETE FROM core_jobs WHERE task_id LIKE ?", [prefix + "%"])
    await run("DELETE FROM core_nodes WHERE id LIKE ?", [prefix + "%"])
    await run("DELETE FROM core_recoveries WHERE data LIKE ?", ["%" + prefix + "%"])
  }
})
