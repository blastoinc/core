import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const script = buildSync({ entryPoints: ["src/index.ts"], bundle: true, format: "esm",
  alias, external: ["cloudflare:workers"], write: false }).outputFiles[0].text

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "installation-test", BLASTO_CONNECTOR_KEY: "test-connector" },
  })
  t.after(() => mf.dispose())
  return async (path, data, { user = "alice", method = data ? "POST" : "GET",
    status = 200, token = "installation-test", surface } = {}) => {
    const route = path.startsWith("/") ? path : "/trust/" + path
    const res = await mf.dispatchFetch("https://core.blasto.dev/api" + route, {
      method, body: JSON.stringify(data), headers: { Authorization: "Bearer " + token,
        "X-Blasto-User-Id": user, Origin: "https://core.blasto.dev", ...(surface && { "X-Blasto-Surface": surface }) },
    })
    if (status) assert.equal(res.status, status, path)
    if (res.headers.get("content-type")?.startsWith("text/csv")) return res.text()
    const result = await res.json()
    if (route.startsWith("/trust/")) {
      assert.equal(result.ok, res.ok)
      assert.equal(result.api_version, "v1")
    }
    return result
  }
}

test("capabilities stay additive, with RBAC and Spanish errors", async t => {
  const api = server(t), metadata = await api("/capabilities")
  assert.equal(metadata.api_version, "2026-12-22")
  assert.ok(metadata.capabilities.workers_ai)
  assert.deepEqual((await api("/health")).trust_guardrails, metadata.capabilities.trust_guardrails)
  const spec = JSON.parse(readFileSync("../spec/trust-guardrails.blasto.blastospec"))
  for (const flag of spec.capabilities) assert.equal(metadata.capabilities.trust_guardrails[flag], true)
  const [en, es] = ["en", "es"].map(lang => JSON.parse(readFileSync("../blasto_node/locales/" + lang + ".json")))
  for (const key of Object.keys(en).filter(k => k.startsWith("trust_"))) {
    assert.ok(es[key])
    assert.doesNotMatch(es[key], /\u2014|\b(tu|tú)\b/i)
  }
  await api("caps", undefined, { status: 401, token: "invalid" })
  await api("/users", { id: "reader", username: "reader", core_role: "viewer" }, { user: "owner" })
  const { token } = await api("/users/reader/token", {}, { user: "owner" })
  await api("audit", undefined, { token, status: 403 })
  await api("/preferences", { preferred_language: "es" })
  assert.equal((await api("evaluate", {}, { status: 400 })).error, es.trust_invalid_request)
})

test("approval binds exact arguments, tenant, actor and one consumption", async t => {
  const api = server(t)
  const action = { action: "payments.charge", risk_tier: "read", payload: { amount: 42 } }
  const { approval, risk_tier } = await api("evaluate", action)
  assert.equal(risk_tier, "high_risk")
  const path = "approvals/" + approval.id
  assert.deepEqual((await api("approvals?status=pending&risk_tier=high_risk&user=alice")).approvals, [approval])
  assert.deepEqual((await api("approvals", undefined, { user: "bob" })).approvals, [])
  await api(path + "/approve", {}, { user: "bob", status: 404 })
  await api(path + "/approve", { surface: "web", spoken_confirmation: true }, { surface: "carplay", status: 403 })
  const result = await api(path + "/approve", { actor: "mallory", reason: "reviewed" })
  assert.equal(result.approval.actor, "alice")
  await api(path + "/deny", {}, { status: 409 })
  const commit = { ...action, approval_id: approval.id }
  await api("actions/commit", { ...commit, payload: { amount: 43 } }, { status: 409 })
  const replies = await Promise.all([1, 2].map(() => api("actions/commit", commit, { status: 0 })))
  assert.equal(replies.filter(r => r.approval?.status === "consumed").length, 1)
  assert.equal(replies.filter(r => r.code === "approval_invalid").length, 1)
  const required = await api("actions/commit", { action: "unregistered" }, { status: 409 })
  assert.equal(required.code, "approval_required")
  await api("approvals/" + required.approval.id + "/deny", { reason: "declined" })
  assert.equal((await api("approvals?status=denied")).approvals.length, 1)
})

