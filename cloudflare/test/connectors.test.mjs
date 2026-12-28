import assert from "node:assert/strict"
import test from "node:test"
import { Miniflare } from "./licensed.mjs"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import { connectorHub, messages } from "./fixtures/connector_hub.mjs"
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
        BLASTO_OAUTH_TIKTOK_CLIENT_ID: "key",
        BLASTO_OAUTH_TIKTOK_CLIENT_SECRET: "test-confidential",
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
    // A browser goes back to the dashboard, whether the sign-in worked or its state was already used.
    const returned = await api("oauth/google/start", {})
    for (const [location, count] of [["/?oauth=connected#settings", 2], ["/?oauth=connect#settings", 2]]) {
      const browser = await mf.dispatchFetch("https://core.blasto.dev/api/connectors/oauth/google/callback?code=code&state=" + returned.state, {
        redirect: "manual",
        headers: { Authorization: "Bearer admin" },
      })
      assert.equal(browser.status, 302)
      assert.equal(browser.headers.get("location"), location)
      assert.equal(browser.headers.get("referrer-policy"), "no-referrer")
      assert.equal(await browser.text(), "")
      assert.equal((await api("accounts")).accounts.length, count)
    }
    const second = (await api("accounts")).accounts.find((a) => a.id !== account.id)
    await api("accounts/" + second.id, undefined, 200, "DELETE")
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
    // TikTok calls the client ID a client key.
    const tiktok = await api("oauth/tiktok/start", {})
    const asked = new URL(tiktok.authorize_url).searchParams
    assert.deepEqual([asked.get("client_key"), asked.get("client_id")], [mode === "broker" ? null : "key", null])
    const creator = (await api("oauth/tiktok/callback", { code: "code", state: tiktok.state })).account
    await api("oauth/tiktok/refresh", { account_id: creator.id })
    for (const [at, kind] of [[-2, "authorization_code"], [-1, "refresh_token"]]) {
      const form = Object.fromEntries(new URLSearchParams(calls.at(at)[1]))
      assert.deepEqual([calls.at(at)[0], form.grant_type, form.client_key, form.client_secret, form.client_id],
        ["https://open.tiktokapis.com/v2/oauth/token/", kind, "key", "test-confidential", undefined])
    }
    await api("oauth/tiktok/revoke", { account_id: creator.id })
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

const account = "023e105f4ecef8ad9ca31a8372d0c353", verify = "accounts/" + account + "/tokens/verify"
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
    const { api } = connectorHub()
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
    const { api } = connectorHub()
    cloudflare(t, replies)
    const { account: { id } } = await api("accounts", { provider: "cloudflare", token, ...fields })
    const tested = await api("accounts/" + id + "/test", {})
    assert.deepEqual([tested.status, tested.error], [400, messages[key]])
    assert.doesNotMatch(JSON.stringify(tested), /test_token|Invalid API Token/)
    t.mock.restoreAll()
  }
})

test("Cloudflare account IDs are checked, stored and editable", async t => {
  const { api } = connectorHub(), token = "cfat_test_token_123"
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
  for (const empty of ["", " ", null]) {
    await edit({ account_id: account })
    assert.ok(!("provider_account_id" in await edit({ credentials: { account_id: empty } })))
  }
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
  const { api } = connectorHub()
  const paths = cloudflare(t, { accounts: good([]) })
  const { account: { id } } = await api("accounts", { provider: "cloudflare", token: "test_token_123", auth_mode: "oauth" })
  assert.equal((await api("accounts/" + id + "/test", {})).status, 200)
  assert.deepEqual(paths, ["accounts"])
})

test("other providers keep their own error fields", async t => {
  const { api } = connectorHub()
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
  const { api } = connectorHub()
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
  const { hub, api } = connectorHub()
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const url = new URL("https://core.test/api/connectors/mail/messages")
  // An unknown connector is still refused with 400.
  assert.equal((await hub.handle(new URL("https://core.test/api/connectors/nope/nope"), "GET", {})).status, 400)
  const { account: { id } } = await api("accounts", { provider: "cloudflare", token: "cfut_test_token_123" })
  cloudflare(t, { "user/tokens/verify": good({ status: "active" }) })
  for (const [op, target, method, body = {}] of [["connectorRoute", url, "GET"],
    ...["accountIdFields", "accountIdChoice", "connectorDetails", "connectorSecret"].map(op =>
      [op, new URL("https://core.test/api/connectors/accounts/" + id), "PATCH", { account_id: account }]),
    ...["connectorRefresh", "connectorPlan", "cloudflareVerifies", "cloudflareChecks", "connectorReply", "cloudflareCheck"].map(op =>
      [op, new URL("https://core.test/api/connectors/accounts/" + id + "/test"), "POST"])]) {
    const restore = faultBlastoOps([op])
    try {
      await assert.rejects(hub.handle(target, method, body), error => error.name === "BlastoRuntimeError", op)
    } finally { restore() }
  }
})

