import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Miniflare } from "./licensed.mjs"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
const script = buildSync({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  write: false,
  alias, external: ["cloudflare:workers"],
}).outputFiles[0].text
for (const mode of ["broker", "direct"])
  test("Blasto connector vault " + mode, async (t) => {
    const calls = []
    const mf = new Miniflare({
      script,
      modules: true,
      compatibilityDate: "2026-01-01",
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
      bindings: {
        CORE_API_TOKEN: "admin",
        BLASTO_CONNECTOR_KEY: "test-encryption",
        BLASTO_OAUTH_MODE: mode,
        BLASTO_OAUTH_GOOGLE_CLIENT_ID: "client",
        BLASTO_OAUTH_GOOGLE_CLIENT_SECRET: "test-confidential",
      },
      outboundService: async (req) => {
        calls.push([req.url, await req.text()])
        return Response.json({
          access_token: "test-private",
          refresh_token: "test-refresh",
          messages: [{ id: "42" }],
        })
      },
    })
    t.after(() => mf.dispose())
    async function api(path, data, status = 200, method = data ? "POST" : "GET") {
      const r = await mf.dispatchFetch("https://core.blasto.dev/api/connectors/" + path, {
        method,
        body: JSON.stringify(data),
        headers: { Authorization: "Bearer admin" },
      })
      assert.equal(r.status, status, path)
      const j = await r.json()
      assert.equal(j.api_version, "2026-12-22")
      assert.doesNotMatch(JSON.stringify(j), /test-(private|refresh|confidential)/)
      return j
    }
    const providers = (await api("providers")).providers
    assert.equal(providers.find((p) => p.provider === "google").oauth_mode, mode)
    const { authorize_url, state } = await api("oauth/google/start", {})
    assert.equal(new URL(authorize_url).host, mode === "broker" ? "oauth.blasto.dev" : "accounts.google.com")
    const { account } = await api("oauth/google/callback", { code: "code", state })
    assert.match(calls[0][1], /code_verifier=/)
    await api("oauth/google/callback", { code: "code", state }, 400)
    const again = await api("oauth/google/start", {})
    const cancelled = await mf.dispatchFetch("https://core.blasto.dev/api/connectors/oauth/google/callback?error=access_denied&state=" + again.state, {
      redirect: "manual",
      headers: { Authorization: "Bearer admin" },
    })
    assert.equal(cancelled.status, 302)
    assert.equal(cancelled.headers.get("location"), "/?oauth=connect#settings")
    const account_id = account.id
    await api("accounts/" + account_id + "/test", {})
    await api("oauth/google/refresh", { account_id })
    assert.equal((await api("mail/messages?account_id=" + account_id)).items[0].id, "42")
    const mail = { account_id, to: "a@example.org", subject: "Hello", body: "Hi" }
    await api("mail/send", mail, 400)
    await api("mail/drafts", mail)
    await api("mail/send", { ...mail, confirm_send: true })
    for (const route of ["calendar/events", "calendar/calendars", "files", "contacts"])
      await api(route + "?account_id=" + account_id)
    await api("oauth/google/revoke", { account_id })
    assert.equal((await api("accounts")).accounts.length, 0)
    for (const url of [
      "http://127.1",
      "https://[::1]",
      "https://10.1.1.1",
      "file:///x",
      "http://metadata.google.internal",
    ])
      await api("custom", { type: "rest", url }, 400)
    const { connector } = await api("custom", {
      type: "webhook",
      url: "https://example.org",
      hmac_secret: "test-private",
    })
    await api("custom/" + connector.id + "/invoke", { payload: { test: true } })
    await api("custom/" + connector.id, { url: "http://localhost" }, 400, "PATCH")
    await api("apple/device-bridge", { snapshot: { notes: [] } })
    const custom = (
      await api("custom", {
        type: "rest",
        base_url: "https://example.org",
        auth_mode: "oauth2_pkce",
        credentials: {
          authorize_url: "https://example.org/auth",
          token_url: "https://example.org/token",
          client_id: "app",
          client_secret: "test-confidential",
        },
      })
    ).connector
    const grant = await api("oauth/custom/start", { account_id: custom.id })
    await api("oauth/custom/callback", { state: grant.state, code: "code" })
    await api("custom/" + custom.id + "/invoke", {})
    const taskAccount = (await api("accounts", { provider: "microsoft", token: "test-private" })).account
    await api("tasks", { account_id: taskAccount.id, title: "Follow up", list_id: "example" })
    await api("actions/invoke", { account_id: taskAccount.id, action: "profile" })
  })