test("CarPlay credential and originating request cannot be downgraded", async t => {
  const api = server(t)
  await api("/users", { id: "driver", username: "driver", core_role: "owner" }, { user: "owner" })
  const { token } = await api("/users/driver/token", { surface: "carplay" }, { user: "owner" })
  for (const action of ["payments.charge", "deploy.prod", "jobs.delete", "unregistered"]) {
    const denied = await api("evaluate", { action, risk_tier: "read", surface: "web",
      carplay_allowed: true, spoken_confirmation: true }, { token, status: 403 })
    assert.equal(denied.code, "carplay_forbidden")
  }
  await api("/connectors/mail/send", { confirm_send: true }, { token, status: 403 })
  const { approval } = await api("evaluate", { action: "message.send" }, { token })
  const path = "approvals/" + approval.id + "/approve"
  await api(path, { surface: "web" }, { user: "driver", status: 403 })
  await api(path, { spoken_confirmation: "true" }, { token, status: 400 })
  await api(path, { spoken_confirmation: true }, { token })
  await api("actions/commit", { action: "message.send", approval_id: approval.id }, { token })
  await api("kill-switch/pause", { scope: "user" }, { token })
  assert.ok((await api("kill-switch", undefined, { user: "driver" })).paused)
  assert.equal((await api("kill-switch")).paused, false)
})

test("all cap windows, warnings, freeze and parallel reservations", async t => {
  const api = server(t)
  await api("caps", { scope: "bot", bot_id: "a", daily: { tokens: 100 } }, { method: "PUT" })
  await api("caps", { scope: "tenant", monthly: { spend_usd: 1 } }, { method: "PUT" })
  await api("caps", { scope: "user", daily: { outbound_actions: 2 } }, { method: "PUT" })
  for (const tokens of [-1, true, "2", 0.5])
    await api("usage/record", { usage: { tokens } }, { status: 400 })
  for (const [tokens, expected] of [[75, [75]], [15, [75, 90]]]) {
    const result = await api("usage/record", { bot_id: "a", usage: { tokens } })
    assert.deepEqual(result.alerts.map(a => a.threshold), expected)
  }
  await api("usage/check", { bot_id: "a", usage: { tokens: 10 } })
  assert.ok((await api("usage/record", { bot_id: "a", usage: { tokens: 10 } })).frozen)
  assert.equal((await api("usage?bot_id=b")).frozen, false)
  await api("evaluate", { bot_id: "a", action: "email.read" }, { status: 429 })
  await api("usage/record", { usage: { spend_usd: 0.9, outbound_actions: 1 } })
  await api("usage/record", { usage: { spend_usd: 0.11, outbound_actions: 1 } }, { status: 429 })
  await api("usage/record", { usage: { spend_usd: 0.1 } })
  assert.equal((await api("/tasks/submit", { prompt: "work" }, { status: 429 })).code, "cap_exceeded")
  await api("caps", { scope: "tenant", daily: { tool_calls: 1 } }, { user: "bob", method: "PUT" })
  const replies = await Promise.all([1, 2].map(() =>
    api("usage/record", { usage: { tool_calls: 1 } }, { user: "bob", status: 0 })))
  assert.equal(replies.filter(r => r.ok).length, 1)
  assert.equal(replies.filter(r => r.code === "cap_exceeded").length, 1)
})

test("dry run, redaction, filtered JSON and CSV, idempotent undo", async t => {
  const api = server(t)
  const nested = ["AKIA1234567890123456", "sk_live_example123", "eyJabc.xyz.signature", "Bearer hidden",
    "-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----"]
  const value = { nested, password: "hide-me", api_key: "private-key", safe: "invoice" }
  const action = { action: "payments.charge", surface: "mobile", payload: value }
  const before = await api("usage")
  const dry = await api("dry-run", action)
  assert.deepEqual(dry.side_effects, ["external_action"])
  assert.equal(dry.decision, "approval_required")
  assert.deepEqual(dry.preview, (await api("redact", { value })).value)
  assert.deepEqual(await api("usage"), before)
  assert.deepEqual((await api("audit")).entries, [])
  assert.deepEqual((await api("approvals")).approvals, [])
  await api("evaluate", action)
  const query = "?q=invoice&actor=alice&tenant=alice&surface=mobile&risk_tier=high_risk&action=payments.charge&limit=1"
  const { entries } = await api("audit" + query)
  assert.equal(entries.length, 1)
  assert.deepEqual((await api("audit/export" + query + "&format=json")).entries, entries)
  const csv = await api("audit/export" + query + "&format=csv")
  assert.ok(csv.includes(entries[0].id))
  for (const secret of [...nested, "hide-me", "private-key"])
    assert.ok(!(csv + JSON.stringify([dry, entries])).includes(secret))
  await api("audit/" + entries[0].id + "/undo", {}, { status: 409 })
  const result = await api("caps", { scope: "user", daily: { tokens: 50 } }, { method: "PUT" })
  const path = "audit/" + result.audit_id + "/undo"
  await api(path, {}, { user: "bob", status: 404 })
  assert.deepEqual(await api(path, {}), await api(path, {}))
  assert.deepEqual((await api("caps")).policies, [])
  assert.equal((await api("audit?action=audit.undo")).entries.length, 1)
})

