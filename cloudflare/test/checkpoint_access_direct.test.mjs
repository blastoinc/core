import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test("checkpoint policy and commit guard use the exact live lease on " + backend, { skip }, async t => {
  const { call, ok } = await start(t, backend)
  const task = unique("checkpoint"), token = task + "-token", node = task + "-node", owner = task + "-owner"
  const project = "default", scope = project + ":" + task, now = Date.now(), expires = now + 3_600_000
  const lease = task + "-lease", digest = task + "-digest"
  const run = (sql, params = []) => ok("run", [sql, params])
  const authorization = (changes = {}) => ok("checkpointAccess", { token, digest, scope, ...changes })
  const guard = (race) => call("checkpointAccess", { token, digest, scope, lease, commit: true, race })
  const role = value => run("UPDATE core_node_tokens SET data=?,revision=revision+1 WHERE id=?",
    [JSON.stringify(value), token])
  try {
    await run("INSERT INTO core_nodes (id,tenant_id,owner_user_id,role,data) VALUES (?,'owner',?,'worker','{}')", [node, owner])
    await run("INSERT INTO core_node_tokens (id,node_id,owner_user_id,token_hash,data) VALUES (?,?,?,?,'{}')",
      [token, node, owner, digest])
    await run("INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,node_id,lease_id,lease_expires_at,created_at,updated_at,data) " +
      "VALUES (?,?,'owner',?,'running',?,?,?,?,?,'{}')", [project, task, owner, node, lease, expires, now, now])

    assert.equal(await authorization(), owner)
    assert.equal(await authorization({ lease }), owner)
    for (const changes of [{ lease: "other" }, { lease: 1 }, { scope: task }, { scope: scope + ":other" }, { digest: "other" }])
      assert.equal(await authorization(changes), null)
    for (const blocked of ["model_server", "file_server"]) {
      await role({ role: blocked })
      assert.equal(await authorization(), null)
    }
    await role({ role: "worker" })
    assert.equal((await guard()).status, 200)
    assert.equal((await guard("role")).status, 409)
    assert.equal(await authorization(), null)

    await role({ role: "worker" })
    assert.equal((await guard("revoked")).status, 409)
    assert.equal(await authorization(), null)
    await run("UPDATE core_nodes SET revoked=0,revision=revision+1 WHERE id=?", [node])
    await run("UPDATE core_jobs SET lease_expires_at=?,revision=revision+1 WHERE project_id=? AND task_id=?", [now, project, task])
    assert.equal(await authorization(), null)
  } finally {
    await run("DELETE FROM core_jobs WHERE project_id=? AND task_id=?", [project, task])
    await run("DELETE FROM core_node_tokens WHERE id=?", [token])
    await run("DELETE FROM core_nodes WHERE id=?", [node])
  }
})