async function connectorHub() {
  await import("./fixtures/program.mjs")
  const { Hub } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/connectors.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const data = {}
  const fleet = { get: k => data[k], put: (k, v) => { data[k] = v }, connections: () => ({ list: () => [] }),
    initialize() {}, githubApp() {} }
  const hub = new Hub(fleet, { BLASTO_CONNECTOR_KEY: Buffer.alloc(32, 7).toString("base64") })
  async function api(path, body, method = body ? "POST" : "GET") {
    const response = await hub.handle(new URL("https://core.test/api/connectors/" + path), method, body ?? {})
    return { status: response.status, ...await response.json() }
  }
  return { hub, api }
}

const account = "023e105f4ecef8ad9ca31a8372d0c353", verify = "accounts/" + account + "/tokens/verify"
const messages = JSON.parse(readFileSync(new URL("../../blasto_node/locales/en.json", import.meta.url)))
const good = result => ({ success: true, errors: [], messages: [], result })
const denied = { success: false, errors: [{ code: 1000, message: "Invalid API Token" }], messages: [], result: null }

/** Answer Cloudflare API calls from a table and record the paths. Anything else is refused with 403. */
function cloudflare(t, replies) {
  const paths = []
  t.mock.method(globalThis, "fetch", async (url, { method, headers }) => {
    const base = "https://api.cloudflare.com/client/v4/"
    assert.ok(String(url).startsWith(base))
    assert.equal(method, "GET")
    assert.match(headers.Authorization, /^Bearer \w+$/)
    const path = String(url).slice(base.length)
    paths.push(path)
    return Response.json(replies[path] ?? denied, { status: replies[path] ? 200 : 403 })
  })
  return paths
}

test("Cloudflare user and account tokens save and pass Test", async t => {
  const user = "cfut_test_token_123", owned = "cfat_test_token_123", active = good({ status: "active" })
  for (const [replies, token, fields, asked] of [
    [{ "user/tokens/verify": active }, user, {}, ["user/tokens/verify"]],
    [{ accounts: good([{ id: account }]) }, "legacy_test_token", {}, ["user/tokens/verify", "accounts"]],
    [{ [verify]: active }, owned, { account_id: account }, [verify]],
    [{ [verify]: active }, owned, { CLOUDFLARE_ACCOUNT_ID: " " + account + " " }, [verify]],
    [{ [verify]: active }, owned, { credentials: { account_id: account } }, [verify]],
    [{ ["accounts/" + account]: good({ id: account }) }, owned, { account_id: account }, [verify, "accounts/" + account]],
    [{ [verify]: denied, "user/tokens/verify": active }, user, { account_id: account },
      [verify, "accounts/" + account, "user/tokens/verify"]],
    [{ accounts: good([{ id: account }]) }, owned, {}, ["accounts"]],
  ]) {
    const { api } = await connectorHub()
    const paths = cloudflare(t, replies)
    const saved = await api("accounts", { provider: "cloudflare", token, ...fields })
    assert.equal(saved.status, 200)
    assert.equal(saved.account.provider_account_id, Object.keys(fields).length ? account : undefined)
    const tested = await api("accounts/" + saved.account.id + "/test", {})
    assert.equal(tested.status, 200, asked.join())
    assert.equal(tested.account.health, "ok")
    assert.deepEqual(paths, asked)
    assert.doesNotMatch(JSON.stringify([saved, tested]), /test_token/)
    t.mock.restoreAll()
  }
})

test("Cloudflare failures explain what to fix", async t => {
  const user = "cfut_test_token_123", owned = "cfat_test_token_123"
  for (const [replies, token, fields, key] of [
    [{}, owned, {}, "hub_account_id_needed"],
    [{ accounts: good([]) }, owned, {}, "hub_account_id_needed"],
    [{}, user, {}, "hub_cloudflare_rejected"],
    [{ "user/tokens/verify": denied, accounts: denied }, user, {}, "hub_cloudflare_rejected"],
    [{ "user/tokens/verify": { ...good({ status: "active" }), success: false } }, user, {}, "hub_cloudflare_rejected"],
    [{ [verify]: good({ status: "disabled" }), ["accounts/" + account]: good({}) }, owned, { account_id: account },
      "hub_cloudflare_rejected"],
  ]) {
    const { api } = await connectorHub()
    cloudflare(t, replies)
    const { account: { id } } = await api("accounts", { provider: "cloudflare", token, ...fields })
    const tested = await api("accounts/" + id + "/test", {})
    assert.deepEqual([tested.status, tested.error], [400, messages[key]])
    assert.doesNotMatch(JSON.stringify(tested), /test_token|Invalid API Token/)
    t.mock.restoreAll()
  }
})

