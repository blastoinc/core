import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"

const wrangler = createRequire(import.meta.resolve("wrangler"))
import { Miniflare } from "./harness.mjs"
import { alias } from "./fixtures/sql.mjs"
const { buildSync } = wrangler("esbuild")
const script = buildSync({
  entryPoints: ["src/index.ts"],
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text
const { meets, selectWorker, workerReport } = await import("data:text/javascript," + encodeURIComponent(buildSync({
  entryPoints: ["src/routing.ts"], bundle: true, format: "esm", write: false, alias,
}).outputFiles[0].text))

const GIB = 2 ** 30
const node = (node_id, features = [], { tools = {}, disk = 100 * GIB, load = 0, slots = 1, ...rest } = {}) => ({
  ...rest, node_id, max_concurrency: slots,
  capabilities: { os: "linux", arch: "x86_64", toolchains: tools, features },
  telemetry: { disk_free_bytes: disk, load_avg: [load, load, load], cpu_count: 4 },
})

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01", bindings: { FOREMAN_API_TOKEN: "admin" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  const request = async (path, data, { token = "admin", status = 200, method = data ? "POST" : "GET" } = {}) => {
    const response = await mf.dispatchFetch("https://core.test/api/" + path, {
      method, body: data && JSON.stringify(data),
      headers: { Origin: "https://core.test", ...(token && { Authorization: "Bearer " + token }) },
    })
    assert.equal(response.status, status, path)
    return response
  }
  const api = async (...args) => (await request(...args)).json()
  const join = async (...args) => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { ...node(...args), providers: ["codex"] }, { token })
    return token
  }
  const claim = async (name, token) => (await api("nodes/" + name + "/claim", {}, { token })).task?.id
  return { request, api, join, claim }
}

test("A worker must meet every requirement", () => {
  const a = node("a", ["gpu"], { tools: { node: "20.9.0", rust: "" }, disk: 10 * GIB, labels: ["office"] })
  for (const [needs, expected] of [
    [{}, true],
    [{ required_capabilities: ["linux", "gpu", "node", "office"] }, true],
    [{ required_capabilities: ["darwin"] }, false],
    [{ required_features: ["node"] }, false],
    [{ required_toolchains: ["node", "rust"] }, true],
    [{ required_toolchains: { node: "20" } }, true],
    [{ required_toolchains: { node: "20.10" } }, false],
    [{ required_toolchains: { rust: "1.80" } }, false],
    [{ needs_browser: true }, false],
    [{ min_disk_free_bytes: 10 * GIB }, true],
    [{ min_disk_free_bytes: 10 * GIB + 1 }, false],
  ]) assert.equal(meets(a, needs), expected, JSON.stringify(needs))
})

test("Affinity comes first, then slots, load and disk", () => {
  const pick = (nodes, needs = {}, loads = {}, home) =>
    selectWorker(nodes, needs, new Map(Object.entries(loads)), home)?.node_id
  const nodes = [node("a"), node("b", [], { load: 3 }), node("c", [], { load: 2 })]
  assert.equal(pick(nodes, { preferred_worker_id: "b" }, {}, "c"), "b")
  assert.equal(pick(nodes, {}, {}, "c"), "c")
  assert.equal(pick(nodes, { preferred_worker_id: "b" }, { b: 1 }), "a")
  assert.equal(pick([node("a", [], { slots: 2 }), node("b", [], { slots: 4 })], {}, { a: 1, b: 1 }), "b")
  assert.equal(pick([node("a", [], { load: 2 }), node("b", [], { load: 1 })]), "b")
  assert.equal(pick([node("a", [], { disk: GIB }), node("b")]), "b")
  assert.equal(pick([node("a")], {}, { a: 1 }), undefined)
})

test("Worker reports keep only valid known fields", () => {
  const report = workerReport({ capabilities: { toolchains: ["node"], extra: 1 }, telemetry: { cpu_count: 2, extra: 1 } })
  assert.deepEqual(report.capabilities, { os: "", arch: "", toolchains: { node: "" }, features: [] })
  assert.equal(report.telemetry.cpu_count, 2)
  assert.equal("extra" in report.telemetry, false)
  assert.throws(() => workerReport({ telemetry: { cpu_count: "2" } }))
  assert.throws(() => workerReport({ capabilities: { features: "browser" } }))
})

