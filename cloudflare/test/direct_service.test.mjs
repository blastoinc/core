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
const fixtureEntry = (mysql, legacyReopen) => `
  import worker, { ForemanState as Base } from "./index.js"
  export * from "./index.js"
  const known = new WeakMap()
  const named = env => {
    if (!${mysql}) return env
    if (!known.has(env)) known.set(env, { ...env, HYPERDRIVE: env[Object.keys(env).find(key => key.startsWith("HYPERDRIVE_"))] })
    return known.get(env)
  }
  export class ForemanState extends Base {
    constructor(ctx, env) { super(ctx, named(env)) }
    ${legacyReopen ? `
    async fixtureLegacyThaw() {
      // A prior DO-serving release can clear the forward hold. Only the fixture changes this control row.
      const storage = this.ctx.storage
      storage.transactionSync(() => {
        const saved = JSON.parse(storage.sql.exec("SELECT data FROM credentials WHERE id='cutover'").one().data)
        if (saved.frozen !== true) throw new Error("expected the restored original to stay frozen")
        storage.sql.exec("UPDATE credentials SET data=? WHERE id='cutover'", JSON.stringify({ ...saved, frozen: false }))
      })
      await storage.deleteAlarm()
      return this.ctx.id.toString()
    }
    ` : ""}
  }
  export default {
    fetch: (request, env, ctx) => worker.fetch(request, named(env), ctx),
    scheduled: (event, env, ctx) => worker.scheduled(event, named(env), ctx),
  }`

async function pair(t, backend, { ttl = "5", admin, mail, holdMail, legacyReopen = false } = {}) {
  const mysql = backend === "mysql"
  const shared = name => ({
    name, modules: [...(mysql || legacyReopen ? [{ type: "ESModule", path: "entry.js", contents: fixtureEntry(mysql, legacyReopen) }] : []),
      ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, r2Buckets: { STORAGE_BUCKET: "core" }, ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
    outboundService: async request => {
      // The mail provider keeps what it was asked to send.
      if (mail && request.url === "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send") {
        mail.push(await request.json())
        await holdMail?.()
        return Response.json({ success: true })
      }
      // Blasto Admin is down when a test says so, and counts who asked.
      if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
      return checkin(request) ?? Response.error()
    },
  })
  // A lease of five seconds: long enough for a slow machine to freeze Core first, and short enough to wait for.
  const bindings = { ...licenseEnv, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: mysql ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: ttl, ...(mail ? { EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_EMAIL_API_TOKEN: "mail-token", EMAIL_FROM: "core@example.test" } : {}) }
  const runtimeOptions = { workers: [
    { ...shared("object"), bindings, durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } },
    { ...shared("database"), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } },
    // Two more deployments like it, which get their first request late and so look at the database late.
    ...["late", "stale"].map(name => ({ ...shared(name), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } })),
    // A deployment that names a store Core does not know.
    { ...shared("unknown"), bindings: { ...bindings, BLASTO_SERVE_FROM: "d1" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } },
  ] }
  const mf = new Miniflare(runtimeOptions)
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
  const reopenLegacy = async () => {
    const namespace = await mf.getDurableObjectNamespace("CORE_STATE", "object")
    const id = namespace.idFromName("default")
    assert.equal(await namespace.get(id).fixtureLegacyThaw(), id.toString())
    // Reopen the persisted SQLite file so the request cannot reuse the restore instance's memory.
    // Retain unique binding names across both runtimes so Miniflare can close every Hyperdrive proxy.
    const reopenedOptions = mysql ? {
      workers: runtimeOptions.workers.map(worker => ({
        ...worker, hyperdrives: { ["HYPERDRIVE_" + worker.name + "_reopened"]: url },
      })),
    } : runtimeOptions
    await mf.setOptions(reopenedOptions)
    return { object: await sender("object"), database: await sender("database") }
  }
  return { object, database, unknown, late, stale, call, run, sql, tick, mark, reopenLegacy }
}

