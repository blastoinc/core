// The move of the Durable Object's state into the core_ tables: where every piece goes, what stops
// the move, and that writing and checking the rows works the same on D1 and MySQL 8.
import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { backends, start } from "./fixtures/direct.mjs"

const big = "x".repeat(1_200_000)

const source = () => ({
  tenant: "acme", object_id: "object-1",
  doc: {
    nodes: {
      n1: { node_id: "n1", role: "worker", last_heartbeat: 1700000000.5, health: "ok", drained: true, owner_user_id: "u1" },
      n2: { role: "model", revoked: true, last_heartbeat: 0 },
    },
    queues: {
      default: {
        t1: {
          task_id: "t1", status: "running", owner_user_id: "u1", node_id: "n1", lease_id: "l1", lease_expires_at: 1700000100,
          depends_on: ["t0", "t0"], events: [{ type: "start" }, { type: "tool", text: "x" }], prompt: "hi",
        },
        t2: { status: "waiting" },
      },
      web: { t1: { status: "done", depends_on: [] } },
      empty: {},
    },
    jobs: { t9: { status: "waiting" }, t1: { status: "stale" } },
    tokens: { tok1: { owner_user_id: "u1", hash: "h1", node_id: "n1" }, tok2: { hash: "h2" } },
    config: { max_jobs: 2 }, config_version: 7, paused: false,
    projects: { default: { id: "default", name: "Default" }, empty: { id: "empty", owner_user_id: "u1" } },
    user_configs: { u1: { max_jobs: 1 } },
    reservations: { r1: { server: "n2", worker: "n1", started: 1, expires: 1700000200 } },
    workspaces: { w1: { owner_user_id: "u1", workspace_id: "w1" }, w2: "n2" },
    workspaceHomes: { w1: "n1", lost: "n1" },
    recoveries: [{ node_id: "n1", at: 1700000000, reason: "stale" }, { node_id: "n2", at: 1700000001 }],
    tombstones: { "default/t0": { owner_user_id: "u1", deleted: 1, expires: 1700000300000 } },
    file_secrets: { n3: "file-token" },
    free_premium_usage: { acme: { day: "2026-12-27", daily: 2, burst: [] } },
    tenant_users: { u1: { id: "u1", email: "u1@example.com", role: "member" }, u2: { id: "u2", email: "u2@example.com" } },
    project_shares: { default: { u1: { role: "editor" }, "\0new@example.com": { role: "viewer", pending: true } } },
    worker_updates: { policy: {}, sequence: 3 },
    trust: {
      "u:u1": {
        audit: [{ id: "a1", at: "2026-12-01T00:00:00.000Z" }, { id: "a2" }],
        leases: [{ id: "lease1", digest: "d1", expires_at: 1700000400, revoked: true }], policies: [{ id: "p1" }], counts: {},
      },
    },
    trust_global: { scope: "global" }, trust_stopped_at: 1700000000,
    schedules: { s1: { id: "s1", owner_user_id: "u1", project: "web", status: "active", next_run_at: "2026-12-28T09:00:00.000Z" } },
    schedule_runs: { s1: [{ run_id: "run2", started_at: "2026-12-27T09:00:00.000Z" }, { run_id: "run1", started_at: "2026-12-26T09:00:00.000Z" }] },
    intake: {
      intake: {
        settings: { mode: "auto" },
        store: { rows: [{ event: { fingerprint: "fp1" }, stats: { first_seen: 1700000000000 } }], tasks: [1, 2], triage: [], hits: [3] },
      },
      "intake:u%201": { settings: { mode: "off" } },
    },
    sso: { old: true },
  },
  credentials: {
    local_key: "k1", email_local_key: "k2", context_local_key: "k3", idp_key: { kid: "kid" },
    connections: { iv: "i", data: "d", local: true },
    "ai_key:global:openai": { iv: "g" }, "ai_key:user:openai": { iv: "o" }, "ai_key:user:anthropic:u%201": { iv: "u" },
    "ai_key:intake:openai": { iv: "old" },
    workers_ai: { account_id: "a" }, "workers_ai:u1": null,
    connect_github: { state: "s", expires: 1700000500000 },
    "connect_google.abc123": { state: "s2", owner_user_id: "u1", expires: 1700000600000 },
    gh_flow: { state: "g", expires: 1700000700000 }, oauth: null,
    "vcs:default": { core: { provider: "github", repo: "a/b" } }, "vcs:web:u%201": {},
    gh_app: { id: "1" }, github: { token: "old" }, openrouter: { key: "old" }, or_flow: { state: "old" },
    storage: { database: "d1", objects: "local" }, preferred_language: "es",
    "checkpoint:default:t1": { id: "c1", record: { saved_at: 1700000800, object_key: "c1" } },
    "user_checkpoint:u%201:web:t1": { record: {} },
    owner: { username: "admin", token: "ownertokenhash", key: "hmac" },
    idp_sessions: { sid1: { sid: "sid1", user_id: "u1", expires: 1700000900, sso: "ssokey", revoked: true } },
    email_provider: { provider: "smtp" }, user_email_preferences: { u1: { invite: true } },
    idp_refresh: { rd: { sid: "sid1", client_id: "c", expires: 1700001000 } },
    idp_codes: { cd: { sid: "sid1", client_id: "c", expires: 1700001001 } },
    idp_clients: { c: { client_id: "c", app: "vibe" } },
    sso: { sso_broker_enabled: true }, sso_flows: { st: { nonce: "n", expires: 1700001100 } },
    sso_handoffs: { hd: { user: "u1", expires: 1700001101 } }, sso_sessions: { sd: { user: "u1", sid: "sid1", expires: 1700001102 } },
    sso_revoked: { sid0: { expires: 1700001103 } },
    sso_links: { "https://idp.example|sub1": { user: "u1", idp: "x" } }, sso_audit: [{ event: "login", time: 1700001200 }],
    users: {
      u1: { id: "u1", username: "ann", email: "ann@example.com", active: false, token: "u1tokenhash", token_surface: "api" },
      u3: { id: "u3", username: "cy" },
    },
    user_preferences: { u1: { theme_preference: "dark" } }, mfa_policy: { mode: "off" },
    mfa_sessions: { md: { user: "u1", expires: 1700001300 } }, mfa_challenges: { mc: { user: "u1", expires: 1700001301 } },
    qr_challenges: { q1: { mode: "link", user_id: "u1", expires: 1700001302 } },
    browser: { key: "bk", sessions: {} },
    "remote:5:admin:w1": "sealed-remote", "remote-user:u%201:w2": "sealed-remote-2",
    connectors: { iv: "i", data: "d" }, "connectors:u%201": { iv: "i2", data: "d2" },
    system_context: { revision: 1 }, "system_context:u%201": { revision: 2 }, "system_context_global:default": { revision: 3 },
    "memory_import_preview:user:p1": { preview_id: "p1", expires_at: "2026-12-29T00:00:00.000Z" },
    "memory_import_preview:user:p2:u%201": { preview_id: "p2" },
    stack_updates: { seen: 1 }, "component-updates": { revision: 1 }, update: { state: "idle" },
    waitlist: [{ id: "w", email: "x@example.com" }],
  },
  workers: [{ id: "w-a", seen: "2026-12-27T00:00:00Z", data: '{"version":"1"}' }, { id: "user_sync:u1/w-b", seen: null, data: "{}" }],
  jobs: [{ id: "t1", worker: "w-a", data: '{"task_id":"t1","owner_user_id":"u1"}' }, { id: "web/t5", worker: null, data: '{"task_id":"t5"}' }],
  events: [{ id: 5, job: "t1", data: '{"n":1}' }, { id: 9, job: "t1", data: '{"n":2}' }],
  pending: [{ id: "p-b", worker: "w-a", kind: "task", data: '{"action":"stop"}' }, { id: "p-a", worker: "w-a", kind: "answer", data: "{}" }],
  kv: {
    "blasto-license": { scope: "s", activated: "key" }, "machine-hash": "mh",
    "object:files/a.txt:000001": "world", "object:files/a.txt:000000": "hello ",
  },
})

