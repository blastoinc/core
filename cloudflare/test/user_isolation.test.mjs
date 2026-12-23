import assert from "node:assert/strict"
import test from "node:test"
import { Miniflare } from "./licensed.mjs"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    import { digest } from "./sso-broker/src/keys"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/fixture/sso") {
          const key = await digest(this.fleet.get("owner").key)
          this.fleet.put("sso", { sso_broker_enabled: true })
          this.fleet.put("sso_sessions", { [await digest("sso.test")]: {
            user: "sam", key, sid: "test", expires: Date.now() / 1000 + 600,
          } })
          return Response.json({})
        }
        if (new URL(request.url).pathname === "/api/fixture/legacy") {
          // Recreate the old single-owner documents, including the unsealed account array.
          const fleet = this.fleet, { s } = fleet.read()
          const browser = fleet.get("browser"), accounts = fleet.connections().accounts
          for (const record of [...Object.values(s.workspaces), ...Object.values(s.queues.default),
              ...Object.values(browser.sessions), ...accounts]) delete record.owner_user_id
          fleet.write(JSON.stringify(s))
          fleet.put("browser", browser)
          fleet.put("connections", accounts)
          fleet.put("preferred_language", "es")
          fleet.put("workers_ai", { account_id: "legacy", token: "legacy-token" })
          await fleet.loadConnections()
          return Response.json({})
        }
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t) {
  const calls = []
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption",
      BLASTO_OAUTH_GOOGLE_CLIENT_ID: "client", BLASTO_OAUTH_GOOGLE_CLIENT_SECRET: "test-secret",
      GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "test-secret" },
    outboundService: async req => {
      calls.push({ url: req.url, auth: req.headers.get("Authorization"), body: await req.text() })
      return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 1,
        choices: [{ message: { content: "ok" } }] })
    },
  })
  t.after(() => mf.dispose())
  const request = async (user, path, data, { method = data ? "POST" : "GET", status = 200,
    token = "admin", cookie = "" } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: JSON.stringify(data), redirect: "manual",
      headers: { Origin: "https://core.blasto.dev", Cookie: cookie, ...(token && { Authorization: "Bearer " + token }),
        ...(user !== undefined && { "X-Blasto-User-Id": user }) },
    })
    assert.equal(response.status, status, user + " " + method + " " + path)
    return response
  }
  const api = async (...args) => (await request(...args)).json()
  const join = async () => {
    const { token } = await api(undefined, "nodes/tokens", {})
    await api("bob", "nodes/register", { node_id: "cpu", providers: ["codex", "workers_ai"],
      max_concurrency: 2, capabilities: { features: ["browser"] },
      telemetry: { disk_free_bytes: 100 * 2 ** 30, cpu_count: 4, load_avg: [0] } }, { token })
    return token
  }
  return { api, request, calls, join, mf }
}

test("only service credentials can select a tenant", async t => {
  const { api, request, mf } = server(t)
  const setup = await mf.dispatchFetch("https://core.blasto.dev/auth/setup", {
    method: "POST", headers: { Origin: "https://core.blasto.dev" },
    body: JSON.stringify({ username: "owner", password: "test-password", invite_code: "TEST", setup_token: "admin" }),
  })
  const cookie = setup.headers.get("set-cookie").split(";")[0]
  assert.equal((await api("alice", "tenants/me", undefined, { token: "", cookie })).user.id, "owner")
  for (const id of ["a/b", "a\\b", "a..b", "x".repeat(129)])
    await request(id, "preferences", undefined, { status: 400 })
  for (const user_id of ["", " ", "a\0b", "a\nb", "a\x7fb", 1])
    await request(undefined, "tenants/provision", { user_id }, { status: 400 })
  assert.equal((await api("x".repeat(128), "tenants/me")).user.id.length, 128)
  await api(undefined, "users", { id: "sam", username: "sam", core_role: "admin" })
  const { token } = await api(undefined, "users/sam/token", {})
  for (const id of ["owner", "alice", "../invalid"])
    assert.equal((await api(id, "tenants/me", undefined, { token })).user.id, "sam")
  await api("owner", "connections", { name: "SAM_KEY", value: "private-value" }, { token })
  assert.equal((await api("sam", "connections")).connections.length, 1)
  assert.deepEqual((await api(undefined, "connections")).connections, [])
  await api(undefined, "fixture/sso")
  await api("sam", "preferences", { preferred_language: "es" })
  const scope = (await api(undefined, "help/docs", undefined, { token })).user_id
  for (const session of [{ token: "", cookie: "foreman=sso.test" }, { token: "sso.test", cookie }]) {
    assert.equal((await api("owner", "tenants/me", undefined, session)).user.id, "sam")
    assert.equal((await api("owner", "connections", undefined, session)).connections.length, 1)
    const docs = await api("owner", "help/docs?lang=en", undefined, session)
    assert.equal(docs.user_id, scope)
    assert.equal(docs.language, "es")
  }
})

