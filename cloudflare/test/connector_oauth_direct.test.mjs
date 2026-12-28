// This contract uses fixed MySQL keys and runs in its own process in the database job.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { Response } from "miniflare"
import { seal, unseal } from "../src/vault.ts"
import { backends } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { pair, providerGate } from "./fixtures/service.mjs"

for (const [backend, skip] of backends) test("Connections OAuth spends its state before exchange on " + backend, { skip, timeout: 120_000 }, async t => {
  const base = "/api/connections/oauth/github/", user = "oauth-tenant", exchanges = []
  const provider = providerGate(t)
  const { object, database, run, sql, request } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: "connection-oauth-fixture", BLASTO_OAUTH_GITHUB_CLIENT_ID: "connection-oauth-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "connection-oauth-secret" },
    outbound: async request => {
      if (request.url !== "https://github.com/login/oauth/access_token") return
      const data = await request.json(), exchange = { data, spent: false }
      exchanges.push(exchange)
      await provider.arrive(exchange)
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
  const inspectSpent = async exchange => {
    const pending = await sql("SELECT original_key FROM core_secrets WHERE kind='connect' AND owner_user_id=?", [user])
    exchange.spent = pending.length === 0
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

  const replies = await provider.during(() => Promise.all([
    callback(first, staged, "legacy-code"), callback(second, staged, "legacy-code"),
  ]), inspectSpent)
  assert.deepEqual(replies.map(response => response.status).sort(), [302, 403])
  const success = replies.find(response => response.status === 302)
  assert.equal(success.headers.get("Location"), "/#settings")
  assert.match(success.headers.get("Set-Cookie"), /Max-Age=0/i)
  assert.equal(exchanges.length, 1)
  checkExchange(staged, exchanges[0], "legacy-code")

  const renewed = await begin(first, "Started in database mode")
  const [flow] = await sql("SELECT value FROM core_secrets WHERE kind='connect' AND owner_user_id=?", [user])
  assert.match(JSON.parse(flow.value).client_digest, /^[0-9a-f]{64}$/)
  const revoked = await provider.during(() => callback(second, renewed, "revoked-user"), async exchange => {
    await inspectSpent(exchange)
    const [row] = await sql("SELECT data FROM core_users WHERE id=?", [user])
    const data = JSON.parse(row.data)
    data.user.active = false
    await sql("UPDATE core_users SET active=0, data=?, revision=revision+1 WHERE id=?", [JSON.stringify(data), user])
  })
  assert.equal(revoked.status, 403)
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

for (const [backend, skip] of backends) test("Hub OAuth spends the encrypted pending state on " + backend, { skip, timeout: 120_000 }, async t => {
  const base = "/api/connectors/oauth/github/", exchanges = []
  const bearer = { Authorization: "Bearer admin-token" }, provider = providerGate(t)
  const { database, run, sql, request } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: "hub-oauth-fixture", BLASTO_OAUTH_GITHUB_CLIENT_ID: "hub-oauth-client",
      BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "hub-oauth-secret" },
    outbound: async incoming => {
      if (incoming.url !== "https://github.com/login/oauth/access_token") return
      exchanges.push(await incoming.json())
      await provider.arrive()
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
  assert.equal((await first(path, { redirect: "manual" })).status, 401)
  const response = await provider.during(() => first(path, { headers: bearer, redirect: "manual" }), async () => {
    assert.equal((await second(path, { method: "POST", headers: bearer, redirect: "manual" })).status, 400)
  })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get("Location"), "/?oauth=connected#settings")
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

for (const [backend, skip] of backends) test("Hub dispatch commits approval and serializes refresh on " + backend, { skip, timeout: 120_000 }, async t => {
  const base = "/api/connectors/oauth/google/", provider = providerGate(t)
  const connectorKey = "hub-provider-fixture"
  const upstream = [], refreshes = [], revoked = []
  const { object, database, late, run, sql } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: connectorKey, BLASTO_OAUTH_GOOGLE_CLIENT_ID: "hub-provider-client",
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
        await provider.arrive()
        return Response.json({ access_token: "hub-access-2", refresh_token: "hub-refresh-2", expires_in: 3600 })
      }
      if (url.origin !== "https://www.googleapis.com") return
      upstream.push([url.pathname, incoming.headers.get("Authorization")])
      if (url.pathname === "/oauth2/v2/userinfo") {
        await provider.arrive()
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
  const approvalId = approval.id
  await expect(object, "/api/trust/approvals/" + approvalId + "/approve", post())
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))

  const checked = await provider.during(() => expect(database, testPath, post({ approval_id: approvalId })), async () => {
    const [row] = await sql("SELECT data FROM core_trust WHERE user_id='owner'")
    assert.equal(JSON.parse(row.data).approvals.find(value => value.id === approvalId)?.status, "consumed")
    await expect(late, testPath, post({ approval_id: approvalId }), 409)
  })
  assert.equal(checked.health, "ok")
  assert.deepEqual(upstream, [["/oauth2/v2/userinfo", "Bearer hub-access-1"]])

  // Put the health-only commit at the exact point where a successful account test can finish after releasing its lease.
  async function setHealth(health) {
    const [row] = await sql("SELECT key_hash, value FROM core_secrets WHERE original_key=?", ["connectors"])
    const saved = await unseal(JSON.parse(row.value), connectorKey)
    saved.accounts[account.id].health = health
    const value = JSON.stringify(await seal(saved, connectorKey))
    await sql("UPDATE core_secrets SET value=?, revision=revision+1 WHERE key_hash=?", [value, row.key_hash])
  }
  await setHealth("unknown")
  const refresh = post({ account_id: account.id })
  const updated = await provider.during(() => database(base + "refresh", refresh), async () => {
    await expect(late, base + "refresh", refresh, 409)
    await expect(late, "/api/connectors/accounts/" + account.id, { method: "PATCH", body: { account_label: "Renamed fixture" } })
    await setHealth("ok")
  })
  assert.equal(updated.status, 200)
  assert.doesNotMatch(JSON.stringify(updated.body), /hub-access|hub-refresh/)
  assert.deepEqual(refreshes, ["hub-refresh-1"])
  const saved = (await expect(late, "/api/connectors/accounts")).accounts.at(0)
  assert.deepEqual([saved.account_label, saved.health], ["Renamed fixture", "ok"])

  const messages = await expect(late, "/api/connectors/mail/messages?account_id=" + account.id)
  assert.deepEqual(messages.items.map(message => message.id), ["letter"])
  assert.equal(upstream.at(-1)[1], "Bearer hub-access-2")
  await expect(database, base + "revoke", refresh)
  assert.deepEqual(revoked, ["hub-access-2"])
  assert.deepEqual((await expect(late, "/api/connectors/accounts")).accounts, [])
})

for (const [backend, skip] of backends) test("shared connector grants recheck the recipient and saved action on " + backend, { skip, timeout: 120_000 }, async t => {
  const shares = "/api/connectors/shares", shared = "/api/connectors/shared", sent = []
  const credential = "fixture-shared-credential", provider = providerGate(t)
  const { object, database, late, run, sql } = await pair(t, backend, {
    httpDispatch: true,
    extraBindings: { BLASTO_CONNECTOR_KEY: "fixture-share-encryption" },
    github: async request => {
      sent.push([request.method, new URL(request.url).pathname, request.headers.get("Authorization")])
      await provider.arrive()
      return Response.json({ name: "src", path: "src", content: credential })
    },
  })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const post = (body = {}, token) => ({ method: "POST", body, token })
  async function expect(send, path, request, status = 200) {
    const answer = await send(path, request)
    assert.equal(answer.status, status, JSON.stringify({ path, body: answer.body, providerCalls: sent.length }))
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

  const history = async () => (await expect(database, shares)).history.map(entry => entry.event)
  assert.deepEqual((await expect(late, shared, { token })).grants, [grant])
  await expect(late, shares, post(request, token), 403)
  const read = post({ id: grant.id, action: "pull", input: { path: "src" } }, token)
  const answer = await provider.during(() => expect(late, shared, read), async () => {
    assert.deepEqual(await history(), ["grant", "request"])
  })
  assert.equal(answer.result.path, "src")
  assert.doesNotMatch(JSON.stringify(answer), new RegExp(credential))
  assert.deepEqual(await history(), ["grant", "request", "completed"])

  await provider.during(() => expect(late, shared, read, 403), async () => {
    assert.deepEqual(await history(), ["grant", "request", "completed", "request"])
    await expect(database, shares, post({ revoke: grant.id }))
  })
  assert.deepEqual((await expect(late, shared, { token })).grants, [])
  await expect(late, shared, read, 403)
  assert.deepEqual(sent, Array.from({ length: 2 }, () => ["GET", "/repos/example/core/contents/src", "Bearer " + credential]))
  assert.deepEqual(await history(), ["grant", "request", "completed", "request", "revoke"])
})