const TABLES = [
  "core_meta", "core_tenants", "core_users", "core_owner", "core_projects", "core_project_shares", "core_nodes", "core_node_tokens",
  "core_jobs", "core_job_dependencies", "core_job_events", "core_job_tombstones", "core_sync_workers", "core_sync_jobs",
  "core_sync_events", "core_worker_commands", "core_sessions", "core_api_tokens", "core_oidc_clients", "core_oidc_grants",
  "core_auth_flows", "core_sso_links", "core_secrets", "core_settings", "core_trust", "core_trust_leases", "core_audit",
  "core_schedules", "core_schedule_runs", "core_workspaces", "core_reservations", "core_checkpoints", "core_checkpoint_heads",
  "core_objects", "core_intake", "core_licenses", "core_usage", "core_components", "core_recoveries", "core_context", "core_object_chunks",
]
// Other test files write to these tables on the shared MySQL database, so only this file's rows are cleared.
const SHARED = { core_settings: ["scope", "owner_id", "k"], core_jobs: ["project_id", "task_id"], core_job_events: ["project_id", "task_id"] }

const pick = (rows, table, match = {}) =>
  rows.filter(item => item.table === table && Object.entries(match).every(([key, value]) => item.row[key] === value)).map(item => item.row)
const one = (rows, table, match) => {
  const found = pick(rows, table, match)
  assert.equal(found.length, 1, table + " " + JSON.stringify(match))
  return found[0]
}
const data = row => JSON.parse(row.data ?? row.value ?? row.v)