test("Hub accounts, custom endpoints, Apple snapshots and PKCE state stay private", async t => {
  const { api, request, calls } = server(t)
  const apple = { provider: "apple", auth_mode: "device_bridge" }
  const { account } = await api("Alice", "connectors/accounts", apple)
  const { connector } = await api("Alice", "connectors/custom", {
    type: "webhook", url: "https://example.org", hmac_secret: "test-private",
  })
  await api("Alice", "connectors/apple/device-bridge", { snapshot: { reminders: [{ title: "private" }] } })
  const { state } = await api("Alice", "connectors/oauth/google/start", {})
  for (const user of ["alice", "owner"]) {
    for (const [kind, id] of [["accounts", account.id], ["custom", connector.id]]) {
      assert.deepEqual((await api(user, "connectors/" + kind))[kind], [])
      for (const method of ["PATCH", "DELETE"])
        await request(user, "connectors/" + kind + "/" + id, {}, { method, status: 400 })
    }
    await request(user, "connectors/custom/" + connector.id + "/invoke", {}, { status: 400 })
    await request(user, "connectors/oauth/google/callback", { state, code: "code" }, { status: 400 })
    const other = await api(user, "connectors/accounts", apple)
    assert.deepEqual((await api(user, "connectors/tasks?account_id=" + other.account.id)).items, [])
  }
  assert.equal(calls.length, 0)
  assert.equal((await api("Alice", "connectors/tasks?account_id=" + account.id)).items[0].title, "private")
  await api("Alice", "connectors/oauth/google/callback", { state, code: "code" })
  assert.match(calls[0].body, /code_verifier=/)
  assert.equal((await api("Alice", "connectors/accounts")).accounts.length, 2)
})

test("connection callbacks reject a copied cookie from a different tenant without consuming state", async t => {
  const { api, request, calls, join } = server(t)
  await api(undefined, "users", { id: "alice", username: "alice", core_role: "owner" })
  const personal = await api(undefined, "users/alice/token", {})
  const start = await request(undefined, "connections/oauth/github/start", {}, { token: personal.token })
  const cookie = start.headers.get("set-cookie").split(";")[0]
  const state = new URL((await start.json()).url).searchParams.get("state")
  const path = "connections/oauth/github/callback?code=code&state=" + state
  await request("bob", path, {}, { cookie, status: 403 })
  await request("owner", path, undefined, { cookie, status: 403 })
  assert.equal(calls.length, 0)
  const browser = { cookie, token: "" }
  await request(undefined, path, undefined, browser)
  await request(undefined, path, {}, { ...browser, status: 302 })
  await request(undefined, path, {}, { ...browser, status: 403 })
  assert.equal((await api("alice", "github/status")).connected, true)
  assert.equal((await api("bob", "github/status")).connected, false)
  const token = await join()
  for (const user of ["bob", "alice"]) {
    await api(user, "tasks/submit", { id: user, prompt: "hello" })
    await api("owner", "nodes/cpu/claim", {}, { token })
    assert.equal(calls.length, user === "bob" ? 1 : 2)
  }
  assert.match(calls.at(-1).body, /refresh_token/)
})

