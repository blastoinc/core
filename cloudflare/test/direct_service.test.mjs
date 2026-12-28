// The Worker answering from the database, beside the same Worker answering from the Durable
// Object. Both run in one Miniflare and share the Durable Object, the database and the object
// store, as two deployments of one Core would. On MySQL this file writes rows with fixed keys, so
// it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Miniflare, Response } from "miniflare"
import { migrate, options } from "../../scripts/migrate-to-mysql.mjs"
import { backends, bundle, schema, secret, url } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { checkin, licenseEnv, modules } from "./licensed.mjs"

const unavailable = { error: "storage_unavailable" }
const machine = "ab".repeat(32)

// Miniflare keeps one Hyperdrive proxy for each binding name, whichever Worker has it, and closes only the last
// one made. So on MySQL each Worker here gets a name of its own, and this entry hands it to Core as HYPERDRIVE.
const renamed = `
  import worker, { ForemanState as Base } from "./index.js"
  export * from "./index.js"
  const known = new WeakMap()
  const named = env => {
    if (!known.has(env)) known.set(env, { ...env, HYPERDRIVE: env[Object.keys(env).find(key => key.startsWith("HYPERDRIVE_"))] })
    return known.get(env)
  }
  export class ForemanState extends Base { constructor(ctx, env) { super(ctx, named(env)) } }
  export default {
    fetch: (request, env, ctx) => worker.fetch(request, named(env), ctx),
    scheduled: (event, env, ctx) => worker.scheduled(event, named(env), ctx),
  }`

async function pair(t, backend, { ttl = "1", admin } = {}) {
  const mysql = backend === "mysql"
  const shared = name => ({
    name, modules: [...(mysql ? [{ type: "ESModule", path: "entry.js", contents: renamed }] : []), ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, r2Buckets: { STORAGE_BUCKET: "core" }, ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
    outboundService: request => {
      // Blasto Admin is down when a test says so, and counts who asked.
      if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
      return checkin(request) ?? Response.error()
    },
  })
  // A lease of one second: a worker that stops reporting loses its job soon enough to test.
  const bindings = { ...licenseEnv, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: mysql ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: ttl }
  const mf = new Miniflare({ workers: [
    { ...shared("object"), bindings, durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } },
    { ...shared("database"), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } },
    // Two more deployments like it, which get their first request late and so look at the database late.
    ...["late", "stale"].map(name => ({ ...shared(name), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } })),
    // A deployment that names a store Core does not know.
    { ...shared("unknown"), bindings: { ...bindings, BLASTO_SERVE_FROM: "d1" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } },
  ] })
  t.after(() => mf.dispose())
  let sql
  if (mysql) {
    const { createConnection } = await import("mysql2/promise")
    const connection = await createConnection(url)
    t.after(() => connection.end())
    for (const statement of schema("mysql")) await connection.query(statement)
    sql = async (text, params = []) => (await connection.query(text, params))[0]
  } else {
    const db = await mf.getD1Database("DB", "object")
    for (const statement of schema("d1")) await db.prepare(statement).run()
    sql = async (text, params = []) => (await db.prepare(text).bind(...params).all()).results
  }
  const sender = async name => {
    const worker = await mf.getWorker(name)
    return async (path, { method = "GET", body, token = "admin-token", headers = {} } = {}) => {
      const response = await worker.fetch("https://core.test" + path, { method, body: body && JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers } })
      return { status: response.status, retry: response.headers.get("Retry-After"), body: await response.json().catch(() => null) }
    }
  }
  const object = await sender("object"), database = await sender("database"), unknown = await sender("unknown")
  const late = await sender("late"), stale = await sender("stale")
  const call = (method, step, body, send = object) =>
    send("/api/migration/" + step, { method, body: method === "POST" ? body ?? {} : undefined, headers: { "X-Blasto-Migration-Secret": secret } })
  const run = async (...args) => {
    const lines = []
    return { code: await migrate(options(["--target", backend, ...args]), call, { log: line => lines.push(line), wait: () => sleep(20) }), lines }
  }
  const tick = async (name = "database") => (await mf.getWorker(name)).scheduled({ cron: "* * * * *" })
  const mark = async () => (await sql("SELECT v FROM core_meta WHERE k='moved'")).map(row => JSON.parse(row.v))
  return { object, database, unknown, late, stale, call, run, sql, tick, mark }
}

