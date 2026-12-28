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

async function pair(t, backend) {
  const mysql = backend === "mysql"
  const shared = name => ({
    name, modules: [...(mysql ? [{ type: "ESModule", path: "entry.js", contents: renamed }] : []), ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, r2Buckets: { STORAGE_BUCKET: "core" }, ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
    outboundService: request => checkin(request) ?? Response.error(),
  })
  // A lease of one second: a worker that stops reporting loses its job soon enough to test.
  const bindings = { ...licenseEnv, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: mysql ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: "1" }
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
