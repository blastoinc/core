import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { licenseEnv, licenseStorage } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const worker = buildSync({ entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
  alias: { ...alias, "cloudflare:workers": "./test/fixtures/durable.mjs" } })
const { default: gateway, ForemanState } = await import("data:text/javascript;base64," +
  Buffer.from(worker.outputFiles[0].contents).toString("base64"))

// Exercise the real edge handler, DO, license verifier and Wasm with in-memory SQL and R2 bindings.
function server(overrides = {}) {
  const rows = new Map(), parts = [], blobs = new Map()
  const sql = { exec(query, id, data) {
    if (query.startsWith("INSERT OR REPLACE INTO credentials")) rows.set(id, data)
    if (query.startsWith("DELETE FROM credentials")) rows.delete(id)
    if (query.startsWith("DELETE FROM fleet")) parts.length = 0
    if (query.startsWith("INSERT INTO fleet")) parts[id] = { data }
    if (query.startsWith("SELECT data FROM fleet")) return { toArray: () => parts }
    return { toArray: () => query.startsWith("SELECT data FROM credentials") && rows.has(id) ? [{ data: rows.get(id) }] : [] }
  } }
  const env = { ...licenseEnv, CORE_API_TOKEN: "installation-test", BLASTO_CORE_SAFETY_REQUIRED: "false",
    BLASTO_CONNECTOR_KEY: "test-connector", STORAGE_BUCKET: {
      put: async (k, v) => blobs.set(k, v), delete: async ks => ks.forEach(k => blobs.delete(k)),
    }, ...overrides }
  let gate = Promise.resolve()
  const state = new ForemanState({ storage: licenseStorage({ sql, transactionSync: fn => fn() }),
    blockConcurrencyWhile(fn) { gate = gate.then(fn); return gate }, waitUntil() {} }, env)
  env.CORE_STATE = { idFromName() {}, get: () => state }
  async function api(route, body, { method = body ? "POST" : "GET", user = "alice", token = "installation-test",
    status = 200, language = "en" } = {}) {
    const path = route.startsWith("/") ? route : "/api/intake/" + route
    const req = new Request("https://core.blasto.dev" + path, {
      method, body: body instanceof FormData ? body : JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "X-Blasto-User-Id": user, "Accept-Language": language },
    })
    const res = await gateway.fetch(req, env)
    const data = await res.json()
    assert.equal(res.status, status, path + " " + JSON.stringify(data).slice(0, 300))
    return data
  }
  const send = (path, { user = "alice", language = "en", body = { message: "Failed", status_code: 500 } } = {}) =>
    gateway.fetch(new Request("https://core.blasto.dev" + path, { method: "POST", body: JSON.stringify(body),
      headers: { Authorization: "Bearer installation-test", "X-Blasto-User-Id": user, "Accept-Language": language } }), env)
  return { api, blobs, rows, parts, state, send }
}

test("auth, licensing, attestation, deterministic dedup and tenant isolation", async () => {
  const { api } = server()
  await api("bugs", undefined, { token: "wrong", status: 401 })
  await server({ BLASTO_LICENSE_KEY: "" }).api("settings", undefined, { status: 402 })
  await server({ BLASTO_CORE_SAFETY_REQUIRED: "true" }).api("bugs", {}, { status: 403 })
  assert.equal((await api("settings")).settings.mode, "pr_only")
  const err = { title: "Crash", route: "/api/tasks/submit", status_code: 500, user_id: "u" }
  const { item } = await api("bugs", err)
  assert.equal(item.spec_module, "jobs")
  assert.equal(item.guardrail_decision, "min_occurrences")
  const again = (await api("bugs", { ...err, user_id: "v" })).item
  assert.equal(again.fingerprint, item.fingerprint)
  assert.equal(again.occurrences, 2)
  assert.equal(again.distinct_users, 2)
  assert.ok(again.severity > item.severity)
  assert.equal((await api("bugs")).items.length, 1)
  assert.deepEqual((await api("bugs", undefined, { user: "bob" })).items, [])
  await api("bugs/" + item.id, { notes: "x" }, { user: "bob", method: "PATCH", status: 404 })
})

const put = { method: "PUT" }, patch = { method: "PATCH" }
const attr = (key, stringValue) => ({ key, value: { stringValue } })
const report = { description: "Allow operators to filter job history by task ID", expected_behavior: "Find jobs",
  acceptance_criteria: ["Only matching jobs"], route: "/api/jobs/123" }