test("Jobs go to capable workers, which report live telemetry", async t => {
  const { request, api, join, claim } = server(t)
  const a = await join("a", [], { disk: GIB }), b = await join("b", ["browser"], { tools: { node: "22.1.0" }, slots: 3 })
  await api("tasks/submit", { id: "web", prompt: "Check it", needs_browser: true, required_toolchains: { node: "20" } })
  assert.equal(await claim("a", a), undefined)
  assert.equal(await claim("b", b), "web")
  await api("tasks/submit", { id: "pinned", prompt: "Check it", preferred_worker_id: "b" })
  assert.equal(await claim("a", a), undefined)
  assert.equal(await claim("b", b), "pinned")
  await api("tasks/submit", { id: "build", prompt: "Build", min_disk_free_bytes: 200 * GIB })
  assert.equal(await claim("a", a), undefined)
  await api("nodes/a/heartbeat", { telemetry: { disk_free_bytes: 300 * GIB } }, { token: a })
  const { workers } = await api("workers")
  const [first, second] = ["a", "b"].map(id => workers.find(w => w.worker_id === id))
  assert.equal(first.telemetry.disk_free_bytes, 300 * GIB)
  assert.deepEqual(second.capabilities, { os: "linux", arch: "x86_64", toolchains: { node: "22.1.0" },
    features: ["browser"], max_concurrency: 3, active_jobs: 2 })
  assert.equal(await claim("a", a), "build")
  await request("tasks/submit", { prompt: "Bad", needs_browser: "yes" }, { status: 400 })
})

test("The API contract is versioned and discoverable", async t => {
  const { api } = server(t), api_version = "2026-12-22"
  assert.deepEqual(await api("capabilities"), { ok: true, service: "core", api_version, capabilities: {
    schedules: true, schedules_api_version: "v1", flexible_schedules: true,
    context_global: true, memory_clear: true, memory_export: true, memory_import: true, clear_epoch: true,
    trust_guardrails: { api_version: "v1", base: "/api/trust", risk_tiers: true, approvals: true,
      hard_caps: true, audit: true, undo: true, scoped_leases: true, secret_redaction: true,
      kill_switch: true, dry_run: true, circuit_breakers: true },
    db_backends: ["durable_object", "d1", "hyperdrive"],
    database_options: ["hyperdrive_mysql", "d1"], recommended_database: "hyperdrive_mysql",
    object_backends: ["local", "r2", "s3", "azure_blob", "gcs", "node"],
    component_auto_updates: true, versioned_migrations: true, crash_recovery_rollback: true,
    health_recovery: true, state_sync: true, storage_policy: true,
    model_servers: true, file_servers: true, workers_ai: true, in_app_docs: true, help_assistant: true,
    ai_model_catalog: true, model_migration: true, speed_modes: true, ai_key_overrides: true,
    worker_telemetry: true, capability_routing: true, browser_control: true, human_takeover: true, browser_stream: true,
    multi_tenant_workspaces: true, project_sharing: true, system_wide_bots: true,
    shared_spaces: true, vibe_bot_activity: true,
    remote_desktop_control: true, onepassword_connector: true, core_secrets_vault: true,
    remote_credential_fill: true, remote_webauthn_bridge: true,
    sso_broker: true,
    invite_only_signup: false, invite_codes: false, waitlist: false, waitlist_enabled: false, setup_code_required: true,
    guided_setup: true, cloudflare_email: true, multi_provider_email: true,
    password_reset: true, email_verification: true, job_wait: true,
    unified_intake: true, dual_scored_queues: true } })
  for (const path of ["workers", "browser/sessions"]) {
    const found = await api(path)
    assert.deepEqual([found.ok, found.api_version], [true, api_version])
    assert.deepEqual(await api(path, undefined, { token: "wrong", status: 401 }),
      { ok: false, api_version, error: "unauthorized" })
  }
  assert.deepEqual(await api("browser/sessions/missing", undefined, { status: 404 }),
    { ok: false, api_version, error: "unknown_session" })
  assert.deepEqual(await api("browser/sessions", { bot_id: "../x" }, { status: 400 }),
    { ok: false, api_version, error: "Invalid request or upstream failure" })
  assert.equal("api_version" in await api("nodes"), false)
})