test("tenant worker tokens can claim only their issuer's jobs", async t => {
  const { api } = server(t)
  const { token } = await api("alice", "nodes/tokens", {})
  await api(undefined, "nodes/register", { node_id: "cpu", providers: ["codex"], owner_user_id: "owner" }, { token })
  const claim = async () => (await api("bob", "nodes/cpu/claim", {}, { token })).task
  await api("bob", "tasks/submit", { id: "bob", prompt: "private", preferred_worker_id: "cpu" })
  await api("owner", "tasks/submit", { id: "owner", prompt: "private" })
  assert.equal(await claim(), null)

  // Bob's job should not be deferred to Alice's preferred but ineligible worker.
  const owner = await api(undefined, "nodes/tokens", {})
  await api(undefined, "nodes/register", { node_id: "shared", providers: ["codex"] }, { token: owner.token })
  const { task } = await api(undefined, "nodes/shared/claim", {}, { token: owner.token })
  assert.equal(task.owner_user_id, "bob")
  await api("alice", "tasks/submit", { id: "alice", prompt: "mine" })
  assert.equal((await claim()).owner_user_id, "alice")
})

test("provider defaults and Workers AI follow the unique live lease, including concurrent claims", async t => {
  const { api, request, join, calls } = server(t)
  const key = (user, value) => api(user, "connections", { provider: "openai", value, is_default: true })
  const owner = await key("owner", "owner-key")
  await key("alice", "old-key")
  const selected = await key("alice", "alice-key")
  assert.equal((await api("owner", "connections")).connections[0].is_default, true)
  assert.equal((await api("alice", "connections")).connections.find(a => a.is_default).id, selected.id)
  assert.deepEqual((await api("bob", "connections/context")).connections, [])
  for (const method of ["PATCH", "DELETE"])
    await request("bob", "connections/" + selected.id, {}, { method, status: 404 })
  for (const user of ["owner", "alice"])
    await api(user, "workers-ai/connect", { account_id: user, token: user + "-cloud" })
  await api("bob", "workers-ai/disconnect", {})
  assert.equal((await api("bob", "workers-ai/status")).connected, false)
  assert.equal((await api("owner", "workers-ai/status")).account_id, "owner")
  const token = await join(), leases = {}
  for (const user of ["alice", "bob"]) {
    await api(user, "config", { providers: { workers_ai: { model: "@cf/test" } },
      allow_paid_fallback: true }, { method: "PUT" })
    await api(user, "tasks/submit", { id: user, prompt: "hello", provider: "workers_ai", owner_user_id: "owner" })
    const { task } = await api("owner", "nodes/cpu/claim", {}, { token })
    assert.equal(task.owner_user_id, user)
    assert.equal(task.job_config.providers.workers_ai.model, "@cf/test")
    leases[user] = task.lease_id
    const { env } = await api("owner", "nodes/secrets", { lease_id: task.lease_id, owner_user_id: "owner" }, { token })
    assert.deepEqual(env, user === "alice" ? { OPENAI_API_KEY: "alice-key" } : {})
  }
  for (const user of ["owner", "alice", "bob"])
    assert.deepEqual((await api(user, "state")).nodes[0].active_leases.map(l => l.task_id), user === "owner" ? [] : [user])
  for (const data of [{ connection_ids: [owner.id] }, { task_id: "bob" }])
    await request("owner", "nodes/secrets", { lease_id: leases.alice, ...data }, { token, status: 403 })
  const chat = { model: "@cf/test", messages: [{ role: "user", content: "hi" }], owner_user_id: "owner" }
  await request("owner", "nodes/workers-ai", chat, { token, status: 403 })
  await request("owner", "nodes/workers-ai", { ...chat, lease_id: leases.bob }, { token, status: 503 })
  await api("owner", "nodes/workers-ai", { ...chat, lease_id: leases.alice }, { token })
  assert.deepEqual(calls.map(c => c.auth), ["Bearer alice-cloud"])
})