for (const [backend, skip] of backends) test("the Worker answers from the database once the move is checked, on " + backend, { skip }, async t => {
  const { object, database, unknown, late, stale, call, run, sql, tick, mark } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes"]) await sql("DELETE FROM " + table)

  // Before the move the Durable Object holds everything: a task, and a worker that took another one and went quiet.
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-1", prompt: "Moved with the rest" } })).status, 200)
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-run", prompt: "Taken before the move" } })).status, 200)
  const made = await object("/api/nodes/tokens", { method: "POST", body: {} })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  const old = made.body.token
  assert.equal((await object("/api/nodes/register", { method: "POST", token: old, body: { node_id: "d-old", providers: ["codex"] } })).status, 200)
  let taken, waiting

  await t.test("a database that was not checked is not served", async () => {
    for (const [path, request] of [["/api/jobs/d-1", {}], ["/api/tasks/submit", { method: "POST", body: { id: "early", prompt: "x" } }], ["/", {}]])
      assert.deepEqual(await database(path, request), { status: 503, retry: "5", body: unavailable }, path)
    // What needs no state is answered all the same.
    assert.equal((await database("/api/capabilities")).status, 200)
    assert.deepEqual(await sql("SELECT task_id FROM core_jobs"), [])
    // And an unknown store is no store.
    assert.deepEqual(await unknown("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
  })

  await t.test("the steps of the move reach the Durable Object through either Worker", async () => {
    assert.equal((await call("GET", "status", undefined, database)).body.frozen, false)
    assert.equal((await database("/api/migration/status")).status, 403)
  })

  await t.test("a copy alone does not mark the database", async () => {
    // The worker takes a job and is not heard from again. Core is frozen before its lease of a second runs out.
    const claimed = await object("/api/nodes/d-old/claim", { method: "POST", token: old, body: {} })
    assert.equal((await call("POST", "freeze")).status, 200)
    assert.ok(claimed.body?.task, JSON.stringify(claimed.body))
    taken = claimed.body.task.task_id
    waiting = taken === "d-1" ? "d-run" : "d-1"
    for (let from = 0, done = false; !done;) ({ next: from, done } = (await call("POST", "copy", { from })).body)
    assert.deepEqual(await mark(), [])
    assert.deepEqual(await database("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
  })

  await t.test("a check that finds a difference does not mark it", async () => {
    await sql("UPDATE core_jobs SET status='tampered' WHERE task_id=?", [waiting])
    assert.equal((await run("--verify")).code, 1)
    assert.deepEqual(await mark(), [])
    // Nor does a check that starts in the middle, after the copy has repaired the row.
    let total = 0
    for (let from = 0, done = false; !done;) ({ next: from, total, done } = (await call("POST", "copy", { from })).body)
    const tail = (await call("POST", "verify", { from: total })).body
    assert.deepEqual([tail.done, tail.marked], [true, false])
    assert.deepEqual(await mark(), [])
  })

  await t.test("a check that passes marks it with the freeze", async () => {
    const check = await run("--verify")
    assert.equal(check.code, 0, check.lines.join("\n"))
    const { frozen_at, object_id } = (await call("GET", "status")).body
    assert.deepEqual(await mark(), [{ state: "verified", frozen_at, object_id }])
  })

  await t.test("the clock gives back the job of a worker that went quiet", async () => {
    assert.equal((await database("/api/jobs/" + taken)).body.status, "running")
    await sleep(1200)
    await tick()
    const job = (await database("/api/jobs/" + taken)).body
    assert.notEqual(job.status, "running", JSON.stringify(job))
  })

  await t.test("the database answers what moved, and writes there", async () => {
    const job = await database("/api/jobs/" + waiting)
    assert.deepEqual([job.status, job.body.status], [200, "waiting"], JSON.stringify(job.body))
    const submitted = await database("/api/tasks/submit", { method: "POST", body: { id: "d-2", prompt: "Written to the database" } })
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body))
    assert.equal((await database("/api/jobs/d-2")).body.prompt, "Written to the database")
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_jobs WHERE task_id='d-2'"))[0].n, 1)
    assert.ok((await sql("SELECT revision FROM core_changes WHERE project_id='default'"))[0].revision >= 1)
    // The Durable Object is frozen and was not asked: it knows nothing of the new task.
    assert.deepEqual(await object("/api/jobs/d-2"), { status: 503, retry: "30", body: { error: "frozen" } })
    // A worker gets a token, registers and reports.
    const token = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body.token
    assert.ok(token)
    const registered = await database("/api/nodes/register", { method: "POST", token, body: { node_id: "d-new", providers: ["codex"], machine_hash: machine } })
    assert.equal(registered.status, 200, JSON.stringify(registered.body))
    assert.equal((await database("/api/nodes/d-new/heartbeat", { method: "POST", token, body: {} })).status, 200)
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_nodes WHERE id='d-new'"))[0].n, 1)
    assert.deepEqual((await sql("SELECT machine_hash FROM core_licenses")).map(row => row.machine_hash), [machine])
    // A token nobody issued is refused as it always was.
    assert.equal((await database("/api/nodes/d-new/heartbeat", { method: "POST", token: "bt_wrong", body: {} })).status, 401)
    assert.equal((await database("/api/tasks/submit", { method: "POST", token: "wrong", body: { id: "d-3", prompt: "x" } })).status, 401)
  })

  await t.test("a route that has not moved is refused and changes nothing", async () => {
    const before = await sql("SELECT task_id, status, revision FROM core_jobs ORDER BY task_id")
    for (const [path, request] of [["/api/state", {}], ["/api/jobs/d-1?wait=5", {}], ["/api/jobs/d-1?after=x", {}], ["/", {}],
      ["/api/nodes/d-new/claim", { method: "POST", body: {} }], ["/api/control", { method: "POST", body: { action: "pause" } }],
      ["/auth/login", { method: "POST", body: {} }], ["/api/jobs/d-1", { method: "DELETE" }]])
      assert.deepEqual(await database(path, request), { status: 503, retry: "5", body: unavailable }, path)
    assert.deepEqual(await sql("SELECT task_id, status, revision FROM core_jobs ORDER BY task_id"), before)
  })

  await t.test("the Durable Object's Worker is left alone by the clock", async () => {
    // Its own alarm does this work. There the trigger does nothing, and asks no database.
    await tick("object")
  })

  await t.test("after a thaw the database is no longer served", async () => {
    assert.equal((await call("POST", "unfreeze", undefined, database)).status, 200)
    assert.deepEqual(await mark(), [])
    assert.equal((await object("/api/jobs/d-1")).status, 200)
    assert.deepEqual(await late("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
    // A mark that could not be removed is not believed either: the Durable Object is at work again.
    const { frozen_at, object_id } = (await call("GET", "status")).body
    await sql("INSERT INTO core_meta (k, v) VALUES ('moved', ?)", [JSON.stringify({ state: "verified", frozen_at, object_id })])
    assert.deepEqual(await stale("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
    // Nor is the mark of another freeze.
    assert.equal((await call("POST", "freeze")).status, 200)
    assert.deepEqual(await stale("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
    assert.deepEqual(await late("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
  })

  // The Worker that answered from the database above still remembers that it may. The rule gives it 30 seconds.
  await t.test("a Worker that served the database looks again within half a minute", { skip: backend === "mysql" && "the wait is tested on D1" }, async () => {
    await sleep(31_000)
    assert.deepEqual(await database("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
  })
})

for (const [backend, skip] of backends) test("what a request keeps beside the state, on " + backend, { skip }, async t => {
  const admin = { down: false, calls: 0 }
  const { object, database, run, sql, tick } = await pair(t, backend, { ttl: "120", admin })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes"]) await sql("DELETE FROM " + table)
  for (const id of ["l-1", "l-2"]) assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id, prompt: "Work on " + id } })).status, 200)
  const { token } = (await object("/api/nodes/tokens", { method: "POST", body: {} })).body
  assert.equal((await object("/api/nodes/register", { method: "POST", token, body: { node_id: "l-node", providers: ["codex"] } })).status, 200)
  const claimed = (await object("/api/nodes/l-node/claim", { method: "POST", token, body: {} })).body
  assert.ok(claimed?.task, JSON.stringify(claimed))
  const lease = claimed.lease_id, taken = claimed.task.task_id, waiting = taken === "l-1" ? "l-2" : "l-1"
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const live = async () => (await sql("SELECT task_id, lease_id, partial FROM core_job_live ORDER BY task_id")).map(row => [row.task_id, row.lease_id, row.partial])
  const beat = partials => database("/api/nodes/l-node/heartbeat", { method: "POST", token, body: { lease_ids: [lease], ...(partials ? { partials } : {}) } })

  await t.test("the text an agent is writing is there for the next reader", async () => {
    const first = await beat({ [lease]: "Thinking about it" })
    assert.deepEqual([first.status, first.body.partials, first.body.lease_ids], [200, true, [lease]], JSON.stringify(first.body))
    // Another request, and so another instance of the fleet logic, reads the job.
    assert.equal((await database("/api/jobs/" + taken)).body.partial, "Thinking about it")
    assert.deepEqual(await live(), [[taken, lease, "Thinking about it"]])
    assert.equal((await beat({ [lease]: "Writing it down" })).status, 200)
    assert.equal((await database("/api/jobs/" + taken)).body.partial, "Writing it down")
    assert.equal((await database("/api/jobs/" + waiting)).body.partial, undefined)
    // A heartbeat without text ends it, as it does in the Durable Object.
    assert.equal((await beat()).status, 200)
    assert.equal((await database("/api/jobs/" + taken)).body.partial, undefined)
    assert.deepEqual(await live(), [])
  })

  await t.test("text for a lease that is gone is not shown, and the clock removes it", async () => {
    assert.equal((await beat({ [lease]: "Still here" })).status, 200)
    await sql("INSERT INTO core_job_live (project_id, task_id, lease_id, partial, updated_at) VALUES ('default', ?, 'gone', 'Left behind', 1)", [waiting])
    assert.equal((await database("/api/jobs/" + waiting)).body.partial, undefined)
    await tick()
    assert.deepEqual(await live(), [[taken, lease, "Still here"]])
  })

  await t.test("a request asks Blasto Admin once while it is down", async () => {
    // The last check-in is two minutes old, so the next request checks in again. The saved grant covers the outage.
    const [{ data }] = await sql("SELECT data FROM core_licenses")
    const saved = JSON.parse(data)
    assert.ok(saved.checked > 0 && saved.signed, data)
    await sql("UPDATE core_licenses SET data=?", [JSON.stringify({ ...saved, checked: saved.checked - 120_000 })])
    Object.assign(admin, { down: true, calls: 0 })
    t.after(() => { admin.down = false })
    const submitted = await database("/api/tasks/submit", { method: "POST", body: { id: "l-3", prompt: "While Admin is down" } })
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body))
    assert.equal(admin.calls, 1)
  })

  await t.test("the machine of a worker is saved with its registration", async () => {
    admin.down = false
    const made = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body
    const body = { node_id: "l-new", providers: ["codex"], machine_hash: machine }
    assert.equal((await database("/api/nodes/register", { method: "POST", token: made.token, body })).status, 200)
    assert.deepEqual((await sql("SELECT machine_hash FROM core_licenses")).map(row => row.machine_hash), [machine])
    // A registration that is refused leaves the machine as it was.
    const other = await database("/api/nodes/register", { method: "POST", token: "bt_wrong", body: { ...body, machine_hash: "cd".repeat(32) } })
    assert.equal(other.status, 401)
    assert.deepEqual((await sql("SELECT machine_hash FROM core_licenses")).map(row => row.machine_hash), [machine])
  })
})