const bug = { title: "Unhandled timeout", route: "/api/tasks/submit", status_code: 500, stack_trace: "abc",
  repro_steps: ["Submit job twice"] }

test("OTLP logs, exception spans, thresholds, redaction and byte/line caps", async () => {
  const { api, parts } = server()
  await api("settings", { mode: "pr_only", slow_request_ms: 30, cpu_time_ms: 20, max_log_lines: 2, max_stack_bytes: 7 }, put)
  const resource = { attributes: [attr("service.name", "sync")] }
  const { items } = await api("telemetry", {
    resourceLogs: [{ resource, scopeLogs: [{ logRecords: [
      { severityNumber: 9, body: { stringValue: "ok" } },
      { severityNumber: 17, body: { stringValue: "Bearer abcDEF123 failed" }, attributes: [attr("api_key", "dontkeep")] },
    ] }] }],
    resourceSpans: [{ resource, scopeSpans: [{ spans: [{ name: "POST", status: { code: 2 },
      attributes: [attr("http.route", "/billing"), attr("http.response.status_code", "502")],
      events: [{ name: "exception", attributes: [attr("exception.type", "Timeout"), attr("exception.stacktrace", "éééé")] }],
    }] }] }],
  })
  assert.equal(items.length, 2)
  assert.equal(items[0].service, "sync")
  assert.equal(items[1].status_code, 502)
  assert.equal(items[1].exception_class, "Timeout")
  assert.equal(items[1].stack_trace, "ééé")
  assert.equal(items[1].guardrail_decision, "min_occurrences")
  let seen
  for (const actor of ["actor-one", "actor-two"]) {
    const attributes = [attr("service.name", "sync"), attr("user.id", actor), attr("session.id", actor)]
    seen = await api("telemetry", { resourceLogs: [{ resource: { attributes }, scopeLogs: [
      { logRecords: [{ severityNumber: 17, body: { stringValue: "Bearer abcDEF123 failed" } }] },
    ] }] })
  }
  assert.equal(seen.item.distinct_users, 2)
  assert.equal(seen.item.distinct_sessions, 2)
  assert.doesNotMatch(JSON.stringify(parts), /actor-one/)
  const events = [{ message: "normal", duration_ms: 29 }, { message: "slow", duration_ms: 30, logs: ["x", "y", "z"] },
    { message: "busy", cpu_time_ms: 20 }]
  const batch = await api("telemetry", { events })
  assert.equal(batch.items.length, 2)
  assert.equal(batch.items[0].logs, "x\ny")
  await api("bugs", { ...bug, description: "api_key=private9 password=hide123 a@sample.org 123-45-6789 4111 1111 1111 1111",
    stack_trace: "-----BEGIN PRIVATE KEY-----\nsecrettext\n-----END PRIVATE KEY-----" })
  assert.doesNotMatch(JSON.stringify(parts), /abcDEF123|dontkeep|private9|hide123|sample.org|secrettext/)
  // Random IDs and timestamps can contain these digits, so only a separate number counts as a leak.
  assert.doesNotMatch(JSON.stringify(parts), /(?<![0-9a-f])(?:6789|4111)(?![0-9a-f-])/)
})

test("feature demand, alignment, missing information, PATCH, R2 and attachment validation", async () => {
  const { api, blobs } = server()
  const file = { name: "mock.png", content_type: "image/png", base64: "iVBORw0KGgo=" }
  const { item } = await api("feature-requests", { description: "make it easier", attachments: [file] })
  assert.equal(item.state, "needs_info")
  assert.match(item.whats_missing, /Expected/)
  assert.equal(blobs.get(item.attachments[0].key).length, 8)
  const same = (await api("feature-requests", { description: "MAKE IT EASIER", attachments: [file] })).item
  assert.equal(blobs.size, 1)
  assert.equal(same.demand_count, 2)
  const form = new FormData()
  form.set("description", "An additional mockup")
  form.set("image", new Blob([Buffer.from(file.base64, "base64")], { type: file.content_type }), file.name)
  await api("feature-requests", form)
  assert.equal(blobs.size, 2)
  const ready = (await api("feature-requests", report)).item
  assert.equal(ready.spec_module, "jobs")
  assert.equal(ready.state, "ready")
  assert.ok(ready.score > same.score && ready.score <= 100)
  const conflict = (await api("feature-requests", { ...report, description: "Other", module: "email" })).item
  assert.equal(conflict.spec_conflict, true)
  await api("feature-requests/" + ready.id, { state: "approved_for_pr", notes: "yes" }, patch)
  assert.equal((await api("feature-requests?state=approved_for_pr")).items[0].notes, "yes")
  assert.equal((await api("feature-requests?sort=demand_count")).items[0].id, item.id)
  for (const [attachments, status] of [[[file, file, file, file, file, file], 413],
    [[{ ...file, base64: Buffer.alloc(5242881).toString("base64") }], 413], [[{ ...file, content_type: "text/html" }], 400]])
    await api("feature-requests", { ...report, attachments }, { status })
  assert.equal(blobs.size, 2)
})

