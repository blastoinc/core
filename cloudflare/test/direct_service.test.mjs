// The Worker answering from the database, beside the same Worker answering from the Durable
// Object. Both run in one Miniflare and share the Durable Object, the database and the object
// store, as two deployments of one Core would. On MySQL this file writes rows with fixed keys, so
// it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Miniflare, Response } from "miniflare"
import { backends, secret } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { directWorker, fixtureSql, origin, pair, providerGate, unavailable } from "./fixtures/service.mjs"
import { checkin, licenseEnv, signed } from "./licensed.mjs"

const machine = "ab".repeat(32)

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

for (const [backend, skip] of backends) test("container lifecycle dispatches after commit on " + backend, { skip }, async t => {
  let first = true, sql, launchPayload
  const calls = []
  const container = async request => {
    const operation = new URL(request.url).pathname, { id, values } = await request.json()
    const name = "local-container", launched = operation === "/launch"
    const [node] = await sql("SELECT revoked FROM core_nodes WHERE id=?", [name])
    const [state] = await sql("SELECT status FROM core_containers WHERE node_id=?", [name])
    assert.equal(Number(node.revoked), launched ? 0 : 1)
    assert.ok(launched ? ["starting", "failed"].includes(state.status) : state.status === "stopping")
    if (launched) {
      assert.equal(values.BLASTO_NODE_ID, name)
      const token = values.BLASTO_NODE_WORKER_TOKEN
      const rows = await sql("SELECT value FROM core_secrets WHERE kind='container_launch'")
      const outbox = await sql("SELECT payload FROM core_outbox WHERE topic='container-launch'")
      assert.equal(rows.length, 1)
      assert.ok(!JSON.stringify(rows).includes(token))
      assert.equal(outbox.length, 1)
      launchPayload = outbox[0].payload
      assert.ok(JSON.parse(launchPayload).sealed)
      assert.ok(token && !launchPayload.includes(token))
      assert.ok(!JSON.stringify(await sql("SELECT data FROM core_node_tokens WHERE node_id=?", [name])).includes(token))
    }
    calls.push({ operation, id })
    if (launched && first) { first = false; return new Response(null, { status: 503 }) }
    return new Response(null, { status: 204 })
  }
  const pair_ = await pair(t, backend, { container })
  sql = pair_.sql
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_outbox", "core_containers"])
    await sql("DELETE FROM " + table)
  const moved = await pair_.run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  assert.deepEqual((await pair_.mark()).map(row => row.state), ["verified"], moved.lines.join("\n"))
  const route = "/api/nodes/container", body = { name: "local-container", providers: ["openrouter"], labels: ["fixture"] }
  const send = (path, input = {}) => pair_.database(path, { method: "POST", body: input })
  const submitted = await send(route, body)
  assert.equal(submitted.body.status, "starting", JSON.stringify(submitted.body))
  const state = async () => (await sql("SELECT status FROM core_containers WHERE node_id=?", [body.name]))[0]?.status
  const waitFor = async expected => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await state() === expected) return
      await sleep(50)
    }
    assert.equal(await state(), expected)
  }
  await waitFor("failed")
  await sql("UPDATE core_outbox SET lease_until=0 WHERE topic='container-launch'")
  await Promise.all([pair_.tick(), pair_.tick(), pair_.tick()])
  await waitFor("running")
  assert.deepEqual(await sql("SELECT value FROM core_secrets WHERE kind='container_launch'"), [])
  // A delayed duplicate no longer has launch arguments and must not start a second container.
  const duplicate = randomUUID()
  await sql("INSERT INTO core_outbox (id,topic,dedupe_key,status,due_at,attempts,payload) VALUES (?,'container-launch',?,'pending',0,0,?)",
    [duplicate, duplicate, launchPayload])
  await pair_.tick()
  assert.deepEqual(await sql("SELECT id FROM core_outbox WHERE id=?", [duplicate]), [])
  assert.equal((await send("/api/nodes/local-container/revoke")).status, 200)
  await waitFor("stopped")
  assert.deepEqual(calls.map(row => row.operation), ["/launch", "/launch", "/stop"])
  assert.equal(new Set(calls.map(row => row.id)).size, 1)
  const unbound = await pair_.late(route, { method: "POST", body: { ...body, name: "setup-only-container" } })
  assert.equal(unbound.body.status, "setup_required")
  assert.equal((await pair_.late("/api/nodes/setup-only-container/revoke", { method: "POST", body: {} })).status, 200)
  assert.deepEqual(await sql("SELECT node_id FROM core_containers WHERE node_id=?", ["setup-only-container"]), [])
})

function totp(secret) {
  const bits = [...secret].map(char => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0")).join("")
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))).update(counter).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0")
}