for (const [backend, skip] of backends) test("reverse copy restores a verified database write on " + backend, { skip }, async t => {
  const { object, database, call, run, sql, reopenLegacy } = await pair(t, backend, { ttl: "120", legacyReopen: true })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_job_archive", "core_outbox",
    "core_telemetry", "core_rate_limits", "core_remote_frames", "core_containers"]) await sql("DELETE FROM " + table)
  await sql("DROP TABLE IF EXISTS foreman_checkpoints")
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "before-reverse", prompt: "Present in both stores" } })).status, 200)
  const forward = await run("--skip-backup")
  assert.equal(forward.code, 0, forward.lines.join("\n"))
  const task = { id: "after-reverse", prompt: "Committed only to the direct database" }
  assert.equal((await database("/api/tasks/submit", { method: "POST", body: task })).status, 200)
  assert.equal((await database("/api/jobs/" + task.id)).body.prompt, task.prompt)

  const lines = [], send = (method, name, body) => call(method, name, body, database)
  const reverse = flags => migrate({ target: backend, reverse: true, ...flags }, send, { log: line => lines.push(line), wait: () => sleep(20) })
  assert.equal(await reverse({ "dry-run": true }), 0)
  assert.equal((await database("/api/jobs/" + task.id)).status, 200)
  assert.equal(await reverse({}), 0, lines.join("\n"))
  assert.match(lines.at(-1), /^Restored \d+ verified rollback pages/)
  assert.equal(await reverse({ verify: true }), 0)
  assert.equal(await reverse({ resume: true }), 0)
  assert.equal((await database("/api/jobs/" + task.id)).status, 503)
  assert.equal((await object("/api/jobs/" + task.id)).status, 503)
  assert.equal((await call("POST", "unfreeze", {})).status, 409)

  const reopened = await reopenLegacy()
  const restored = await reopened.object("/api/jobs/" + task.id)
  assert.deepEqual([restored.status, restored.body?.task_id, restored.body?.prompt], [200, task.id, task.prompt])
  const earlier = await reopened.object("/api/jobs/before-reverse")
  assert.deepEqual([earlier.status, earlier.body?.prompt], [200, "Present in both stores"])
  assert.deepEqual(await reopened.database("/api/jobs/" + task.id), { status: 503, retry: "5", body: unavailable })
})