test("every piece of the Durable Object's state gets a home", async t => {
  const { ok } = await start(t, "d1"), input = source()
  const { rows, skipped } = await ok("legacyRows", { source: input, tables: ["fleet", "credentials", "workers", "jobs", "events", "pending", "safety_data"] })
  assert.deepEqual(skipped, ["workers_ai:u1", "oauth"])
  assert.deepEqual([...new Set(rows.map(item => item.table))].sort(), [...TABLES].sort())
  assert.deepEqual(one(rows, "core_tenants", {}), { id: "acme", name: "", data: "{}" })
  assert.equal(data(one(rows, "core_meta", { k: "legacy_object_id" })), "object-1")
  assert.equal(data(one(rows, "core_meta", { k: "config_version" })), 7)
  assert.equal(data(one(rows, "core_meta", { k: "paused" })), false)
  assert.deepEqual(data(one(rows, "core_meta", { k: "legacy:sso" })), { old: true })
  assert.deepEqual(data(one(rows, "core_meta", { k: "legacy:waitlist" })), input.credentials.waitlist)

  // Seconds become milliseconds in the indexed columns. The record keeps its own units.
  const node = one(rows, "core_nodes", { id: "n1" })
  assert.deepEqual({ ...node, data: undefined }, {
    id: "n1", tenant_id: "acme", owner_user_id: "u1", role: "worker", revoked: 0, health: "ok", drained: 1, last_heartbeat: 1700000000500, data: undefined,
  })
  assert.deepEqual(data(node), input.doc.nodes.n1)
  assert.deepEqual({ ...one(rows, "core_nodes", { id: "n2" }), data: undefined }, {
    id: "n2", tenant_id: "acme", owner_user_id: "owner", role: "model", revoked: 1, health: null, drained: 0, last_heartbeat: 0, data: undefined,
  })

  // Jobs keep their queue order. Old `jobs` join the default project unless the queue already has the task.
  const jobs = pick(rows, "core_jobs")
  assert.deepEqual(jobs.map(job => [job.project_id, job.task_id, job.created_at]), [["default", "t1", 0], ["default", "t2", 1], ["default", "t9", 2], ["web", "t1", 3]])
  const job = jobs[0]
  assert.deepEqual([job.owner_user_id, job.status, job.node_id, job.lease_id, job.lease_expires_at, job.finished_at], ["u1", "running", "n1", "l1", 1700000100000, null])
  const { events, ...body } = input.doc.queues.default.t1
  assert.deepEqual(data(job), body)
  assert.deepEqual(pick(rows, "core_job_dependencies"), [{ project_id: "default", task_id: "t1", depends_on: "t0" }])
  assert.deepEqual(pick(rows, "core_job_events").map(event => [event.event_key, event.lease_id, data(event)]),
    [["000000", "l1", { type: "start" }], ["000001", "l1", { type: "tool", text: "x" }]])
  assert.deepEqual({ ...one(rows, "core_job_tombstones", {}), data: undefined },
    { project_id: "default", task_id: "t0", owner_user_id: "u1", expires_at: 1700000300000, data: undefined })

  assert.deepEqual(pick(rows, "core_project_shares").map(share => [share.subject, share.role]), [["u:u1", "editor"], ["e:new@example.com", "viewer"]])
  assert.deepEqual(pick(rows, "core_projects").map(project => [project.id, project.owner_user_id]), [["default", "owner"], ["empty", "u1"]])
  assert.deepEqual(pick(rows, "core_workspaces").map(space => [space.id, space.owner_user_id, space.home_node_id, space.data === "null"]),
    [["w1", "u1", "n1", false], ["lost", "", "n1", true], ["w2", "", "n2", true]])
  assert.deepEqual(pick(rows, "core_recoveries").map(event => [event.id, event.node_id, event.created_at]), [[1, "n1", 1700000000000], [2, "n2", 1700000001000]])
  assert.equal(one(rows, "core_reservations", { id: "r1" }).expires_at, 1700000200000)

  // Trust is split: leases and the audit trail get their own rows.
  assert.deepEqual(data(one(rows, "core_trust", { user_id: "u1" })), { policies: [{ id: "p1" }], counts: {} })
  assert.deepEqual({ ...one(rows, "core_trust_leases", {}), data: undefined },
    { id: "lease1", user_id: "u1", digest: "d1", expires_at: 1700000400000, revoked: 1, data: undefined })
  assert.deepEqual(pick(rows, "core_audit").map(event => [event.id, event.user_id, event.kind, event.created_at]),
    [[1, "u1", "trust", Date.parse("2026-12-01T00:00:00.000Z")], [2, "u1", "trust", 0], [3, "", "sso", 1700001200000]])
  assert.deepEqual([one(rows, "core_schedules", {}).project_id, one(rows, "core_schedules", {}).next_run_at], ["web", Date.parse("2026-12-28T09:00:00.000Z")])
  assert.deepEqual(pick(rows, "core_schedule_runs").map(run => run.run_key), ["run2", "run1"])
  assert.deepEqual(pick(rows, "core_intake").map(row => [row.owner_user_id, row.kind, row.id, row.created_at]), [
    ["owner", "settings", "", 0], ["owner", "row", "fp1", 1700000000000], ["owner", "store", "tasks", 0], ["owner", "store", "triage", 0],
    ["owner", "store", "hits", 0], ["u 1", "settings", "", 0],
  ])

  // People: a user record and a tenant record share one row. Token digests are also indexed.
  assert.deepEqual(pick(rows, "core_users").map(user => [user.id, user.username, user.email, user.active]),
    [["u1", "ann", "ann@example.com", 0], ["u2", null, "u2@example.com", 1], ["u3", "cy", null, 1]])
  assert.deepEqual(data(one(rows, "core_users", { id: "u1" })), { user: input.credentials.users.u1, tenant: input.doc.tenant_users.u1 })
  assert.deepEqual(data(one(rows, "core_owner", { id: 1 })), input.credentials.owner)
  assert.deepEqual(pick(rows, "core_api_tokens").map(token => [token.token_hash, token.user_id]), [["ownertokenhash", "owner"], ["u1tokenhash", "u1"]])
  assert.deepEqual({ ...one(rows, "core_sessions", {}), data: undefined },
    { sid: "sid1", user_id: "u1", sso_key: "ssokey", expires_at: 1700000900000, revoked: 1, data: undefined })
  assert.deepEqual(pick(rows, "core_oidc_grants").map(grant => [grant.kind, grant.token_hash, grant.sid, grant.expires_at]),
    [["refresh", "rd", "sid1", 1700001000000], ["code", "cd", "sid1", 1700001001000]])
  assert.deepEqual(pick(rows, "core_auth_flows").map(flow => [flow.kind, flow.id, flow.user_id, flow.expires_at]), [
    ["gh_flow", "", null, 1700000700000], ["sso_flows", "st", null, 1700001100000], ["sso_handoffs", "hd", "u1", 1700001101000],
    ["sso_sessions", "sd", "u1", 1700001102000], ["sso_revoked", "sid0", null, 1700001103000], ["mfa_sessions", "md", "u1", 1700001300000],
    ["mfa_challenges", "mc", "u1", 1700001301000], ["qr_challenges", "q1", "u1", 1700001302000],
  ])
  assert.deepEqual(one(rows, "core_sso_links", {}).id, "https://idp.example|sub1")

  // Settings, by scope and owner.
  assert.deepEqual(pick(rows, "core_settings").map(row => [row.scope, row.owner_id, row.k]).sort(), [
    ["global", "", "config"], ["global", "", "email_provider"], ["global", "", "mfa_policy"], ["global", "", "sso"], ["global", "", "storage"],
    ["global", "", "worker_updates"], ["user", "owner", "preferred_language"], ["user", "owner", "vcs:default"], ["user", "u 1", "vcs:web"],
    ["user", "u1", "config"], ["user", "u1", "email_preferences"], ["user", "u1", "preferences"],
  ].sort())

  // Secrets keep their whole key and are found by its hash. The owner comes from the key or the value.
  const secrets = pick(rows, "core_secrets")
  assert.deepEqual(secrets.map(secret => [secret.original_key, secret.kind, secret.owner_user_id, secret.expires_at]).sort(), [
    ["ai_key:global:openai", "ai_key", null, null], ["ai_key:intake:openai", "legacy", null, null], ["ai_key:user:anthropic:u%201", "ai_key", "u 1", null],
    ["ai_key:user:openai", "ai_key", "owner", null], ["connect_github", "connect", "owner", 1700000500000],
    ["connect_google.abc123", "connect", "u1", 1700000600000], ["connections", "connections", null, null], ["connectors", "connectors", "owner", null],
    ["connectors:u%201", "connectors", "u 1", null], ["context_local_key", "context_local_key", null, null],
    ["email_local_key", "email_local_key", null, null], ["file_secret:n3", "file_secret", null, null], ["gh_app", "legacy", null, null],
    ["github", "legacy", null, null], ["idp_key", "idp_key", null, null], ["local_key", "local_key", null, null], ["openrouter", "legacy", null, null],
    ["or_flow", "legacy", null, null], ["remote-user:u%201:w2", "remote", "u 1", null], ["remote:5:admin:w1", "remote", "owner", null],
    ["workers_ai", "workers_ai", "owner", null],
  ].sort())
  for (const secret of secrets) assert.match(secret.key_hash, /^[0-9a-f]{64}$/)
  assert.equal(new Set(secrets.map(secret => secret.key_hash)).size, secrets.length)
  // The file-server secret was plain text in the fleet document. It is encrypted on the way.
  assert.deepEqual(data(one(rows, "core_secrets", { kind: "file_secret" })).sealed, "file-token")
  assert.equal(rows.filter(item => item.sealed).length, 1)
  assert.deepEqual(pick(rows, "core_context").map(row => [row.original_key, row.owner_user_id, row.expires_at]), [
    ["system_context", "owner", null], ["system_context:u%201", "u 1", null], ["system_context_global:default", null, null],
    ["memory_import_preview:user:p1", "owner", Date.parse("2026-12-29T00:00:00.000Z")], ["memory_import_preview:user:p2:u%201", "u 1", null],
  ])
  assert.deepEqual(pick(rows, "core_components").map(row => row.id), ["browser", "stack_updates", "component-updates", "update"])

  // Checkpoints: the record and the pointer to it.
  assert.deepEqual({ ...one(rows, "core_checkpoints", { id: "c1" }), data: undefined },
    { id: "c1", owner_user_id: "owner", scope_id: "default:t1", created_at: 1700000800000, object_key: "c1", data: undefined })
  const head = one(rows, "core_checkpoint_heads", { owner_user_id: "u 1" })
  assert.equal(head.scope_id, "web:t1")
  assert.match(head.checkpoint_id, /^legacy:[0-9a-f]{64}$/)

  // What workers sync, the license and locally stored objects.
  assert.deepEqual(pick(rows, "core_sync_workers").map(row => [row.id, row.seen]), [["w-a", "2026-12-27T00:00:00Z"], ["user_sync:u1/w-b", ""]])
  assert.deepEqual(pick(rows, "core_sync_jobs").map(row => [row.id, row.project_id, row.worker_id, row.owner_user_id]),
    [["t1", "default", "w-a", "u1"], ["web/t5", "web", "", "owner"]])
  assert.deepEqual(pick(rows, "core_sync_events").map(row => [row.id, row.job_id]), [[5, "t1"], [9, "t1"]])
  assert.deepEqual(pick(rows, "core_worker_commands").map(row => [row.id, row.kind]), [["p-b", "task"], ["p-a", "answer"]])
  assert.deepEqual(one(rows, "core_licenses", {}), { tenant_id: "acme", machine_hash: "mh", data: '{"scope":"s","activated":"key"}' })
  const object = one(rows, "core_objects", {})
  assert.deepEqual([object.object_key, object.backend, object.size_bytes], ["files/a.txt", "local", 11])
  assert.deepEqual(pick(rows, "core_object_chunks").map(part => [part.part, part.data]), [[0, "hello "], [1, "world"]])
})

