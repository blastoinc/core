// The Worker answering from the database, beside the same Worker answering from the Durable
// Object. Both run in one Miniflare and share the Durable Object, the database and the object
// store, as two deployments of one Core would. On MySQL this file writes rows with fixed keys, so
// it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Miniflare, Response } from "miniflare"
import { migrate, options } from "../../scripts/migrate-to-mysql.mjs"
import { backends, bundle, schema, secret, url } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { checkin, licenseEnv, modules, signed } from "./licensed.mjs"

const unavailable = { error: "storage_unavailable" }
const machine = "ab".repeat(32)
const origin = "https://core.test"

const bearer = token => ({ Authorization: "Bearer " + token })
const cookies = response => response.headers.getSetCookie().map(cookie => cookie.split(";")[0])
const coreCookie = response => cookies(response).find(cookie => cookie.startsWith("blasto_core="))

function authRequests(send, from = origin) {
  return async (path, { method = "GET", body, form, headers = {}, status, signal } = {}) => {
    const response = await send(path, { method, signal: signal ?? AbortSignal.timeout(30_000), redirect: "manual", headers: { Origin: from,
      ...(body && { "Content-Type": "application/json" }), ...(form && { "Content-Type": "application/x-www-form-urlencoded" }), ...headers },
    body: body ? JSON.stringify(body) : form && new URLSearchParams(form).toString() })
    if (status !== undefined) assert.equal(response.status, status, method + " " + path.split("?")[0])
    const text = await response.text()
    const data = text && response.headers.get("Content-Type")?.includes("json") ? JSON.parse(text) : null
    return { response, data }
  }
}

function totp(secret) {
  const bits = [...secret].map(char => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0")).join("")
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))).update(counter).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0")
}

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

function directWorker(name, backend, telemetryStream = false, r2 = true) {
  const mysql = backend === "mysql"
  return {
    name, modules: [...(mysql || telemetryStream ? [{ type: "ESModule", path: "entry.js", contents: renamed }] : []), ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, ...(r2 ? { r2Buckets: { STORAGE_BUCKET: "core" } } : {}), ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
  }
}

async function fixtureSql(t, backend, mf, name) {
  if (backend === "mysql") {
    const { createConnection } = await import("mysql2/promise")
    const connection = await createConnection(url)
    t.after(() => connection.end())
    for (const statement of schema("mysql")) await connection.query(statement)
    return async (text, params = []) => (await connection.query(text, params))[0]
  }
  const db = await mf.getD1Database("DB", name)
  for (const statement of schema("d1")) await db.prepare(statement).run()
  return async (text, params = []) => (await db.prepare(text).bind(...params).all()).results
}

async function pair(t, backend, { ttl = "5", admin, mail, github, workspaceExecutor, extraBindings, outbound, httpDispatch = false, telemetryStream = false, r2 = true } = {}) {
  const shared = name => ({
    ...directWorker(name, backend, telemetryStream, r2),
    ...(name === "object" ? { routes: ["core.test/*"] } : {}),
    ...(workspaceExecutor ? { serviceBindings: { FOREMAN_WORKSPACE_EXECUTOR: workspaceExecutor } } : {}),
    outboundService: async request => {
      const reply = await outbound?.(request)
      if (reply) return reply
      if (github && new URL(request.url).origin === "https://api.github.com") return github(request)
      // The mail provider keeps what it was asked to send.
      if (mail && request.url === "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send")
        return (mail.push(await request.json()), Response.json({ success: true }))
      // Blasto Admin is down when a test says so, and counts who asked.
      if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
      return checkin(request) ?? Response.error()
    },
  })
  // A lease of five seconds: long enough for a slow machine to freeze Core first, and short enough to wait for.
  const bindings = { ...licenseEnv, ...extraBindings, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: backend === "mysql" ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: ttl, ...(mail ? { EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_EMAIL_API_TOKEN: "mail-token", EMAIL_FROM: "core@example.test" } : {}) }
  // Dispatch through HTTP without changing the origin shared by the Workers.
  const router = { name: "fixture-router", routes: ["http-fixture.test/*"], modules: true,
    serviceBindings: { object: "object", database: "database", late: "late" }, script: `
      export default { fetch(request, env) {
        const url = new URL(request.url), end = url.pathname.indexOf("/", 1)
        const worker = env[url.pathname.slice(1, end)]
        return worker.fetch(new Request(${JSON.stringify(origin)} + url.pathname.slice(end) + url.search, request))
      } }
    ` }
  const mf = new Miniflare({ workers: [
    ...(httpDispatch ? [router] : []),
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
  const sql = await fixtureSql(t, backend, mf, "object")
  const request = async name => {
    if (httpDispatch && ["object", "database", "late"].includes(name))
      return (path, init) => mf.dispatchFetch("https://http-fixture.test/" + name + path, init)
    const worker = await mf.getWorker(name)
    return (path, init) => worker.fetch(origin + path, init)
  }
  const sender = async name => {
    const send = await request(name)
    return async (path, { method = "GET", body, token = "admin-token", headers = {} } = {}) => {
      const signal = httpDispatch ? AbortSignal.timeout(30_000) : undefined
      // Use an independent loopback connection for each routed request.
      const response = await send(path, { method, body: body && JSON.stringify(body), signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
          ...(httpDispatch && { Connection: "close" }), ...headers } }).catch(error => {
        if (signal?.aborted) throw new Error(method + " " + path.split("?")[0] + " timed out", { cause: error })
        throw error
      })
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
  const browser = (path, init) => mf.dispatchFetch("https://core.test" + path, init)
  const getObject = async key => (await mf.getR2Bucket("STORAGE_BUCKET", "object")).get(key)
  const bucket = () => mf.getR2Bucket("STORAGE_BUCKET", "object")
  return { object, database, unknown, late, stale, call, run, sql, tick, mark, browser, request, raw, getObject, bucket }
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

  const newest = Date.now() + 120_000
  await sql("UPDATE core_jobs SET created_at=? WHERE project_id='default' AND task_id='checkpoint-fixture'", [newest])
  const prefix = "telemetry-stale-" + randomUUID() + "-", old = Math.floor(Date.now() / 1000) - 240
  const [node] = await sql("SELECT data FROM core_nodes WHERE id='checkpoint-node'")
  const template = JSON.parse(node.data)
  const peers = Array.from({ length: 64 }, (_, index) => prefix + index)
  for (let start = 0; start < peers.length; start += 12) {
    const group = peers.slice(start, start + 12)
    await sql("INSERT INTO core_nodes (id,tenant_id,owner_user_id,role,health,last_heartbeat,data) VALUES " +
      group.map(() => "(?,'owner','owner','worker','healthy',?,?)").join(","),
      group.flatMap(node_id => [node_id, old * 1000, JSON.stringify({ ...template, node_id, health: "healthy", last_heartbeat: old })]))
  }
  const batchOwners = ["telemetry-batch-" + randomUUID(), "telemetry-batch-" + randomUUID()]
  const audit = () => sql("SELECT id,data FROM core_audit WHERE kind='trust' AND user_id IN (?,?) ORDER BY id", batchOwners)
  let earlierAudit
  for (let batch = 0; batch < 8; batch++) {
    const events = Array.from({ length: 25 }, (_, index) => ({ message: "Synthetic fault " + batch + "/" + index,
      exception_class: "LoadError", status_code: 503 }))
    const result = await raw("database", telemetry, { method: "POST", body: JSON.stringify({ events }),
      headers: { ...headers, "Content-Type": "application/json", "X-Blasto-User-Id": batchOwners[batch % 2] } })
    const received = await result.text()
    assert.equal(result.status, 200, "telemetry batch " + (batch + 1) + ": " + received.slice(0, 400))
    if (batch === 3) earlierAudit = await audit()
  }
  assert.ok(earlierAudit.length > 0)
  assert.deepEqual((await audit()).slice(0, earlierAudit.length), earlierAudit)
  const [{ count }] = await sql("SELECT COUNT(*) AS count FROM core_telemetry WHERE owner_user_id IN (?,?)", batchOwners)
  assert.equal(Number(count), 8)
  const [{ submitted, firstInQueue }] = await sql("SELECT COUNT(*) AS submitted,MIN(created_at) AS firstInQueue FROM core_jobs WHERE owner_user_id IN (?,?)", batchOwners)
  assert.ok(Number(submitted) > 0, "telemetry submitted a job")
  assert.ok(Number(firstInQueue) > newest, "telemetry added its jobs behind the existing queue")
  const [{ untouched }] = await sql("SELECT COUNT(*) AS untouched FROM core_nodes WHERE id IN (" +
    peers.map(() => "?").join(",") + ") AND health='healthy' AND revision=0", peers)
  assert.equal(Number(untouched), peers.length)

  const [license] = await sql("SELECT data FROM core_licenses WHERE tenant_id='owner'")
  const free = { ...JSON.parse(license.data), checked: Date.now(), signed: signed({ plan: "free" }) }
  await sql("UPDATE core_licenses SET data=? WHERE tenant_id='owner'", [JSON.stringify(free)])
  const freeOwner = "telemetry-free-" + randomUUID()
  const quotaDenied = await database(telemetry, { method: "POST", body: { events: Array.from({ length: 25 }, (_, i) =>
    ({ message: "Free quota fixture " + i, exception_class: "FixtureError", status_code: 503 })) },
    headers: { "X-Blasto-User-Id": freeOwner } })
  assert.equal(quotaDenied.status, 402, JSON.stringify(quotaDenied.body))
  assert.equal(quotaDenied.body.code, "FREE_PREMIUM_LIMIT")
  assert.deepEqual(await sql("SELECT id FROM core_telemetry WHERE owner_user_id=?", [freeOwner]), [])

  const fullUser = "telemetry-fixture-" + crypto.randomUUID()
  const bucket = "telemetry:" + createHash("sha256").update(fullUser).digest("hex")
  const start = Math.floor(Date.now() / 10_000) * 10_000
  await sql("INSERT INTO core_rate_limits (bucket,window_start,count) VALUES (?,?,20),(?,?,20)", [bucket, start, bucket, start + 10_000])
  const denied = await raw("stale", telemetry, { method: "POST", body: "{}", headers: { ...headers,
    "Content-Type": "application/json", "X-Blasto-User-Id": fullUser, "X-Fixture-Telemetry-Stream": "1" } })
  assert.equal(denied.status, 429)
  assert.equal(denied.headers.get("X-Fixture-Body-Read"), "false")
})

for (const [backend, skip] of backends) test("GitHub repository responses reuse and invalidate the direct cache, on " + backend, { skip, timeout: 120_000 }, async t => {
  let listed = 0, created = 0
  const project = name => ({ full_name: "example/" + name, name, private: true,
    html_url: "https://github.com/example/" + name, owner: { login: "example" }, default_branch: "main" })
  const github = async request => {
    assert.equal(request.headers.get("Authorization"), "Bearer cache-fixture-token")
    if (request.method === "POST" && new URL(request.url).pathname === "/user/repos") {
      const payload = await request.json()
      created++
      return Response.json(project(payload.name), { status: 201 })
    }
    assert.equal(request.method, "GET")
    assert.equal(new URL(request.url).pathname, "/user/repos")
    listed++
    return Response.json([project("core"), project("vibe"), ...(created ? [project("new-repo")] : [])])
  }
  const { object, database, late, run, sql } = await pair(t, backend, { github, httpDispatch: true })
  for (const table of [...TABLES, "core_github_repos", "core_github_cache", "core_node_live", "core_job_live", "core_changes", "core_outbox"])
    await sql("DELETE FROM " + table)
  const connection = await object("/api/connections", { method: "POST",
    body: { provider: "github", token: "cache-fixture-token" } })
  assert.equal(connection.status, 200)
  assert.equal((await run()).code, 0)
  const results = await Promise.all([database("/api/github/repos?q=CORE"), late("/api/github/repos?q=vibe")])
  assert.deepEqual(results.map(answer => [answer.status, answer.body.map(row => row.full_name)]),
    [[200, ["example/core"]], [200, ["example/vibe"]]])
  assert.equal(listed, 1)
  assert.equal((await database("/api/github/repos", { headers: { "X-Blasto-User-Id": "other-user" } })).status, 403)
  const newRepo = await database("/api/github/repos", { method: "POST", body: { name: "new-repo" } })
  assert.deepEqual([newRepo.status, newRepo.body.full_name, created], [201, "example/new-repo", 1])
  assert.equal((await database("/api/github/repos?q=new")).body[0].full_name, "example/new-repo")
  assert.equal(listed, 2)
  assert.equal((await database("/api/connections/" + connection.body.id, { method: "PATCH", body: { account_label: "New label" } })).status, 200)
  assert.deepEqual(await sql("SELECT full_name FROM core_github_repos WHERE owner_user_id='owner'"), [])
  assert.equal((await database("/api/github/repos?q=core")).body[0].full_name, "example/core")
  assert.equal(listed, 3)
})

for (const [backend, skip] of backends) test("GitHub pulls preserve job metadata and commit provider admission on " + backend, { skip, timeout: 120_000 }, async t => {
  const repo = "octo/source", pr = `https://github.com/${repo}/pull/42`, path = `/repos/${repo}/pulls`
  const requests = []
  let providerCheckpoint, merged = false
  const { object, database, late, run, sql } = await pair(t, backend, { ttl: "120", httpDispatch: true, github: async request => {
    const endpoint = new URL(request.url)
    const isMerge = request.method === "PUT" && endpoint.pathname === path + "/42/merge"
    if (isMerge) assert.deepEqual(await request.json(), { sha: "head" })
    requests.push([request.method, endpoint.pathname])
    const checkpoint = providerCheckpoint
    providerCheckpoint = undefined
    if (checkpoint) {
      checkpoint.arrived.resolve([request.method, endpoint.pathname])
      await checkpoint.reply.promise
    }
    if (isMerge) {
      merged = true
      return Response.json({ merged: true, sha: "merge-commit" })
    }
    if (request.method === "POST" && endpoint.pathname === path) {
      return Response.json({ number: 43 })
    }
    if (endpoint.pathname === path) return Response.json([{ number: 42, title: "A pull request" }])
    assert.equal(endpoint.pathname, path + "/42")
    return Response.json({ number: 42, state: merged ? "closed" : "open", merged, title: "A pull request",
      head: { sha: "head", ref: "change" }, merge_commit_sha: merged ? "merge-commit" : null })
  } })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const audit = async action => (await sql("SELECT data FROM core_audit WHERE user_id='owner' AND kind='trust' ORDER BY id"))
    .map(row => JSON.parse(row.data)).filter(row => row.action === action && row.decision === "allow")
  const checkMergeAdmission = async count => {
    const admitted = await audit("github.merge")
    assert.equal(admitted.length, count)
    assert.ok(admitted.every(entry => entry.outputs?.committed && entry.outputs.approval_id))
  }
  // Drive other Worker and database calls from the test while GitHub holds its reply.
  async function whileProviderWaits(start, expectedCall, check) {
    const arrived = Promise.withResolvers(), reply = Promise.withResolvers()
    t.signal.addEventListener("abort", reply.resolve, { once: true })
    providerCheckpoint = { arrived, reply }
    const response = start()
    try {
      const call = await Promise.race([arrived.promise, response.then(() => {
        assert.fail("Core responded before reaching the GitHub fixture")
      })])
      assert.deepEqual(call, expectedCall)
      await check()
    } finally {
      providerCheckpoint = undefined
      reply.resolve()
      t.signal.removeEventListener("abort", reply.resolve)
      await response.catch(() => {})
    }
    return response
  }
  const post = (body, token) => ({ method: "POST", body, token })
  const api = async (send, path, input, status = 200) => {
    const answer = await send(path, input)
    assert.equal(answer.status, status, JSON.stringify({ path, body: answer.body, providerCalls: requests.length }))
    return answer.body
  }
  await api(object, "/api/projects/default", { method: "PUT", body: { repos: [repo] } })
  const connection = await api(object, "/api/connections", post({ provider: "github", token: "pulls-fixture-token" }))
  const { token } = await api(object, "/api/nodes/tokens", post({}))
  await api(object, "/api/nodes/register", post({ node_id: "pr-worker", providers: ["codex"] }, token))
  await api(object, "/api/tasks/submit", post({ id: "linked-job", prompt: "A reviewed task", repo }))
  const { lease_id } = await api(object, "/api/nodes/pr-worker/claim", post({}, token))
  await api(object, "/api/nodes/pr-worker/complete", post({ lease_id, status: "review", pr_url: pr }, token))
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))

  const pulls = "/api/github/pulls", target = { repo, number: 42, task_id: "linked-job" }
  const job = () => api(late, "/api/jobs/linked-job")
  const unlink = () => api(late, pulls + "/link", post({ ...target, number: null }))
  assert.deepEqual(await api(database, `${pulls}?repo=${repo}&account_id=${connection.id}`), [{ number: 42, title: "A pull request" }])
  await api(database, `${pulls}?repo=octo/forbidden`, undefined, 400)
  await api(database, `${pulls}?repo=${repo}&account_id=missing`, undefined, 403)
  assert.deepEqual(await api(database, pulls + "/link", post(target)), { ok: true })
  const linked = await job()
  assert.deepEqual([linked.pr, linked.pr_head, linked.branch], [pr, "head", "change"])

  const merge = status => api(database, pulls + "/merge", post({ ...target, sha: "head" }), status)
  const mergeCall = ["PUT", path + "/42/merge"]
  assert.deepEqual(await whileProviderWaits(() => merge(), mergeCall, () => checkMergeAdmission(1)),
    { merged: true, sha: "merge-commit" })
  const completed = await job()
  assert.deepEqual([completed.status, completed.merge_status, completed.merge_commit, completed.pr_head],
    ["review", "merged", "merge-commit", "head"])
  assert.equal((await audit("github.merge")).length, 1)

  const beforeUnlink = requests.length
  await unlink()
  assert.equal(requests.length, beforeUnlink)
  assert.equal((await job()).pr_unlinked, true)
  await api(database, pulls + "/link", post(target))
  await whileProviderWaits(() => api(database, pulls + "/link", post(target), 409), ["GET", path + "/42"], unlink)
  const unlinked = await job()
  assert.deepEqual([unlinked.pr, unlinked.pr_unlinked, unlinked.merge_status], [undefined, true, undefined])

  await whileProviderWaits(() => merge(409), mergeCall, async () => {
    await api(late, "/api/connections/" + connection.id, { method: "PATCH", body: { token: "pulls-replacement-token" } })
    await checkMergeAdmission(2)
  })
  assert.equal(requests.filter(([method]) => method === "PUT").length, 2)
  assert.equal((await audit("github.merge")).length, 2)
  assert.equal((await job()).pr_unlinked, true)

  const [{ data: projectData }] = await sql("SELECT data FROM core_projects WHERE id='default'")
  const beforeProjectChange = requests.length
  await whileProviderWaits(() => api(database, `${pulls}?repo=${repo}`, undefined, 400), ["GET", path],
    () => sql("UPDATE core_projects SET data=?,revision=revision+1 WHERE id='default'",
      [JSON.stringify({ ...JSON.parse(projectData), repos: ["octo/other"] })]))
  assert.equal(requests.length, beforeProjectChange + 1)
  await sql("UPDATE core_projects SET data=?,revision=revision+1 WHERE id='default'", [projectData])

  const openPull = () => api(database, `/api/vcs/prs?repo=${repo}`, post({ title: "VCS pull", head: "change", base: "main" }))
  assert.deepEqual(await whileProviderWaits(openPull, ["POST", path], async () => {
    assert.equal((await audit("vcs.review")).length, 1)
  }), { number: 43 })
  assert.equal((await audit("vcs.review")).length, 1)
})

for (const [backend, skip] of backends) test("Core update commits its deployment record before dispatch on " + backend, { skip }, async t => {
  let query, launches = 0
  const outbound = async request => {
    if (request.url.endsWith("/releases/latest")) return Response.json({ tag_name: "v999.0.0" })
    if (request.url !== "https://deploy.test/fixture") return
    launches++
    const [row] = await query("SELECT data FROM core_components WHERE id='update'")
    assert.equal(JSON.parse(row.data).state, "running")
    assert.equal(request.method, "POST")
    return Response.json({ ok: true })
  }
  const { database, run, sql } = await pair(t, backend, { outbound,
    extraBindings: { CORE_RELEASES_TOKEN: "fixture-releases-token", CORE_DEPLOY_HOOK_URL: "https://deploy.test/fixture" } })
  query = sql
  for (const table of TABLES) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const start = () => database("/api/update", { method: "POST", body: {} })
  const responses = await Promise.all([start(), start()])
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 409])
  assert.equal(launches, 1)
  assert.equal((await database("/api/update/status")).body.state, "running")
})

