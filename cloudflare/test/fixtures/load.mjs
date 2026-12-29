import { origin } from "./service.mjs"
import assert from "node:assert/strict"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"
import { setTimeout as sleep } from "node:timers/promises"

const maximumLatency = 60_000

function percentile(buckets, count, fraction) {
  if (!count) return null
  const rank = Math.ceil(count * fraction)
  for (let index = 0, total = 0; index < buckets.length; index++) {
    total += buckets[index]
    if (total >= rank) return index
  }
  return maximumLatency
}

/** Exercise a local Worker with independently paced clients and a bounded latency histogram. */
export async function runLoad(actions, { concurrency = 100, duration = 300_000 } = {}) {
  const stats = actions.map(action => ({ ...action, count: 0, accepted: 0, serverErrors: 0, unexpected: 0, statuses: new Map(),
    latencies: new Uint32Array(maximumLatency + 1), acceptedLatencies: new Uint32Array(maximumLatency + 1), firstTransport: null }))
  const began = performance.now(), end = began + duration
  await Promise.all(Array.from({ length: concurrency }, async (_, client) => {
    for (let round = 0; performance.now() < end; round++) {
      const action = stats[(client + round) % stats.length], start = performance.now()
      let status = 0, body
      try {
        const response = await action.request(client, round)
        body = await response.arrayBuffer()
        status = response.status
      } catch (error) {
        const code = error?.cause?.code ?? (typeof error?.code === "string" ? error.code : error?.name)
        action.firstTransport ??= { elapsedMs: Math.ceil(performance.now() - began),
          code: typeof code === "string" && /^[A-Za-z0-9_]+$/.test(code) ? code : "unknown" }
      }
      let valid = false
      try { valid = action.allowed.includes(status) && (action.validate?.(body, client, round) ?? true) } catch { /* Invalid response. */ }
      const latency = Math.min(maximumLatency, Math.ceil(performance.now() - start))
      action.latencies[latency]++
      action.count++
      action.statuses.set(status, (action.statuses.get(status) ?? 0) + 1)
      if (status >= 500 || status === 0) action.serverErrors++
      if (valid) {
        action.accepted++
        action.acceptedLatencies[latency]++
      } else action.unexpected++
      if (status === 0) await sleep(50)
    }
  }))
  return Object.fromEntries(stats.map(action => [action.name, { count: action.count,
    p95Ms: percentile(action.latencies, action.count, 0.95),
    acceptedP95Ms: percentile(action.acceptedLatencies, action.accepted, 0.95),
    serverErrors: action.serverErrors, unexpected: action.unexpected,
    firstTransport: action.firstTransport, statuses: Object.fromEntries(action.statuses) }]))
}

export function assertDirectLoad(result) {
  const detail = JSON.stringify(result)
  for (const name of ["introspection", "job", "heartbeat", "telemetry"]) {
    const action = result[name]
    assert.ok(action?.count > 0 && Number.isFinite(action.p95Ms), detail)
    assert.equal(action.serverErrors, 0, detail)
    assert.equal(action.unexpected, 0, detail)
  }
  assert.ok(result.introspection.p95Ms < 200, detail)
  assert.ok(result.job.p95Ms < 300, detail)
}