test("the move stops at anything it does not know", async t => {
  const { call } = await start(t, "d1")
  const refused = async (change, tables) => {
    const input = source()
    change(input)
    const answer = await call("legacyRows", { source: input, tables })
    return [answer.error, answer.source, answer.key]
  }
  assert.deepEqual(await refused(s => s.doc.surprise = 1), ["unknown", "doc", "surprise"])
  assert.deepEqual(await refused(s => s.credentials.surprise = 1), ["unknown", "cred", "surprise"])
  assert.deepEqual(await refused(s => s.credentials["two words"] = 1), ["unknown", "cred", "two words"])
  assert.deepEqual(await refused(s => s.kv.surprise = 1), ["unknown", "kv", "surprise"])
  assert.deepEqual(await refused(() => {}, ["fleet", "surprise"]), ["unknown", "table", "surprise"])
  // A cleared credential is left behind, whatever its name.
  assert.deepEqual(await refused(s => s.credentials.surprise = null), [undefined, undefined, undefined])
  assert.deepEqual(await refused(s => s.doc.trust.u1 = {}), ["malformed", "doc", "trust/u1"])
  assert.deepEqual(await refused(s => s.doc.tombstones.t0 = {}), ["malformed", "doc", "tombstones/t0"])
  assert.deepEqual(await refused(s => s.doc.queues.web.t2 = "job"), ["malformed", "doc", "queues/web/t2"])
  assert.deepEqual(await refused(s => s.credentials["connectors:%E0%A4%A"] = {}), ["malformed", "cred", "connectors:%E0%A4%A"])
  assert.deepEqual(await refused(s => s.credentials["user_checkpoint:u1"] = {}), ["malformed", "cred", "user_checkpoint:u1"])
  assert.deepEqual(await refused(s => s.kv["object:000000"] = "x"), ["malformed", "kv", "object:000000"])
  assert.deepEqual(await refused(s => s.jobs.push({ id: "bad", worker: null, data: "{" })), ["malformed", "table", "jobs/bad"])
  assert.deepEqual(await refused(s => s.doc.trust["u:u9"] = "text"), ["malformed", "doc", "trust/u:u9"])
  assert.deepEqual(await refused(s => s.doc.intake.intakes = {}), ["malformed", "doc", "intake/intakes"])
  assert.deepEqual(await refused(s => s.kv["object:files/b.txt:000000"] = 5), ["malformed", "kv", "object:files/b.txt:000000"])
  assert.deepEqual(await refused(s => s.kv["object:files/b.txt:part"] = "x"), ["malformed", "kv", "object:files/b.txt:part"])
  // Text that MySQL has no room for is refused on both databases, before anything is written.
  const id = "t".repeat(192)
  assert.deepEqual(await refused(s => s.doc.queues.web[id] = { status: "waiting" }), ["long", "core_jobs task_id", "web " + id])
  assert.deepEqual(await refused(s => s.doc.queues.web[id.slice(1)] = { status: "waiting" }), [undefined, undefined, undefined])
  assert.deepEqual(await refused(s => s.doc.queues.web.t1.status = "s".repeat(33)), ["long", "core_jobs status", "web t1"])
  // Two records that would share one row.
  assert.deepEqual(await refused(s => s.doc.trust["u:u2"] = { leases: [{ id: "lease1", digest: "d2" }] }), ["duplicate", "core_trust_leases", "lease1"])
  assert.deepEqual(await refused(s => s.credentials.users.u3.token = "u1tokenhash"), ["duplicate", "core_api_tokens", "u1tokenhash"])
})