test("connector bearer cannot change task, tenant or scope", async t => {
  const api = server(t), ctx = { bot_id: "b", task_id: "t", scopes: ["tasks:read"] }
  await api("leases", { ...ctx, scopes: ["*"] }, { status: 400 })
  await api("leases", { ...ctx, ttl_seconds: 901 }, { status: 400 })
  const { lease, lease_token } = await api("leases", ctx)
  const verify = { ...ctx, lease_token }
  await api("leases/verify", verify)
  for (const edit of [{ bot_id: "other" }, { task_id: "other" }, { scopes: ["email:send"] }])
    await api("leases/verify", { ...verify, ...edit }, { status: 403 })
  await api("leases/verify", verify, { user: "bob", status: 403 })
  const { account } = await api("/connectors/accounts", { provider: "apple", auth_mode: "device_bridge" })
  await api("/connectors/apple/device-bridge", { snapshot: { reminders: [{ title: "test" }] } })
  const path = "/connectors/tasks?account_id=" + account.id
  await api(path, undefined, { user: "bob", token: lease_token })
  await api("/connectors/mail/send", { confirm_send: true }, { token: lease_token, status: 403 })
  await api("audit", undefined, { token: lease_token, status: 401 })
  await api("leases/" + lease.id + "/revoke", {})
  await api(path, undefined, { token: lease_token, status: 403 })
  assert.ok(!JSON.stringify(await api("audit")).includes(lease_token))
})

test("Pulse and Vibe trip a breaker, stop a live claim and drain grants", async t => {
  const api = server(t), ctx = { bot_id: "b", task_id: "t", store_id: "s", org_id: "o" }
  const scopes = ["jobs:submit"], { lease_token } = await api("leases", { ...ctx, scopes })
  await api("/tasks/submit", { ...ctx, id: "t", prompt: "work", lease_token })
  const { token } = await api("/nodes/tokens", {})
  await api("/nodes/register", { node_id: "cpu", providers: ["codex"] }, { token })
  const claim = await api("/nodes/cpu/claim", {}, { token })
  assert.equal(claim.task.task_id, "t")
  assert.deepEqual(await api("/nodes/secrets", { lease_id: claim.lease_id }, { token }), { env: {} })
  await api("evaluate", { ...ctx, action: "payments.charge" })
  const signal = { bot_id: "b", service: "shop", signal: "invariant" }
  const { rule } = await api("breakers", { ...signal, threshold: 2 }, { method: "PUT" })
  for (const [source, tripped] of [["pulse", false], ["vibe", true], ["pulse", false]])
    assert.equal((await api("breakers/signals", { ...signal, source })).tripped, tripped)
  assert.equal((await api("breakers")).alerts.length, 1)
  const grouped = { ...signal, bot_id: "other", source: "pulse" }
  await api("breakers", { ...grouped, threshold: 5 }, { method: "PUT" })
  for (const count of [0, 1001, 1.5, true, "3"]) await api("breakers/signals", { ...grouped, count }, { status: 400 })
  assert.equal((await api("breakers/signals", { ...grouped, count: 4 })).tripped, false)
  assert.equal((await api("breakers/signals", grouped)).tripped, true)
  assert.deepEqual((await api("/nodes/cpu/heartbeat", {}, { token })).lease_ids, [])
  assert.equal((await api("/jobs/t")).status, "stopped")
  assert.equal((await api("approvals?bot=b")).approvals[0].status, "cancelled")
  const stop = { scope: "bot", scope_id: "b", reason: "fixed" }
  await api("kill-switch/resume", stop, { status: 409 })
  await api("breakers/" + rule.id + "/reset", { reason: "resolved" })
  await api("kill-switch/resume", stop)
  await api("leases/verify", { ...ctx, lease_token, scopes }, { status: 403 })
  assert.equal((await api("/nodes/cpu/claim", {}, { token })).task, null)
  for (const [scope, scope_id] of [["store", "s"], ["org", "o"], ["user", "alice"], ["tenant", "alice"]]) {
    const stop = { scope, scope_id, reason: "reviewed" }
    await api("kill-switch/pause", stop)
    await api("evaluate", { ...ctx, action: "email.read" }, { status: 409 })
    await api("evaluate", { ...ctx, action: "email.read" }, { user: "bob" })
    await api("kill-switch/resume", stop)
  }
  await api("kill-switch/pause", { scope: "global" }, { status: 403 })
  await api("kill-switch/pause", { scope: "global" }, { user: "owner" })
  assert.ok((await api("kill-switch", undefined, { user: "bob" })).paused)
})