for (const [backend, skip] of backends) test("component updates commit their lease before contacting the adapter on " + backend, { skip }, async t => {
  let query, reached, release
  const started = new Promise(resolve => { reached = resolve })
  const continueSnapshot = new Promise(resolve => { release = resolve })
  const calls = []
  const outbound = async request => {
    if (new URL(request.url).hostname !== "component.test") return
    const action = new URL(request.url).pathname.split("/").at(-1)
    const [row] = await query("SELECT expires_at,data FROM core_components WHERE id='component-updates'")
    assert.ok(Number(row.expires_at) > Date.now())
    const stored = JSON.parse(row.data)
    assert.equal(stored.active.component, "core")
    assert.equal((await request.json()).lease, stored.active.id)
    calls.push(action)
    reached()
    await continueSnapshot
    return Response.json({ ok: true, snapshot_id: "fixture-backup", version: "1.0.0", schema_version: 0 })
  }
  const { database, run, sql, tick } = await pair(t, backend, { outbound,
    extraBindings: { BLASTO_UPDATE_ADAPTERS: JSON.stringify({ core: { url: "https://component.test", current_version: "1.0.0" } }) } })
  query = sql
  for (const table of TABLES) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const endpoint = "/api/recovery/snapshots", settings = { method: "POST", body: { component: "core" } }
  assert.equal((await database(endpoint, { ...settings, token: "invalid" })).status, 401)
  const snapshot = database(endpoint, settings)
  try {
    assert.equal(await Promise.race([started.then(() => "adapter"), snapshot.then(result => result.status)]), "adapter")
    assert.equal((await database(endpoint, settings)).status, 409)
  } finally { release() }
  const result = await snapshot
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.ok, true)
  assert.deepEqual(calls, ["snapshot"])

  const [row] = await sql("SELECT expires_at,data FROM core_components WHERE id='component-updates'")
  assert.equal(row.expires_at, null)
  const saved = JSON.parse(row.data)
  assert.equal(saved.active, null)
  const old = Date.now() - 10_000
  saved.active = { id: "abandoned-update", component: null, touched: [], expires: old / 1000 }
  await sql("UPDATE core_components SET expires_at=?,data=?,revision=revision+1 WHERE id='component-updates'", [old, JSON.stringify(saved)])
  await tick()
  const status = await database("/api/recovery/status")
  assert.equal(status.body.active, null)
  assert.equal(status.body.incidents.at(-1).rollout_id, "abandoned-update")
})

