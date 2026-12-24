import assert from "node:assert/strict"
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

test("policy runtime failures in the connector hub propagate instead of HTTP 400", async () => {
  await import("./fixtures/program.mjs")
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const { Hub } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/connectors.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const data = {}
  const fleet = { get: k => data[k], put: (k, v) => { data[k] = v }, connections: () => ({ list: () => [] }) }
  const hub = new Hub(fleet, { BLASTO_CONNECTOR_KEY: Buffer.alloc(32, 7).toString("base64") })
  const url = new URL("https://core.test/api/connectors/mail/messages")
  // An unknown connector is still refused with 400.
  assert.equal((await hub.handle(new URL("https://core.test/api/connectors/nope/nope"), "GET", {})).status, 400)
  const restore = faultBlastoOps(["connectorRoute"])
  try {
    await assert.rejects(hub.handle(url, "GET", {}), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
})