test("Core vault, 1Password and remote desktop data stay private within the same workspace", async t => {
  const { api, request } = server(t)
  const { secret } = await api("alice", "secrets", { kind: "login", label: "Site",
    username: "alice", password: "private-password", domains: ["example.org"] })
  const op = "connectors/1password"
  await api("alice", op + "/configure", { mode: "mock", vaults: [{ id: "v", name: "Vault" }], items: [] })
  const { session } = await api("alice", "remote-sessions", { url: "https://example.org" })
  for (const user of ["owner", "bob"]) {
    assert.deepEqual((await api(user, "secrets")).secrets, [])
    assert.deepEqual((await api(user, "secrets/match?domain=example.org")).matches, [])
    assert.equal((await api(user, op + "/status")).configured, false)
    assert.deepEqual((await api(user, "remote-sessions")).sessions, [])
    await request(user, "remote-sessions/" + session.id, undefined, { status: 404 })
    await request(user, "remote-sessions/" + session.id + "/control", { action: "takeover" }, { status: 404 })
    await request(user, "remote-sessions/" + session.id, undefined, { method: "DELETE", status: 404 })
  }
  await request("bob", "secrets/" + secret.id, undefined, { method: "DELETE", status: 400 })
  assert.equal((await api("alice", "secrets")).secrets[0].id, secret.id)
  assert.equal((await api("alice", op + "/status")).configured, true)
})

test("a browser view token delegates only streaming", async t => {
  const { api, request, join } = server(t)
  await join()
  const { id } = await api("alice", "browser/sessions", { initial_url: "https://example.org/" })
  const path = "browser/sessions/" + id
  assert.deepEqual((await api("bob", "browser/sessions")).sessions, [])
  await request("bob", path, undefined, { status: 404 })
  await request("bob", path + "/stream", undefined, { status: 404 })
  const { view_token } = await api("alice", path + "/stream")
  const query = "?view_token=" + view_token
  assert.equal((await api("bob", path + "/stream" + query)).session_id, id)
  await request("bob", path + "/control" + query, { controller: "human" }, { status: 404 })
  await request("bob", path + "/action" + query, { action: "reload" }, { status: 404 })
  await request("bob", path + query, undefined, { method: "DELETE", status: 404 })
  assert.equal((await api("alice", path)).status, "active")
})

test("new users start from clean provider, voice, language and email defaults", async t => {
  const { api } = server(t)
  const put = { method: "PUT" }, mail = "notifications/email/preferences"
  const defaults = (await api(undefined, "config")).config
  for (const user of ["owner", "alice", "__proto__"]) {
    assert.deepEqual((await api(user, "config")).config, defaults)
    assert.equal((await api(user, "preferences")).preferred_language, "en")
    assert.equal((await api(user, mail)).activity, true)
    await api(user, "config", { providers: { codex: { model: user } } }, put)
    await api(user, "voice-models", { models: [{ id: "custom", provider: "local", model: user }],
      default_model: "custom" }, put)
    await api(user, "preferences", { locale: "es" })
    await api(user, mail, { activity: false }, put)
  }
  assert.deepEqual((await api("bob", "config")).config, defaults)
  assert.notEqual((await api("bob", "voice-models")).default_model, "custom")
  assert.equal((await api("bob", "state")).preferred_language, "en")
  assert.equal((await api("bob", mail)).activity, true)
  for (const user of ["owner", "alice", "__proto__"]) {
    assert.equal((await api(user, "config")).config.providers.codex.model, user)
    assert.equal((await api(user, "voice-models")).resolved.model, user)
    assert.equal((await api(user, "state")).preferred_language, "es")
    assert.equal((await api(user, mail)).activity, false)
  }
})