for (const [backend, skip] of backends) test("trust stops scope commands and updates read selected rows on " + backend, { skip }, async t => {
  let requested = 0
  const { database, late, run, sql } = await pair(t, backend, { ttl: "120", extraBindings: { CORE_RELEASES_TOKEN: "fixture-read-token" },
    outbound: async request => {
      if (request.url !== "https://api.github.com/repos/blastoinc/core/releases/latest") return
      requested++
      return Response.json({ tag_name: "v9.0.0" })
    } })
  for (const table of [...TABLES, "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const now = new Date().toISOString(), own = "trust-fixture/own", peer = "user_sync:member/trust-fixture/peer"
  for (const [worker, user] of [[own, "owner"], [peer, "member"]]) {
    await sql("INSERT INTO core_sync_workers (id,seen,data) VALUES (?,?,'{}')", [worker, now])
    await sql("INSERT INTO core_sync_jobs (id,project_id,worker_id,owner_user_id,data) VALUES (?,?,?,?,?)",
      [worker + "/fixture", "default", worker, user, JSON.stringify({ task_id: user + "-fixture", status: "running" })])
    await sql("INSERT INTO core_worker_commands (id,worker_id,kind,data) VALUES (?,?,?,?)",
      [worker + "-resume", worker, "control", JSON.stringify({ action: "resume" })])
  }
  const kill = "/api/trust/kill-switch", body = { scope: "user", reason: "Synthetic stop fixture" }
  const stopped = await database(kill + "/pause", { method: "POST", body })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal((await late(kill)).body.paused, true)
  const commands = await sql("SELECT worker_id,kind,data FROM core_worker_commands ORDER BY seq")
  assert.deepEqual(commands.map(row => [row.worker_id, row.kind, JSON.parse(row.data).action]),
    [[peer, "control", "resume"], [own, "control", "pause"], [own, "task", "stop"]])
  assert.equal((await database(kill + "/resume", { method: "POST", body })).status, 200)
  assert.equal((await late(kill)).body.paused, false)
  assert.equal((await late("/api/updates/components")).status, 200)
  assert.equal((await late("/api/update/stack")).body.known, false)
  assert.equal((await late("/api/update/status")).body.state, "idle")
  const release = await late("/api/update/check")
  assert.deepEqual([release.status, release.body.latest_version, release.body.update_available], [200, "9.0.0", true])
  assert.equal(requested, 1)
  assert.deepEqual(await late("/api/update/check"), release)
  assert.equal((await late("/api/update/check", { token: "wrong" })).status, 401)
  assert.equal(requested, 1)
  assert.deepEqual(await late("/api/update/check?refresh=1"), release)
  assert.equal(requested, 2)
  assert.deepEqual(await late("/api/update/check"), release)
  assert.equal(requested, 2)
})

for (const [backend, skip] of backends) test("browser sessions and viewers reload saved changes on " + backend, { skip }, async t => {
  const { object, database, late, run, sql, raw } = await pair(t, backend, { ttl: "120" })
  for (const table of [...TABLES, "core_node_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (send, path, body, token) => send(path, { method: "POST", body, token })
  const minted = await post(object, "/api/nodes/tokens", {})
  const node = { node_id: "browser-fixture", providers: ["codex"], capabilities: { os: "linux", arch: "x86_64", features: ["browser"] } }
  assert.equal((await post(object, "/api/nodes/register", node, minted.body.token)).status, 200)
  const created = await post(object, "/api/browser/sessions", { initial_url: "https://example.test/start" })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const path = "/api/browser/sessions/" + created.body.id
  assert.equal((await run("--skip-backup")).code, 0)
  const moved = await post(database, path + "/action", { action: "navigate", url: "https://example.test/moved" })
  assert.equal(moved.status, 200, JSON.stringify(moved.body))
  assert.equal((await late(path)).body.url, "https://example.test/moved")
  assert.equal((await late(path, { headers: { "X-Blasto-User-Id": "browser-peer" } })).status, 404)
  const view = await database(path + "/stream")
  assert.equal(view.status, 200, JSON.stringify(view.body))
  const response = await raw("late", path + "/stream?format=sse&view_token=" + encodeURIComponent(view.body.view_token))
  assert.equal(response.headers.get("Content-Type"), "text/event-stream")
  const reader = response.body.getReader(), decoder = new TextDecoder()
  try {
    assert.match(decoder.decode((await reader.read()).value), /example.test\/moved/)
    assert.equal((await database(path, { method: "DELETE", body: {} })).status, 200)
    assert.match(decoder.decode((await reader.read()).value), /"status":"closed"/)
    assert.equal((await reader.read()).done, true)
  } finally {
    await reader.cancel()
  }
})

for (const [backend, skip] of backends) test("remote session frames survive across Workers without R2 on " + backend, { skip }, async t => {
  const { object, database, late, run, sql, tick } = await pair(t, backend, { r2: false })
  for (const table of [...TABLES, "core_remote_frames", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const create = await object("/api/remote-sessions", { method: "POST", body: { workspace: "desktop-a", worker: "desktop-agent" } })
  assert.equal(create.status, 200, JSON.stringify(create.body))
  const { id } = create.body.session, path = "/api/remote-sessions/" + id
  assert.equal((await run("--skip-backup")).code, 0)
  assert.equal((await database(path + "?workspace=desktop-a")).body.session.worker, "desktop-agent")
  assert.equal((await database(path + "/frame?workspace=desktop-b")).status, 404)
  const frame = path + "/frame?workspace=desktop-a"
  const put = (send, data) => send(frame, { method: "POST", body: { frame_data_url: "data:image/png;base64," + data } })
  assert.equal((await put(database, "AA==")).body.seq, 1)
  const frameData = "A".repeat(520_000)
  const [one, two] = await Promise.all([put(database, frameData), put(late, frameData)])
  assert.deepEqual([one.body.seq, two.body.seq].sort(), [2, 3])
  assert.equal((await late(frame + "&compact=1")).body.frame.frame_data_url.length, frameData.length + 22)
  const hash = createHash("sha256").update("remote-frame:" + id).digest("hex")
  assert.equal((await sql("SELECT part FROM core_object_chunks WHERE object_hash=?", [hash])).length, 2)
  await sql("UPDATE core_remote_frames SET updated_at=? WHERE session_id=?", [Date.now() - 65_000, id])
  assert.equal((await late(frame)).body.frame.frame_data_url, undefined)
  await tick()
  assert.equal((await sql("SELECT part FROM core_object_chunks WHERE object_hash=?", [hash])).length, 0)
  assert.equal((await put(database, "AAAA")).body.seq, 4)
  assert.equal((await database(path + "?workspace=desktop-a", { method: "DELETE", body: {} })).status, 200)
  assert.equal((await late(frame)).status, 404)
  assert.equal((await sql("SELECT session_id FROM core_remote_frames WHERE session_id=?", [id])).length, 0)
})

for (const [backend, skip] of backends) test("large remote frames publish immutable R2 keys on " + backend, { skip }, async t => {
  const { object, database, late, run, sql, tick, bucket } = await pair(t, backend)
  for (const table of [...TABLES, "core_remote_frames", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const create = await object("/api/remote-sessions", { method: "POST", body: { workspace: "r2-frame-a" } })
  assert.equal(create.status, 200, JSON.stringify(create.body))
  assert.equal((await run("--skip-backup")).code, 0)
  const id = create.body.session.id, path = "/api/remote-sessions/" + id
  const frame = path + "/frame?workspace=r2-frame-a", store = await bucket()
  const prefix = "@core/remote-frames/v1/"
  const put = (send, value) => send(frame, { method: "POST", body: { frame_data_url: value } })
  assert.equal((await put(database, "small")).body.seq, 1)
  const values = ["A".repeat(510_000), "B".repeat(510_000)]
  const [first, second] = await Promise.all([put(database, values[0]), put(late, values[1])])
  assert.deepEqual([first.status, second.status], [200, 200])
  assert.deepEqual([first.body.seq, second.body.seq].sort(), [2, 3])
  const saved = (await sql("SELECT seq,data FROM core_remote_frames WHERE session_id=?", [id]))[0]
  assert.equal(saved.data.startsWith("r2:"), true)
  const key = JSON.parse(saved.data.slice("r2:".length)).key
  const newest = values[first.body.seq === 3 ? 0 : 1]
  assert.equal((await late(frame)).body.frame_data_url === newest, true)
  assert.equal((await database(path + "/frame?workspace=r2-frame-b")).status, 404)
  const objects = (await store.list({ prefix })).objects.map(row => row.key)
  assert.equal(objects.length, 2)
  assert.ok(objects.includes(key))
  assert.equal((await sql("SELECT object_hash FROM core_object_chunks WHERE object_hash=?",
    [createHash("sha256").update("remote-frame:" + id).digest("hex")])).length, 0)

  // A put may have finished without publishing its SQL head. The clock can collect it later.
  const orphan = prefix + String(Date.now() - 180_000).padStart(16, "0") + "/" + crypto.randomUUID()
  await store.put(orphan, "abandoned")
  await tick()
  assert.equal(await store.head(orphan), null)
  assert.ok(await store.head(key))
  assert.equal((await database(path + "?workspace=r2-frame-a", { method: "DELETE" })).status, 200)
  assert.equal((await late(frame)).status, 404)
  assert.equal((await sql("SELECT seq FROM core_remote_frames WHERE session_id=?", [id])).length, 0)
  assert.ok(await store.head(key))
})

for (const [backend, skip] of backends) test("database 1Password writes and fills use reauthorized provider effects on " + backend, { skip }, async t => {
  const connector = "/api/connectors/1password", workspace = "password-a", worker = "desktop-agent"
  const connect = "https://connect.fixture.test", adapter = "https://adapter.fixture.test"
  const connectToken = "fixture-connect-token", serviceToken = "fixture-service-token", password = "fixture-password"
  let vaultChecks = 0, resolves = 0, change, redirect = false, redirected = 0
  const outbound = async request => {
    const url = new URL(request.url)
    if (url.origin === "https://redirect.fixture.test") {
      redirected++
      return Response.json([])
    }
    if (![connect, adapter].includes(url.origin)) return
    assert.equal(request.headers.get("Authorization"), "Bearer " + (url.origin === connect ? connectToken : serviceToken))
    if (url.pathname === "/v1/vaults") {
      vaultChecks++
      if (redirect) return new Response(null, { status: 302, headers: { Location: "https://redirect.fixture.test/" } })
      return Response.json([{ id: "v", name: "Fixture" }])
    }
    assert.equal(url.pathname, "/v1/vaults/v/items/i")
    resolves++
    if (change) {
      const apply = change
      change = undefined
      await apply()
    }
    return Response.json({ id: "i", title: "Fixture", urls: ["https://app.fixture.test"], username: "fixture", password })
  }
  const { object, database, late, run, sql } = await pair(t, backend, {
    ttl: "120", outbound, extraBindings: { ONEPASSWORD_ADAPTER_URL: adapter,
      BLASTO_MASTER_KEY: "local-remote-state-key", BLASTO_WORKER_KEY: "local-remote-worker-key" },
  })
  for (const table of [...TABLES, "core_remote_frames", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const create = await object("/api/remote-sessions", { method: "POST",
    body: { workspace, worker, url: "https://app.fixture.test" } })
  assert.equal(create.status, 200, JSON.stringify(create.body))
  assert.equal((await run("--skip-backup")).code, 0)
  const session = "/api/remote-sessions/" + create.body.session.id
  const path = (base, name = workspace) => base + "?workspace=" + name
  const configure = (body, token) => database(path(connector + "/configure"), { method: "POST", body, token })
  const control = body => late(path(session), { method: "PATCH", body })
  const remove = () => late(path(connector), { method: "DELETE" })
  const fill = (name = workspace) => database(path(session + "/fill-credential", name), { method: "POST",
    body: { provider: "1password", vault_id: "v", item_id: "i", fields: ["password"] } })
  const pending = () => database(path(session + "/pending"), { method: "POST", body: { worker } })
  const connectConfig = { mode: "connect", connect_url: connect, connect_token: connectToken }

  const denied = await configure(connectConfig, "no-owner-bearer")
  assert.equal(denied.status, 401, JSON.stringify(denied.body))
  assert.equal(vaultChecks, 0)
  const confirmed = await configure(connectConfig)
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal(confirmed.body.configured, true)
  assert.equal(confirmed.body.vault_count, 1)
  assert.equal(vaultChecks, 1)
  assert.equal((await fill("password-b")).status, 404)
  assert.equal(resolves, 0)

  const fetched = await fill()
  assert.equal(fetched.status, 200, JSON.stringify(fetched.body))
  assert.deepEqual(fetched.body, { ok: true, masked: true })
  const sealedWorkspace = await sql("SELECT value FROM core_secrets WHERE kind='remote'")
  assert.equal(sealedWorkspace.length, 1)
  assert.equal(JSON.stringify(sealedWorkspace).includes(connectToken), false)
  assert.equal(JSON.stringify(sealedWorkspace).includes(password), false)
  const [command] = (await pending()).body.commands
  assert.equal(command.masked, true)
  assert.ok(command.sealed)
  assert.equal(resolves, 1)
  assert.equal("values" in command, false)

  change = async () => {
    assert.equal((await control({ url: "https://other.fixture.test" })).status, 200)
  }
  assert.equal((await fill()).status, 409)
  assert.deepEqual((await pending()).body.commands, [])
  assert.equal((await control({ url: "https://app.fixture.test" })).status, 200)

  const service = await configure({ mode: "service_account", service_account_token: serviceToken })
  assert.equal(service.status, 200, JSON.stringify(service.body))
  assert.equal(vaultChecks, 2)
  change = async () => assert.equal((await remove()).status, 200)
  assert.equal((await fill()).status, 409)
  assert.deepEqual((await pending()).body.commands, [])
  assert.equal(resolves, 3)
  assert.equal((await fill()).status, 400)
  assert.equal(resolves, 3)
  redirect = true
  assert.equal((await configure(connectConfig)).status, 400)
  assert.equal(vaultChecks, 3)
  assert.equal(redirected, 0)
  const secrets = await sql("SELECT value FROM core_secrets WHERE kind='remote'")
  const exposed = JSON.stringify([confirmed.body, fetched.body, service.body, command, secrets])
  for (const secret of [connectToken, serviceToken, password]) assert.equal(exposed.includes(secret), false)
})

for (const [backend, skip] of backends) test("workspace execution commits before dispatch on " + backend, { skip }, async t => {
  let query, calls = 0
  const workspaceExecutor = async request => {
    const record = await request.json()
    const [row] = await query("SELECT data FROM core_workspaces WHERE id=?", [record.workspace_id])
    const command = JSON.parse(row.data).commands.find(command => command.id === record.id)
    assert.equal(command.status, "running")
    assert.equal("env" in command, false)
    assert.deepEqual(record.env, { LANG: "C" })
    calls++
    return calls === 1 ? Response.json({ exit_code: 0, stdout: "fixture", stderr: "" }) : new Response(null, { status: 502 })
  }
  const { database, run, sql } = await pair(t, backend, { workspaceExecutor })
  query = sql
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const created = await database("/api/workspaces", { method: "POST", body: { backend: "container", workspace_id: "fixture" } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const path = "/api/workspaces/" + created.body.workspace_id
  const request = { method: "POST", body: { command: ["echo", "fixture"], env: { LANG: "C", AWS_KEY: "fixture-secret" } } }
  for (const status of ["completed", "failed"]) {
    const execution = await database(path + "/exec", request)
    assert.equal(execution.body.status, status)
    assert.equal("env" in execution.body, false)
  }
  assert.deepEqual((await database(path)).body.commands.map(command => command.status), ["completed", "failed"])
  assert.equal(calls, 2)
})

for (const [backend, skip] of backends) test("only one database Worker redeems the first-owner invite, on " + backend, { skip, timeout: 120_000 }, async t => {
  let redemptions = 0
  const bindings = { ...licenseEnv, CORE_API_TOKEN: "admin-token", BLASTO_SERVE_FROM: "database",
    BLASTO_DATABASE: backend === "mysql" ? "hyperdrive_mysql" : "d1",
    ADMIN_API_URL: "https://invites.test", BLASTO_INVITE_SERVICE_SECRET: "local-invite-fixture" }
  const mf = new Miniflare({ workers: ["first", "second"].map(name => ({
    ...directWorker(name, backend), bindings, routes: [name + ".core.test/*"],
    async outboundService(call) {
      if (call.url === "https://invites.test/api/v1/invites/redeem") {
        redemptions++
        return Response.json({ ok: true, data: { redeemed: true } })
      }
      return checkin(call) ?? Response.error()
    },
  })) })
  t.after(() => mf.dispose())
  const sql = await fixtureSql(t, backend, mf, "first")
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  // This fixture starts with the same verified mark as a checked move and serves without a legacy binding.
  await sql("INSERT INTO core_meta (k,v) VALUES ('moved',?)", [JSON.stringify({ state: "verified" })])
  const sender = name => {
    const from = "https://" + name + ".core.test"
    return authRequests((path, init) => mf.dispatchFetch(from + path, init), from)
  }
  const first = sender("first"), second = sender("second")
  const setup = (send, username, ip) => send("/auth/setup", { method: "POST", signal: AbortSignal.timeout(30_000),
    headers: { "CF-Connecting-IP": ip }, body: {
      username, password: randomUUID(), invite_code: "FIRST", setup_token: "admin-token",
    } })

  // Exercise an admitted setup before its owner exists, independently of mock HTTP delivery order.
  await t.test("a held claim blocks a second redemption before an owner exists", async () => {
    const admitted = JSON.stringify("fixture-owner-attempt")
    await sql("INSERT INTO core_auth_flows (kind,id,expires_at,data) VALUES ('owner-setup','owner',?,?)",
      [Date.now() + 120_000, admitted])
    try {
      const held = await setup(second, "held-owner", "192.0.2.1")
      assert.equal(held.response.status, 409, JSON.stringify(held.data))
      assert.equal(redemptions, 0)
      assert.deepEqual(await sql("SELECT id FROM core_owner"), [])
    } finally {
      await sql("DELETE FROM core_auth_flows WHERE kind='owner-setup' AND id='owner' AND data=?", [admitted])
    }
  })

  await t.test("two Workers install one owner and spend one invite", async () => {
    const contenders = [[first, "first-owner", "192.0.2.2"], [second, "second-owner", "192.0.2.3"]]
    const results = await Promise.all(contenders.map(async ([send, username, ip]) => ({ username, ...await setup(send, username, ip) })))
    assert.deepEqual(results.map(({ response }) => response.status).sort(), [200, 409],
      JSON.stringify(results.map(({ data }) => data)))
    const winner = results.find(({ response }) => response.status === 200)
    assert.ok(coreCookie(winner.response))
    assert.equal(redemptions, 1)
    const [owner] = await sql("SELECT data FROM core_owner WHERE id=1")
    assert.equal(JSON.parse(owner.data).username, winner.username)
    assert.deepEqual(await sql("SELECT id FROM core_auth_flows WHERE kind='owner-setup'"), [])
  })
})

for (const [backend, skip] of backends) test("the Worker answers from the database once the move is checked, on " + backend, { skip }, async t => {
  const { object, database, unknown, late, stale, call, run, sql, tick, mark, request } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)

  // Before the move the Durable Object holds everything: a task, and a worker that took another one and went quiet.
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-1", prompt: "Moved with the rest" } })).status, 200)
  assert.equal((await object("/api/tasks/submit", { method: "POST", body: { id: "d-run", prompt: "Taken before the move" } })).status, 200)
  const made = await object("/api/nodes/tokens", { method: "POST", body: {} })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  const old = made.body.token
  assert.equal((await object("/api/nodes/register", { method: "POST", token: old, body: { node_id: "d-old", providers: ["codex"] } })).status, 200)
  let taken, waiting, leaseEnds
  const copyAll = async () => {
    for (let from = 0; ;) {
      const result = await call("POST", "copy", { from })
      assert.equal(result.status, 200, "copy at " + from + " returned " + JSON.stringify(result.body))
      const { next, total, done } = result.body
      assert.ok(Number.isSafeInteger(total) && Number.isSafeInteger(next) && next >= from && next <= total)
      assert.equal(done, next === total)
      if (done) return total
      assert.ok(next > from, "copy cursor did not advance")
      from = next
    }
  }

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
    await copyAll()
    assert.deepEqual(await mark(), [])
    assert.deepEqual(await database("/api/jobs/d-1"), { status: 503, retry: "5", body: unavailable })
  })

  await t.test("a check that finds a difference does not mark it", async () => {
    await sql("UPDATE core_jobs SET status='tampered' WHERE task_id=?", [waiting])
    assert.equal((await run("--verify")).code, 1)
    assert.deepEqual(await mark(), [])
    // Nor does a check that starts in the middle, after the copy has repaired the row.
    const total = await copyAll()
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

  await t.test("the event stream reports changes committed to its project", async () => {
    const send = await request("database")
    assert.equal((await send("/api/events", { headers: { Authorization: "Bearer wrong" } })).status, 401)
    const response = await send("/api/events", { headers: { Authorization: "Bearer admin-token" } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("Content-Type"), "text/event-stream")
    const reader = response.body.getReader(), decoder = new TextDecoder()
    try {
      assert.equal(decoder.decode((await reader.read()).value), "data: connected\n\n")
      const saved = await database("/api/tasks/submit", { method: "POST", body: { id: "event-job", prompt: "A committed update" } })
      assert.equal(saved.status, 200)
      assert.equal(decoder.decode((await reader.read()).value), "data: update\n\n")
    } finally {
      await reader.cancel()
    }
  })

  await t.test("job waits keep the public revision and return a change from another request", async () => {
    const before = await database("/api/jobs/d-2?wait=5")
    assert.equal(before.status, 200)
    assert.match(before.body.revision, /^[a-f0-9]{20}$/)
    const waiting = database("/api/jobs/d-2?wait=5&after=" + before.body.revision)
    await sleep(200)
    const [row] = await sql("SELECT data FROM core_jobs WHERE project_id='default' AND task_id='d-2'")
    await sql("UPDATE core_jobs SET data=?, revision=revision+1 WHERE project_id='default' AND task_id='d-2'",
      [JSON.stringify({ ...JSON.parse(row.data), title: "Updated while waiting" })])
    const updated = await waiting
    assert.equal(updated.body.title, "Updated while waiting")
    assert.notEqual(updated.body.revision, before.body.revision)
  })

  await t.test("the dashboard pages projects and workers and reads synced jobs and events", async () => {
    const send = await request("database"), headers = { Authorization: "Bearer admin-token" }
    const sync = (jobs, events = [], ack = []) => database("/api/sync/heartbeat", { method: "POST", body: {
      project: "demo-sync", worker: "sync-1", heartbeat: new Date().toISOString(),
      state: { version: "0.2.2", max_jobs: 2, paused: false, jobs, providers: {} }, events, ack,
    } })
    const job = { task_id: "synced-1", prompt: "A synced job", status: "running" }
    assert.equal((await sync([job], [{ task_id: job.task_id, text: "started" }])).status, 200)
    const project = "?project=demo-sync"
    const now = Date.now(), unrelated = "project-list-scope-fixture"
    await sql("INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,data) " +
      "VALUES ('default',?,'owner','owner','waiting',?,?,'unreadable job')", [unrelated, now, now])
    try {
      const projects = await database("/api/projects" + project)
      assert.equal(projects.status, 200, JSON.stringify(projects.body))
      assert.equal(projects.body.active_project, "demo-sync")
      assert.ok(projects.body.projects.some(item => item.id === "demo-sync"))
    } finally {
      await sql("DELETE FROM core_jobs WHERE project_id='default' AND task_id=?", [unrelated])
    }
    const state = await database("/api/state" + project)
    assert.equal(state.status, 200, JSON.stringify(state.body))
    assert.deepEqual(state.body.jobs.map(job => job.task_id), ["synced-1"])
    assert.equal(state.body.counts.running, 1)
    const detail = await database("/api/jobs/synced-1" + project)
    assert.deepEqual(detail.body.events, [{ task_id: job.task_id, text: "started" }])
    assert.equal((await database("/api/jobs/synced-1")).status, 404)
    const other = { headers: { "X-Blasto-User-Id": "other-user" } }
    assert.equal((await database("/api/jobs/synced-1" + project, other)).status, 404)
    assert.deepEqual((await database("/api/state" + project, other)).body.jobs, [])
    const workers = await database("/api/workers")
    assert.ok(workers.body.workers.some(worker => worker.node_id === "d-new"))
    assert.ok(workers.body.workers.some(worker => worker.worker_id === "demo-sync/sync-1"))
    const expires = Date.now() + 60_000, reservation = { worker: "d-new", server: "d-old", started: Date.now() / 1000, expires: expires / 1000 }
    await sql("INSERT INTO core_reservations (id,server_id,worker_id,expires_at,data) VALUES (?,?,?,?,?)",
      ["dashboard-reservation", reservation.server, reservation.worker, expires, JSON.stringify(reservation)])
    const syncOnly = await database("/api/workers?limit=1&cursor=1%3A")
    assert.equal(syncOnly.status, 200, JSON.stringify(syncOnly.body))
    assert.deepEqual(syncOnly.body.workers.map(worker => worker.worker_id), ["demo-sync/sync-1"])
    assert.equal((await database("/api/workers?limit=1&cursor=2%3A")).status, 400)
    await sql("DELETE FROM core_reservations WHERE id=?", ["dashboard-reservation"])
    for (const [path, key, id] of [["/api/state", "jobs", "task_id"], ["/api/workers", "workers", "worker_id"]]) {
      const found = [], complete = (await database(path)).body[key].map(row => row[id])
      let page = path + "?limit=1"
      while (page) {
        const response = await send(page, { headers })
        assert.equal(response.status, 200)
        const rows = (await response.json())[key]
        assert.equal(rows.length, 1)
        found.push(rows[0][id])
        assert.ok(found.length <= complete.length)
        page = response.headers.get("Link")?.match(/^<([^>]+)>/)?.[1]
      }
      assert.deepEqual(found, complete)
      assert.equal((await database(path + "?limit=101")).status, 400)
    }
    await sql("INSERT INTO core_worker_commands (id, worker_id, kind, data) VALUES (?,?,?,?)",
      ["sync-pause", "demo-sync/sync-1", "control", JSON.stringify({ action: "pause" })])
    const pending = await sync([job])
    assert.deepEqual(pending.body.commands, [{ id: "sync-pause", action: "pause" }])
    const removed = await sync([], [], ["sync-pause"])
    assert.deepEqual(removed.body.commands, [])
    const deleted = await database("/api/jobs/synced-1" + project)
    assert.deepEqual([deleted.status, deleted.body.status, deleted.body.previous_status], [200, "deleted", "running"])
  })

  await t.test("a route that has not moved is refused and changes nothing", async () => {
    const before = await sql("SELECT task_id, status, revision FROM core_jobs ORDER BY task_id")
    for (const [path, request] of [["/api/projects", { method: "POST", body: {} }],
      ["/api/nodes/container", { method: "POST", body: {} }], ["/api/nodes/d-new/revoke", { method: "POST", body: {} }], ["/api/control", { method: "POST", body: { action: "pause" } }],
      ["/api/jobs/d-1", { method: "DELETE" }]])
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

for (const [backend, skip] of backends) test("VCS dispatches authorized provider operations once on " + backend, { skip }, async t => {
  const upstream = []
  let duringProvider, failureStatus, redirected = false
  const { object, database, late, run, sql } = await pair(t, backend, {
    extraBindings: { BLASTO_CONNECTOR_KEY: "vcs-fixture-key" },
    outbound: async request => {
      const url = new URL(request.url)
      if (url.hostname === "redirect.test") redirected = true
      if (!["api.github.com", "api.bitbucket.org"].includes(url.hostname)) return
      upstream.push([request.method, url.pathname])
      const change = duringProvider
      duringProvider = undefined
      if (change) await change()
      if (failureStatus === 302) return Response.redirect("https://redirect.test/unexpected", 302)
      if (failureStatus) return Response.json({ error: "provider detail" }, { status: failureStatus })
      if (url.hostname === "api.bitbucket.org") return Response.json({ status: "started" })
      if (request.method === "GET") return Response.json([{ number: 71, title: "Saved pull request" }])
      return Response.json({ number: 72, title: (await request.json()).title, echo: request.headers.get("Authorization") })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = body => ({ method: "POST", body })
  async function check(send, path, input, status = 200) {
    const answer = await send(path, input)
    assert.equal(answer.status, status, path)
    return answer.body
  }
  const repo = "octo/source", project = "vcs-project"
  await check(object, "/api/projects", post({ id: project, name: "Source control", repos: [repo] }))
  const saved = await check(object, "/api/connections", post({ provider: "github", token: "vcs-github-test-value", projects: [project] }))
  await check(object, "/api/connections", post({ provider: "bitbucket", token: "vcs-bitbucket-test-value", projects: [project] }))
  await check(object, "/api/vcs/bindings", post({ project, product: "vibe", repo }))
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))

  const pulls = `/api/vcs/prs?project=${project}&product=vibe`
  assert.deepEqual(await check(database, `/api/vcs/bindings?project=${project}`), { vibe: { provider: "github", repo } })
  assert.deepEqual(await check(database, pulls), [{ number: 71, title: "Saved pull request" }])
  assert.deepEqual(upstream.splice(0), [["GET", "/repos/octo/source/pulls"]])

  const proposal = { title: "Add a test", head: "change", base: "main" }
  const created = await check(database, pulls, post(proposal))
  assert.deepEqual([created.number, created.title], [72, proposal.title])
  assert.doesNotMatch(JSON.stringify(created), /vcs-github-test-value/)
  assert.deepEqual(upstream.splice(0), [["POST", "/repos/octo/source/pulls"]])
  await check(database, pulls + "&repo=octo/forbidden", post(proposal), 400)
  await check(database, pulls, { ...post(proposal), token: "wrong-token" }, 401)
  await check(database, pulls + "&repo=octo/source", { ...post(proposal), headers: { "X-Blasto-User-Id": "other-vcs-user" } }, 403)
  await check(database, pulls, post({ title: "Missing branches" }), 400)
  assert.deepEqual(upstream, [])

  // The selected account changes between dispatch and the replay of provider outcome.
  duringProvider = () => check(late, "/api/connections/" + saved.id, { method: "PATCH", body: { token: "vcs-replacement-key" } })
  await check(database, pulls, post(proposal), 409)
  assert.deepEqual(upstream.splice(0), [["POST", "/repos/octo/source/pulls"]])

  failureStatus = 503
  const failed = await check(database, pulls, post(proposal), 400)
  assert.doesNotMatch(JSON.stringify(failed), /provider detail/)
  assert.deepEqual(upstream.splice(0), [["POST", "/repos/octo/source/pulls"]])
  failureStatus = 302
  await check(database, pulls, undefined, 400)
  assert.equal(redirected, false)
  assert.deepEqual(upstream.splice(0), [["GET", "/repos/octo/source/pulls"]])
  failureStatus = undefined

  const pipeline = "/api/vcs/actions/%7Brun%7D/steps/%7Bstep%7D/trigger"
  assert.deepEqual(await check(database, pipeline, post({ project, repo, provider: "bitbucket" })), { status: "started" })
  assert.deepEqual(upstream, [["POST", "/2.0/repositories/octo/source/pipelines/%7Brun%7D/steps/%7Bstep%7D/start"]])
})

for (const [backend, skip] of backends) test("connector settings use the selected database on " + backend, { skip, timeout: 120_000 }, async t => {
  const upstream = [], github = { access_token: "github-settings-token", refresh_token: "github-settings-refresh", expires_in: 30 }
  const { object, database, late, run, sql } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: "settings-fixture-key", BLASTO_OAUTH_GITHUB_CLIENT_ID: "settings-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "github-settings-secret" },
    outbound: async request => {
      if (request.url.startsWith("https://license.test/")) return
      upstream.push(request.url)
      return request.url === "https://github.com/login/oauth/access_token" ? Response.json(github) : Response.error()
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  async function ok(send, path, request, status = 200) {
    const answer = await send(path, request)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  const writes = (method, body = {}, headers) => ({ method, body, headers })
  const bob = { "X-Blasto-User-Id": "settings-bob" }
  const openai = "openai-settings-1234"
  await ok(object, "/api/users", writes("POST", { id: "settings-bob", username: "settings-bob" }))
  const { token: bobToken } = await ok(object, "/api/users/settings-bob/token", writes("POST"))
  const saved = await ok(object, "/api/connections", writes("POST", { provider: "openai", token: openai }))
  const oauth = "/api/connectors/oauth/github/"
  const { state } = await ok(object, oauth + "start", writes("POST", { account_label: "Repository account" }))
  const { account } = await ok(object, oauth + "callback", writes("POST", { state, code: "settings-code" }))
  assert.equal(upstream.length, 1)
  const providers = await ok(object, "/api/connectors/providers")
  const catalog = await ok(object, "/api/connections/catalog")
  const emptyCustom = await ok(object, "/api/connectors/custom")
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))
  upstream.length = 0

  await t.test("catalogs, saved accounts and GitHub metadata preserve their shapes and user scope", async () => {
    assert.deepEqual(await ok(database, "/api/connectors/providers"), providers)
    assert.deepEqual(await ok(database, "/api/connections/providers"), providers)
    assert.deepEqual(await ok(database, "/api/connections/catalog"), catalog)
    assert.deepEqual(await ok(database, "/api/github/app"), { client_id: "settings-client" })
    const status = await ok(database, "/api/github/status?account_id=" + account.id)
    assert.deepEqual([status.connected, status.login, status.auth_mode, status.token_masked], [true, "Repository account", "oauth", "****"])
    await ok(late, "/api/github/status?account_id=" + account.id, { headers: bob }, 403)
    const connections = await ok(late, "/api/connections")
    assert.deepEqual(connections.connections.map(entry => entry.id).sort(), [account.id, saved.id].sort())
    assert.deepEqual(await ok(late, "/api/connections", { headers: bob }), { connections: [] })
    assert.equal((await ok(late, "/api/connections/context")).connections[0].id, saved.id)
    assert.doesNotMatch(JSON.stringify(connections), /openai-settings|github-settings-/)
    await ok(late, "/api/connections/" + saved.id, writes("PATCH", { account_label: "Other user's account" }, bob), 404)
    await ok(database, "/api/connections", { token: "wrong" }, 401)
  })

  await t.test("local credential edits are isolated and visible from another Worker", async () => {
    const [patched, other] = await Promise.all([
      ok(database, "/api/connections/" + saved.id, writes("PATCH", { account_label: "Private" })),
      ok(late, "/api/connections", writes("POST", { provider: "openai", token: "secondary-settings-4567" }, bob)),
    ])
    assert.equal(patched.account_label, "Private")
    assert.deepEqual((await ok(database, "/api/connections", { headers: bob })).connections.map(entry => entry.id), [other.id])
    assert.equal((await ok(late, "/api/connections")).connections.find(entry => entry.id === saved.id).account_label, "Private")

    const { connector } = await ok(database, "/api/connectors/custom", writes("POST", {
      type: "rest", url: "https://connector.test", auth_mode: "bearer", token: "custom-settings-token", account_label: "Private REST",
    }))
    const path = "/api/connectors/custom/" + connector.id
    await ok(late, path, writes("PATCH", { account_label: "Updated REST" }))
    const custom = await ok(database, "/api/connectors/custom")
    assert.equal(custom.custom[0].account_label, "Updated REST")
    assert.doesNotMatch(JSON.stringify(custom), /custom-settings-token/)
    assert.deepEqual(await ok(late, "/api/connectors/custom", { headers: bob }), emptyCustom)
    await ok(late, path, { method: "DELETE" })
    assert.deepEqual(await ok(database, "/api/connectors/custom"), emptyCustom)

    const snapshot = await ok(database, "/api/connectors/apple/device-bridge", writes("POST", { snapshot: { events: [] } }))
    assert.deepEqual(snapshot.synced, { events: 0 })
    assert.equal((await ok(late, "/api/connectors/apple/device-bridge")).mode, "snapshot")
    const secrets = await sql("SELECT value FROM core_secrets WHERE kind IN ('connections','connectors')")
    assert.ok(secrets.length > 0)
    assert.doesNotMatch(JSON.stringify(secrets), /openai-settings|github-settings-token|secondary-settings/)
  })

  await t.test("version-control and AI settings work without upstream calls", async () => {
    assert.deepEqual((await ok(database, "/api/vcs/providers")).providers, ["github", "bitbucket", "origin"])
    assert.deepEqual(await ok(database, "/api/vcs/bindings", writes("POST", { product: "bots", repo: "example/project" })),
      { bots: { provider: "github", repo: "example/project" } })
    assert.deepEqual(await ok(late, "/api/vcs/bindings", { headers: bob }), {})
    assert.deepEqual(await ok(late, "/api/vcs/bindings?product=bots", { method: "DELETE" }), {})

    const global = "/api/ai/keys/global/openai", personal = "/api/ai/keys/user/openai"
    await ok(database, global, writes("PUT", { api_key: "global-settings-4321" }))
    const key = await ok(late, personal, writes("PUT", { api_key: "personal-settings-9876" }, bob))
    assert.deepEqual(await ok(database, personal, { headers: bob }), key)
    assert.doesNotMatch(JSON.stringify(key), /personal-settings-/)
    await ok(database, global, writes("DELETE"))
    await ok(late, personal, writes("DELETE", {}, bob))
    assert.ok(Array.isArray((await ok(database, "/api/ai/models")).providers))
    const voice = await ok(database, "/api/voice-models", writes("PUT", { default_model: "grok-voice" }, bob))
    assert.deepEqual(await ok(late, "/api/voice-models", { headers: bob }), voice)
    assert.notEqual((await ok(late, "/api/voice-models")).default_model, voice.default_model)
    const attemptedDelegation = { token: bobToken, headers: { "X-Blasto-User-Id": "owner" } }
    assert.deepEqual(await ok(database, "/api/voice-models", attemptedDelegation), voice)
    const [stored] = await sql("SELECT data FROM core_users WHERE id=?", ["settings-bob"])
    const user = JSON.parse(stored.data)
    user.user.core_role = "viewer"
    await sql("UPDATE core_users SET data=?,revision=revision+1 WHERE id=?", [JSON.stringify(user), "settings-bob"])
    await ok(database, "/api/voice-models", attemptedDelegation, 403)

    await ok(database, "/api/workers-ai/connect", writes("POST", { account_id: "bob-account", token: "workers-settings-token" }, bob))
    assert.deepEqual(await ok(late, "/api/workers-ai/status", { headers: bob }), { connected: true, account_id: "bob-account", token_masked: "****" })
    assert.equal((await ok(late, "/api/workers-ai/status")).connected, false)
    await ok(late, "/api/workers-ai/disconnect", writes("POST", {}, bob))
    assert.equal((await ok(database, "/api/workers-ai/status", { headers: bob })).connected, false)

    for (const [path, method] of [["/api/connectors/accounts/" + account.id + "/test", "GET"],
      ["/api/connectors/mail/send", "PUT"], ["/api/github/pulls/merge", "GET"]])
      assert.deepEqual(await database(path, method === "GET" ? {} : writes(method)), { status: 503, retry: "5", body: unavailable })
    assert.deepEqual(upstream, [])
    assert.deepEqual(await sql("SELECT id FROM core_outbox WHERE topic='oauth'"), [])
  })
})

for (const [backend, skip] of backends) test("Connections OAuth spends its state before exchange on " + backend, { skip }, async t => {
  const base = "/api/connections/oauth/github/", user = "oauth-tenant", exchanges = []
  let revoke
  const { object, database, run, sql, request } = await pair(t, backend, {
    extraBindings: { BLASTO_CONNECTOR_KEY: "connection-oauth-fixture", BLASTO_OAUTH_GITHUB_CLIENT_ID: "connection-oauth-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "connection-oauth-secret" },
    outbound: async request => {
      if (request.url !== "https://github.com/login/oauth/access_token") return
      const data = await request.json()
      const pending = await sql("SELECT original_key FROM core_secrets WHERE kind='connect' AND owner_user_id=?", [user])
      exchanges.push({ data, spent: pending.length === 0 })
      if (data.code === "revoked-user") await revoke()
      return Response.json({ access_token: "fixture-oauth-grant-" + data.code, refresh_token: "fixture-oauth-renewal" })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const legacy = await request("object"), first = await request("database"), second = await request("late")
  const delegated = { Authorization: "Bearer admin-token", "X-Blasto-User-Id": user }
  const tenant = await object("/api/users", { method: "POST", body: { id: user, username: user } })
  assert.equal(tenant.status, 200)

  async function begin(send, account_label) {
    const response = await send(base + "start", { method: "POST", headers: { ...delegated, "Content-Type": "application/json" },
      body: JSON.stringify({ account_label }) })
    assert.equal(response.status, 200)
    const target = new URL((await response.json()).url)
    assert.equal(target.origin, "https://github.com")
    assert.equal(target.searchParams.get("code_challenge_method"), "S256")
    const state = target.searchParams.get("state"), cookie = response.headers.get("Set-Cookie").split(";")[0]
    assert.ok(cookie.endsWith("=" + state))
    return { state, cookie, challenge: target.searchParams.get("code_challenge") }
  }
  function callback(send, { state, cookie }, code, method = "POST", headers = {}) {
    return send(base + "callback?" + new URLSearchParams({ state, code }), { method, redirect: "manual",
      headers: { Cookie: cookie, Origin: "https://core.test", ...headers } })
  }
  const checkExchange = (flow, result, code) => {
    assert.equal(result.spent, true)
    assert.equal(result.data.code, code)
    assert.equal(result.data.grant_type, "authorization_code")
    assert.equal(result.data.redirect_uri, "https://core.test" + base + "callback")
    assert.equal(createHash("sha256").update(result.data.code_verifier).digest("base64url"), flow.challenge)
  }

  const staged = await begin(legacy, "Started before the move")
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const hello = await callback(first, staged, "legacy-code", "GET")
  assert.equal(hello.status, 200)
  assert.match(await hello.text(), /method="post"/)
  assert.equal((await callback(first, { ...staged, cookie: "" }, "legacy-code")).status, 403)
  assert.equal((await callback(first, staged, "legacy-code", "POST", { Authorization: "Bearer admin-token" })).status, 403)
  assert.deepEqual(exchanges, [])

  const replies = await Promise.all([callback(first, staged, "legacy-code"), callback(second, staged, "legacy-code")])
  assert.deepEqual(replies.map(response => response.status).sort(), [302, 403])
  const success = replies.find(response => response.status === 302)
  assert.equal(success.headers.get("Location"), "/#settings")
  assert.match(success.headers.get("Set-Cookie"), /Max-Age=0/i)
  assert.equal(exchanges.length, 1)
  checkExchange(staged, exchanges[0], "legacy-code")

  const renewed = await begin(first, "Started in database mode")
  const [flow] = await sql("SELECT value FROM core_secrets WHERE kind='connect' AND owner_user_id=?", [user])
  assert.match(JSON.parse(flow.value).client_digest, /^[0-9a-f]{64}$/)
  revoke = async () => {
    const [row] = await sql("SELECT data FROM core_users WHERE id=?", [user])
    const data = JSON.parse(row.data)
    data.user.active = false
    await sql("UPDATE core_users SET active=0, data=?, revision=revision+1 WHERE id=?", [JSON.stringify(data), user])
  }
  assert.equal((await callback(second, renewed, "revoked-user")).status, 403)
  assert.equal((await callback(first, renewed, "revoked-user")).status, 403)
  assert.equal(exchanges.length, 2)
  checkExchange(renewed, exchanges[1], "revoked-user")
  const listed = await database("/api/connections", { headers: delegated })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.connections.map(account => account.account_label), ["Started before the move"])
  const ciphertext = await sql("SELECT value FROM core_secrets WHERE kind='connections'")
  assert.ok(ciphertext.length > 0)
  assert.doesNotMatch(JSON.stringify(ciphertext), /fixture-oauth-grant|fixture-oauth-renewal/)
})

for (const [backend, skip] of backends) test("Hub OAuth spends the encrypted pending state on " + backend, { skip }, async t => {
  const base = "/api/connectors/oauth/github/", exchanges = []
  const bearer = { Authorization: "Bearer admin-token" }
  let replay, refused
  const { database, run, sql, request } = await pair(t, backend, {
    extraBindings: { BLASTO_CONNECTOR_KEY: "hub-oauth-fixture", BLASTO_OAUTH_GITHUB_CLIENT_ID: "hub-oauth-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "hub-oauth-secret" },
    outbound: async incoming => {
      if (incoming.url !== "https://github.com/login/oauth/access_token") return
      exchanges.push(await incoming.json())
      if (exchanges.length === 1) refused = (await replay()).status
      return Response.json({ access_token: "fixture-hub-exchange", refresh_token: "fixture-hub-refresh" })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const legacy = await request("object"), first = await request("database"), second = await request("late")
  async function begin(send, label) {
    const response = await send(base + "start", { method: "POST", headers: { ...bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ account_label: label }) })
    assert.equal(response.status, 200)
    const body = await response.json(), target = new URL(body.authorize_url)
    assert.equal(target.searchParams.get("state"), body.state)
    assert.equal(target.searchParams.get("code_challenge_method"), "S256")
    return { state: body.state, challenge: target.searchParams.get("code_challenge") }
  }
  const flow = await begin(legacy, "Migrated Hub consent")
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const path = base + "callback?" + new URLSearchParams({ state: flow.state, code: "hub-code" })
  replay = () => second(path, { method: "POST", headers: bearer, redirect: "manual" })
  assert.equal((await first(path, { redirect: "manual" })).status, 401)
  const response = await first(path, { headers: bearer, redirect: "manual" })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get("Location"), "/?oauth=connected#settings")
  assert.equal(refused, 400)
  assert.equal(exchanges.length, 1)
  assert.equal(exchanges[0].redirect_uri, "https://core.test" + base + "callback")
  assert.equal(createHash("sha256").update(exchanges[0].code_verifier).digest("base64url"), flow.challenge)
  const after = await database("/api/connectors/accounts")
  assert.equal(after.status, 200)
  assert.deepEqual(after.body.accounts.map(value => value.account_label), ["Migrated Hub consent"])
  const encrypted = await sql("SELECT value FROM core_secrets WHERE kind='connectors'")
  assert.ok(encrypted.length > 0)
  assert.doesNotMatch(JSON.stringify(encrypted), /fixture-hub-exchange|fixture-hub-refresh/)

  const cancelled = await begin(second, "Cancelled Hub consent")
  const cancellation = await first(base + "callback?" + new URLSearchParams({ state: cancelled.state, error: "access_denied" }),
    { headers: bearer, redirect: "manual" })
  assert.equal(cancellation.status, 302)
  assert.equal(cancellation.headers.get("Location"), "/?oauth=connect#settings")
  const later = await second(base + "callback?" + new URLSearchParams({ state: cancelled.state, code: "late-hub-code" }),
    { method: "POST", headers: bearer, redirect: "manual" })
  assert.equal(later.status, 400)
  assert.equal(exchanges.length, 1)
})

for (const [backend, skip] of backends) test("Hub dispatch commits approval and serializes refresh on " + backend, { skip }, async t => {
  const base = "/api/connectors/oauth/google/", refreshEntered = Promise.withResolvers(), releaseRefresh = Promise.withResolvers()
  const upstream = [], refreshes = [], revoked = []
  let approvalId, usedApproval, replay, replayStatus
  const { object, database, late, run, sql } = await pair(t, backend, {
    extraBindings: { BLASTO_CONNECTOR_KEY: "hub-provider-fixture", BLASTO_OAUTH_GOOGLE_CLIENT_ID: "hub-provider-client",
      BLASTO_OAUTH_GOOGLE_CLIENT_SECRET: "hub-provider-secret" },
    outbound: async incoming => {
      const url = new URL(incoming.url)
      if (url.origin === "https://oauth2.googleapis.com") {
        const form = new URLSearchParams(await incoming.text())
        if (url.pathname === "/revoke") {
          revoked.push(form.get("token"))
          return Response.json({})
        }
        if (form.get("grant_type") === "authorization_code")
          return Response.json({ access_token: "hub-access-1", refresh_token: "hub-refresh-1", expires_in: 3600 })
        refreshes.push(form.get("refresh_token"))
        if (refreshes.length > 1) return Response.json({ error: "invalid_grant" }, { status: 400 })
        refreshEntered.resolve()
        await releaseRefresh.promise
        return Response.json({ access_token: "hub-access-2", refresh_token: "hub-refresh-2", expires_in: 3600 })
      }
      if (url.origin !== "https://www.googleapis.com") return
      upstream.push([url.pathname, incoming.headers.get("Authorization")])
      if (url.pathname === "/oauth2/v2/userinfo") {
        const [row] = await sql("SELECT data FROM core_trust WHERE user_id='owner'")
        usedApproval = JSON.parse(row.data).approvals.find(value => value.id === approvalId)?.status
        if (upstream.length === 1) replayStatus = (await replay()).status
        return Response.json({ id: "account", name: "Fixture" })
      }
      return Response.json({ messages: [{ id: "letter" }] })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (body = {}) => ({ method: "POST", body })
  async function expect(send, path, init, status = 200) {
    const answer = await send(path, init)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  const { state } = await expect(object, base + "start", post({ account_label: "Refresh fixture" }))
  const { account } = await expect(object, base + "callback", post({ state, code: "hub-provider-code" }))
  const testPath = "/api/connectors/accounts/" + account.id + "/test"
  const { approval } = await expect(object, "/api/trust/evaluate", post({ action: "connector.invoke",
    payload: { method: "POST", path: testPath, body: {} } }))
  approvalId = approval.id
  await expect(object, "/api/trust/approvals/" + approvalId + "/approve", post())
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  replay = () => late(testPath, post({ approval_id: approvalId }))
  const checked = await expect(database, testPath, post({ approval_id: approvalId }))
  assert.equal(checked.health, "ok")
  assert.equal(usedApproval, "consumed")
  assert.equal(replayStatus, 409)
  assert.deepEqual(upstream, [["/oauth2/v2/userinfo", "Bearer hub-access-1"]])

  const refresh = post({ account_id: account.id })
  const first = database(base + "refresh", refresh)
  try {
    await Promise.race([refreshEntered.promise, first.then(answer => { throw Error(JSON.stringify(answer)) })])
    await expect(late, base + "refresh", refresh, 409)
    await expect(late, "/api/connectors/accounts/" + account.id, { method: "PATCH", body: { account_label: "Renamed fixture" } })
  } finally {
    releaseRefresh.resolve()
  }
  const updated = await first
  assert.equal(updated.status, 200)
  assert.doesNotMatch(JSON.stringify(updated.body), /hub-access|hub-refresh/)
  assert.deepEqual(refreshes, ["hub-refresh-1"])
  assert.equal((await expect(late, "/api/connectors/accounts")).accounts.at(0).account_label, "Renamed fixture")

  const messages = await expect(late, "/api/connectors/mail/messages?account_id=" + account.id)
  assert.deepEqual(messages.items.map(message => message.id), ["letter"])
  assert.equal(upstream.at(-1)[1], "Bearer hub-access-2")
  await expect(database, base + "revoke", refresh)
  assert.deepEqual(revoked, ["hub-access-2"])
  assert.deepEqual((await expect(late, "/api/connectors/accounts")).accounts, [])
})

for (const [backend, skip] of backends) test("shared connector grants recheck the recipient and saved action on " + backend, { skip }, async t => {
  const shares = "/api/connectors/shares", shared = "/api/connectors/shared", sent = []
  const credential = "fixture-shared-credential"
  let historyBeforeDispatch, inspect, revoke
  const { object, database, late, run, sql } = await pair(t, backend, {
    extraBindings: { BLASTO_CONNECTOR_KEY: "fixture-share-encryption" },
    github: async request => {
      sent.push([request.method, new URL(request.url).pathname, request.headers.get("Authorization")])
      historyBeforeDispatch = (await inspect()).history.map(entry => entry.event)
      await revoke?.()
      return Response.json({ name: "src", path: "src", content: credential })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (body = {}, token) => ({ method: "POST", body, token })
  async function expect(send, path, request, status = 200) {
    const answer = await send(path, request)
    assert.equal(answer.status, status, JSON.stringify({ path, body: answer.body, providerCalls: sent.length, historyBeforeDispatch }))
    return answer.body
  }
  const recipient = "connector-recipient"
  await expect(object, "/api/users", post({ id: recipient, username: recipient }))
  const { token } = await expect(object, "/api/users/" + recipient + "/token", post())
  const saved = await expect(object, "/api/connections", post({ provider: "github", token: credential }))
  const request = { user_id: recipient, account_id: "saved-" + saved.id, action: "read", scope: "example/core" }
  const { grant } = await expect(object, shares, post(request))
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  inspect = () => expect(database, shares)
  assert.deepEqual((await expect(late, shared, { token })).grants, [grant])
  await expect(late, shares, post(request, token), 403)
  const read = post({ id: grant.id, action: "pull", input: { path: "src" } }, token)
  const answer = await expect(late, shared, read)
  assert.equal(answer.result.path, "src")
  assert.doesNotMatch(JSON.stringify(answer), new RegExp(credential))
  assert.deepEqual(historyBeforeDispatch, ["grant", "request"])
  assert.deepEqual((await inspect()).history.map(entry => entry.event), ["grant", "request", "completed"])

  revoke = () => expect(database, shares, post({ revoke: grant.id }))
  await expect(late, shared, read, 403)
  assert.deepEqual(historyBeforeDispatch, ["grant", "request", "completed", "request"])
  assert.deepEqual((await expect(late, shared, { token })).grants, [])
  await expect(late, shared, read, 403)
  assert.deepEqual(sent, Array.from({ length: 2 }, () => ["GET", "/repos/example/core/contents/src", "Bearer " + credential]))
  assert.deepEqual((await inspect()).history.map(entry => entry.event), ["grant", "request", "completed", "request", "revoke"])
})

for (const [backend, skip] of backends) test("1Password reads use the migrated private workspace on " + backend, { skip }, async t => {
  const base = "/api/connectors/1password/", workspace = "?workspace=fixture-workspace"
  const calls = [], connectorToken = "fixture-connector-bearer", password = "fixture-password", seed = "fixture-otp-seed"
  let removeConfig
  const { object, database, late, run, sql } = await pair(t, backend, {
    outbound: async request => {
      const url = new URL(request.url)
      if (url.origin !== "https://vault-connect.test") return
      calls.push([request.method, url.pathname, request.headers.get("Authorization")])
      await removeConfig?.()
      const item = { id: "login", title: "Workspace login", urls: [{ href: "https://login.test" }] }
      return Response.json({
        "/v1/vaults": [{ id: "team", name: "Team" }],
        "/v1/vaults/team/items": [item],
        "/v1/vaults/team/items/login": { ...item, fields: [
          { purpose: "USERNAME", value: "member" }, { purpose: "PASSWORD", value: password }, { type: "OTP", value: seed },
        ] },
      }[url.pathname])
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = body => ({ method: "POST", body })
  async function expect(send, path, request, status = 200) {
    const answer = await send(path, request)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  await expect(object, "/api/users", post({ id: "vault-member", username: "vault-member" }))
  const { token } = await expect(object, "/api/users/vault-member/token", post({}))
  await expect(object, base + "configure" + workspace, post({ mode: "connect", connect_url: "https://vault-connect.test",
    connect_token: connectorToken }))
  calls.length = 0
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  await expect(database, base + "status" + workspace, { token }, 403)
  await expect(database, base + "status" + workspace, { token: "wrong" }, 401)
  assert.equal((await expect(database, base + "status")).configured, false)
  assert.deepEqual(calls, [])
  const status = await expect(database, base + "status" + workspace)
  assert.deepEqual([status.configured, status.healthy, status.vault_count], [true, true, 1])
  assert.deepEqual((await expect(late, base + "vaults" + workspace)).vaults, [{ id: "team", name: "Team" }])
  const answer = await expect(late, base + "items" + workspace + "&vault=team&url=https://login.test")
  assert.deepEqual(answer.items, [{ provider: "1password", item_id: "login", vault_id: "team", title: "Workspace login",
    urls: ["https://login.test"], username: "member", has_password: true, has_totp: true }])
  assert.doesNotMatch(JSON.stringify(answer), /fixture-connector-bearer|fixture-password|fixture-otp-seed/)
  assert.deepEqual(calls, ["/v1/vaults", "/v1/vaults", "/v1/vaults/team/items", "/v1/vaults/team/items/login"]
    .map(path => ["GET", path, "Bearer " + connectorToken]))

  removeConfig = async () => {
    removeConfig = undefined
    await sql("DELETE FROM core_secrets WHERE original_key LIKE ?", ["remote:%:fixture-workspace"])
  }
  const after = await expect(database, base + "status" + workspace)
  assert.equal(after.configured, false)
  assert.equal(calls.length, 5)
  assert.equal((await expect(database, base + "configure" + workspace, post({ mode: "mock" }))).configured, true)
  await expect(late, base.slice(0, -1) + workspace, { method: "DELETE" })
  assert.equal((await expect(database, base + "status" + workspace)).configured, false)
})

for (const [backend, skip] of backends) test("parallel model reservations respect server capacity on " + backend, { skip }, async t => {
  const { object, database, late, run, sql } = await pair(t, backend, { ttl: "3600" })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (body = {}, token) => ({ method: "POST", body, token })
  async function expect(send, path, request, status = 200) {
    const answer = await send(path, request)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  const peers = []
  for (const [node_id, send] of [["inference-one", database], ["inference-two", late]]) {
    await expect(object, "/api/users", post({ id: node_id, username: node_id }))
    const headers = { "X-Blasto-User-Id": node_id }
    await expect(object, "/api/config", { method: "PUT", headers, body: { providers: {
      model_server: { model: "coder", options: { timeout: 600 } },
    } } })
    const { token } = await expect(object, "/api/nodes/tokens", { ...post({ role: "worker" }), headers })
    await expect(object, "/api/nodes/register", post({ node_id, providers: ["model_server"] }, token))
    peers.push({ token, send })
  }
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const server = { node_id: "inference-host", endpoint_url: "https://model.test", backend: "ollama" }
  await expect(database, "/api/nodes/model-server", post({ ...server, models: ["coder"], max_concurrency: 1 }))
  const reserve = ({ send, token }) => expect(send, "/api/nodes/model-route", post({ model: "coder", timeout: 600 }, token))
  const release = ({ send, token }, reservation_id, status = 200, failed = false) =>
    expect(send, "/api/nodes/model-release", post({ reservation_id, failed }, token), status)
  const answers = await Promise.all(peers.map(reserve))
  const winner = answers.findIndex(answer => answer.server)
  assert.ok(winner >= 0)
  const { reservation_id } = answers[winner]
  assert.deepEqual(answers[winner].server, server)
  assert.equal(answers[1 - winner].server, null)
  assert.deepEqual((await sql("SELECT user_id FROM core_trust WHERE user_id IN (?,?) ORDER BY user_id",
    ["inference-one", "inference-two"])).map(row => row.user_id), ["inference-one", "inference-two"])
  const reservations = await sql("SELECT id,data FROM core_reservations WHERE server_id=?", [server.node_id])
  assert.equal(reservations.length, 1)
  const [reservation] = reservations
  assert.equal(reservation.id, reservation_id)
  const { expires, started } = JSON.parse(reservation.data)
  assert.ok(expires - started >= 600)
  await release(peers[1 - winner], reservation_id, 403)
  await release(peers[winner], reservation_id)
  const next = await reserve(peers[1 - winner])
  assert.deepEqual(next.server, server)
  await release(peers[1 - winner], next.reservation_id, 200, true)
  assert.equal((await reserve(peers[winner])).server, null)
  assert.deepEqual(await sql("SELECT id FROM core_reservations WHERE server_id=?", [server.node_id]), [])
})

for (const [backend, skip] of backends) test("app model calls commit their usage before dispatch on " + backend, { skip }, async t => {
  const owner = "owner", user = "model-user", requests = [], path = "/api/v1/ai/route"
  const research = { api_version: "1", task: "pulse.research", locale: "en", model: "auto", input: { industry: "Retail" } }
  const turn = { api_version: "1", task: "command_center.turn", locale: "en", model_id: "astra-6.3-ultra", max_output_tokens: 640,
    prefix: {}, context: {}, prompt: "Find the blockers" }
  const idea = { title: "Recovery queue", kind: "feature", solution: "Shows what is missing", problem: "Details go missing",
    tags: ["ops"], evidence: ["Hypothesis"], mvp_scope: ["Import a sample"],
    score: { pain_severity: 80, frequency: 70, willingness_to_pay: 60, market_gap: 50, build_feasibility: 90 } }
  const modelReply = content => Response.json({ choices: [{ message: { content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49, prompt_tokens_details: { cached_tokens: 30 } } })
  let fallback = true, retireSession
  const { object, database, late, run, sql, browser } = await pair(t, backend, {
    extraBindings: { OPENAI_API_KEY: "fixture-openai", ANTHROPIC_API_KEY: "fixture-anthropic", BLASTO_INVITE_CODES: "TEST" },
    outbound: async request => {
      const url = new URL(request.url)
      if (!(["api.openai.com", "api.anthropic.com"].includes(url.hostname))) return
      const personal = request.headers.get("Authorization") === "Bearer fixture-model-user"
      const turns = await usage(personal ? user : owner)
      requests.push({ url: url.hostname, admitted: turns.tool_calls, key: request.headers.get("Authorization") })
      if (personal) {
        await retireSession()
        return modelReply({ text: "This answer needs a live session" })
      }
      if (fallback && url.hostname === "api.openai.com") return Response.json({}, { status: 401 })
      return modelReply({ opportunities: [idea] })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const request = (body, extra = {}) => ({ method: "POST", body, ...extra })
  async function expect(send, path, init, status = 200) {
    const answer = await send(path, init)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  async function usage(user) {
    const [row] = await sql("SELECT data FROM core_trust WHERE user_id=?", [user])
    return row ? JSON.parse(row.data).counts?.["user/daily"]?.counts ?? {} : {}
  }
  const audit = async user => (await sql("SELECT data FROM core_audit WHERE user_id=? AND kind='trust' ORDER BY id", [user]))
    .map(row => JSON.parse(row.data)).filter(row => row.action === "model.infer")

  const setup = await browser("/auth/setup", { method: "POST", headers: { Origin: "https://core.test", "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", password: randomUUID(), invite_code: "TEST", setup_token: "admin-token" }) })
  assert.equal(setup.status, 200)
  await expect(object, "/api/trust/caps", { method: "PUT", body: { scope: "user", daily: { tool_calls: 3 } } })
  const password = randomUUID(), clientId = "center-model-test"
  await expect(object, "/api/users", request({ id: user, username: user, password, apps: { command_center: { role: "operator" } } }))
  const client = await expect(object, "/api/admin/sso/clients", request({ client_id: clientId, app: "command_center",
    redirect_uris: ["https://center.test/callback"] }))
  const login = await expect(object, "/token", request({ client_id: clientId, client_secret: client.client_secret, grant_type: "password",
    scope: "openid", username: user, password }, { headers: { Authorization: "" } }))
  await expect(object, "/api/ai/keys/user/openai", { method: "PUT", body: { api_key: "fixture-model-user" },
    headers: { "X-Blasto-User-Id": user } })
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  await t.test("a fallback has one committed reservation per provider", async () => {
    await expect(database, path, request(research, { token: "bad-token" }), 401)
    const found = await expect(database, path, request(research))
    assert.deepEqual([found.provider, found.opportunities, found.input_tokens, found.cached_tokens, found.output_tokens],
      ["anthropic", [idea], 40, 30, 9])
    assert.deepEqual(requests.map(call => [call.url, call.admitted]), [["api.openai.com", 1], ["api.anthropic.com", 2]])
    assert.deepEqual((await audit(owner)).map(entry => entry.decision), ["allow", "allow", "completed"])
    assert.deepEqual([(await usage(owner)).tool_calls, (await usage(owner)).tokens], [2, 49])
  })

  await t.test("two concurrent attempts cannot spend the same remaining budget", async () => {
    fallback = false
    const replies = await Promise.all([database(path, request(research)), late(path, request(research))])
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 429])
    assert.equal(replies.find(reply => reply.status === 429).body.code, "cap_exceeded")
    assert.equal(requests.length, 3)
    assert.equal(requests[2].admitted, 3)
    assert.deepEqual((await audit(owner)).map(entry => entry.decision), ["allow", "allow", "completed", "allow", "completed"])
    assert.deepEqual([(await usage(owner)).tool_calls, (await usage(owner)).tokens], [3, 98])
  })

  await t.test("revoking the app session in flight keeps the charge and denies the reply", async () => {
    retireSession = () => sql("DELETE FROM core_sessions WHERE sid=?", [login.sid])
    const basic = "Basic " + Buffer.from(clientId + ":" + client.client_secret).toString("base64")
    const denied = await expect(late, path, request(turn, { headers: { Authorization: basic, "X-Blasto-Session": login.sid } }), 401)
    assert.doesNotMatch(JSON.stringify(denied), /This answer needs/)
    assert.deepEqual(requests.at(-1), { url: "api.openai.com", admitted: 1, key: "Bearer fixture-model-user" })
    assert.equal(requests.length, 4)
    assert.deepEqual((await audit(user)).map(entry => entry.decision), ["allow", "completed"])
    assert.deepEqual([(await usage(user)).tool_calls, (await usage(user)).tokens], [1, 49])
  })
})

for (const [backend, skip] of backends) test("worker model calls follow the current node and lease on " + backend, { skip }, async t => {
  const calls = [], user = "model-owner", node = "remote-model-node", model = "gpt-6.3-astra"
  const cloudModel = "@cf/test", workerChat = "/api/nodes/ai-chat", workersAI = "/api/nodes/workers-ai"
  let retireLease
  const { object, database, late, run, sql } = await pair(t, backend, {
    ttl: "120", extraBindings: { BLASTO_CONNECTOR_KEY: "worker-model-fixture" },
    outbound: async request => {
      const url = new URL(request.url)
      if (!["api.openai.com", "api.cloudflare.com"].includes(url.hostname)) return
      const key = request.headers.get("Authorization")
      const viewer = key === "Bearer worker-model-installation" ? "owner" : user
      const [row] = await sql("SELECT data FROM core_trust WHERE user_id=?", [viewer])
      const count = row ? JSON.parse(row.data).counts?.["user/daily"]?.counts.tool_calls : undefined
      calls.push({ key, url: url.hostname, mode: request.headers.get("X-Blasto-Speed-Mode"), admitted: count })
      if (key === "Bearer worker-model-cloud") await retireLease()
      return Response.json({ choices: [{ message: { content: "A provider reply" } }], usage: { total_tokens: 5 } })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const delegated = { "X-Blasto-User-Id": user }
  const post = (body, extra = {}) => ({ method: "POST", body, ...extra })
  async function expect(send, path, init, status = 200) {
    const answer = await send(path, init)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  const config = { allow_paid_fallback: true, providers: {
    team: { type: "openai_compatible", model, options: { base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" } },
    workers_ai: { model: cloudModel },
  } }
  await expect(object, "/api/users", post({ id: user, username: user }))
  await expect(object, "/api/config", { method: "PUT", body: config })
  await expect(object, "/api/config", { method: "PUT", body: config, headers: delegated })
  await expect(object, "/api/ai/keys/user/openai", { method: "PUT", body: { api_key: "worker-model-provider" }, headers: delegated })
  await expect(object, "/api/workers-ai/connect", post({ account_id: "core", token: "worker-model-installation" }))
  await expect(object, "/api/workers-ai/connect", post({ account_id: "customer", token: "worker-model-cloud" }, { headers: delegated }))
  const { token } = await expect(object, "/api/nodes/tokens", post({}))
  await expect(object, "/api/nodes/register", post({ node_id: node, ai_proxy: true, providers: ["team", "workers_ai"],
    requires_env: { team: "OPENAI_API_KEY" }, max_concurrency: 2 }, { token }))
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  const messages = [{ role: "user", content: "A model request" }]
  const cloud = { model: cloudModel, messages, owner_user_id: "owner" }
  const chat = { model, provider: "team", messages, proxy: { url: "https://untrusted.test" }, owner_user_id: "owner" }
  await expect(database, workersAI, post(cloud, { token: "wrong" }), 401)
  await expect(database, workerChat, post(chat, { token }), 403)
  assert.deepEqual((await expect(database, workersAI, post(cloud, { token }))).choices, [{ message: { content: "A provider reply" } }])

  await expect(database, "/api/tasks/submit", post({ id: "model-task", prompt: "A task", provider: "team", model, speed_mode: "fast" },
    { headers: delegated }))
  const lease = await expect(late, "/api/nodes/" + node + "/claim", post({}, { token }))
  assert.equal(lease.task.owner_user_id, user)
  await expect(database, workersAI, post({ ...cloud, lease_id: "foreign" }, { token }), 403)
  await expect(database, workerChat, post({ ...chat, lease_id: "foreign" }, { token }), 403)
  assert.deepEqual((await expect(database, workerChat, post({ ...chat, lease_id: lease.lease_id }, { token }))).choices,
    [{ message: { content: "A provider reply" } }])

  retireLease = () => expect(late, "/api/nodes/" + node + "/complete", post({ status: "completed", lease_id: lease.lease_id }, { token }))
  const denied = await expect(database, workersAI, post({ ...cloud, lease_id: lease.lease_id }, { token }), 403)
  assert.doesNotMatch(JSON.stringify(denied), /A provider reply/)
  assert.deepEqual(calls, [
    { key: "Bearer worker-model-installation", url: "api.cloudflare.com", mode: null, admitted: 1 },
    { key: "Bearer worker-model-provider", url: "api.openai.com", mode: "fast", admitted: 2 },
    { key: "Bearer worker-model-cloud", url: "api.cloudflare.com", mode: null, admitted: 3 },
  ])
  const audit = await sql("SELECT data FROM core_audit WHERE user_id=? AND kind='trust' ORDER BY id", [user])
  assert.deepEqual(audit.map(row => JSON.parse(row.data)).filter(row => row.action === "model.infer")
    .map(row => [row.task_id, row.decision]), [["model-task", "allow"], ["model-task", "completed"],
    ["model-task", "allow"], ["model-task", "completed"]])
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

for (const [backend, skip] of backends) test("sign-in and account state stay consistent across database Workers, on " + backend,
    { skip, timeout: 120_000 }, async t => {
  const github = { id: "github-browser-test", secret: randomUUID(), user: "Sam" }
  let exchanges = 0, profileReads = 0, duringExchange
  const outbound = async request => {
    if (request.url === "https://github.com/login/oauth/access_token") {
      exchanges++
      await duringExchange?.()
      return Response.json({ access_token: randomUUID() })
    }
    if (request.url === "https://api.github.com/user") {
      profileReads++
      return Response.json({ login: "sam" })
    }
  }
  const { request, run, sql } = await pair(t, backend, { extraBindings: { BLASTO_INVITE_CODES: "TEST" }, outbound, httpDispatch: true })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const legacy = authRequests(await request("object"))
  const first = authRequests(await request("database"))
  const second = authRequests(await request("late"))
  const admin = bearer("admin-token")
  const ownerPassword = randomUUID()
  const account = { id: "sam", username: "sam", email: "sam@example.test", password: randomUUID(), vibe_role: "developer" }
  const clientId = "local-vibe"
  const redirect = "https://vibe.test/auth/callback"

  const login = async send => {
    const { response } = await send("/auth/login", { method: "POST", body: { username: account.username, password: account.password }, status: 200 })
    const cookie = coreCookie(response)
    assert.ok(cookie)
    return { Cookie: cookie }
  }
  const authorize = async (send, headers) => {
    const verifier = randomBytes(32).toString("base64url")
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "openid",
      state: "return-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })
    const { response } = await send("/authorize?" + query, { headers, status: 302 })
    const location = new URL(response.headers.get("Location"))
    assert.equal(location.origin + location.pathname, redirect)
    assert.equal(location.searchParams.get("state"), "return-state")
    const code = location.searchParams.get("code")
    assert.ok(code)
    return { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }
  }
  let ownerBrowser, client, migratedSession, migratedGrant
  await t.test("the original Worker creates the owner and an account", async () => {
    assert.equal((await legacy("/.well-known/openid-configuration", { status: 200 })).data.issuer, origin)
    const { response: setup } = await legacy("/auth/setup", { method: "POST", status: 200,
      body: { username: "owner", password: ownerPassword, invite_code: "TEST", setup_token: "admin-token", github } })
    ownerBrowser = { Cookie: coreCookie(setup) }
    await legacy("/api/users", { method: "POST", body: account, headers: admin, status: 200 })
  })
  if (!ownerBrowser) return
  await t.test("the original Worker issues a session and an authorization code", async () => {
    ({ data: client } = await legacy("/api/admin/sso/clients", { method: "POST", status: 200, headers: admin,
      body: { client_id: clientId, app: "vibe", redirect_uris: [redirect] } }))
    migratedSession = await login(legacy)
    migratedGrant = await authorize(legacy, migratedSession)
  })
  if (!migratedGrant) return
  let move
  await t.test("the forward copy verifies the legacy sign-in records", async () => {
    move = await run("--skip-backup")
    assert.equal(move.code, 0, move.lines.join("\n"))
  })
  if (move?.code !== 0) return

  const form = { client_id: clientId, client_secret: client.client_secret }
  const redeem = (send, grant, status) => send("/token", { method: "POST", form: { ...form, ...grant }, status })
  const refresh = token => ({ grant_type: "refresh_token", refresh_token: token })
  const inspect = async (send, token) => (await send("/introspect", { method: "POST", form: { ...form, token }, status: 200 })).data
  const once = async (path, callback) => {
    const results = await Promise.all([callback(first), callback(second)])
    assert.deepEqual(results.map(({ response }) => response.status).sort(), [200, 400], path)
    assert.equal(results.find(({ response }) => response.status === 400).data.error, "invalid_grant")
    return results.find(({ response }) => response.status === 200).data
  }

  await t.test("a migrated code and the resulting refresh token can each be spent once", async () => {
    const issued = await once("concurrent code redemption", send => redeem(send, migratedGrant))
    assert.equal(issued.token_type, "Bearer")
    const live = await inspect(first, issued.access_token)
    assert.deepEqual([live.active, live.sub, live.app_role], [true, account.id, "developer"])
    const { data: profile } = await second("/userinfo", { headers: bearer(issued.access_token), status: 200 })
    assert.equal(profile.sub, account.id)
    await second("/userinfo", { headers: bearer(issued.id_token), status: 401 })
    await first("/introspect", { method: "POST", form: { token: issued.access_token }, status: 401 })
    const ownerBearer = randomUUID(), userBearer = randomUUID()
    const storedToken = token => createHash("sha256").update(token).digest("hex")
    await sql("INSERT INTO core_api_tokens (token_hash,user_id,data) VALUES (?,?,'{}'),(?,?,'{}')",
      [storedToken(ownerBearer), "owner", storedToken(userBearer), account.id])
    const tokenOnly = { token: issued.access_token }
    const introspectAs = (token, status) => second("/introspect", {
      method: "POST", form: tokenOnly, headers: bearer(token), status,
    })
    assert.equal((await introspectAs("admin-token", 200)).data.active, true)
    assert.equal((await introspectAs(ownerBearer, 200)).data.active, true)
    await introspectAs(userBearer, 401)

    const renewed = await once("concurrent refresh", send => redeem(send, refresh(issued.refresh_token)))
    assert.equal((await inspect(second, renewed.access_token)).sid, live.sid)
    const grants = await sql("SELECT kind FROM core_oidc_grants WHERE sid=?", [live.sid])
    assert.deepEqual(grants.map(row => row.kind), ["refresh"])

    await first("/auth/logout", { method: "POST", body: {}, headers: migratedSession, status: 200 })
    // No wait or subsequent write should be required to see the revocation on the other Worker.
    assert.deepEqual(await inspect(second, renewed.access_token), { active: false })
    assert.deepEqual(await inspect(second, issued.access_token), { active: false })
    assert.equal((await redeem(second, refresh(renewed.refresh_token), 400)).data.error, "invalid_grant")
    await second("/api/auth/me", { headers: migratedSession, status: 401 })
    assert.deepEqual(await sql("SELECT kind FROM core_oidc_grants WHERE sid=?", [live.sid]), [])
  })

  await t.test("new sessions, preferences and role changes are visible to another Worker", async t => {
    const { response: page } = await first("/", { status: 200 })
    assert.match(page.headers.get("Content-Type"), /^text\/html/)
    await first("/auth/login", { method: "POST", body: { username: account.username, password: "wrong" }, status: 401 })
    const browser = await login(first)
    const { data: me } = await second("/api/auth/me", { headers: browser, status: 200 })
    assert.deepEqual([me.authenticated, me.user.id, me.user.apps.vibe], [true, account.id, "developer"])
    await first("/api/users", { headers: browser, status: 403 })
    await first("/api/profile/theme", { method: "PUT", body: { theme_preference: "dark" }, headers: browser, status: 200 })
    const { data: theme } = await second("/api/profile/theme", { headers: browser, status: 200 })
    assert.equal(theme.theme_preference, "dark")

    const issued = (await redeem(first, await authorize(second, browser), 200)).data
    const baseline = await inspect(second, issued.access_token)
    assert.equal(baseline.theme_preference, "dark")
    await t.test("indexed introspection reads chunked records and rejects incomplete data", async () => {
      await first("/api/mfa/policy", { method: "PUT", body: { mode: "optional" }, headers: admin, status: 200 })
      const { response: ownerLogin } = await first("/auth/login", { method: "POST", status: 200,
        body: { username: "owner", password: ownerPassword } })
      const ownerSid = coreCookie(ownerLogin).split("=")[1].split(".")[0]
      const ownerBaseline = await inspect(second, ownerSid)
      assert.equal(ownerBaseline.active, true)
      const cleanup = []
      async function split(table, field, where, params = []) {
        const [row] = await sql(`SELECT ${field} AS encoded FROM ${table} WHERE ${where}`, params)
        assert.ok(typeof row?.encoded === "string" && row.encoded.length > 1, `${table}.${field} fixture must exist`)
        const { encoded } = row
        const objectHash = createHash("sha256").update(randomUUID()).digest("hex")
        const mid = Math.floor(encoded.length / 2)
        const update = `UPDATE ${table} SET ${field}=?,revision=revision+1 WHERE ${where}`
        cleanup.push(async () => {
          await sql(update, [encoded, ...params])
          await sql("DELETE FROM core_object_chunks WHERE object_hash=?", [objectHash])
        })
        await sql("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,0,?),(?,1,?)",
          [objectHash, encoded.slice(0, mid), objectHash, encoded.slice(mid)])
        await sql(update, [`chunks:${objectHash}:2`, ...params])
        return objectHash
      }
      try {
        await split("core_oidc_clients", "data", "client_id=?", [clientId])
        await split("core_secrets", "value", "key_hash=?", [createHash("sha256").update("idp_key").digest("hex")])
        await split("core_sessions", "data", "sid=?", [baseline.sid])
        await split("core_users", "data", "id=?", [account.id])
        await split("core_owner", "data", "id=1")
        await split("core_settings", "value", "scope='global' AND owner_id='' AND k='mfa_policy'")
        const preferences = await split("core_settings", "value", "scope='user' AND owner_id=? AND k='preferences'", [account.id])
        const actual = await inspect(second, issued.access_token)
        assert.deepEqual([actual.active, actual.sub, actual.app_role, actual.theme_preference], [true, account.id, "developer", "dark"])
        assert.equal((await inspect(second, ownerSid)).sub, ownerBaseline.sub)
        await sql("DELETE FROM core_object_chunks WHERE object_hash=? AND part=1", [preferences])
        const incomplete = await second("/introspect", { method: "POST", form: { ...form, token: issued.access_token }, status: 503 })
        assert.deepEqual(incomplete.data, unavailable)
      } finally {
        for (const restore of cleanup.reverse()) await restore()
      }
    })
    await first("/api/users/sam", { method: "PATCH", body: { vibe_role: "viewer" }, headers: admin, status: 200 })
    const live = await inspect(second, issued.access_token)
    assert.deepEqual([live.active, live.app_role], [true, "viewer"])
    await first("/api/users/sam", { method: "PATCH", body: { active: false }, headers: admin, status: 200 })
    assert.deepEqual(await inspect(second, issued.access_token), { active: false })
  })

  await t.test("GitHub callbacks exchange each saved flow once and require current owner settings", async () => {
    const begin = async () => {
      const { response } = await first("/auth/github/login", { status: 302 })
      const location = new URL(response.headers.get("Location"))
      assert.equal(location.origin + location.pathname, "https://github.com/login/oauth/authorize")
      assert.equal(location.searchParams.get("client_id"), github.id)
      assert.equal(location.searchParams.get("redirect_uri"), origin + "/auth/github/callback")
      const state = location.searchParams.get("state"), cookie = cookies(response).find(value => value.startsWith("gh_flow="))
      assert.ok(state && cookie)
      return { path: "/auth/github/callback?" + new URLSearchParams({ code: randomUUID(), state }), headers: { Cookie: cookie } }
    }
    const flow = await begin()
    const { response: missing } = await second(flow.path, { status: 302 })
    assert.equal(missing.headers.get("Location"), "/?oauth=error")
    const { response: continuation } = await second(flow.path, { headers: flow.headers, status: 200 })
    assert.match(continuation.headers.get("Content-Type"), /^text\/html/)
    assert.deepEqual([exchanges, profileReads], [0, 0])
    const callbacks = await Promise.all([first, second].map(send =>
      send(flow.path, { method: "POST", body: {}, headers: flow.headers, status: 302 })))
    assert.deepEqual(callbacks.map(({ response }) => response.headers.get("Location")).sort(), ["/", "/?oauth=error"])
    assert.deepEqual([exchanges, profileReads], [1, 1])
    assert.deepEqual(await sql("SELECT id FROM core_auth_flows WHERE kind='gh_flow'"), [])
    const signedIn = callbacks.find(({ response }) => response.headers.get("Location") === "/")
    const { data: profile } = await second("/api/auth/me", { status: 200, headers: { Cookie: coreCookie(signedIn.response) } })
    assert.equal(profile.user.id, "owner")

    const staleFlow = await begin()
    duringExchange = () => second("/api/auth/providers", { method: "POST", headers: ownerBrowser, status: 200,
      body: { github: { ...github, user: "Another" } } })
    const { response: stale } = await first(staleFlow.path, { method: "POST", body: {}, headers: staleFlow.headers, status: 302 })
    assert.equal(stale.headers.get("Location"), "/?oauth=error")
    assert.equal(coreCookie(stale), undefined)
    assert.deepEqual([exchanges, profileReads], [2, 2])
  })

  await t.test("the last password attempt is reserved by only one Worker", async () => {
    const ip = "192.0.2.80", path = "/auth/login", now = Date.now()
    const id = createHash("sha256").update(JSON.stringify(["core", ip, path])).digest("hex")
    await sql("INSERT INTO core_auth_flows (kind,id,data,expires_at) VALUES (?,?,?,?)", ["auth-attempts", id,
      JSON.stringify(Array(19).fill(now)), now + 900_000])
    const attempts = await Promise.all([first, second].map(send => send(path, { method: "POST", headers: { "CF-Connecting-IP": ip },
      body: { username: account.username, password: "wrong" } })))
    assert.deepEqual(attempts.map(({ response }) => response.status).sort(), [401, 429])
    assert.equal(attempts.find(({ response }) => response.status === 429).data.code, "RATE_LIMITED")
  })

  await t.test("MFA challenges and one-time QR codes work across Workers", async () => {
    const { data: policy } = await first("/api/mfa/policy", { headers: admin, status: 200 })
    assert.equal(policy.policy.mode, "optional")
    const mfa = "/api/users/owner/mfa"
    const { data: challenge } = await first(mfa + "/challenge", { method: "POST", status: 200, headers: admin,
      body: { purpose: "enroll", type: "totp" } })
    assert.ok(challenge.challenge_id)
    const { data: enrolled } = await second(mfa, { method: "POST", status: 200, headers: admin,
      body: { challenge_id: challenge.challenge_id, code: totp(challenge.secret) } })
    assert.equal(enrolled.method.type, "totp")
    const { data: saved } = await first(mfa, { status: 200, headers: admin })
    assert.deepEqual(saved.methods.map(method => method.id), [enrolled.method.id])
    assert.equal(saved.methods[0].secret, undefined)

    const { data: sso } = await first("/api/auth/sso/providers", { status: 200 })
    assert.deepEqual(sso, { sso_broker_enabled: false, providers: [] })

    await first("/api/users/sam", { method: "PATCH", body: { active: true }, headers: admin, status: 200 })
    const browser = await login(first)
    const { data: linked } = await second("/api/auth/qr/create", { method: "POST", status: 200, headers: browser, body: { mode: "link" } })
    const code = new URL(linked.qrUri).searchParams.get("code")
    assert.ok(code)
    const results = await Promise.all([first, second].map(send =>
      send("/api/auth/qr/redeem", { method: "POST", body: { code, clientId: "vibe-mobile" } })))
    assert.deepEqual(results.map(({ response }) => response.status).sort(), [200, 400])
    const { data: linkedSession } = results.find(({ response }) => response.status === 200)
    assert.equal(linkedSession.coreUrl, origin)
    assert.ok(linkedSession.tokens.accessToken)
  })
})
