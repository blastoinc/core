// The Worker answering from the database, beside the same Worker answering from the Durable
// Object. Both run in one Miniflare and share the Durable Object, the database and the object
// store, as two deployments of one Core would. On MySQL this file writes rows with fixed keys, so
// it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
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
    async fetch(request, env, ctx) {
      if (!request.headers.has("X-Fixture-Telemetry-Stream")) return worker.fetch(request, named(env), ctx)
      let read = false
      const body = new ReadableStream({ pull(controller) {
        read = true
        controller.enqueue(new TextEncoder().encode("{}"))
        controller.close()
      } }, { highWaterMark: 0 })
      const response = await worker.fetch(new Request(request.url, { method: request.method, headers: request.headers, body }), named(env), ctx)
      const headers = new Headers(response.headers)
      headers.set("X-Fixture-Body-Read", String(read))
      return new Response(response.body, { status: response.status, headers })
    },
    scheduled: (event, env, ctx) => worker.scheduled(event, named(env), ctx),
  }`

async function pair(t, backend, { ttl = "5", admin, mail, telemetryStream = false } = {}) {
  const mysql = backend === "mysql"
  const shared = name => ({
    name, modules: [...(mysql || telemetryStream ? [{ type: "ESModule", path: "entry.js", contents: renamed }] : []), ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, r2Buckets: { STORAGE_BUCKET: "core" }, ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
    outboundService: async request => {
      // The mail provider keeps what it was asked to send.
      if (mail && request.url === "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send")
        return (mail.push(await request.json()), Response.json({ success: true }))
      // Blasto Admin is down when a test says so, and counts who asked.
      if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
      return checkin(request) ?? Response.error()
    },
  })
  // A lease of five seconds: long enough for a slow machine to freeze Core first, and short enough to wait for.
  const bindings = { ...licenseEnv, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: mysql ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: ttl, ...(mail ? { EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_EMAIL_API_TOKEN: "mail-token", EMAIL_FROM: "core@example.test" } : {}) }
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
  const raw = async (name, path, init) => (await mf.getWorker(name)).fetch("https://core.test" + path, init)
  const call = (method, step, body, send = object) =>
    send("/api/migration/" + step, { method, body: method === "POST" ? body ?? {} : undefined, headers: { "X-Blasto-Migration-Secret": secret } })
  const run = async (...args) => {
    const lines = []
    return { code: await migrate(options(["--target", backend, ...args]), call, { log: line => lines.push(line), wait: () => sleep(20) }), lines }
  }
  const tick = async (name = "database") => (await mf.getWorker(name)).scheduled({ cron: "* * * * *" })
  const mark = async () => (await sql("SELECT v FROM core_meta WHERE k='moved'")).map(row => JSON.parse(row.v))
  const getObject = async key => (await mf.getR2Bucket("STORAGE_BUCKET", "object")).get(key)
  return { object, database, unknown, late, stale, call, run, sql, tick, mark, raw, getObject }
}

for (const [backend, skip] of backends) test("files and telemetry remain private after moving to " + backend, { skip }, async t => {
  const { raw, sql, run, object, database, late, getObject } = await pair(t, backend, { ttl: "120", telemetryStream: true })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const telemetryOwners = ["file-peer", "owner"]
  await sql("DELETE FROM core_telemetry WHERE owner_user_id IN (?,?)", telemetryOwners)
  const telemetry = "/api/intake/telemetry"
  const error = { message: "Failed for private@example.test", exception_class: "FixtureError", status_code: 500 }
  const upload = { method: "POST", body: { events: [error] } }
  assert.equal((await object(telemetry, upload)).body.item.occurrences, 1)
  const headers = { Authorization: "Bearer admin-token" }
  const bytes = new Uint8Array([0, 42, 127, 128, 255]), path = "/api/files/folder/example.bin"
  assert.equal((await raw("object", path, { method: "PUT", headers, body: bytes })).status, 200)
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const send = (url, method = "GET", body, extra = {}) => raw("database", url, { method, body, headers: { ...headers, ...extra } })
  const config = (await database("/api/storage/config")).body.config
  assert.equal(config.database, backend === "mysql" ? "hyperdrive" : "d1")
  if (backend === "mysql") assert.equal(config.dialect, "mysql")
  assert.equal((await database("/api/storage/test", { method: "POST", body: {} })).status, 200)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: { ...config, prefix: "fixture" } })).status, 200)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: { ...config, database: "durable_object" } })).status, 409)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: config })).status, 200)
  const fixtureImage = Buffer.alloc(5 * 1024 * 1024, 241)
  Buffer.from("89504e470d0a1a0a", "hex").copy(fixtureImage)
  const feature = await database("/v1/intake/features", { method: "POST", body: { description: "Preserve a fixture attachment",
    attachments: [{ name: "screen.png", content_type: "image/png", base64: fixtureImage.toString("base64") }] } })
  assert.equal(feature.status, 200, JSON.stringify(feature.body))
  const attachment = feature.body.item.attachments[0]
  assert.match(attachment.key, /^intake\//)
  let image
  for (let attempt = 0; !image && attempt < 200; attempt++) {
    image = await getObject(attachment.key)
    if (!image) await sleep(50)
  }
  assert.equal(image?.httpMetadata.contentType, "image/png")
  assert.equal(image.size, fixtureImage.length)
  assert.equal(createHash("sha256").update(new Uint8Array(await image.arrayBuffer())).digest("hex"),
    createHash("sha256").update(fixtureImage).digest("hex"))
  assert.equal((await late("/api/intake/feature-requests")).body.items[0].id, feature.body.item.id)
  assert.deepEqual(await (await send("/api/files")).json(), { keys: ["folder/example.bin"] })
  assert.deepEqual(new Uint8Array(await (await send(path)).arrayBuffer()), bytes)
  assert.equal((await send(path, "GET", undefined, { "X-Blasto-User-Id": "file-peer" })).status, 404)
  assert.equal((await send(path, "PUT", new Uint8Array([3, 4]))).status, 200)
  assert.deepEqual(new Uint8Array(await (await send(path)).arrayBuffer()), new Uint8Array([3, 4]))
  assert.equal((await send(path, "DELETE")).status, 200)
  assert.equal((await send(path)).status, 404)
  const token = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body.token
  assert.equal((await database("/api/nodes/register", { method: "POST", token, body: { node_id: "checkpoint-node", providers: ["codex"] } })).status, 200)
  assert.equal((await database("/api/tasks/submit", { method: "POST", body: { id: "checkpoint-fixture", prompt: "Save progress" } })).status, 200)
  const claimed = await database("/api/nodes/checkpoint-node/claim", { method: "POST", token, body: {} })
  assert.equal(claimed.body.task.task_id, "checkpoint-fixture")
  const scope_id = "default:checkpoint-fixture", checkpoint = "/api/state/checkpoints"
  const data = { scope_id, lease_id: claimed.body.lease_id, diff: "Progress survives a retry." }
  assert.equal((await database(checkpoint, { method: "POST", token, body: { ...data, lease_id: "incorrect" } })).status, 401)
  const saved = await database(checkpoint, { method: "POST", token, body: data })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const latest = checkpoint + "/" + scope_id + "/latest"
  assert.deepEqual((await database(latest, { token })).body.diff, data.diff)
  assert.equal((await database(latest, { headers: { "X-Blasto-User-Id": "file-peer" } })).status, 404)
  const [first, second] = await Promise.all([database(telemetry, upload), late(telemetry, upload)])
  assert.deepEqual([first.status, second.status], [200, 200])
  assert.deepEqual([first.body.item.occurrences, second.body.item.occurrences].sort(), [2, 3])
  const peer = await database(telemetry, { ...upload, headers: { "X-Blasto-User-Id": "file-peer" } })
  assert.equal(peer.body.item.occurrences, 1)
  const batches = await sql("SELECT owner_user_id,payload FROM core_telemetry WHERE owner_user_id IN (?,?) ORDER BY owner_user_id,id", telemetryOwners)
  assert.deepEqual(batches.map(row => row.owner_user_id), [...telemetryOwners, "owner"])
  assert.ok(batches.every(row => !row.payload.includes("private@example.test")))

  const fullUser = "telemetry-fixture-" + crypto.randomUUID()
  const bucket = "telemetry:" + createHash("sha256").update(fullUser).digest("hex")
  const start = Math.floor(Date.now() / 10_000) * 10_000
  await sql("INSERT INTO core_rate_limits (bucket,window_start,count) VALUES (?,?,20),(?,?,20)", [bucket, start, bucket, start + 10_000])
  const denied = await raw("stale", telemetry, { method: "POST", body: "{}", headers: { ...headers,
    "Content-Type": "application/json", "X-Blasto-User-Id": fullUser, "X-Fixture-Telemetry-Stream": "1" } })
  assert.equal(denied.status, 429)
  assert.equal(denied.headers.get("X-Fixture-Body-Read"), "false")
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