test("a value too large for one row is split into parts", async t => {
  const { ok } = await start(t, "d1"), input = source()
  input.doc.queues.web.t1.patch = big
  const { rows } = await ok("legacyRows", { source: input })
  const job = one(rows, "core_jobs", { project_id: "web", task_id: "t1" })
  assert.match(job.data, /^chunks:[0-9a-f]{64}:3$/)
  const parts = pick(rows, "core_object_chunks", { object_hash: job.data.split(":")[1] })
  assert.deepEqual(parts.map(part => part.part), [0, 1, 2])
  assert.ok(parts.every(part => part.data.length <= 500_000))
  assert.deepEqual(JSON.parse(parts.map(part => part.data).join("")), input.doc.queues.web.t1)

  // A character of two code units that falls on the boundary stays whole, so each part is valid text.
  const emoji = source()
  emoji.doc.queues.web.t1 = { p: "x".repeat(500_000 - '{"p":"'.length - 1) + "\u{1F600}".repeat(3) + "y".repeat(600_000) }
  const split = (await ok("legacyRows", { source: emoji })).rows
  const pointer = one(split, "core_jobs", { project_id: "web", task_id: "t1" }).data
  const pieces = pick(split, "core_object_chunks", { object_hash: pointer.split(":")[1] }).map(part => part.data)
  assert.deepEqual(pieces.map(piece => [piece.length, piece.isWellFormed()]), [[499_999, true], [500_000, true], [100_008, true]])
  assert.equal(pointer.split(":")[2], "3")
  assert.deepEqual(JSON.parse(pieces.join("")), emoji.doc.queues.web.t1)
})

