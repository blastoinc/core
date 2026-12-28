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
    fetch: (request, env, ctx) => worker.fetch(request, named(env), ctx),
    scheduled: (event, env, ctx) => worker.scheduled(event, named(env), ctx),
  }`

async function pair(t, backend, { ttl = "5", admin, mail, workspaceExecutor, outbound, extraBindings = {}, r2 = true } = {}) {
  const mysql = backend === "mysql"
  const shared = name => ({
    name, modules: [...(mysql ? [{ type: "ESModule", path: "entry.js", contents: renamed }] : []), ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, ...(r2 ? { r2Buckets: { STORAGE_BUCKET: "core" } } : {}), ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
    ...(workspaceExecutor ? { serviceBindings: { FOREMAN_WORKSPACE_EXECUTOR: workspaceExecutor } } : {}),
    outboundService: async request => {
      const answer = await outbound?.(request)
      if (answer) return answer
      // The mail provider keeps what it was asked to send.
      if (mail && request.url === "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send")
        return (mail.push(await request.json()), Response.json({ success: true }))
      // Blasto Admin is down when a test says so, and counts who asked.
      if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
      return checkin(request) ?? Response.error()
    },
  })
  // A lease of five seconds: long enough for a slow machine to freeze Core first, and short enough to wait for.
  const bindings = { ...licenseEnv, ...extraBindings, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: mysql ? "hyperdrive_mysql" : "d1",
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
  const call = (method, step, body, send = object) =>
    send("/api/migration/" + step, { method, body: method === "POST" ? body ?? {} : undefined, headers: { "X-Blasto-Migration-Secret": secret } })
  const run = async (...args) => {
    const lines = []
    return { code: await migrate(options(["--target", backend, ...args]), call, { log: line => lines.push(line), wait: () => sleep(20) }), lines }
  }
  const tick = async (name = "database") => (await mf.getWorker(name)).scheduled({ cron: "* * * * *" })
  const mark = async () => (await sql("SELECT v FROM core_meta WHERE k='moved'")).map(row => JSON.parse(row.v))
  const raw = async (name, path, init) => (await mf.getWorker(name)).fetch("https://core.test" + path, init)
  const bucket = () => mf.getR2Bucket("STORAGE_BUCKET", "object")
  return { object, database, unknown, late, stale, call, run, sql, tick, mark, raw, bucket }
}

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