test("GitHub requests renew an expiring sign-in once, on GET and POST", async (t) => {
  const refreshes = []
  let broken = false
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption",
      BLASTO_OAUTH_GITHUB_CLIENT_ID: "client", BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "test-confidential" },
    outboundService: async (req) => {
      if (!req.url.endsWith("/access_token")) {
        const [, scheme, state] = req.headers.get("authorization").match(/^(\w+) (\w+)-/)
        assert.equal(scheme, "Bearer")
        return state === "fresh" ? Response.json(req.method === "POST" ? { full_name: "tester/new" } : [{ full_name: "tester/app" }],
          { status: req.method === "POST" ? 201 : 200 }) : Response.json({}, { status: 401 })
      }
      const body = await req.json()
      if (body.grant_type === "authorization_code")
        return Response.json({ access_token: "stale-" + body.code, refresh_token: "once-" + body.code, expires_in: 30 })
      refreshes.push(body.refresh_token)
      // GitHub accepts a refresh token only once and reports a bad one with status 200.
      if (broken || refreshes.indexOf(body.refresh_token) !== refreshes.length - 1)
        return Response.json({ error: "bad_refresh_token" })
      return Response.json({ access_token: "fresh-" + body.refresh_token, refresh_token: "next-token", expires_in: 28800 })
    },
  })
  t.after(() => mf.dispose())
  const send = (path, data, cookie = "") => mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
    method: data ? "POST" : "GET", body: data && JSON.stringify(data), redirect: "manual",
    headers: { Authorization: "Bearer admin", Cookie: cookie, Origin: "https://core.blasto.dev" } })
  const api = async (path, data, status = 200) => {
    const response = await send(path, data)
    const text = await response.text()
    assert.equal(response.status, status, path + " " + text)
    assert.doesNotMatch(text, /(stale|fresh|once|next)-/, path)
    return JSON.parse(text)
  }
  const connect = async (code) => {
    const { state } = await api("connectors/oauth/github/start", {})
    return (await api("connectors/oauth/github/callback", { code, state })).account
  }
  const hub = await connect("hub")
  assert.equal((await api("connections")).connections[0].auth_mode, "oauth")
  assert.equal(refreshes.length, 0, "listing accounts never renews")
  const [repos, status, again] = await Promise.all([api("github/repos"), api("github/status"), api("github/repos")])
  assert.equal(repos[0].full_name, "tester/app")
  assert.equal(again[0].full_name, "tester/app")
  assert.deepEqual([status.connected, status.auth_mode], [true, "oauth"])
  assert.deepEqual(refreshes, ["once-hub"])
  await api("github/repos")
  assert.equal(refreshes.length, 1)

  await api("connectors/oauth/github/revoke", { account_id: hub.id })
  await connect("post")
  await api("github/repos", { name: "new" }, 201)
  assert.deepEqual(refreshes, ["once-hub", "once-post"])

  // The same applies to an account saved in Connections.
  const start = await send("connections/oauth/github/start", { account_label: "Saved" })
  const cookie = start.headers.get("set-cookie").split(";")[0]
  const state = new URL((await start.json()).url).searchParams.get("state")
  assert.equal((await send("connections/oauth/github/callback?code=saved&state=" + state, {}, cookie)).status, 302)
  await Promise.all([api("github/repos"), api("github/repos"), api("github/status")])
  assert.deepEqual(refreshes, ["once-hub", "once-post", "once-saved"])
  assert.equal((await api("github/status")).login, "Saved")

  // Requests without a valid sign-in never reach GitHub, and a failed renewal keeps the account.
  const other = await connect("broken")
  const denied = await mf.dispatchFetch("https://core.blasto.dev/api/github/repos")
  assert.equal(denied.status, 401)
  assert.equal(refreshes.length, 3)
  broken = true
  assert.equal((await api("github/status?account_id=" + other.id)).connected, true)
  assert.equal(refreshes.at(-1), "once-broken")
})