test("concrete dispatch rejects approval reuse, undo stops queued jobs", async t => {
  const api = server(t)
  const result = await api("/tasks/submit", { id: "work", prompt: "example" })
  assert.deepEqual(result.task_ids, ["work"])
  const queued = (await api("audit?action=jobs.submit")).entries.find(row => row.undo)
  const undo = "audit/" + queued.id + "/undo"
  assert.deepEqual(await api(undo, {}), await api(undo, {}))
  assert.equal((await api("/jobs/work")).status, "stopped")
  const path = "/jobs/work/delete"
  const { approval } = await api(path, { risk_tier: "read" }, { status: 409 })
  await api(path, {}, { status: 409 })
  await api(path, { extra: "changed" }, { status: 409 })
  await api("approvals/" + approval.id + "/approve", {})
  await api(path, { approval_id: approval.id })
  await api(path, { approval_id: approval.id }, { status: 409 })
})

test("overlapping heartbeat windows charge each reported tool call once and stop the exhausted claim", async t => {
  const api = server(t)
  await api("caps", { scope: "user", daily: { tool_calls: 3 } }, { method: "PUT" })
  await api("/tasks/submit", { id: "t", prompt: "work" })
  const { token } = await api("/nodes/tokens", {})
  await api("/nodes/register", { node_id: "cpu", providers: ["codex"] }, { token })
  const { lease_id } = await api("/nodes/cpu/claim", {}, { token })
  const event = { type: "tool_call", data: { password: "private-tool-value" } }
  for (const count of [1, 1, 2]) {
    const body = { lease_ids: [lease_id], streams: { [lease_id]: Array(count).fill(event) } }
    const reply = await api("/nodes/cpu/heartbeat", body, { token })
    assert.deepEqual(reply.lease_ids, count === 1 ? [lease_id] : [])
  }
  assert.ok((await api("usage")).frozen)
  const { entries } = await api("audit?action=tool.call")
  assert.equal(entries.length, 2)
  assert.ok(!JSON.stringify(entries).includes("private-tool-value"))
  assert.equal((await api("/jobs/t")).status, "stopped")
})

test("legacy consent is recorded and capped model execution requires bounded usage", async t => {
  const api = server(t)
  await api("/tasks/submit", { id: "old", prompt: "example" })
  await api("/jobs/old/stop", {})
  await api("/jobs/old/delete", {})
  const [approval] = (await api("approvals?status=consumed")).approvals
  assert.ok(approval.direct_consent)
  assert.equal(approval.actor, "alice")
  await api("caps", { scope: "user", daily: { tokens: 100 } }, { method: "PUT" })
  await api("actions/commit", { action: "model.infer" }, { status: 429 })
  await api("actions/commit", { action: "model.infer", usage: { tokens: 100 } })
  assert.ok((await api("usage")).frozen)
})

test("windowed errors and UTC usage boundaries", async () => {
  const source = buildSync({ entryPoints: ["src/trust.ts"], bundle: true, format: "esm", write: false, alias }).outputFiles[0].text
  const { Trust, prepare } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
  const state = { queues: {} }
  const policy = now => new Trust(state, "alice", now)
  const signal = { bot_id: "a", service: "shop", signal: "error", source: "pulse" }
  const prepared = await prepare(signal)
  policy(1).route("PUT", "/api/trust/breakers", { ...signal, threshold: 2, window_seconds: 10 }, prepared)
  for (const [now, expected] of [[10, false], [20, false], [21, true]])
    assert.equal(policy(now).route("POST", "/api/trust/breakers/signals", signal, prepared).tripped, expected)
  policy(1).route("PUT", "/api/trust/caps", { scope: "tenant", daily: { tokens: 100 } }, prepared)
  policy(2).reserveRun({}, "model.infer", {}, { BLASTO_AI_MAX_TOKENS: "90" })
  assert.equal(policy(3).usage({}).alerts.at(-1).threshold, 90)
  assert.deepEqual(policy(86401).usage({}).alerts, [])
})
