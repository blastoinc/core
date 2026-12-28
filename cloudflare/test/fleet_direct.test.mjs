// The fleet logic itself, running on one request's state from the direct store instead of the
// Durable Object's SQLite. It reads whole tables, so on MySQL it runs on its own.
import assert from "node:assert/strict"
import test from "node:test"
import { backends, start } from "./fixtures/direct.mjs"
import { source, TABLES } from "./fixtures/legacy_source.mjs"

for (const [backend, skip] of backends) test("the fleet logic on request-scoped state, " + backend, { skip }, async t => {
  const { ok, call } = await start(t, backend), input = source()
  for (const table of [...TABLES, "core_locks"]) await ok("run", ["DELETE FROM " + table])
  await ok("legacyWrite", { source: input })
  const rows = (sql, params = []) => ok("query", [sql, params])
  const fleet = (sections, ...calls) => ok("fleet", { sections, calls })
  const node = async id => JSON.parse((await rows("SELECT data FROM core_nodes WHERE id=?", [id]))[0].data)

  await t.test("it reads what the tables hold", async () => {
    const { results: [projects, owner, files], statements } = await fleet(["doc:projects", "doc:nodes", "doc:file_secrets", "cred:owner"],
      ["projects"], ["get", "owner"], ["fileAccess"])
    assert.deepEqual(projects, input.doc.projects)
    assert.deepEqual(owner, input.credentials.owner)
    assert.deepEqual(files, { nodes: input.doc.nodes, secrets: { n3: "file-token" } })
    // Reading writes nothing.
    assert.equal(statements, 0)
  })

  await t.test("it names the state it was not given", async () => {
    for (const [sections, method, section] of [
      [[], ["projects"], "doc:projects"], [["doc:projects"], ["ensureProject", "fresh"], "doc:queues"],
      [[], ["get", "owner"], "cred:owner"], [[], ["expireContextPreviews"], "under:memory_import_preview"],
      [[], ["loadConnections"], "under:connectors"],
    ]) {
      const answer = await call("fleet", { sections, calls: [method] })
      assert.deepEqual([answer.status, answer.error, answer.section], [400, "not_loaded", section], method[0])
    }
    // Nothing was written by a request that stopped there.
    assert.equal((await rows("SELECT COUNT(*) AS n FROM core_projects WHERE id='fresh'"))[0].n, 0)
  })

  await t.test("it writes only what it changed", async () => {
    const other = (await rows("SELECT revision FROM core_nodes WHERE id='n2'"))[0].revision
    assert.equal((await fleet(["doc:nodes"], ["saveFileNodes", { n1: { retry_at: 5 } }])).statements, 1)
    assert.deepEqual(await node("n1"), { ...input.doc.nodes.n1, retry_at: 5 })
    assert.equal((await rows("SELECT revision FROM core_nodes WHERE id='n2'"))[0].revision, other)
    // The same change again is no change.
    assert.equal((await fleet(["doc:nodes"], ["saveFileNodes", { n1: { retry_at: 5 } }])).statements, 0)
    assert.equal((await fleet(["doc:projects", "doc:queues"], ["ensureProject", "fresh"])).statements, 1)
    assert.equal((await rows("SELECT COUNT(*) AS n FROM core_projects WHERE id='fresh'"))[0].n, 1)
    assert.equal((await fleet(["doc:projects", "doc:queues"], ["ensureProject", "fresh"])).statements, 0)
  })

  await t.test("a lease that ran out is released", async () => {
    const before = (await rows("SELECT status, lease_id FROM core_jobs WHERE project_id='default' AND task_id='t1'"))[0]
    assert.deepEqual([before.status, before.lease_id], ["running", "l1"])
    await fleet(["doc:nodes", "doc:queues", "doc:recoveries", "doc:reservations", "doc:trust", "doc:schedules"], ["expireStaleLeases"])
    const [after] = await rows("SELECT status, lease_id, lease_expires_at, data FROM core_jobs WHERE project_id='default' AND task_id='t1'")
    assert.deepEqual([after.status, after.lease_id, after.lease_expires_at], ["waiting", null, null])
    // The job itself says which lease it lost, as it does on the Durable Object.
    assert.deepEqual(JSON.parse(after.data).lost_lease, { lease_id: "l1", node_id: "n1", at: 1700000100 })
    // The job that was not running is untouched.
    assert.equal((await rows("SELECT status FROM core_jobs WHERE project_id='default' AND task_id='t2'"))[0].status, "waiting")
  })

  await t.test("previews that ran out are removed", async () => {
    const preview = (id, expires_at) => ["memory_import_preview:" + id, { expires_at, facts: [id] }]
    const put = Object.fromEntries([preview("old", "2020-01-01T00:00:00.000Z"), preview("soon", "2999-01-01T00:00:00.000Z"), preview("later", "2999-06-01T00:00:00.000Z")])
    await ok("unitWrite", { sections: Object.keys(put).map(key => "cred:" + key), put })
    const stored = async () => (await rows("SELECT original_key FROM core_context WHERE original_key LIKE 'memory_import_preview:%' ORDER BY original_key")).map(row => row.original_key)
    assert.ok((await stored()).includes("memory_import_preview:old"))
    const { results: [next] } = await fleet(["under:memory_import_preview"], ["expireContextPreviews"])
    assert.ok(!(await stored()).includes("memory_import_preview:old"))
    assert.ok((await stored()).includes("memory_import_preview:soon") && (await stored()).includes("memory_import_preview:later"))
    // A key that does not exist yet can be saved under a prefix that was loaded.
    assert.equal((await fleet(["under:memory_import_preview"], ["put", "memory_import_preview:new", { expires_at: "2999-02-01T00:00:00.000Z" }])).statements, 1)
    assert.ok((await stored()).includes("memory_import_preview:new"))
    // The answer is when the next one runs out.
    assert.ok(next > Date.now() && next <= Date.parse("2999-01-01T00:00:00.000Z"), String(next))
  })

  await t.test("of two requests that change the same node, one loses", async () => {
    const mine = { sections: ["doc:nodes"], calls: [["saveFileNodes", { n1: { retry_at: 7 } }]] }
    const answer = await call("fleet", { ...mine, between: { sections: ["doc:nodes"], calls: [["saveFileNodes", { n1: { retry_at: 9 } }]] } })
    assert.deepEqual([answer.status, answer.error, answer.fault], [409, "conflict", "revision"])
    assert.equal((await node("n1")).retry_at, 9)
  })

  // From here on each piece of work reads the saved accounts and keys first, as the service does. The stand-ins
  // above are not real ciphertext, which a real Core never holds, so they go.
  await ok("run", ["DELETE FROM core_secrets WHERE original_key='connections' OR original_key LIKE 'ai_key:%'"])

  await t.test("a whole request loads, changes and commits, and runs again when it loses a race", async () => {
    const request = input => ok("request", input)
    assert.deepEqual(await request({ sections: ["doc:nodes"], calls: [["saveFileNodes", { n1: { retry_at: 11 } }]] }), { results: [null], tries: 1 })
    assert.equal((await node("n1")).retry_at, 11)
    // Another request changes the same node first. This one loads again and sees that change.
    const other = { sections: ["doc:nodes"], set: [[["nodes", "n1", "raced"], true]] }
    assert.equal((await request({ sections: ["doc:nodes"], calls: [["saveFileNodes", { n1: { retry_at: 12 } }]], between: other })).tries, 2)
    const after = await node("n1")
    assert.deepEqual([after.retry_at, after.raced], [12, true])
    // Work that fails commits nothing.
    const failed = await call("request", { sections: ["doc:nodes"], set: [[["nodes", "n1", "retry_at"], 13]], fail: true })
    assert.deepEqual([failed.status, failed.error], [400, "range"])
    assert.equal((await node("n1")).retry_at, 12)
  })

  await t.test("a request loads the state its work reaches for", async () => {
    const request = input => ok("request", input)
    // Nothing is named. The work asks for projects, then the owner, then a setting, and runs once more each time.
    const read = await request({ sections: [], calls: [["projects"], ["get", "owner"], ["get", "preferred_language"]] })
    assert.equal(read.tries, 4)
    // An earlier test added the project "fresh".
    const projects = { ...input.doc.projects, fresh: read.results[0].fresh }
    assert.deepEqual(read.results, [projects, input.credentials.owner, input.credentials.preferred_language])
    // What is named is loaded at once.
    assert.equal((await request({ sections: ["doc:projects"], calls: [["projects"]] })).tries, 1)
    // A change made before the work reached further is made once, not once for each run.
    const grown = await request({ sections: [], set: [[["nodes", "n1", "retry_at"], 14]], calls: [["projects"]] })
    assert.equal(grown.tries, 3)
    assert.equal((await node("n1")).retry_at, 14)
    // Work that catches the refusal and goes on is still run again with the state, and never commits a half answer.
    const caught = await request({ sections: [], set: [[["nodes", "n1", "retry_at"], 15]], calls: [["projects"]], swallow: true })
    assert.deepEqual(caught.results, [projects])
    assert.equal((await node("n1")).retry_at, 15)
  })

  await t.test("each call of the fleet logic is its own piece of work", async () => {
    const calls = groups => ok("calls", { groups })
    const before = (await rows("SELECT revision FROM core_nodes WHERE id='n1'"))[0].revision
    // Two writes and a read, one after another on one store. Each write is committed before the next call.
    const [[first], [second], [read]] = await calls([[["saveFileNodes", { n1: { retry_at: 21 } }]], [["saveFileNodes", { n1: { retry_at: 22 } }]], [["get", "owner"]]])
    assert.deepEqual([first, second, read], [null, null, input.credentials.owner])
    assert.equal((await node("n1")).retry_at, 22)
    assert.equal((await rows("SELECT revision FROM core_nodes WHERE id='n1'"))[0].revision, Number(before) + 2)
    // Calls started together take turns, and a call that fails leaves the others alone.
    const [together] = await calls([[["saveFileNodes", { n1: { retry_at: 23 } }], ["noSuchMethod"], ["ensureProject", "turns"], ["saveFileNodes", { n1: { retry_at: 24 } }]]])
    assert.deepEqual([together[0], together[2], together[3]], [null, null, null])
    assert.match(together[1].threw, /not a function/)
    assert.equal((await node("n1")).retry_at, 24)
    assert.equal((await rows("SELECT COUNT(*) AS n FROM core_projects WHERE id='turns'"))[0].n, 1)
    // A method that calls another service is refused: a piece of work may run twice.
    const [[outside]] = await calls([[["github", "/api/github/repos", "GET", {}]]])
    assert.match(outside.threw, /reaches outside Core/)
  })

  await t.test("each piece of work knows the saved accounts", async () => {
    assert.deepEqual((await ok("accounts", {})).ids, [])
    // Saved by one piece of work, known to the next, which is a fleet of its own.
    await ok("calls", { groups: [[["put", "connections", [{ id: "a1", provider: "github" }, { id: "a2", provider: "gitlab", owner_user_id: "u1" }]]]] })
    assert.deepEqual((await ok("accounts", {})).ids, ["a1"])
    assert.deepEqual((await ok("accounts", { current: "u1" })).ids, ["a2"])
    await ok("calls", { groups: [[["put", "connections", null]]] })
    assert.deepEqual((await ok("accounts", {})).ids, [])
  })

  await t.test("a review changes the jobs of sync workers one row each", async () => {
    // More jobs than a request may run again for, to show that all are asked for at once.
    const ids = Array.from({ length: 40 }, (_, index) => "r" + index)
    for (const id of ids) await ok("run", ["INSERT INTO core_sync_jobs (id, project_id, worker_id, owner_user_id, data, revision) VALUES (?,?,?,?,?,0)",
      ["web/" + id, "web", "w-a", "owner", JSON.stringify({ task_id: id, status: "review" })]])
    const stored = async () => (await rows("SELECT id, data, revision FROM core_sync_jobs WHERE project_id='web' AND id LIKE 'web/r%'"))
      .map(row => ({ id: row.id, revision: Number(row.revision), review: JSON.parse(row.data).review }))
    const review = (action, items, value) => ok("review", { project: "web", body: { action, items, ...(value === undefined ? {} : { value }) } })
    // A record from before reviews starts at a version made from its name.
    const first = ids.map(id => ({ task_id: id, version: "sync/web/" + id }))

    const approved = await review("approve", first)
    assert.deepEqual([approved.status, approved.body.count, approved.tries], [200, 40, 2])
    const after = await stored()
    assert.equal(after.length, 40)
    assert.ok(after.every(job => job.revision === 1 && job.review.cleared === true))
    // The answer names the versions that were stored.
    const version = Object.fromEntries(approved.body.items.map(item => ["web/" + item.task_id, item.version]))
    assert.ok(after.every(job => job.review.version === version[job.id]))

    // One stale version refuses the whole batch, and nothing is written.
    const mixed = await review("add_label", [{ task_id: "r0", version: version["web/r0"] }, { task_id: "r1", version: "sync/web/r1" }], "urgent")
    assert.equal(mixed.status, 409)
    assert.deepEqual(await stored(), after)
    // So does a job that is not stored.
    assert.equal((await review("trash", [{ task_id: "nowhere", version: "v" }])).status, 409)
    // A change to one job writes that row only.
    const labelled = await review("add_label", [{ task_id: "r0", version: version["web/r0"] }], "urgent")
    assert.deepEqual([labelled.status, labelled.body.count], [200, 1])
    const last = await stored()
    assert.deepEqual(last.find(job => job.id === "web/r0").review.labels, ["urgent"])
    assert.deepEqual(last.filter(job => job.revision !== 1).map(job => [job.id, job.revision]), [["web/r0", 2]])
    for (const id of ids) await ok("run", ["DELETE FROM core_sync_jobs WHERE id=?", ["web/" + id]])
  })

  await t.test("a request encrypts file server secrets as the fleet logic does", async () => {
    const stored = async node => JSON.parse((await rows("SELECT value FROM core_secrets WHERE original_key=?", ["file_secret:" + node]))[0].value)
    const local = async () => (await rows("SELECT value FROM core_secrets WHERE original_key=?", ["local_key"]))[0]?.value
    const read = async env => (await ok("request", { sections: ["doc:nodes", "doc:file_secrets"], calls: [["fileAccess"]], env })).results[0].secrets
    // Start as an installation that has encrypted nothing yet.
    await ok("run", ["DELETE FROM core_secrets WHERE kind=? OR original_key=?", ["file_secret", "local_key"]])
    // Without a connector key Core makes its own, once, and keeps it.
    assert.equal(await local(), undefined)
    await ok("request", { sections: ["doc:file_secrets"], set: [[["file_secrets", "n7"], "first-token"]] })
    const key = await local()
    assert.match(JSON.parse(key), /^[0-9a-f-]{72}$/)
    assert.deepEqual(Object.keys(await stored("n7")).sort(), ["data", "iv", "local"])
    assert.equal((await stored("n7")).local, true)
    const first = await stored("n7")
    assert.ok(!JSON.stringify(first).includes("first-token"))
    await ok("request", { sections: ["doc:file_secrets"], set: [[["file_secrets", "n8"], "second-token"]] })
    assert.equal(await local(), key)
    assert.deepEqual(await read(), { n7: "first-token", n8: "second-token" })
    // With a connector key new secrets are encrypted under it, and the earlier ones are still read.
    const env = { BLASTO_CONNECTOR_KEY: "connector-key-for-tests" }
    await ok("request", { sections: ["doc:file_secrets"], set: [[["file_secrets", "n9"], "third-token"]], env })
    assert.equal((await stored("n9")).local, false)
    assert.deepEqual(await read(env), { n7: "first-token", n8: "second-token", n9: "third-token" })
    // An unchanged secret is not encrypted again.
    assert.deepEqual(await stored("n7"), first)
  })

  await t.test("changes made together that fail leave nothing behind", async () => {
    const undone = await ok("unitAtomic", { sections: ["doc:paused", "cred:preferred_language"], put: { preferred_language: "en" }, set: [[["paused"], true]] })
    assert.deepEqual(undone, { threw: true, doc: { paused: false }, credentials: { preferred_language: "es" }, statements: 0 })
  })
})