async function intakeFixture(t, backend, telemetryStream = false) {
  const fixture = await pair(t, backend, { ttl: "120", telemetryStream, httpDispatch: true })
  if (backend === "mysql") {
    for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await fixture.sql("DELETE FROM " + table)
    await fixture.sql("DELETE FROM core_telemetry WHERE owner_user_id IN (?,?)", ["file-peer", "owner"])
  }
  return fixture
}

async function verifyIntakeMove(run) {
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
}

for (const [backend, skip] of backends) test("intake integration files on " + backend, { skip, timeout: 120_000 }, async t => {
  const { request, run, database } = await intakeFixture(t, backend)
  const headers = { Authorization: "Bearer admin-token" }
  const bytes = new Uint8Array([0, 42, 127, 128, 255]), path = "/api/files/folder/example.bin"
  const original = await request("object"), selected = await request("database")
  assert.equal((await original(path, { method: "PUT", headers, body: bytes })).status, 200)
  await verifyIntakeMove(run)
  const send = (url, method = "GET", body, extra = {}) => selected(url, { method, body, headers: { ...headers, ...extra } })
  const config = (await database("/api/storage/config")).body.config
  assert.equal(config.database, backend === "mysql" ? "hyperdrive" : "d1")
  if (backend === "mysql") assert.equal(config.dialect, "mysql")
  assert.equal((await database("/api/storage/test", { method: "POST", body: {} })).status, 200)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: { ...config, prefix: "fixture" } })).status, 200)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: { ...config, database: "durable_object" } })).status, 409)
  const other = backend === "mysql" ? { database: "d1" } : { database: "hyperdrive", dialect: "mysql" }
  assert.equal((await database("/api/storage/test", { method: "POST", body: { config: { ...config, ...other } } })).status, 409)
  assert.equal((await database("/api/storage/config", { method: "PUT", body: config })).status, 200)
  assert.deepEqual(await (await send("/api/files")).json(), { keys: ["folder/example.bin"] })
  assert.deepEqual(new Uint8Array(await (await send(path)).arrayBuffer()), bytes)
  assert.equal((await send(path, "GET", undefined, { "X-Blasto-User-Id": "file-peer" })).status, 404)
  assert.equal((await send(path, "PUT", new Uint8Array([3, 4]))).status, 200)
  assert.deepEqual(new Uint8Array(await (await send(path)).arrayBuffer()), new Uint8Array([3, 4]))
  assert.equal((await send(path, "DELETE")).status, 200)
  assert.equal((await send(path)).status, 404)
})

for (const [backend, skip] of backends) test("intake integration attachment on " + backend, { skip, timeout: 120_000 }, async t => {
  const progress = stage => { if (process.env.CI === "true") console.log(backend + " intake attachment " + stage) }
  const { run, database, late, request } = await intakeFixture(t, backend)
  await verifyIntakeMove(run)
  progress("uploading through the database Worker")
  const fixtureImage = Buffer.alloc(5 * 1024 * 1024, 241)
  Buffer.from("89504e470d0a1a0a", "hex").copy(fixtureImage)
  const feature = await database("/v1/intake/features", { method: "POST", body: { description: "Preserve a fixture attachment",
    attachments: [{ name: "screen.png", content_type: "image/png", base64: fixtureImage.toString("base64") }] } })
  assert.equal(feature.status, 200, JSON.stringify(feature.body))
  const attachment = feature.body.item.attachments[0]
  assert.match(attachment.key, /^intake\//)
  progress("verifying the object written by the outbox")
  const read = await request("database")
  let image
  for (let attempt = 0; !image && attempt < 200; attempt++) {
    const result = await read("/__core-fixture/intake-object?key=" + encodeURIComponent(attachment.key))
    if (result.status === 200) image = await result.json()
    else {
      assert.equal(result.status, 404)
      await sleep(50)
    }
  }
  assert.deepEqual(image, { contentType: "image/png", size: fixtureImage.length, digest: createHash("sha256").update(fixtureImage).digest("hex") })
  progress("reading the feature from a fresh Worker")
  const stored = await late("/api/intake/feature-requests")
  assert.equal(stored.status, 200)
  assert.equal(stored.body.items[0].id, feature.body.item.id)
})

for (const [backend, skip] of backends) test("intake integration checkpoints on " + backend, { skip, timeout: 120_000 }, async t => {
  const { run, database, sql } = await intakeFixture(t, backend)
  await verifyIntakeMove(run)
  const token = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body.token
  assert.equal((await database("/api/nodes/register", { method: "POST", token, body: { node_id: "checkpoint-node", providers: ["codex"] } })).status, 200)
  assert.equal((await database("/api/tasks/submit", { method: "POST", body: { id: "checkpoint-fixture", prompt: "Save progress" } })).status, 200)
  const claimed = await database("/api/nodes/checkpoint-node/claim", { method: "POST", token, body: {} })
  assert.equal(claimed.body.task.task_id, "checkpoint-fixture")
  // An unavailable chunk of historical audit data must not stall reporting.
  // An overlapping stream must still add exactly one new audit entry.
  const pointer = "chunks:" + "a".repeat(64) + ":1"
  const audit = () => sql("SELECT id,data FROM core_audit WHERE kind='trust' AND user_id='owner' ORDER BY id")
  await sql("INSERT INTO core_audit (user_id,kind,created_at,data) VALUES ('owner','trust',?,?)", [Date.now(), pointer])
  try {
    const before = await audit(), lease = claimed.body.lease_id
    const body = { lease_ids: [lease], streams: { [lease]: [{ type: "tool_call", name: "fixture" }] } }
    for (let report = 0; report < 2; report++) {
      const heartbeat = await database("/api/nodes/checkpoint-node/heartbeat", { method: "POST", token, body })
      assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.body))
      assert.deepEqual(heartbeat.body.lease_ids, [lease])
    }
    const after = await audit()
    assert.deepEqual(after.slice(0, -1), before)
    assert.equal(JSON.parse(after.at(-1).data).action, "tool.call")
  } finally {
    await sql("DELETE FROM core_audit WHERE kind='trust' AND user_id='owner' AND data=?", [pointer])
  }
  const scope_id = "default:checkpoint-fixture", checkpoint = "/api/state/checkpoints"
  const data = { scope_id, lease_id: claimed.body.lease_id, diff: "Progress survives a retry." }
  assert.equal((await database(checkpoint, { method: "POST", token, body: { ...data, lease_id: "incorrect" } })).status, 401)
  const saved = await database(checkpoint, { method: "POST", token, body: data })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const latest = checkpoint + "/" + scope_id + "/latest"
  assert.deepEqual((await database(latest, { token })).body.diff, data.diff)
  assert.equal((await database(latest, { headers: { "X-Blasto-User-Id": "file-peer" } })).status, 404)
})