test("a stored object is described by its bytes", async t => {
  const { ok } = await start(t, "d1"), input = source()
  // Each character of a stored part is one byte of the file.
  input.kv = { "object:bin:000000": "\u00ff\u0000", "object:bin:000001": "\u0080A" }
  const { rows } = await ok("legacyRows", { source: input })
  const object = one(rows, "core_objects", { object_key: "bin" })
  assert.equal(object.size_bytes, 4)
  assert.equal(object.sha256, createHash("sha256").update(Buffer.from([0xff, 0, 0x80, 0x41])).digest("hex"))
})

test("the width rule matches the MySQL schema", async t => {
  const { ok } = await start(t, "d1"), columns = []
  const text = readFileSync(new URL("../../migrations/mysql/001_direct.sql", import.meta.url), "utf8")
  for (const [, table, body] of text.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([^;]*)\) ENGINE/g))
    for (const [, column, kind, width] of body.matchAll(/^\s+(\w+) (VARCHAR|LONGTEXT|TEXT)(?:\((\d+)\))?/gm))
      columns.push([table + " " + column, kind === "VARCHAR" ? Number(width) : 0])
  assert.ok(columns.length > 150 && columns.some(([, width]) => !width) && columns.some(([, width]) => width === 512))
  assert.deepEqual(await ok("widths", columns), [])
})