test("Browser sessions open, act and close on a browser worker", async t => {
  const { request, api, join } = server(t)
  await join("a")
  assert.equal((await api("browser/sessions", {}, { status: 409 })).error, "no_capable_worker")
  await join("b", ["browser"], { slots: 2 })
  const session = await api("browser/sessions", { bot_id: "bot", initial_url: "https://one.example/" })
  assert.deepEqual([session.worker_id, session.status, session.controller], ["b", "active", "ai"])
  assert.equal("page" in session, false)
  const path = "browser/sessions/" + session.id
  assert.deepEqual(await api(path), session)
  assert.equal((await api("browser/sessions?bot_id=other")).sessions.length, 0)
  assert.equal((await api("workers")).workers.find(w => w.worker_id === "b").telemetry.active_browser_sessions, 1)

  const calls = {
    navigate: { url: "https://two.example/" }, click: { x: 5, y: 6 }, type: { selector: "#user", text: "hunter2" },
    key: { key: "Enter" }, scroll: { y: 40 }, screenshot: {}, dom_snapshot: {}, back: {}, forward: {}, reload: {},
  }
  const done = {}
  for (const [action, params] of Object.entries(calls)) done[action] = await api(path + "/action", { action, ...params })
  assert.equal(done.navigate.session.url, "https://two.example/")
  assert.deepEqual(done.scroll.result, { scroll: [0, 40] })
  assert.match(done.screenshot.result.screenshot, /^data:image\//)
  assert.match(done.dom_snapshot.result.dom, /data-length="7"/)
  assert.equal(done.back.session.url, "https://one.example/")
  assert.equal(done.forward.session.url, "https://two.example/")
  assert.deepEqual(done.reload.session.actions.map(a => a.action), Object.keys(calls))
  assert.equal(JSON.stringify(done).includes("hunter2"), false)
  for (const bad of [{ action: "eval" }, { action: "click" }, { action: "navigate", url: "javascript:alert(1)" }])
    await request(path + "/action", bad, { status: 400 })

  assert.equal((await api(path, undefined, { method: "DELETE" })).status, "closed")
  assert.equal((await api(path + "/action", { action: "reload" }, { status: 409 })).error, "session_closed")
  assert.equal((await api("browser/sessions/missing", undefined, { status: 404 })).error, "unknown_session")
  await request("browser/sessions", undefined, { token: "wrong", status: 401 })
})

test("A human takeover pauses the AI until control is handed back", async t => {
  const { api, join } = server(t)
  await join("b", ["browser"])
  const path = "browser/sessions/" + (await api("browser/sessions", {})).id
  const human = { action: "click", x: 1, y: 2, actor: "human" }
  assert.equal((await api(path + "/action", human, { status: 409 })).error, "controlled_by_ai")
  const taken = await api(path + "/control", { controller: "human", actor: "sam", reason: "Sign in" })
  assert.equal(taken.controller, "human")
  assert.equal(taken.actions.at(-1).reason, "Sign in")
  const refusal = await api(path + "/action", { action: "reload" }, { status: 409 })
  assert.deepEqual([refusal.error, refusal.controller], ["paused_for_human", "human"])
  assert.equal((await api(path + "/action", human)).ok, true)
  assert.equal((await api(path + "/control", { controller: "ai", actor: "ai" }, { status: 409 })).error, "paused_for_human")
  await api(path + "/control", { controller: "ai" })
  assert.equal((await api(path + "/action", { action: "reload" })).ok, true)
})

test("A view token opens one stream without signing in", async t => {
  const { request, api, join } = server(t)
  await join("b", ["browser"], { slots: 2 })
  const { id } = await api("browser/sessions", { initial_url: "https://example.org/" })
  const other = await api("browser/sessions", {})
  const path = "browser/sessions/" + id, frame = await api(path + "/stream")
  assert.deepEqual([frame.session_id, frame.url, frame.controller], [id, "https://example.org/", "ai"])
  assert.match(frame.frame, /^data:image\//)
  const query = "?view_token=" + frame.view_token, denied = { token: "", status: 401 }
  assert.equal((await api(path + "/stream" + query, undefined, { token: "" })).view_token, frame.view_token)
  await request(path + "/stream", undefined, denied)
  await request(path + "/stream" + query + "0", undefined, denied)
  await request("browser/sessions/" + other.id + "/stream" + query, undefined, denied)
  await request(path + query, undefined, denied)
  await request(path + "/action" + query, { action: "reload" }, denied)

  const response = await request(path + "/stream?format=sse")
  assert.match(response.headers.get("Content-Type"), /text\/event-stream/)
  await api(path, undefined, { method: "DELETE" })
  const events = (await response.text()).split("\n\n").filter(Boolean).map(e => JSON.parse(e.replace("data: ", "")))
  assert.deepEqual([events.at(-1).status, events.at(-1).frame], ["closed", null])
})
