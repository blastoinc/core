// The API's main entry into the fleet logic, served from the direct store instead of the Durable
// Object. Each call is one piece of work that loads the state it reaches for. The tables start
// empty, so on MySQL it runs on its own.
import assert from "node:assert/strict"
import test from "node:test"
import { backends, start } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"

for (const [backend, skip] of backends) test("API calls on the direct store, " + backend, { skip }, async t => {
  const { ok } = await start(t, backend)
  for (const table of [...TABLES, "core_locks"]) await ok("run", ["DELETE FROM " + table])
  const rows = (sql, params = []) => ok("query", [sql, params])
  const route = (url, body, token, kind) => ok("route", { url, method: body ? "POST" : "GET", body, token, kind })
  const api = async (...call) => {
    const answer = await route(...call)
    assert.equal(answer.status, 200, call[0] + " " + JSON.stringify(answer.body))
    return answer.body
  }
  const job = async id => (await rows("SELECT status, revision, data FROM core_jobs WHERE project_id='default' AND task_id=?", [id]))
    .map(row => ({ status: row.status, revision: Number(row.revision), ...JSON.parse(row.data) }))[0]

  await t.test("a fleet that stored nothing starts as the Durable Object does", async () => {
    const { config, config_version } = await api("/api/config")
    assert.deepEqual([Object.keys(config.providers), config.max_jobs, config_version], [["codex", "claude", "grok"], 4, 1])
    const { projects } = await api("/api/projects")
    assert.deepEqual(projects.map(project => project.id), ["default"])
    assert.deepEqual((await api("/api/nodes")).nodes, [])
    // Reading wrote nothing.
    for (const table of ["core_projects", "core_settings", "core_meta", "core_jobs"])
      assert.equal((await rows("SELECT COUNT(*) AS n FROM " + table))[0].n, 0, table)
  })

  await t.test("two users' workers that claim at once keep to the project's limit", async () => {
    await api("/api/projects", { id: "one", name: "One", repos: ["blastoinc/one"], max_active_tasks: 1 })
    const claims = []
    for (const user of ["ada", "bo"]) {
      const make = async (url, body, token) => {
        const answer = await ok("route", { url, method: "POST", body, token, current: user })
        assert.equal(answer.status, 200, url + " " + JSON.stringify(answer.body))
        return answer.body
      }
      const { token } = await make("/api/nodes/tokens", {})
      await make("/api/nodes/register", { node_id: "n-" + user, providers: ["codex"] }, token)
      await make("/api/tasks/submit?project=one", { id: "of-" + user, project: "one", prompt: "work" })
      claims.push({ url: "/api/nodes/n-" + user + "/claim", method: "POST", body: {}, token, current: user })
    }
    const answer = await ok("route", { ...claims[0], between: claims[1] })
    assert.deepEqual((await rows("SELECT task_id FROM core_jobs WHERE project_id='one' AND status='running'")).map(row => row.task_id), ["of-bo"])
    assert.deepEqual([answer.status, answer.body.task], [200, null])
    for (const table of [...TABLES, "core_locks"]) await ok("run", ["DELETE FROM " + table])
  })

  await t.test("a job goes from submitted to completed", async () => {
    const { token } = await api("/api/nodes/tokens", {})
    assert.deepEqual(await api("/api/nodes/register", { node_id: "n1", providers: ["codex"] }, token), { ok: true, config_version: 1 })
    assert.deepEqual((await api("/api/tasks/submit", { id: "ask", prompt: "work" })).task_ids, ["ask"])
    assert.deepEqual([(await job("ask")).status, (await job("ask")).revision], ["waiting", 0])
    const original = await job("ask")
    assert.equal((await route("/api/tasks/submit", { id: "ask", prompt: "replace the original" })).status, 409)
    assert.deepEqual(await job("ask"), original)
    // The first project is stored with the first thing put in it.
    assert.deepEqual((await rows("SELECT id FROM core_projects")).map(row => row.id), ["default"])

    assert.equal((await api("/api/nodes/n1/heartbeat", {}, token)).ok, true)
    const lease = await api("/api/nodes/n1/claim", {}, token)
    assert.deepEqual([lease.node_id, lease.task.task_id, lease.task.status], ["n1", "ask", "running"])
    const running = await job("ask")
    assert.deepEqual([running.status, running.revision, running.lease_id], ["running", 1, lease.lease_id])

    assert.deepEqual(await api("/api/nodes/n1/complete", { lease_id: lease.lease_id, status: "completed" }, token), { ok: true })
    const done = await job("ask")
    assert.deepEqual([done.status, done.revision], ["completed", 2])
    // A second answer to the same lease is refused and changes nothing.
    const again = await route("/api/nodes/n1/complete", { lease_id: lease.lease_id, status: "failed" }, token)
    assert.notEqual(again.status, 200)
    assert.deepEqual(await job("ask"), done)
    const [node] = (await api("/api/nodes")).nodes
    assert.deepEqual([node.node_id, node.health], ["n1", "healthy"])
  })

  await t.test("a worker with another token is refused", async () => {
    const before = await rows("SELECT id, revision FROM core_nodes")
    const answer = await route("/api/nodes/n1/claim", {}, "not-a-token")
    assert.ok([401, 403].includes(answer.status), String(answer.status))
    assert.deepEqual(await rows("SELECT id, revision FROM core_nodes"), before)
  })

  await t.test("a kind of call that ran once loads its state at once the next time", async () => {
    const first = await route("/api/tasks/submit", { id: "one", prompt: "work" }, "", "POST /api/tasks/submit")
    const second = await route("/api/tasks/submit", { id: "two", prompt: "work" }, "", "POST /api/tasks/submit")
    assert.deepEqual([first.status, second.status], [200, 200])
    assert.ok(first.tries > 1, String(first.tries))
    assert.equal(second.tries, 1)
    assert.deepEqual((await rows("SELECT task_id FROM core_jobs ORDER BY created_at")).map(row => row.task_id), ["ask", "one", "two"])
  })
})