export async function exerciseConcurrentClaims({ object, database, run, sql, mark }, progress = () => {}) {
  const project = "load-claims", cap = 12
  progress("seeding the project and 200 jobs")
  const created = await object("/api/projects", { method: "POST", body: { id: project, name: "Load fixture",
    repos: ["example/fixture"], max_active_tasks: cap } })
  assert.equal(created.status, 200, "fixture project registration " + JSON.stringify(created.body))
  const jobs = Array.from({ length: 200 }, (_, index) => ({ id: "claim-fixture-" + index, prompt: "Complete the fixture work" }))
  for (let start = 0; start < jobs.length; start += 25)
    assert.equal((await object("/api/tasks/submit?project=" + project, { method: "POST", body: { tasks: jobs.slice(start, start + 25) } })).status, 200)
  progress("copying and verifying the legacy store")
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))
  assert.equal((await mark())[0]?.state, "verified")
  progress("copy verified, registering workers")
  const workers = []
  for (let index = 0; index < 50; index++) {
    const id = "claim-node-" + index
    const minted = await database("/api/nodes/tokens", { method: "POST", body: {} })
    assert.equal(minted.status, 200)
    const token = minted.body.token
    const registered = await database("/api/nodes/register", { method: "POST", token,
      body: { node_id: id, repo: "example/fixture", providers: ["codex"], max_concurrency: 1 } })
    assert.equal(registered.status, 200)
    workers.push({ id, token })
    if (workers.length % 10 === 0) progress("registered " + workers.length + " of 50 workers")
  }
  progress("starting concurrent claims")
  const call = ({ id, token }, action, body = {}) => database("/api/nodes/" + id + "/" + action, { method: "POST", token, body })
  const done = new Set()
  while (done.size < jobs.length) {
    const claimed = await Promise.all(workers.map(async worker => {
      const result = await call(worker, "claim")
      assert.ok(result.status === 200 || result.status === 409,
        "claim status " + result.status + " " + (result.detail ?? JSON.stringify(result.body)))
      return result.status === 200 && result.body.task ? { worker, lease: result.body.lease_id, task: result.body.task.task_id } : null
    }))
    const leases = claimed.filter(Boolean)
    assert.ok(leases.length > 0 && leases.length <= cap, "project lease cap or no progress")
    const active = await sql("SELECT node_id FROM core_jobs WHERE project_id=? AND status='running'", [project])
    assert.equal(active.length, leases.length)
    assert.equal(new Set(active.map(row => row.node_id)).size, active.length)
    for (const { task } of leases) {
      assert.ok(!done.has(task), "a job was claimed twice")
      done.add(task)
    }
    await Promise.all(leases.map(async ({ worker, lease }) => {
      let result
      for (let attempt = 0; attempt < 4; attempt++) {
        result = await call(worker, "complete", { lease_id: lease, status: "completed" })
        if (result.status !== 409) break
      }
      assert.equal(result.status, 200, "complete a claimed fixture job")
    }))
    if (Math.floor(done.size / 50) > Math.floor((done.size - leases.length) / 50))
      progress("completed " + done.size + " of " + jobs.length + " jobs")
  }
  assert.deepEqual([...done].sort(), jobs.map(job => job.id).sort())
}

/** Exercise overlapping writes through the Worker, then reject both old lease holders. */
export async function exerciseConcurrentWorkerChanges({ object, database, run, sql, tick, mark }) {
  const post = async (send, path, body, token) => {
    let result
    for (let attempt = 0; attempt < 4; attempt++) {
      result = await send(path, { method: "POST", body, token })
      if (result.status !== 409) break
    }
    assert.equal(result.status, 200, path + " " + JSON.stringify(result.body))
    return result.body
  }
  const initial = ["race-expire", "race-revoke", "race-complete"].map(id => ({ id, prompt: "Run the race fixture" }))
  await post(object, "/api/tasks/submit", { tasks: initial })
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))
  assert.equal((await mark())[0]?.state, "verified")

  const workers = []
  for (const name of ["expiring", "revoked", "finishing", "replacement", "next"]) {
    const id = "race-" + name
    const { token } = await post(database, "/api/nodes/tokens", {})
    await post(database, "/api/nodes/register", { node_id: id, providers: ["codex"], max_concurrency: 1 }, token)
    workers.push({ id, token })
  }
  const [expiring, revoked, finishing, replacement, next] = workers
  const path = (worker, action) => "/api/nodes/" + worker.id + "/" + action
  const claim = worker => post(database, path(worker, "claim"), {}, worker.token)
  const expired = await claim(expiring), takenByRevoked = await claim(revoked), completed = await claim(finishing)
  const starting = [expired, takenByRevoked, completed].map(lease => lease.task.task_id)
  assert.deepEqual([...starting].sort(), initial.map(job => job.id).sort())

  const expiredAt = Date.now() - 1_000, expiringTask = expired.task.task_id
  const [saved] = await sql("SELECT data FROM core_jobs WHERE project_id='default' AND task_id=?", [expiringTask])
  // Set both representations of the deadline so the fixture can exercise the real recovery clock immediately.
  await sql("UPDATE core_jobs SET lease_expires_at=?, data=?, revision=revision+1 WHERE project_id='default' AND task_id=?",
    [expiredAt, JSON.stringify({ ...JSON.parse(saved.data), lease_expires_at: expiredAt / 1000 }), expiringTask])

  const complete = lease => ({ lease_id: lease.lease_id, status: "completed" })
  const submitted = "race-submitted"
  await Promise.all([
    post(database, "/api/tasks/submit", { id: submitted, prompt: "Submitted during recovery" }),
    post(database, path(replacement, "heartbeat"), { telemetry: { disk_free_bytes: 4096 } }, replacement.token),
    post(database, path(finishing, "complete"), complete(completed), finishing.token),
    post(database, path(revoked, "revoke"), {}),
    tick(),
  ])
  const state = task => sql("SELECT status, node_id, lease_id FROM core_jobs WHERE project_id='default' AND task_id=?", [task])
  for (const task of [expiringTask, takenByRevoked.task.task_id, submitted])
    assert.deepEqual(await state(task), [{ status: "waiting", node_id: null, lease_id: null }])
  assert.deepEqual(await state(completed.task.task_id), [{ status: "completed", node_id: null, lease_id: null }])
  const [reported] = await sql("SELECT data FROM core_nodes WHERE id=?", [replacement.id])
  assert.equal(JSON.parse(reported.data).telemetry.disk_free_bytes, 4096)
  assert.equal(Number((await sql("SELECT revoked FROM core_nodes WHERE id=?", [revoked.id]))[0].revoked), 1)

  const reclaimed = await claim(replacement), second = await claim(next)
  assert.deepEqual([reclaimed.task.task_id, second.task.task_id].sort(), [expiringTask, takenByRevoked.task.task_id].sort())
  for (const [worker, lease] of [[expiring, expired], [revoked, takenByRevoked]]) {
    const task = lease.task.task_id, before = await state(task)
    const stale = await database(path(worker, "complete"), { method: "POST", token: worker.token, body: complete(lease) })
    assert.ok([401, 409].includes(stale.status), JSON.stringify(stale.body))
    assert.deepEqual(await state(task), before)
    assert.notEqual(before[0].lease_id, lease.lease_id)
  }
  await post(database, path(replacement, "complete"), complete(reclaimed), replacement.token)
  await post(database, path(next, "complete"), complete(second), next.token)
  for (const task of starting) assert.equal((await state(task))[0].status, "completed")
  assert.equal((await state(submitted))[0].status, "waiting")
}