test("settings reject removed builder fields, plus dev and role gates", async () => {
  const { api } = server()
  await api("simulate-error", {}, { status: 403 })
  await api("settings", { pr_builder: { mode: "byok", provider: "openai", model: "test-model", api_key: "sensitive-value" } }, { ...put, status: 400 })
  await api("settings", { scoring_mode: "shortlist_ai" }, { ...put, status: 400 })
  const settings = await api("settings")
  assert.equal(settings.settings.pr_builder, undefined)
  assert.equal(settings.settings.scoring_mode, undefined)
  await api("settings", { min_occurrences: -1 }, { ...put, status: 400 })
  const dev = server({ BLASTO_INTAKE_DEV: "true" }).api
  await dev("/api/users", { id: "member", username: "member", core_role: "member", projects: { default: "contributor" } }, { user: "owner" })
  const { token } = await dev("/api/users/member/token", {}, { user: "owner" })
  await dev("simulate-error", {}, { token, status: 403 })
  assert.equal((await dev("bugs", bug, { token, user: "spoof" })).item.owner_user_id, "member")
  assert.equal((await dev("simulate-error", {})).item.status_code, 500)
})

test("PR-only admission, queue filters, manual and automatic tasks", async () => {
  const { api, state } = server()
  await api("settings", { mode: "pr_only", min_occurrences: 2 }, put)
  const { item } = await api("bugs", bug)
  assert.equal(item.guardrail_decision, "min_occurrences")
  await api("bugs/" + item.id, { assignment: "eng", triage_notes: "ready" }, patch)
  const automatic = (await api("bugs", bug)).item
  assert.equal(automatic.state, "building")
  assert.equal(automatic.assignment, "eng")
  const { task_id } = automatic
  const job = await api("/api/jobs/" + task_id)
  assert.equal(job.owner_user_id, "alice")
  assert.equal(job.pr_only, true)
  assert.equal(job.auto_merge, false)
  assert.equal(job.auto_deploy, false)
  assert.equal((await api("bugs?fingerprint=" + item.id)).items.length, 1)
  const { s } = state.fleet.read()
  s.queues.default[task_id].pr = "https://github.com/org/repo/pull/1"
  state.fleet.write(JSON.stringify(s))
  assert.equal((await api("bugs")).items[0].state, "pr_opened")
  const feature = (await api("feature-requests", report)).item
  assert.equal((await api("feature-requests/" + feature.id + "/build-pr", {})).item.state, "building")
  await api("settings", { max_tasks_per_hour: 5, mode: "pr_only" }, put)
  assert.equal((await api("settings")).settings.mode, "pr_only")
  const manual = (await api("feature-requests", { ...report, description: "Manual pull request" })).item
  await api("feature-requests/" + manual.id, { state: "approved_for_pr" }, patch)
  assert.equal((await api("feature-requests/" + manual.id + "/build-pr", {})).item.state, "building")
})

test("rolling window, caps, storm and cooldown", async t => {
  const { api, state } = server()
  t.mock.method(Date, "now", () => 1798100000000)
  await api("settings", { mode: "pr_only", window_minutes: 1, min_occurrences: 2 }, put)
  await api("bugs", bug)
  Date.now.mock.mockImplementation(() => 1798100061000)
  assert.equal((await api("bugs", bug)).item.guardrail_decision, "min_occurrences")
  const task = (await api("bugs", bug)).item
  const { s } = state.fleet.read()
  s.queues.default[task.task_id].status = "blocked"
  state.fleet.write(JSON.stringify(s))
  assert.equal((await api("bugs", bug)).item.guardrail_decision, "fingerprint_cooldown_hours")
  for (const name of ["max_tasks_per_hour", "max_tasks_per_day", "max_open_autofix_prs", "max_pending_queue_depth", "storm_threshold"]) {
    const fresh = server().api
    await fresh("settings", { mode: "pr_only", min_occurrences: 1, [name]: name === "storm_threshold" ? 1 : 0 }, put)
    if (name === "storm_threshold") await fresh("feature-requests", report)
    const denied = await fresh("bugs", bug, { status: name === "max_pending_queue_depth" ? 429 : 200 })
    assert.equal(denied.code ?? denied.item.guardrail_decision, name)
  }
})