for (const [backend, skip] of backends) test("intake integration telemetry on " + backend, { skip, timeout: 120_000 }, async t => {
  const { raw, request, sql, run, object, database, late } = await intakeFixture(t, backend, true)
  const selected = await request("database")
  const headers = { Authorization: "Bearer admin-token" }, telemetryOwners = ["file-peer", "owner"]
  const telemetryPath = "/api/intake/telemetry"
  const error = { message: "Failed for private@example.test", exception_class: "FixtureError", status_code: 500 }
  const upload = { method: "POST", body: { events: [error] } }
  const lock = "intake:owner", revision = () => sql("SELECT revision FROM core_locks WHERE name=?", [lock])
  await sql("DELETE FROM core_locks WHERE name=?", [lock])
  assert.equal((await object(telemetryPath, upload)).body.item.occurrences, 1)
  await verifyIntakeMove(run)
  assert.deepEqual(await revision(), [])
  const [first, second] = await Promise.all([database(telemetryPath, upload), late(telemetryPath, upload)])
  assert.deepEqual([first.status, second.status], [200, 200])
  assert.deepEqual([first.body.item.occurrences, second.body.item.occurrences].sort(), [2, 3])
  assert.equal(Number((await revision())[0].revision), 2)
  const peer = await database(telemetryPath, { ...upload, headers: { "X-Blasto-User-Id": "file-peer" } })
  assert.equal(peer.body.item.occurrences, 1)
  const batches = await sql("SELECT owner_user_id,payload FROM core_telemetry WHERE owner_user_id IN (?,?) ORDER BY owner_user_id,id", telemetryOwners)
  assert.deepEqual(batches.map(row => row.owner_user_id), [...telemetryOwners, "owner"])
  assert.ok(batches.every(row => !row.payload.includes("private@example.test")))

  const token = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body.token
  assert.equal((await database("/api/nodes/register", { method: "POST", token, body: { node_id: "checkpoint-node", providers: ["codex"] } })).status, 200)
  assert.equal((await database("/api/tasks/submit", { method: "POST", body: { id: "checkpoint-fixture", prompt: "Save progress" } })).status, 200)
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
    const result = await selected(telemetryPath, { method: "POST", body: JSON.stringify({ events }),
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
  const quotaDenied = await database(telemetryPath, { method: "POST", body: { events: Array.from({ length: 25 }, (_, i) =>
    ({ message: "Free quota fixture " + i, exception_class: "FixtureError", status_code: 503 })) },
    headers: { "X-Blasto-User-Id": freeOwner } })
  assert.equal(quotaDenied.status, 402, JSON.stringify(quotaDenied.body))
  assert.equal(quotaDenied.body.code, "FREE_PREMIUM_LIMIT")
  assert.deepEqual(await sql("SELECT id FROM core_telemetry WHERE owner_user_id=?", [freeOwner]), [])

  const fullUser = "telemetry-fixture-" + crypto.randomUUID()
  const bucket = "telemetry:" + createHash("sha256").update(fullUser).digest("hex")
  const start = Math.floor(Date.now() / 10_000) * 10_000
  await sql("INSERT INTO core_rate_limits (bucket,window_start,count) VALUES (?,?,20),(?,?,20)", [bucket, start, bucket, start + 10_000])
  const denied = await raw("stale", telemetryPath, { method: "POST", body: "{}", headers: { ...headers,
    "Content-Type": "application/json", "X-Blasto-User-Id": fullUser, "X-Fixture-Telemetry-Stream": "1" }, signal: AbortSignal.timeout(30_000) })
  assert.equal(denied.status, 429)
  assert.equal(denied.headers.get("X-Fixture-Body-Read"), "false")
})

for (const [backend, skip] of backends) test("Core update commits its deployment record before dispatch on " + backend, { skip, timeout: 120_000 }, async t => {
  const provider = providerGate(t)
  const note = stage => { if (process.env.CI === "true") console.log(backend + " Core update fixture " + stage) }
  let launches = 0
  const outbound = async request => {
    if (request.url.endsWith("/releases/latest")) {
      note("release read")
      return Response.json({ tag_name: "v999.0.0" })
    }
    if (request.url !== "https://deploy.test/fixture") return
    launches++
    note("deployment request received")
    await provider.arrive(request.method)
    note("deployment response released")
    return Response.json({ ok: true })
  }
  const { database, late, run, sql } = await pair(t, backend, { outbound, httpDispatch: true,
    extraBindings: { CORE_RELEASES_TOKEN: "fixture-releases-token", CORE_DEPLOY_HOOK_URL: "https://deploy.test/fixture" } })
  for (const table of TABLES) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const start = send => send("/api/update", { method: "POST", body: {} })
  const launched = await provider.during(() => start(database), async method => {
    const [row] = await sql("SELECT data FROM core_components WHERE id='update'")
    assert.equal(JSON.parse(row.data).state, "running")
    const audit = await sql("SELECT data FROM core_audit WHERE user_id='owner' AND kind='trust'")
    assert.ok(audit.map(entry => JSON.parse(entry.data)).some(entry =>
      entry.action === "deploy.prod" && entry.decision === "allow" && entry.outputs.committed === true))
    assert.equal(method, "POST")
    note("deployment and Trust records verified before the provider reply")
    const second = await start(late)
    assert.equal(second.status, 409, JSON.stringify(second.body))
    note("another Worker refused the overlapping update")
  })
  assert.equal(launched.status, 200, JSON.stringify(launched.body))
  assert.equal(launches, 1)
  assert.equal((await database("/api/update/status")).body.state, "running")
})

for (const [backend, skip] of backends) test("Core update reconciles a workflow run observed during dispatch on " + backend, { skip, timeout: 120_000 }, async t => {
  const provider = providerGate(t)
  const note = stage => { if (process.env.CI === "true") console.log(backend + " workflow fixture " + stage) }
  const repository = "fixture/core", workflow = "/repos/" + repository + "/actions/workflows/deploy-cloudflare.yml"
  const runUrl = "https://github.com/" + repository + "/actions/runs/2"
  let launches = 0, readable = false
  const outbound = async request => {
    const { pathname } = new URL(request.url)
    if (pathname === "/repos/blastoinc/core/releases/latest") {
      note("release read")
      return Response.json({ tag_name: "v999.0.0" })
    }
    if (pathname === workflow + "/runs") {
      note(readable ? "workflow list read" : "workflow list refused")
      if (!readable) return new Response(null, { status: 403 })
      return Response.json({ workflow_runs: launches ? [{ id: 2, status: "in_progress" }, { id: 1 }] : [{ id: 1 }] })
    }
    if (pathname !== workflow + "/dispatches") return
    assert.equal(request.method, "POST")
    assert.equal(request.headers.get("Authorization"), "Bearer fixture-workflow-token")
    launches++
    note("dispatch received")
    await provider.arrive()
    note("dispatch response released")
    return new Response(null, { status: 204 })
  }
  const { database, late, run, sql } = await pair(t, backend, { outbound, httpDispatch: true,
    extraBindings: { CORE_RELEASES_TOKEN: "fixture-releases-token", CORE_UPDATE_REPO: repository } })
  for (const table of TABLES) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const connected = await database("/api/connections", { method: "POST", body: { provider: "github", token: "fixture-workflow-token" } })
  assert.equal(connected.status, 200, JSON.stringify(connected.body))
  note("workflow credential configured in the database Worker")
  const start = () => database("/api/update", { method: "POST", body: {} })
  const failed = await start()
  assert.deepEqual([failed.status, failed.body.state, launches], [200, "failed", 0])
  assert.equal((await late("/api/update/status")).body.state, "failed")
  note("pre-dispatch failure recorded")
  readable = true
  const launched = await provider.during(start, async () => {
    const reported = await late("/api/update/status")
    assert.equal(reported.status, 200, JSON.stringify(reported.body))
    assert.equal(reported.body.run_url, runUrl)
    note("second Worker recorded the run")
  })
  assert.equal(launched.status, 200, JSON.stringify(launched.body))
  assert.equal(launched.body.state, "running")
  assert.equal(launched.body.run_url, runUrl)
  assert.equal(launches, 1)
  const [row] = await sql("SELECT data FROM core_components WHERE id='update'")
  const job = JSON.parse(row.data)
  assert.deepEqual([job.after, job.run_id, job.run_url], [1, 2, runUrl])
})

for (const [backend, skip] of backends) test("component updates commit their lease before contacting the adapter on " + backend, { skip, timeout: 120_000 }, async t => {
  const provider = providerGate(t)
  const note = stage => { if (process.env.CI === "true") console.log(backend + " component fixture " + stage) }
  const calls = []
  const outbound = async request => {
    if (new URL(request.url).hostname !== "component.test") return
    const action = new URL(request.url).pathname.split("/").at(-1)
    const payload = await request.json()
    calls.push(action)
    note(action + " request received")
    await provider.arrive({ action, payload })
    return Response.json({ ok: true, snapshot_id: "fixture-backup", version: "1.0.0", schema_version: 0 })
  }
  const { database, late, run, sql, tick } = await pair(t, backend, { outbound, httpDispatch: true,
    extraBindings: { BLASTO_UPDATE_ADAPTERS: JSON.stringify({ core: { url: "https://component.test", current_version: "1.0.0" } }) } })
  const verifyLease = async ({ action, payload }) => {
    const [row] = await sql("SELECT expires_at,data FROM core_components WHERE id='component-updates'")
    assert.ok(Number(row.expires_at) > Date.now())
    const stored = JSON.parse(row.data)
    assert.equal(stored.active.component, "core")
    assert.equal(payload.lease, stored.active.id)
    if (action === "restore") {
      assert.equal(payload.snapshot_id, "fixture-backup")
      const audit = await sql("SELECT data FROM core_audit WHERE user_id='owner' AND kind='trust'")
      assert.ok(audit.map(entry => JSON.parse(entry.data)).some(entry =>
        entry.action === "deploy.prod" && entry.decision === "allow" && entry.outputs.committed === true))
    }
    note(action + " lease verified before the adapter reply")
  }
  for (const table of TABLES) await sql("DELETE FROM " + table)
  assert.equal((await run("--skip-backup")).code, 0)
  const endpoint = "/api/recovery/snapshots", settings = { method: "POST", body: { component: "core" } }
  assert.equal((await database("/api/recovery/status")).body.active, null)
  assert.equal((await database(endpoint, { ...settings, token: "invalid" })).status, 401)
  const result = await provider.during(() => database(endpoint, settings), async call => {
    assert.equal(call.action, "snapshot")
    await verifyLease(call)
    assert.equal((await late(endpoint, settings)).status, 409)
  })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.ok, true)
  assert.deepEqual(calls, ["snapshot"])

  const restored = await provider.during(() => database("/api/recovery/restore", { method: "POST", body: {
    component: "core", snapshot_id: result.body.snapshot_id,
  } }), async call => {
    assert.equal(call.action, "restore")
    await verifyLease(call)
  })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  assert.equal(restored.body.ok, true)
  assert.deepEqual(calls, ["snapshot", "restore"])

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

for (const [backend, skip] of backends) test("trust stops scope commands and updates read selected rows on " + backend, { skip, timeout: 120_000 }, async t => {
  let requested = 0
  const { database, late, run, sql } = await pair(t, backend, { ttl: "120", httpDispatch: true,
    extraBindings: { CORE_RELEASES_TOKEN: "fixture-read-token" },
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
  const stored = JSON.parse(saved.data.slice("r2:".length)), key = stored.key
  const newest = values[first.body.seq === 3 ? 0 : 1]
  assert.equal((await late(frame)).body.frame_data_url === newest, true)
  assert.equal((await database(path + "/frame?workspace=r2-frame-b")).status, 404)
  const objects = (await store.list({ prefix })).objects.map(row => row.key)
  assert.equal(objects.length, 2)
  assert.ok(objects.includes(key))
  assert.equal((await sql("SELECT object_hash FROM core_object_chunks WHERE object_hash=?",
    [createHash("sha256").update("remote-frame:" + id).digest("hex")])).length, 0)

  const pointTo = data => sql("UPDATE core_remote_frames SET data=? WHERE session_id=?", ["r2:" + JSON.stringify(data), id])
  await pointTo({ ...stored, sha: "invalid" })
  assert.equal((await late(frame)).status, 503)
  const past = String(Date.now() - 1000).padStart(16, "0")
  await pointTo({ ...stored, key: prefix + past + "/" + key.split("/").at(-1) })
  const expired = await late(frame)
  assert.equal(expired.status, 200)
  assert.equal(expired.body.seq, Number(saved.seq))
  assert.equal(expired.body.frame_data_url, undefined)
  await pointTo(stored)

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

for (const [backend, skip] of backends) test("workspace execution commits before dispatch on " + backend, { skip, timeout: 120_000 }, async t => {
  let query, calls = 0
  const workspaceExecutor = async request => {
    const record = await request.json()
    const [row] = await query("SELECT data FROM core_workspaces WHERE id=?", [record.workspace_id])
    const workspace = JSON.parse(row.data)
    const command = workspace.commands.find(command => command.id === record.id)
    assert.equal(command.status, "running")
    assert.equal("env" in command, false)
    assert.deepEqual(record.env, { LANG: "C" })
    calls++
    if (calls === 2) return new Response(null, { status: 502 })
    if (calls === 3) {
      workspace.owner_user_id = "another-owner"
      await query("UPDATE core_workspaces SET owner_user_id=?,data=?,revision=revision+1 WHERE id=?",
        [workspace.owner_user_id, JSON.stringify(workspace), record.workspace_id])
    }
    return Response.json({ exit_code: 0, stdout: "fixture", stderr: "" })
  }
  const { database, run, sql } = await pair(t, backend, { workspaceExecutor, httpDispatch: true })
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
  assert.equal((await database(path + "/exec", request)).status, 409)
  const [row] = await sql("SELECT data FROM core_workspaces WHERE id=?", [created.body.workspace_id])
  const reowned = JSON.parse(row.data)
  assert.equal(reowned.owner_user_id, "another-owner")
  assert.deepEqual(reowned.commands.map(command => command.status), ["completed", "failed", "running"])
  assert.equal(calls, 3)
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
  await sql("INSERT INTO core_meta (k,v) VALUES ('legacy_object_id',?),('moved',?)", [
    JSON.stringify("fixture"), JSON.stringify({ state: "verified", frozen_at: Date.now(), object_id: "fixture" })])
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
    // The worker takes a job and is not heard from again. Its heartbeat keeps setup time out of the lease check.
    assert.equal((await object("/api/nodes/d-old/heartbeat", { method: "POST", token: old, body: {} })).status, 200)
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

  await t.test("a heartbeat reads its own node and active leases", async () => {
    const id = "heartbeat-scope-fixture", now = Date.now()
    const token = (await database("/api/nodes/tokens", { method: "POST", body: {} })).body.token
    assert.equal((await database("/api/nodes/register", { method: "POST", token,
      body: { node_id: "scope-worker", providers: ["codex"] } })).status, 200)
    await sql("INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,data) " +
      "VALUES ('default',?,'owner','owner','waiting',?,?,'unrelated payload')", [id, now, now])
    try {
      // The ordinary worker path has no reason to deserialize an unclaimed job or another node.
      const result = await database("/api/nodes/scope-worker/heartbeat", { method: "POST", token, body: {} })
      assert.equal(result.status, 200, JSON.stringify(result.body))
    } finally {
      await sql("DELETE FROM core_jobs WHERE project_id='default' AND task_id=?", [id])
    }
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

  await t.test("unsupported methods and unknown routes cannot mutate the database", async () => {
    const before = await sql("SELECT task_id, status, revision FROM core_jobs ORDER BY task_id")
    for (const [path, request] of [["/api/unknown", { method: "POST", body: {} }],
      ["/api/control", { method: "DELETE" }], ["/api/jobs/d-1", { method: "DELETE" }]])
      assert.deepEqual(await database(path, request), { status: 503, retry: "5", body: unavailable }, path)
    assert.deepEqual(await sql("SELECT task_id, status, revision FROM core_jobs ORDER BY task_id"), before)
  })

  await t.test("hourly archiving keeps the job response and history readable", async () => {
    const id = "archive-" + randomUUID()
    const path = "/api/jobs/" + id
    const finished = Date.now() - 8 * 86400000
    const job = { id, task_id: id, project: "default", owner_user_id: "owner", status: "completed", result: "kept" }
    await sql("INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, finished_at, data) " +
      "VALUES ('default',?,'owner','owner','completed',?,?,?,?)", [id, finished, finished, finished, JSON.stringify(job)])
    await sql("INSERT INTO core_job_events (project_id,task_id,event_key,created_at,data) VALUES ('default',?,?,?,?)",
      [id, "000000000000", finished, JSON.stringify({ message: "saved" })])
    const before = await database(path)
    assert.equal(before.status, 200)
    assert.equal(before.body.events[0].message, "saved")
    await tick("database", "0 * * * *")
    assert.equal((await sql("SELECT task_id FROM core_job_archive WHERE task_id=?", [id])).length, 1)
    assert.deepEqual(await database(path), before)
    assert.equal((await database(path, { token: "wrong" })).status, 401)
  })

  await t.test("schedule routes and the database clock share one durable history", async () => {
    const base = "/api/v1/schedules"
    const created = await database(base, { method: "POST", body: { task: "A scheduled task", trigger: { kind: "daily", time: "06:00" } } })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const path = base + "/" + created.body.schedule.id
    assert.deepEqual((await database(base)).body.schedules.map(record => record.id), [created.body.schedule.id])
    assert.equal((await database(path + "/pause", { method: "POST", body: {} })).body.schedule.next_run_at, null)
    const manual = (await database(path + "/run", { method: "POST", body: {} })).body.run
    assert.deepEqual([manual.triggered_by, manual.status], ["manual", "submitted"])
    const resumed = (await database(path + "/resume", { method: "POST", body: {} })).body.schedule
    const due = Date.now() - 120_000
    resumed.next_run_at = new Date(due).toISOString()
    await sql("UPDATE core_schedules SET next_run_at=?, data=?, revision=revision+1 WHERE id=?", [due, JSON.stringify(resumed), resumed.id])
    await Promise.all([tick(), tick()])
    const history = await database(path + "/runs")
    assert.equal(history.status, 200, JSON.stringify(history.body))
    assert.deepEqual(history.body.runs.map(run => [run.triggered_by, run.status]), [["schedule", "submitted"], ["manual", "submitted"]])
    assert.notEqual(history.body.runs[0].job_id, manual.job_id)
    assert.ok(Date.parse((await database(path)).body.schedule.next_run_at) > Date.now())
    assert.equal((await database(path, { method: "DELETE" })).body.deleted, true)
    assert.deepEqual(await sql("SELECT run_key FROM core_schedule_runs WHERE schedule_id=?", [resumed.id]), [])
    assert.equal((await database("/api/jobs/" + history.body.runs[0].job_id)).status, 200)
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

for (const [backend, skip] of backends) test("1Password reads use the migrated private workspace on " + backend, { skip, timeout: 120_000 }, async t => {
  const provider = providerGate(t)
  const base = "/api/connectors/1password/", workspace = "?workspace=fixture-workspace"
  const calls = [], connectorToken = "fixture-connector-bearer", password = "fixture-password", seed = "fixture-otp-seed"
  const { object, database, late, run, sql } = await pair(t, backend, {
    httpDispatch: true,
    outbound: async request => {
      const url = new URL(request.url)
      if (url.origin !== "https://vault-connect.test") return
      calls.push([request.method, url.pathname, request.headers.get("Authorization")])
      await provider.arrive()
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

  const after = await provider.during(() => expect(database, base + "status" + workspace),
    () => sql("DELETE FROM core_secrets WHERE original_key LIKE ?", ["remote:%:fixture-workspace"]))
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

for (const [backend, skip] of backends) test("reverse draining stops new direct requests and cron on " + backend, { skip }, async t => {
  const mail = [], entered = Promise.withResolvers(), release = Promise.withResolvers()
  const { object, database, late, call, run, sql, tick } = await pair(t, backend, {
    ttl: "120", mail, telemetryStream: true, outbound: async request => {
      if (request.url.endsWith("/email/sending/send")) { entered.resolve(); await release.promise }
    },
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
  const disconnected = await database("/api/jobs/guarded-task", { headers: { "X-Fixture-Disconnected": "1" } })
  assert.equal(disconnected.status, 499)
  assert.deepEqual(await active(), [])
  const interrupted = await database("/api/tasks/submit", { method: "POST", headers: { "X-Fixture-Interrupted-Upload": "1" } })
  assert.equal(interrupted.status, 499)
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

for (const [backend, skip] of backends) test("reverse CLI verifies and replays the committed import on " + backend, { skip }, async t => {
  const { reverseMigration } = await import("../../scripts/migrate-to-mysql.mjs")
  const { database, late, call, run, sql, mark } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox", "core_job_archive",
    "core_rate_limits", "core_remote_frames", "core_telemetry", "core_containers"]) await sql("DELETE FROM " + table)
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  assert.equal((await mark())[0]?.state, "verified")
  const body = { id: "database-only", prompt: "Restore this direct job" }
  assert.equal((await database("/api/tasks/submit", { method: "POST", body })).status, 200)
  const applied = []
  const reverse = flags => reverseMigration({ target: backend, ...flags }, async (method, step, data) => {
    const response = await call(method, step, data, database)
    if (step === "reverse-apply") applied.push(response.body.action)
    return response
  }, { log() {}, wait: () => sleep(20) })
  for (const flags of [{ "dry-run": true }, {}, { resume: true }, { verify: true }]) assert.equal(await reverse(flags), 0)
  assert.deepEqual(applied, ["applied", "duplicate"])
  assert.equal((await late("/api/jobs/" + body.id)).status, 503)
  assert.equal((await call("POST", "unfreeze", undefined, late)).status, 409)
  assert.equal((await call("GET", "status", undefined, late)).body.frozen, true)
})

for (const [backend, skip] of backends) test("reverse source serves authenticated encrypted pages on " + backend, { skip }, async t => {
  const { object, database, late, call, run, sql } = await pair(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox", "core_job_archive",
    "core_rate_limits", "core_remote_frames", "core_telemetry", "core_containers"]) await sql("DELETE FROM " + table)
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

for (const [backend, skip] of backends) test("sign-in and account state stay consistent across database Workers, on " + backend,
    { skip, timeout: 120_000 }, async t => {
  const github = { id: "github-browser-test", secret: randomUUID(), user: "Sam" }
  const exchange = providerGate(t)
  let exchanges = 0, profileReads = 0
  const outbound = async request => {
    if (request.url === "https://github.com/login/oauth/access_token") {
      exchanges++
      await exchange.arrive()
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
    const { response: stale } = await exchange.during(
      () => first(staleFlow.path, { method: "POST", body: {}, headers: staleFlow.headers, status: 302 }),
      () => second("/api/auth/providers", { method: "POST", headers: ownerBrowser, status: 200,
        body: { github: { ...github, user: "Another" } } }),
    )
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

for (const [backend, skip] of backends) test("direct project, fleet, job and synced commands on " + backend, { skip }, async t => {
  const { sql, run, database, late, mark } = await pair(t, backend, { ttl: "120" })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox", "core_job_archive"])
    await sql("DELETE FROM " + table)
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  assert.equal((await mark())[0]?.state, "verified")
  const write = async (path, body = {}, method = "POST") => {
    const result = await database(path, { method, body })
    assert.equal(result.status, 200, path + " " + JSON.stringify(result.body))
    return result.body
  }
  for (const path of ["/api/config", "/api/health/fleet", "/api/nodes", "/api/toolchains", "/api/help/docs",
      "/api/context/system", "/api/tenants/me", "/api/projects/shared", "/api/email/status", "/api/setup/walkthrough",
      "/api/secrets", "/api/license/status", "/.well-known/apple-app-site-association", "/.well-known/assetlinks.json"]) {
    const response = await database(path)
    assert.equal(response.status, 200, path + " " + JSON.stringify(response.body).slice(0, 160))
  }
  const project = "direct-test", query = "?project=" + project
  await write("/api/projects", { id: project, name: "Example", repos: ["demo/product"] })
  await write("/api/projects/" + project, { name: "Renamed" }, "PUT")
  assert.equal((await late("/api/projects")).body.projects.find(p => p.id === project).name, "Renamed")
  await write("/api/tasks/submit" + query, { id: "fresh", prompt: "First" })
  await write("/api/jobs/fresh/append" + query, { text: "Second" })
  for (const action of ["pause", "resume", "stop", "delete"]) await write("/api/jobs/fresh/" + action + query)
  assert.equal((await late("/api/jobs/fresh" + query)).body.status, "deleted")
  const sync = (jobs, ack = []) => write("/api/sync/heartbeat", { project, worker: "remote",
    heartbeat: new Date().toISOString(), state: { version: "0.2.2", max_jobs: 2, paused: false, jobs, providers: {} }, events: [], ack })
  const jobs = [{ task_id: "copied", status: "waiting", prompt: "Synced" }]
  await sync(jobs)
  await write("/api/control", { action: "pause" })
  await write("/api/control", { action: "resume" })
  await write("/api/jobs/copied/append" + query, { text: "Synced addition" })
  const result = await sync(jobs)
  assert.deepEqual(result.commands.map(item => item.action), ["pause", "resume"])
  assert.equal(result.appends[0].text, "Synced addition")
  assert.equal((await sync(jobs, [...result.commands, ...result.appends].map(item => item.id))).commands.length, 0)
  await write("/api/jobs/copied/delete" + query)
  assert.equal((await late("/api/jobs/copied" + query)).body.status, "deleted")
})