/** Prepare synthetic legacy data and exercise the deployed routes in a local two-store fixture. */
export async function exerciseDirectLoad({ request: send, object, database, run, sql, mark }, progress = () => {}) {
  const json = (body, headers = {}) => ({ method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
  const admin = { Authorization: "Bearer admin-token" }
  const legacy = await send("object"), direct = await send("database")
  progress("setting up the legacy session and application")
  const account = { id: "load-app-user", username: "load-app-user", email: "load-app@example.test", password: randomUUID(), vibe_role: "developer" }
  const setup = await legacy("/auth/setup", json({ username: "owner", password: randomUUID(), invite_code: "LOAD", setup_token: "admin-token" }))
  await setup.arrayBuffer()
  assert.equal(setup.status, 200, "fixture owner setup")
  assert.equal((await object("/api/users", { method: "POST", body: account })).status, 200)
  const clientId = "load-vibe", redirect = "https://vibe.test/auth/callback"
  const client = await object("/api/admin/sso/clients", { method: "POST", body: { client_id: clientId, app: "vibe", redirect_uris: [redirect] } })
  assert.equal(client.status, 200, "fixture client registration")
  const loggedIn = await legacy("/auth/login", json({ username: account.username, password: account.password }))
  await loggedIn.arrayBuffer()
  assert.equal(loggedIn.status, 200)
  const cookie = loggedIn.headers.getSetCookie().find(value => value.startsWith("blasto_core="))?.split(";")[0]
  assert.ok(cookie, "fixture session cookie")
  const jobs = Array.from({ length: 72 }, (_, index) => ({ id: "load-active-" + index,
    prompt: "Record the synthetic load test run. ".repeat(2350) + index }))
  assert.ok(Buffer.byteLength(JSON.stringify(jobs)) >= 5.44 * 1024 * 1024)
  // Legacy writes replace the whole fleet document. Use bounded batches to construct the same fixture.
  progress("seeding " + jobs.length + " large legacy jobs")
  for (let start = 0; start < jobs.length; start += 8)
    assert.equal((await object("/api/tasks/submit", { method: "POST", body: { tasks: jobs.slice(start, start + 8) } })).status, 200)
  progress("copying and verifying the legacy store")
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  assert.equal((await mark())[0]?.state, "verified")

  progress("copy verified, seeding archive rows")
  const archivedAt = Date.now() - 12 * 86_400_000
  for (let start = 0; start < 10_000; start += 16) {
    const ids = Array.from({ length: Math.min(16, 10_000 - start) }, (_, offset) => "load-archived-" + (start + offset))
    await sql("INSERT INTO core_job_archive (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,finished_at,data,archived_at) VALUES " +
      ids.map(() => "('default',?,'owner','owner','completed',?,?,?,?,?)").join(","),
    ids.flatMap(id => [id, archivedAt, archivedAt, archivedAt, JSON.stringify({ task_id: id, status: "completed", owner_user_id: "owner" }), archivedAt]))
    const seeded = start + ids.length
    if (seeded % 2000 === 0) progress("seeded " + seeded + " of 10000 archive rows")
  }
  const [archived] = await sql("SELECT COUNT(*) AS n FROM core_job_archive")
  assert.equal(Number(archived.n), 10_000)

  progress("registering workers")
  const workers = []
  for (let index = 0; index < 100; index++) {
    const node = "load-node-" + index
    const minted = await database("/api/nodes/tokens", { method: "POST", body: {} })
    assert.equal(minted.status, 200)
    const token = minted.body.token
    assert.equal((await database("/api/nodes/register", { method: "POST", token, body: { node_id: node, providers: ["codex"] } })).status, 200)
    workers.push({ path: "/api/nodes/" + node + "/heartbeat", headers: { Authorization: "Bearer " + token } })
    if (workers.length % 25 === 0) progress("registered " + workers.length + " of 100 workers")
  }
  const telemetryUser = client => ({ ...admin, "X-Blasto-User-Id": "load-telemetry-" + client })
  const event = (client, round) => ({ message: "Synthetic fault " + client + "/" + round, exception_class: "LoadError", status_code: 503 })
  const telemetry = (client, events) => direct("/api/intake/telemetry", json({ events }, telemetryUser(client)))
  progress("checking initial telemetry batches")
  for (let batch = 0; batch < 8; batch++) {
    const response = await telemetry("isolation-" + (batch % 2), Array.from({ length: 25 }, (_, index) => event(batch, index)))
    assert.equal(response.status, 200, "separate users can each send telemetry batches")
    await response.arrayBuffer()
  }

  // The copied session survives setup, but a code lasts one minute and the access token lasts five.
  progress("checking token exchange and introspection with the migrated session")
  const verifier = randomBytes(32).toString("base64url")
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "openid", state: "load",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })
  const authorized = await direct("/authorize?" + query, { redirect: "manual", headers: { Cookie: cookie } })
  await authorized.arrayBuffer()
  assert.equal(authorized.status, 302)
  const code = new URL(authorized.headers.get("Location")).searchParams.get("code")
  assert.ok(code)
  const form = { client_id: clientId, client_secret: client.body.client_secret }
  const postForm = values => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...form, ...values }).toString(), signal: AbortSignal.timeout(20_000) })
  let tokens, refreshAt = 0, renewal
  const exchange = async grant => {
    const response = await direct("/token", postForm(grant))
    assert.equal(response.status, 200, "fixture token exchange")
    tokens = await response.json()
    assert.ok(tokens.access_token && tokens.refresh_token && Number.isFinite(tokens.expires_in))
    refreshAt = performance.now() + tokens.expires_in * 800
  }
  await exchange({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier })
  const introspect = async () => {
    if (performance.now() >= refreshAt) {
      renewal ??= exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }).finally(() => { renewal = undefined })
      await renewal
    }
    return direct("/introspect", postForm({ token: tokens.access_token }))
  }
  const check = await introspect()
  assert.equal(check.status, 200)
  assert.equal((await check.json()).active, true)

  progress("starting the five-minute workload with 100 clients")
  const decoder = new TextDecoder()
  const jobId = (client, round) => round % 2 ? jobs[client % jobs.length].id : "load-archived-" + (client * 100 + round % 100)
  return runLoad([
    { name: "introspection", allowed: [200], request: introspect,
      validate: body => JSON.parse(decoder.decode(body)).active === true },
    { name: "job", allowed: [200], request: (client, round) => direct("/api/jobs/" + jobId(client, round),
      { headers: admin, signal: AbortSignal.timeout(20_000) }),
      validate: (body, client, round) => JSON.parse(decoder.decode(body)).task_id === jobId(client, round) },
    { name: "heartbeat", allowed: [200], request: (client) => {
      const worker = workers[client]
      return direct(worker.path, json({}, worker.headers))
    } },
    { name: "telemetry", allowed: [200, 429], request: (client, round) => telemetry(client, [event(client, round)]) },
  ])
}