test("Cloudflare account IDs are checked, stored and editable", async t => {
  const { api } = await connectorHub(), token = "cfat_test_token_123"
  for (const account_id of ["../../user", account.slice(1), account + "0", "g" + account.slice(1), account + "/..", 42]) {
    const refused = await api("accounts", { provider: "cloudflare", token, account_id })
    assert.deepEqual([refused.status, refused.error], [400, messages.hub_account_id_invalid])
  }
  assert.deepEqual((await api("accounts")).accounts, [])
  assert.equal((await api("accounts", { provider: "cloudflare", credentials: { account_id: account } })).status, 400)
  const { account: { id } } = await api("accounts", { provider: "cloudflare", token })
  const edit = async data => (await api("accounts/" + id, data, "PATCH")).account
  assert.equal((await edit({ account_id: account })).provider_account_id, account)
  assert.equal((await edit({ account_label: "Work" })).provider_account_id, account)
  assert.ok(!("provider_account_id" in await edit({ account_id: "" })))
  // The request wins over credentials, and account_id over its alias. One bad value refuses them all.
  const other = "a".repeat(32)
  assert.equal((await edit({ credentials: { account_id: other }, account_id: account })).provider_account_id, account)
  assert.equal((await edit({ CLOUDFLARE_ACCOUNT_ID: account, account_id: other })).provider_account_id, other)
  const mixed = await api("accounts/" + id, { CLOUDFLARE_ACCOUNT_ID: "no", account_id: account }, "PATCH")
  assert.deepEqual([mixed.status, mixed.error], [400, messages.hub_account_id_invalid])
  assert.ok(!("provider_account_id" in await edit({ account_id: null })))
  const invoke = { account_id: id, action: "profile" }
  for (const [reply, status] of [[good([{ id: account }]), 200], [{ success: true, errors: [{ message: "No access" }] }, 400],
    [{ success: false, errors: [] }, 400]]) {
    cloudflare(t, { accounts: reply })
    assert.equal((await api("actions/invoke", invoke)).status, status)
    t.mock.restoreAll()
  }
})

test("Cloudflare OAuth grants keep the profile request", async t => {
  const { api } = await connectorHub()
  const paths = cloudflare(t, { accounts: good([]) })
  const { account: { id } } = await api("accounts", { provider: "cloudflare", token: "test_token_123", auth_mode: "oauth" })
  assert.equal((await api("accounts/" + id + "/test", {})).status, 200)
  assert.deepEqual(paths, ["accounts"])
})

test("other providers keep their own error fields", async t => {
  const { api } = await connectorHub()
  const { account: { id } } = await api("accounts", { provider: "github", token: "test_token_123" })
  for (const [reply, status] of [[{}, 200], [{ errors: [] }, 200], [{ errors: {} }, 200], [{ errors: null }, 200],
    [{ errors: "" }, 200], [{ ok: true }, 200], [{ success: false }, 200], [[{ id: 1 }], 200], [{ ok: false }, 400],
    [{ errors: [{ message: "No" }] }, 400], [{ errors: "Invalid API key" }, 400], [{ errors: { base: ["No"] } }, 400]]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(reply))
    assert.equal((await api("accounts/" + id + "/test", {})).status, status, JSON.stringify(reply))
    t.mock.restoreAll()
  }
})

test("providers share one set of categories", async () => {
  const { api } = await connectorHub()
  const { providers, categories } = await api("providers")
  const of = name => providers.find(p => p.provider === name).category
  assert.deepEqual([...categories].sort(), ["AI & Voice", "Business & Billing", "Chat & Messaging", "Code & Ops", "Custom",
    "Email & Calendar", "Files & Design", "Hosting & Cloud", "Projects & Docs"])
  for (const name of ["cloudflare", "vercel"]) assert.equal(of(name), "Hosting & Cloud")
  for (const name of ["github", "gitlab", "bitbucket", "codemagic", "sentry", "datadog", "pagerduty", "newrelic"])
    assert.equal(of(name), "Code & Ops")
  const { connector } = await api("custom", { type: "rest", url: "https://example.org" })
  assert.equal(connector.category, "Custom")
})

test("policy runtime failures in the connector hub propagate instead of HTTP 400", async t => {
  const { hub, api } = await connectorHub()
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const url = new URL("https://core.test/api/connectors/mail/messages")
  // An unknown connector is still refused with 400.
  assert.equal((await hub.handle(new URL("https://core.test/api/connectors/nope/nope"), "GET", {})).status, 400)
  const { account: { id } } = await api("accounts", { provider: "cloudflare", token: "cfut_test_token_123" })
  cloudflare(t, { "user/tokens/verify": good({ status: "active" }) })
  for (const [op, target, method, body = {}] of [["connectorRoute", url, "GET"],
    ...["accountIdFields", "accountIdChoice"].map(op =>
      [op, new URL("https://core.test/api/connectors/accounts/" + id), "PATCH", { account_id: account }]),
    ...["cloudflareVerifies", "cloudflareChecks", "connectorReply", "cloudflareCheck"].map(op =>
      [op, new URL("https://core.test/api/connectors/accounts/" + id + "/test"), "POST"])]) {
    const restore = faultBlastoOps([op])
    try {
      await assert.rejects(hub.handle(target, method, body), error => error.name === "BlastoRuntimeError", op)
    } finally { restore() }
  }
})