test("shortlist triage requires explicit selection and a daily budget", async () => {
  const { api } = server()
  await api("settings", { mode: "pr_only", ai_triage: "shortlist_only", ai_triage_daily_cap: 1 }, put)
  const { item } = await api("bugs", bug)
  assert.equal(item.triage_task_id, "")
  const path = "bugs/" + item.id
  const selected = (await api(path, { ai_triage: true }, patch)).item
  assert.equal((await api("/api/jobs/" + selected.triage_task_id)).kind, "research")
  assert.equal((await api(path, { ai_triage: true }, { ...patch, status: 409 })).code, "ai_triage_daily_cap")
})

test("shared fingerprint vector, cross-source dedup, hostile attributes and storage failure", async () => {
  const { api, parts } = server({ STORAGE_BUCKET: undefined })
  const event = { title: "Crash", route: "/api/tasks/submit", status_code: 500,
    attributes: { api_key: "omit-this", email: "reporter@example.org" } }
  const { item } = await api("telemetry", event)
  assert.equal(item.fingerprint, "a4cc035e796065f5f31f51aa37f175af20d00b58ee2f5eefe0956df8c7c8a31f")
  assert.equal((await api("bugs", event)).item.occurrences, 2)
  assert.doesNotMatch(JSON.stringify(parts), /omit-this|reporter@example/)
  await api("telemetry", { resourceLogs: 5000000 }, { status: 400 })
  await api("feature-requests", { description: "mock", attachments: [
    { type: "image/png", base64: "iVBORw0KGgo=" }] }, { status: 503 })
  assert.deepEqual((await api("feature-requests")).items, [])
})

test("alerts, URL attachments and /v1/intake aliases", async () => {
  const { api } = server()
  const alert = { source: "pagerduty", title: "Checkout latency", description: "p99 above budget",
    severity: "high", status: "firing", summary: "Checkout latency", dedup_key: "pagerduty:1",
    service: "checkout", stack_trace: "timeout" }
  const posted = await api("alerts", alert)
  assert.equal(posted.item.title, "Checkout latency")
  assert.equal(posted.item.guardrail_decision, "min_occurrences")
  assert.equal((await api("/v1/intake/alerts", { ...alert, title: "Checkout latency 2" })).ok, true)
  const shot = "https://cdn.example/shot.png"
  const feature = (await api("feature-requests", { ...report, attachments: [shot] })).item
  assert.equal(feature.attachments[0].url, shot)
  assert.equal(feature.attachments[0].key, "")
  const linked = (await api("feature-requests", { ...report, description: "Linked mock " + shot,
    attachments: [{ url: shot, name: "shot.png" }] })).item
  assert.equal(linked.attachments[0].url, shot)
  const bug = (await api("bugs", { title: "Form crash", attachments: [shot] })).item
  assert.equal(bug.attachments[0].url, shot)
  await api("feature-requests", { ...report, attachments: ["javascript:alert(1)"] }, { status: 400 })
  await api("feature-requests", { ...report, attachments: ["https://user:pass@cdn.example/shot.png"] }, { status: 400 })
  const viaAlias = await api("/v1/intake/bugs", { title: "Alias crash", route: "/api/tasks/submit", status_code: 500 })
  assert.equal(viaAlias.item.title, "Alias crash")
  assert.equal((await api("/v1/intake/features", { title: "Filter jobs by owner" })).item.description, "Filter jobs by owner")
  assert.equal((await api("/v1/intake/telemetry", { message: "slow", duration_ms: 5000, status_code: 200 })).ok, true)
  assert.equal((await api("/v1/intake/settings")).settings.mode, "pr_only")
  await api("/v1/intake/unknown", {}, { status: 404 })
})

test("parallel deliveries submit at most one PR per fingerprint", async () => {
  const { api, state } = server()
  await api("settings", { mode: "pr_only", min_occurrences: 2 }, put)
  await Promise.all([1, 2, 3].map(session_id => api("telemetry", { ...bug, session_id })))
  const { items } = await api("bugs")
  assert.equal(items[0].occurrences, 3)
  assert.equal(items[0].distinct_sessions, 3)
  assert.equal(Object.keys(state.fleet.read().s.queues.default).length, 1)
})

