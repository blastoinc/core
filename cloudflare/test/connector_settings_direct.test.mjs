// This contract uses fixed MySQL keys and runs in its own process in the database job.
import assert from "node:assert/strict"
import test from "node:test"
import { Response } from "miniflare"
import { backends } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { pair, unavailable } from "./fixtures/service.mjs"

const scenarios = ["catalog", "credentials", "device-bridge", "vcs-and-keys", "voice", "workers-ai", "unsupported"]
for (const [backend, skip] of backends) for (const scenario of scenarios)
test(`connector settings use the selected database for ${scenario} on ${backend}`, { skip, timeout: 120_000 }, async t => {
  const upstream = [], github = { access_token: "github-settings-token", refresh_token: "github-settings-refresh", expires_in: 30 }
  const note = message => { if (process.env.CI === "true") console.log(backend + " connector settings " + message) }
  t.after(() => note("fixture cleanup started"))
  note("fixture setup started")
  const { object, database, late, run, sql: fixtureSql } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: "settings-fixture-key", BLASTO_OAUTH_GITHUB_CLIENT_ID: "settings-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "github-settings-secret" },
    outbound: async request => {
      if (request.url.startsWith("https://license.test/")) return
      upstream.push(request.url)
      return request.url === "https://github.com/login/oauth/access_token" ? Response.json(github) : Response.error()
    },
  })
  note("fixture setup complete")
  t.after(() => note("fixture cleanup complete"))
  const sql = async (text, params) => {
    const operation = text.split(" ")[0]
    note("start " + operation + " fixture query")
    const result = await fixtureSql(text, params)
    note("finish " + operation + " fixture query")
    return result
  }
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  async function ok(send, path, request, status = 200) {
    const operation = (request?.method ?? "GET") + " " + path.split("?")[0].replace(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g, "[id]")
    note("start " + operation)
    const answer = await send(path, request)
    note("finish " + operation + " " + answer.status)
    assert.equal(answer.status, status, JSON.stringify([path, answer.body]))
    return answer.body
  }
  const writes = (method, body = {}, headers) => ({ method, body, headers })
  const bob = { "X-Blasto-User-Id": "settings-bob" }
  const openai = "openai-settings-1234"
  await ok(object, "/api/users", writes("POST", { id: "settings-bob", username: "settings-bob",
    ...(scenario === "workers-ai" && { core_role: "viewer" }),
  }))
  const bobToken = scenario === "voice" ? (await ok(object, "/api/users/settings-bob/token", writes("POST"))).token : undefined
  const saved = scenario === "catalog" || scenario === "credentials" ?
    await ok(object, "/api/connections", writes("POST", { provider: "openai", token: openai })) : undefined
  let account
  if (scenario === "catalog" || scenario === "unsupported") {
    const oauth = "/api/connectors/oauth/github/"
    const { state } = await ok(object, oauth + "start", writes("POST", { account_label: "Repository account" }))
    const connected = await ok(object, oauth + "callback", writes("POST", { state, code: "settings-code" }))
    account = connected.account
    assert.equal(upstream.length, 1)
  }
  const providers = scenario === "catalog" ? await ok(object, "/api/connectors/providers") : undefined
  const catalog = scenario === "catalog" ? await ok(object, "/api/connections/catalog") : undefined
  const emptyCustom = scenario === "credentials" ? await ok(object, "/api/connectors/custom") : undefined
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))
  upstream.length = 0

  if (scenario === "catalog") await t.test("catalogs, saved accounts and GitHub metadata preserve their shapes and user scope", async () => {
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
    const secrets = await sql("SELECT value FROM core_secrets WHERE kind IN ('connections','connectors')")
    assert.ok(secrets.length > 0)
    assert.doesNotMatch(JSON.stringify(secrets), /github-settings-token/)
  })

  if (scenario === "credentials") await t.test("local credential edits are isolated and visible from another Worker", async () => {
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
    const secrets = await sql("SELECT value FROM core_secrets WHERE kind IN ('connections','connectors')")
    assert.ok(secrets.length > 0)
    assert.doesNotMatch(JSON.stringify(secrets), /openai-settings|secondary-settings/)
  })

  if (scenario === "device-bridge") await t.test("Apple device snapshots stay available in another Worker", async () => {
    const snapshot = await ok(database, "/api/connectors/apple/device-bridge", writes("POST", { snapshot: { events: [] } }))
    assert.deepEqual(snapshot.synced, { events: 0 })
    assert.equal((await ok(late, "/api/connectors/apple/device-bridge")).mode, "snapshot")
  })

  if (scenario === "vcs-and-keys") await t.test("version-control and model keys work without upstream calls", async () => {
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
  })

  if (scenario === "voice") await t.test("voice defaults retain caller identity and authorization", async () => {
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
  })

  if (scenario === "workers-ai") await t.test("Workers AI settings keep user scope", async () => {
    await ok(database, "/api/workers-ai/connect", writes("POST", { account_id: "bob-account", token: "workers-settings-token" }, bob))
    assert.deepEqual(await ok(late, "/api/workers-ai/status", { headers: bob }), { connected: true, account_id: "bob-account", token_masked: "****" })
    assert.equal((await ok(late, "/api/workers-ai/status")).connected, false)
    await ok(late, "/api/workers-ai/disconnect", writes("POST", {}, bob))
    assert.equal((await ok(database, "/api/workers-ai/status", { headers: bob })).connected, false)
  })

  if (scenario === "unsupported") await t.test("unsupported connector methods keep the database refusal", async () => {
    for (const [path, method] of [["/api/connectors/accounts/" + account.id + "/test", "GET"],
      ["/api/connectors/mail/send", "PUT"], ["/api/github/pulls/merge", "GET"]])
      assert.deepEqual(await database(path, method === "GET" ? {} : writes(method)), { status: 503, retry: "5", body: unavailable })
  })
  assert.deepEqual(upstream, [])
  assert.deepEqual(await sql("SELECT id FROM core_outbox WHERE topic='oauth'"), [])
  note("test body complete")
})