for (const [backend, skip] of backends) test("the move writes and checks every row on " + backend, { skip }, async t => {
  const { ok } = await start(t, backend), input = source()
  input.doc.queues.web.t1.patch = big
  const { rows } = await ok("legacyRows", { source: input }), total = rows.length
  for (const table of TABLES) if (!SHARED[table]) await ok("run", ["DELETE FROM " + table])
  for (const { table, row } of rows) if (SHARED[table])
    await ok("run", ["DELETE FROM " + table + " WHERE " + SHARED[table].map(key => key + "=?").join(" AND "), SHARED[table].map(key => row[key])])
  const clean = answer => assert.deepEqual([answer.wrong, answer.counts.filter(row => backend === "d1" || !SHARED[row.table])], [[], []])

  // Nothing is there yet.
  assert.equal((await ok("legacyCheck", { source: input })).wrong.length, total)

  // A move that stops part of the way continues from where it was.
  assert.deepEqual(await ok("legacyWrite", { source: input, from: 0, count: 30 }), { next: 30, total, done: false })
  assert.equal((await ok("legacyCheck", { source: input })).wrong.length, total - 30)
  assert.deepEqual(await ok("legacyWrite", { source: input, from: 20 }), { next: total, total, done: true })
  clean(await ok("legacyCheck", { source: input }))
  assert.deepEqual(await ok("legacyCheck", { source: input, from: 10, count: 5 }).then(answer => [answer.next, answer.done, answer.wrong]), [15, false, []])

  // Running it all again changes nothing, and what had an order keeps it.
  assert.deepEqual(await ok("legacyWrite", { source: input }), { next: total, total, done: true })
  clean(await ok("legacyCheck", { source: input }))
  assert.deepEqual((await ok("query", ["SELECT event_key FROM core_job_events WHERE project_id=? AND task_id=? ORDER BY id", ["default", "t1"]]))
    .map(row => row.event_key), ["000000", "000001"])
  assert.deepEqual((await ok("query", ["SELECT id FROM core_worker_commands ORDER BY seq"])).map(row => row.id), ["p-b", "p-a"])
  assert.deepEqual((await ok("query", ["SELECT id FROM core_sync_events ORDER BY id"])).map(row => Number(row.id)), [5, 9])
  // The large value is stored whole.
  const [{ data: pointer }] = await ok("query", ["SELECT data FROM core_jobs WHERE project_id=? AND task_id=?", ["web", "t1"]])
  const parts = await ok("query", ["SELECT data FROM core_object_chunks WHERE object_hash=? ORDER BY part", [pointer.split(":")[1]]])
  assert.deepEqual(JSON.parse(parts.map(part => part.data).join("")), input.doc.queues.web.t1)
  // A key that differs only by case or a trailing space is its own row on both databases.
  const [{ subject }] = await ok("query", ["SELECT subject FROM core_project_shares WHERE project_id=? AND subject=?", ["default", "e:new@example.com"]])
  assert.equal(subject, "e:new@example.com")

  // A changed row, a missing row and an extra row are all found.
  await ok("run", ["UPDATE core_nodes SET health=? WHERE id=?", ["bad", "n1"]])
  await ok("run", ["DELETE FROM core_sso_links"])
  await ok("run", ["INSERT INTO core_usage (tenant_id, data) VALUES (?, ?)", ["extra", "{}"]])
  const after = await ok("legacyCheck", { source: input })
  assert.deepEqual(after.wrong, [{ table: "core_nodes", key: ["n1"] }, { table: "core_sso_links", key: ["https://idp.example|sub1"] }])
  assert.deepEqual(after.counts.filter(row => !SHARED[row.table]),
    [{ table: "core_sso_links", expected: 1, stored: 0 }, { table: "core_usage", expected: 1, stored: 2 }])
})
