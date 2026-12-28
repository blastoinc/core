// Concurrent writers on both databases: lost races are detected, nothing is written twice and
// nothing is lost. The MySQL half runs when MYSQL_TEST_URL names a test database.
import assert from "node:assert/strict"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

for (const [backend, skip] of backends) test(backend, { skip }, async t => {
  const { call, ok } = await start(t, backend)
  const lock = name => ok("run", ["INSERT INTO core_locks (name, revision) VALUES (?, 0)", [name]])
  const revision = async name => Number((await ok("query", ["SELECT revision FROM core_locks WHERE name=?", [name]]))[0]?.revision ?? -1)
  const queue = (project, task) => ok("run", [
    "INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, data) VALUES (?,?,?,?,?,?,?,?)",
    [project, task, "tenant", "owner", "queued", 1, 1, "{}"]])
  const jobs = project => ok("query", ["SELECT task_id, status, node_id, lease_id, lease_expires_at, revision FROM core_jobs WHERE project_id=? ORDER BY task_id", [project]])

  await t.test("a lost race reloads and retries three times, then answers 409", async () => {
    const name = unique("retry")
    await lock(name)
    assert.deepEqual(await ok("bump", { name }), { revision: 1, attempts: 1 })
    // Each collision is another writer moving the guard, so the revision moves twice per lost attempt.
    assert.deepEqual(await ok("bump", { name, collide: 1 }), { revision: 3, attempts: 2 })
    assert.deepEqual(await ok("bump", { name, collide: 2 }), { revision: 6, attempts: 3 })
    assert.deepEqual(await ok("bump", { name, collide: 3 }), { revision: 10, attempts: 4 })
    const lost = await call("bump", { name, collide: 4 })
    assert.deepEqual([lost.status, lost.error, lost.fault, lost.retryAfter], [409, "conflict", "revision", null])
    assert.equal(await revision(name), 14)
    // Only the four attempts that won left their row.
    const rows = await ok("query", ["SELECT k, v FROM core_meta WHERE k LIKE ? ORDER BY k", [name + ":%"]])
    assert.deepEqual(rows, [{ k: name + ":0", v: "1" }, { k: name + ":2", v: "2" }, { k: name + ":5", v: "3" }, { k: name + ":9", v: "4" }])
  })

  await t.test("concurrent writers to one guard are each counted once or refused", async () => {
    const name = unique("guard"), writers = 12
    await lock(name)
    const answers = await Promise.all(Array.from({ length: writers }, () => call("bump", { name })))
    const won = answers.filter(answer => answer.status === 200)
    for (const answer of answers) if (answer.status !== 200)
      assert.deepEqual([answer.status, answer.error], [409, "conflict"], JSON.stringify(answer))
    assert.ok(won.length >= 1)
    // Every success took a different revision, and the guard moved exactly once per success.
    assert.deepEqual(won.map(answer => answer.result.revision).sort((a, b) => a - b), won.map((_, i) => i + 1))
    assert.equal(await revision(name), won.length)
    assert.equal(Number((await ok("query", ["SELECT COUNT(*) AS n FROM core_meta WHERE k LIKE ?", [name + ":%"]]))[0].n), won.length)
  })

  await t.test("one queued job is leased to exactly one worker", async () => {
    const project = unique("project"), workers = Array.from({ length: 10 }, (_, i) => unique("worker" + i))
    await queue(project, "t1")
    const answers = await Promise.all(workers.map(worker => call("claim", { project, task: "t1", worker, now: 1000 })))
    const winners = workers.filter((_, i) => answers[i].status === 200 && answers[i].result.claimed)
    assert.equal(winners.length, 1, JSON.stringify(answers))
    for (const answer of answers) assert.ok(answer.status === 200 || answer.status === 409, JSON.stringify(answer))
    assert.deepEqual(await jobs(project), [{ task_id: "t1", status: "running", node_id: winners[0],
      lease_id: winners[0] + ":t1", lease_expires_at: 61_000, revision: 1 }])
    // The winner's own guard moved with the job. A loser's guard, where it exists, did not.
    for (const worker of workers) assert.ok(await revision("claim:" + worker) <= (worker === winners[0] ? 1 : 0), worker)
    assert.equal(await revision("claim:" + winners[0]), 1)
    // A second round finds nothing to lease.
    assert.deepEqual(await ok("claim", { project, task: "t1", worker: workers[1], now: 2000 }), { claimed: false })
  })

  await t.test("each of several jobs is leased once when every worker wants all of them", async () => {
    const project = unique("project"), tasks = ["a", "b", "c", "d", "e"], workers = Array.from({ length: 6 }, (_, i) => unique("w" + i))
    for (const task of tasks) await queue(project, task)
    const pairs = tasks.flatMap(task => workers.map(worker => ({ task, worker })))
    const answers = await Promise.all(pairs.map(({ task, worker }) => call("claim", { project, task, worker, now: 1000 })))
    const claimed = pairs.filter((_, i) => answers[i].status === 200 && answers[i].result.claimed)
    // A worker that keeps losing may be refused with 409 and try again later, so claim what is left.
    for (const task of tasks) if (!claimed.some(pair => pair.task === task)) {
      assert.deepEqual(await ok("claim", { project, task, worker: workers[0], now: 1000 }), { claimed: true })
      claimed.push({ task, worker: workers[0] })
    }
    assert.deepEqual(claimed.map(pair => pair.task).sort(), tasks)
    const rows = await jobs(project)
    assert.deepEqual(rows.map(row => [row.task_id, row.status, row.revision]), tasks.map(task => [task, "running", 1]))
    for (const row of rows) assert.equal(row.node_id, claimed.find(pair => pair.task === row.task_id).worker)
    // Each worker's guard counts exactly the jobs it holds.
    for (const worker of workers)
      assert.equal(Math.max(0, await revision("claim:" + worker)), claimed.filter(pair => pair.worker === worker).length, worker)
  })

  await t.test("row locks let every writer through in turn", async t => {
    if (backend === "d1") return t.skip("D1 has no interactive transactions")
    const name = unique("locked"), writers = 10
    await lock(name)
    const results = await Promise.all(Array.from({ length: writers }, () => ok("locked", { name })))
    assert.deepEqual(results.sort((a, b) => a - b), Array.from({ length: writers }, (_, i) => i + 1))
    assert.equal(await revision(name), writers)
  })

  await t.test("a deadlock is a lost race: the stopped writer retries and both finish", async t => {
    if (backend === "d1") return t.skip("D1 has no interactive transactions")
    const a = unique("deadlock-a"), b = unique("deadlock-b")
    await lock(a)
    await lock(b)
    const attempts = await Promise.all([ok("cross", { first: a, second: b, pause: 300 }), ok("cross", { first: b, second: a, pause: 300 })])
    assert.deepEqual(attempts.sort(), [1, 2])
    assert.deepEqual([await revision(a), await revision(b)], [2, 2])
  })
})