test("a telemetry burst is refused before it reaches the state, and other requests keep working", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 2) })
  const { api, send, state } = server()
  let writes = 0
  const write = state.fleet.write.bind(state.fleet)
  state.fleet.write = text => { writes++; write(text) }
  const direct = user => state.fetch(new Request("https://core.blasto.dev/api/intake/telemetry", { method: "POST",
    body: JSON.stringify({ message: "Failed", status_code: 500 }),
    headers: { Authorization: "Bearer installation-test", "X-Blasto-User-Id": user, "Accept-Language": "es" } }))
  const burst = await Promise.all(Array.from({ length: 120 }, () => direct("burst")))
  assert.deepEqual([burst.filter(r => r.status === 200).length, burst.filter(r => r.status === 429).length], [20, 100])
  assert.equal(writes, 20)
  const refused = burst.at(-1)
  assert.equal(refused.headers.get("Retry-After"), "10")
  const reply = await refused.json()
  assert.deepEqual([reply.ok, reply.code, reply.retry_after], [false, "rate_limited", 10])
  assert.match(reply.error, /^Core está recibiendo/)
  // One noisy tenant leaves room for others, and nothing but telemetry is limited.
  assert.equal((await direct("quiet")).status, 200)
  await api("bugs", { title: "Crash" }, { user: "burst" })
  await api("/api/tasks/submit", { id: "work", prompt: "work" }, { user: "burst" })
  assert.equal((await api("/api/jobs/work", undefined, { user: "burst" })).status, "waiting")
  // The edge learns the wait from Core and answers alone until it ends.
  const reached = t.mock.method(state, "fetch")
  assert.equal((await send("/v1/intake/telemetry", { user: "burst" })).status, 429)
  assert.equal(reached.mock.callCount(), 1)
  const edge = await send("/api/intake/telemetry", { user: "burst" })
  assert.deepEqual([edge.status, edge.headers.get("Retry-After"), reached.mock.callCount()], [429, "10", 1])
  t.mock.timers.tick(10_000)
  assert.equal((await send("/api/intake/telemetry", { user: "burst" })).status, 200)
})

test("the edge holds at most four open telemetry uploads per sender", async t => {
  const { send, state } = server()
  const waiting = []
  t.mock.method(state, "fetch", () => new Promise(done => waiting.push(done)))
  const open = Array.from({ length: 100 }, () => send("/api/intake/telemetry", { user: "edge" }))
  while (waiting.length < 4) await new Promise(setImmediate)
  const refused = await Promise.all(open.slice(4))
  assert.ok(refused.every(r => r.status === 429 && r.headers.get("Retry-After") === "1"))
  assert.equal(waiting.length, 4)
  waiting.splice(0).forEach(done => done(Response.json({ ok: true })))
  assert.ok((await Promise.all(open.slice(0, 4))).every(r => r.status === 200))
  const next = send("/api/intake/telemetry", { user: "edge" })
  while (!waiting.length) await new Promise(setImmediate)
  waiting[0](Response.json({ ok: true }))
  assert.equal((await next).status, 200)
})

test("grouped telemetry counts every occurrence", async () => {
  const { api } = server()
  const event = { service: "orders", message: "Failed", status_code: 500 }
  const first = (await api("telemetry", { events: [{ ...event, occurrences: 40 }] })).item
  assert.deepEqual([first.occurrences, first.state], [40, "building"])
  assert.equal((await api("telemetry", { events: [{ ...event, occurrences: "9" }, { ...event, occurrences: -5 }] })).item.occurrences, 42)
  assert.equal((await api("telemetry", { events: [{ ...event, occurrences: 5000 }] })).item.occurrences, 1042)
  assert.equal((await api("bugs", { title: "One", occurrences: 40 })).item.occurrences, 1)
  // A full window stays usable. Large groups in one batch must not overflow a list.
  await api("settings", { max_pending_queue_depth: 100 }, put)
  const many = await api("telemetry", { events: Array.from({ length: 50 }, (_, i) => ({ ...event, service: "s" + i, occurrences: 1000 })) })
  assert.ok(many.items.every(item => item.occurrences === 1000))
  await api("settings", { mode: "pr_only", storm_threshold: 2000 }, put)
  assert.equal((await api("telemetry", event)).item.guardrail_decision, "storm_threshold")
})