for (const [backend, skip] of backends) test("the Worker answers from the database once the move is checked, on " + backend, { skip }, async t => {
  const { object, database, unknown, late, stale, call, run, sql, tick, mark } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)

  // Before the move the Durable Object holds everything: a task, and a worker that took another one and went quiet.
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-1", prompt: "Moved with the rest" } })).status, 200)
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-run", prompt: "Taken before the move" } })).status, 200)
  const made = await object("/api/nodes/tokens", { method: "POST", body: {} })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  const old = made.body.token
  assert.equal((await object("/api/nodes/register", { method: "POST", token: old, body: { node_id: "d-old", providers: ["codex"] } })).status, 200)
  let taken, waiting, leaseEnds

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
    // The worker takes a job and is not heard from again. Core is frozen before its lease of five seconds runs out.
    const claimed = await object("/api/nodes/d-old/claim", { method: "POST", token: old, body: {} })
    leaseEnds = Date.now() + 5000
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
    // A reader sees a job whose lease ran out as given back already. What is stored changes with the clock.
    const stored = async () => (await sql("SELECT status, lease_id FROM core_jobs WHERE task_id=?", [taken]))[0]
    assert.equal((await stored()).status, "running")
    await sleep(Math.max(0, leaseEnds - Date.now()) + 200)
    assert.equal((await stored()).status, "running")
    await tick()
    assert.deepEqual(await stored(), { status: "waiting", lease_id: null })
    const job = (await database("/api/jobs/" + taken)).body
    assert.notEqual(job.status, "running", JSON.stringify(job))
  })

  await t.test("the database answers what moved, and writes there", async () => {
    const job = await database("/api/jobs/" + waiting)
    assert.deepEqual([job.status, job.body.status], [200, "waiting"], JSON.stringify(job.body))
    const submitted = await database("/api/tasks/submit", { method: "POST", body: { id: "d-2", prompt: "Written to the database" } })
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body))
    assert.equal((await database("/api/jobs/d-2")).body.prompt, "Written to the database")
    const width = "t".repeat(191), tooLong = width + "x"
    const submit = (send, body) => send("/api/tasks/submit", { method: "POST", body })
    assert.equal((await submit(database, { id: width, prompt: "At the limit" })).status, 200)
    assert.equal((await submit(database, { id: tooLong, prompt: "Over the limit" })).status, 400)
    assert.equal((await submit(database, { tasks: [{ id: "batch-fixture", prompt: "Valid" }, { id: tooLong, prompt: "Invalid" }] })).status, 400)
    assert.deepEqual(await sql("SELECT task_id FROM core_jobs WHERE task_id IN (?,?,?)", [width, tooLong, "batch-fixture"]), [{ task_id: width }])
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
      ["/api/nodes/container", { method: "POST", body: {} }], ["/api/nodes/d-new/revoke", { method: "POST", body: {} }], ["/api/control", { method: "POST", body: { action: "pause" } }],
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
  const admin = { down: false, calls: 0 }, mail = []
  const { object, database, run, sql, tick } = await pair(t, backend, { ttl: "120", admin, mail })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  for (const id of ["l-1", "l-2"]) assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id, prompt: "Work on " + id } })).status, 200)
  // The owner's account for the jobs, saved encrypted before the move.
  const account = await object("/api/connections", { method: "POST", body: { provider: "linear", env: { LINEAR_API_KEY: "lin-secret" } } })
  assert.equal(account.status, 200, JSON.stringify(account.body))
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

  await t.test("a worker reads the secrets of the job it runs, and of no other", async () => {
    const secrets = (body, bearer = token) => database("/api/nodes/secrets", { method: "POST", token: bearer, body })
    const mine = await secrets({ lease_id: lease })
    assert.deepEqual([mine.status, mine.body.env], [200, { LINEAR_API_KEY: "lin-secret" }], JSON.stringify(mine.body))
    assert.deepEqual((await secrets({ lease_id: lease, connection_ids: [] })).body.env, {})
    for (const body of [{}, { lease_id: "gone" }, { task_id: waiting }]) assert.equal((await secrets(body)).status, 403, JSON.stringify(body))
    assert.equal((await secrets({ lease_id: lease }, "bt_wrong")).status, 401)
    // Reading them left nothing behind.
    assert.deepEqual(await sql("SELECT id FROM core_outbox"), [])
  })

  await t.test("a worker finishes its job and takes the next one", async () => {
    const outbox = () => sql("SELECT topic, dedupe_key FROM core_outbox")
    // Work that follows a change starts right after it and is finished by the clock at the latest.
    const settled = async () => {
      for (let wait = 0; wait < 50 && (await outbox()).length; wait++) await (wait % 10 === 9 ? tick() : sleep(100))
      return outbox()
    }
    const job = async id => (await sql("SELECT status, node_id, lease_id FROM core_jobs WHERE task_id=?", [id]))[0]
    // The owner has an address, so Core tells them when a task is done.
    await sql("INSERT INTO core_owner (id, data, revision) VALUES (1, ?, 0)", [JSON.stringify({ email: "owner@example.test" })])
    const done = await database("/api/nodes/l-node/complete", { method: "POST", token, body: { lease_id: lease, status: "completed" } })
    assert.deepEqual([done.status, done.body.ok], [200, true], JSON.stringify(done.body))
    assert.equal((await job(taken)).status, "completed")
    assert.deepEqual(await settled(), [])
    assert.deepEqual(mail.map(message => message.to), [["owner@example.test"]])
    assert.match(mail[0].text, /review a task \(completed\)/)
    assert.equal((await database("/api/jobs/" + taken)).body.partial, undefined)
    // The same answer a second time is refused and changes nothing.
    const again = await database("/api/nodes/l-node/complete", { method: "POST", token, body: { lease_id: lease, status: "failed" } })
    assert.notEqual(again.status, 200)
    assert.equal((await job(taken)).status, "completed")
    assert.deepEqual([await settled(), mail.length], [[], 1])

    const next = await database("/api/nodes/l-node/claim", { method: "POST", token, body: {} })
    assert.equal(next.status, 200, JSON.stringify(next.body))
    assert.deepEqual([next.body.task?.task_id, next.body.task?.status, next.body.node_id], [waiting, "running", "l-node"], JSON.stringify(next.body))
    assert.deepEqual(await job(waiting), { status: "running", node_id: "l-node", lease_id: next.body.lease_id })
    // The renewal of the owner's OAuth tokens that follows a claim was queued with it. It is done right after, or by the clock.
    assert.deepEqual(await settled(), [])
    assert.equal(mail.length, 1)
    // Nothing is left to take.
    const none = await database("/api/nodes/l-node/claim", { method: "POST", token, body: {} })
    assert.deepEqual([none.status, none.body.task ?? null], [200, null], JSON.stringify(none.body))
    // A worker with another token takes and finishes nothing.
    for (const step of ["claim", "complete"])
      assert.equal((await database("/api/nodes/l-node/" + step, { method: "POST", token: "bt_wrong", body: { lease_id: next.body.lease_id, status: "completed" } })).status, 401)
    assert.equal((await job(waiting)).status, "running")

    // A job that ends with a question and a report: the reader sees both, and the owner is told.
    const asked = await database("/api/nodes/l-node/complete", { method: "POST", token,
      body: { lease_id: next.body.lease_id, status: "needs_human", human_question: "Which one?", report: "Two ways to do it.", patch: "diff --git a/a b/a\n" } })
    assert.deepEqual([asked.status, asked.body.ok], [200, true], JSON.stringify(asked.body))
    const read = (await database("/api/jobs/" + waiting)).body
    assert.deepEqual([read.status, read.human_question, read.report, read.patch], ["needs_human", { question: "Which one?" }, "Two ways to do it.", "diff --git a/a b/a\n"], JSON.stringify(read))
    assert.deepEqual(await settled(), [])
    assert.equal(mail.length, 2)
    assert.match(mail[1].text, /review a task \(needs_human\)/)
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

for (const [backend, skip] of backends) test("reverse draining stops new direct requests and cron on " + backend, { skip }, async t => {
  const mail = [], entered = Promise.withResolvers(), release = Promise.withResolvers()
  const { object, database, late, call, run, sql, tick } = await pair(t, backend, {
    ttl: "120", mail, holdMail: async () => { entered.resolve(); await release.promise },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (body, token) => ({ method: "POST", body, token })
  const gate = async () => (await sql("SELECT v,revision FROM core_meta WHERE k='reverse_frozen'"))[0]
  const active = async () => (await sql("SELECT data FROM core_auth_flows WHERE kind='reverse_activity' ORDER BY id"))
    .map(row => JSON.parse(row.data).kind)
  const submit = (id, send = object) => send("/api/tasks/submit", post({ id, prompt: "Check the reverse gate" }))
  const expectedUnavailable = { status: 503, retry: "5", body: unavailable }

  assert.equal((await submit("guarded-task")).status, 200)
  assert.deepEqual(await database("/api/jobs/guarded-task"), expectedUnavailable)
  await tick("object")
  assert.equal(await gate(), undefined)
  const { token } = (await object("/api/nodes/tokens", post({}))).body
  assert.equal((await object("/api/nodes/register", post({ node_id: "guarded-worker", providers: ["codex"] }, token))).status, 200)
  const held = await object("/api/nodes/guarded-worker/claim", post({}, token))
  assert.equal(held.body.task.task_id, "guarded-task")
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  const read = await database("/api/jobs/guarded-task")
  assert.equal(read.status, 200)
  assert.deepEqual(await active(), [])
  const first = await gate(), scope = JSON.parse(first.v)
  assert.equal(scope.state, "open")
  const orphan = () => sql("INSERT INTO core_job_live (project_id, task_id, lease_id, partial, updated_at) " +
    "VALUES ('default', 'guarded-task', 'orphan', 'Old live text', 1)")
  await orphan()
  await tick()
  // Successful admission adds a ticket while leaving the open gate generation alone.
  assert.deepEqual(await gate(), first)
  assert.deepEqual(await sql("SELECT task_id FROM core_job_live"), [])
  assert.deepEqual(await active(), [])

  await sql("INSERT INTO core_owner (id,data) VALUES (1,?)", [JSON.stringify({ email: "owner@example.test" })])
  const completing = database("/api/nodes/guarded-worker/complete", post({ lease_id: held.body.lease_id, status: "completed" }, token))
  try {
    const completed = await completing
    assert.equal(completed.status, 200, JSON.stringify(completed.body))
    await entered.promise
    assert.deepEqual(await active(), ["request"])
    const draining = { ...scope, state: "draining", id: "local-fixture", started_at: Date.now() }
    await sql("UPDATE core_meta SET v=?,revision=revision+1 WHERE k='reverse_frozen'", [JSON.stringify(draining)])
    await orphan()
    const closingRevision = (await gate()).revision
    assert.deepEqual(await late("/api/jobs/guarded-task"), expectedUnavailable)
    assert.deepEqual(await submit("refused-task", late), expectedUnavailable)
    await tick("late")
    assert.equal((await gate()).revision, closingRevision)
    assert.deepEqual(await sql("SELECT task_id FROM core_job_live"), [{ task_id: "guarded-task" }])
    assert.equal((await call("GET", "status", undefined, late)).body.frozen, true)
    assert.equal((await late("/api/migration/status")).status, 403)
    assert.deepEqual(await active(), ["request"])
  } finally { release.resolve() }

  for (let i = 0; i < 50 && (await active()).length; i++) await sleep(20)
  assert.deepEqual(await active(), [])
  assert.deepEqual(mail.map(message => message.to), [["owner@example.test"]])
  assert.deepEqual(await sql("SELECT task_id FROM core_jobs WHERE task_id='refused-task'"), [])
})

for (const [backend, skip] of backends) test("reverse source serves authenticated encrypted pages on " + backend, { skip }, async t => {
  const { object, database, late, call, run, sql } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox", "core_job_archive"])
    await sql("DELETE FROM " + table)
  const id = "synthetic-reverse-freeze", prompt = "synthetic encrypted plan prompt"
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "reverse-migrated-job", prompt: "Forward seed" } })).status, 200)
  assert.equal((await call("POST", "reverse-freeze", { backend, id }, object)).status, 404)
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const { object_id, frozen_at } = (await call("GET", "status", undefined, database)).body
  const expected = { object_id, frozen_at }, scope = { backend, expected }
  const query = new URLSearchParams({ backend, object_id, forward_frozen_at: String(frozen_at) })
  const inspect = "reverse-freeze?" + query
  const before = await sql("SELECT k,v,revision FROM core_meta ORDER BY k")
  const current = await call("GET", inspect, undefined, database)
  assert.deepEqual([current.status, current.body], [200, { state: "open", object_id, forward_frozen_at: frozen_at, dialect: backend, in_flight: 0 }])
  assert.deepEqual(await sql("SELECT k,v,revision FROM core_meta ORDER BY k"), before)
  assert.equal((await database("/api/migration/" + inspect)).status, 403)
  assert.equal((await call("POST", "reverse-freeze", { ...scope, id, backend: backend === "d1" ? "mysql" : "d1" }, database)).status, 503)
  assert.equal((await call("POST", "reverse-freeze", { ...scope, id, expected: { object_id, frozen_at: frozen_at + 1 } }, database)).status, 503)
  assert.equal((await call("POST", "reverse-freeze", { ...scope, id, padding: "x".repeat(4097) }, database)).status, 400)
  assert.deepEqual(await sql("SELECT k,v,revision FROM core_meta ORDER BY k"), before)
  assert.equal((await database("/api/tasks/submit", { method: "POST", body: { id: "reverse-source-job", prompt } })).status, 200)

  const refused = await call("POST", "reverse-plan", { ...scope, freeze: { id, object_id, frozen_at: frozen_at + 1 } }, database)
  assert.equal(refused.status, 503)
  const begin = await call("POST", "reverse-freeze", { ...scope, id }, database)
  assert.equal(begin.status, 200)
  assert.deepEqual([begin.body.state, begin.body.id, begin.body.in_flight], ["draining", id, 0])
  assert.deepEqual((await call("GET", inspect, undefined, late)).body, begin.body)
  const frozen = await call("POST", "reverse-freeze", { ...scope, id }, late)
  assert.equal(frozen.status, 200)
  assert.deepEqual([frozen.body.state, frozen.body.id, frozen.body.in_flight], ["frozen", id, 0])
  const freeze = { object_id, id, frozen_at: frozen.body.frozen_at }, bound = { ...scope, freeze }
  assert.deepEqual((await call("GET", inspect, undefined, database)).body, frozen.body)
  assert.equal((await database("/api/jobs/reverse-source-job")).status, 503)

  const response = await call("POST", "reverse-plan", bound, database)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  const { envelope, pages } = response.body
  assert.match(envelope.id, /^[a-f0-9]{64}$/)
  assert.equal(Buffer.from(envelope.salt, "base64").length, 16)
  assert.ok(pages >= 2)
  const options = { ...bound, plan_id: envelope.id, index: 0, salt: envelope.salt }
  const packet = await call("POST", "reverse-page", options, late)
  assert.equal(packet.status, 200, JSON.stringify(packet.body))
  assert.deepEqual([packet.body.plan_id, packet.body.index], [envelope.id, 0])
  assert.equal((await call("POST", "reverse-page", { ...options, salt: "bad" }, database)).status, 400)
  assert.equal((await call("POST", "reverse-page", { ...options, plan_id: "0".repeat(64) }, database)).status, 400)

  await import("./fixtures/program.mjs")
  const { buildSync } = await import("esbuild"), { alias } = await import("./fixtures/sql.mjs")
  const importer = buildSync({ entryPoints: ["src/db/reverse_plan.ts"], alias, bundle: true, format: "esm", write: false }).outputFiles[0].text
  const { openReverseImport, reversePacketLimit } = await import("data:text/javascript;base64," + Buffer.from(importer).toString("base64"))
  const manifest = Buffer.from(envelope.manifest, "base64"), ciphertext = Buffer.from(packet.body.ciphertext, "base64")
  assert.ok(manifest.length <= reversePacketLimit() && ciphertext.length <= reversePacketLimit())
  assert.doesNotMatch(ciphertext.toString(), new RegExp(prompt))
  const opened = await openReverseImport({ id: envelope.id, salt: Buffer.from(envelope.salt, "base64"), manifest }, secret, freeze)
  assert.equal(opened.manifest.forward_frozen_at, expected.frozen_at)
  const page = await opened.page(0, ciphertext)
  assert.equal(page.action, "apply")
  assert.equal(page.receipt.next_page, 1)
  assert.match(JSON.stringify(page.rows), new RegExp(prompt))

  assert.equal((await call("POST", "unfreeze", undefined, database)).status, 200)
  assert.equal((await call("POST", "reverse-plan", bound, database)).status, 503)
  // The synthetic thaw restarts the original alarm. Close it before the fixture's Hyperdrive proxy shuts down.
  assert.equal((await call("POST", "freeze", undefined, object)).body.frozen, true)
  let active
  for (let i = 0; i < 50; i++) {
    active = (await call("GET", "status", undefined, object)).body.in_flight
    if (active === 0) break
    await sleep(20)
  }
  assert.equal(active, 0)
})