test("project shares and explicit RBAC grants expose jobs without exposing workspaces or credentials", async t => {
  const { api, request } = server(t)
  await api("alice", "workspaces", { workspace_id: "repo", owner_user_id: "bob" })
  await api("alice", "connections", { name: "MY_KEY", value: "private-key" })
  await api("alice", "tasks/submit", { id: "private", prompt: "hello", owner_user_id: "bob" })
  for (const user of ["owner", "bob"]) {
    const state = await api(user, "state")
    assert.deepEqual(state.jobs, [])
    assert.equal(state.counts.waiting, 0)
    await request(user, "jobs/private", undefined, { status: 404 })
    for (const action of ["append", "pause", "delete"])
      await request(user, "jobs/private/" + action, { text: "change" }, { status: 404 })
  }
  await api("alice", "projects/default/shares", { user_id: "bob", role: "editor" })
  assert.equal((await api("bob", "state")).jobs[0].owner_user_id, "alice")
  await api("bob", "jobs/private/pause", {})
  assert.equal((await api("alice", "jobs/private")).status, "paused")
  assert.deepEqual((await api("bob", "workspaces")).workspaces, [])
  assert.deepEqual((await api("bob", "connections")).connections, [])
  await request("bob", "workspaces/repo", undefined, { status: 404 })
  await request("bob", "workspaces/repo/exec", { command: "pwd" }, { status: 404 })
  await request("bob", "workspaces/repo", undefined, { method: "DELETE", status: 404 })
  await api("alice", "projects/default/shares/bob", undefined, { method: "DELETE" })
  assert.deepEqual((await api("bob", "state")).jobs, [])
  await api(undefined, "users", { id: "bob", username: "bob", projects: { default: "viewer" } })
  const { token } = await api(undefined, "users/bob/token", {})
  assert.equal((await api("owner", "jobs/private", undefined, { token })).status, "paused")
  await request("alice", "jobs/private/resume", {}, { token, status: 403 })
})

test("unmarked legacy records belong only to the installation owner", async t => {
  const { api, join } = server(t)
  await join()
  await api(undefined, "connections", { name: "OLD_KEY", value: "legacy-key" })
  await api(undefined, "workspaces", { workspace_id: "old" })
  await api(undefined, "browser/sessions", {})
  await api(undefined, "tasks/submit", { id: "old", prompt: "old job" })
  await api(undefined, "fixture/legacy", {})
  for (const [user, count] of [[undefined, 1], ["bob", 0]]) {
    for (const [route, key] of [["workspaces", "workspaces"], ["state", "jobs"],
      ["browser/sessions", "sessions"], ["connections", "connections"]])
      assert.equal((await api(user, route))[key].length, count)
    assert.equal((await api(user, "preferences")).preferred_language, count ? "es" : "en")
    assert.equal((await api(user, "workers-ai/status")).connected, !!count)
  }
  await api("bob", "connections", { name: "OLD_KEY", value: "other-value" })
  assert.equal((await api("owner", "connections")).connections[0].masked_preview.OLD_KEY, "****-key")
})

test("synced job reviews, events and checkpoint contents follow ownership", async t => {
  const { api, request } = server(t)
  await api("alice", "sync/heartbeat", { project: "default", worker: "legacy", heartbeat: new Date().toISOString(),
    ack: [], events: [{ task_id: "synced", summary: "private" }],
    state: { providers: {}, max_jobs: 1, jobs: [{ task_id: "synced", status: "review" }] } })
  const job = await api("alice", "jobs/synced")
  assert.equal(job.events[0].summary, "private")
  assert.deepEqual((await api("bob", "state")).jobs, [])
  await request("bob", "jobs/synced", undefined, { status: 404 })
  const review = { action: "approve", items: [{ task_id: job.task_id, version: job.review.version }] }
  await request("bob", "review", review, { status: 409 })
  await api("alice", "review", review)
  const scope_id = "default:synced", path = "state/checkpoints/" + scope_id + "/latest"
  await api("alice", "state/checkpoints", { scope_id, diff: "alice" })
  await request("bob", path, undefined, { status: 404 })
  await api("bob", "state/checkpoints", { scope_id, diff: "bob" })
  assert.equal((await api("alice", path)).diff, "alice")
})
