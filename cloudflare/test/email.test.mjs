import assert from "node:assert/strict"
import { licenseEnv, licenseStorage } from "./licensed.mjs"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

const source = buildSync({ stdin: { contents: 'export * from "./src/email";export * from "./src/auth"', resolveDir: process.cwd() },
  bundle: true, format: "esm", write: false }).outputFiles[0].text
const { account, mailRoute, notifier, outbox, send, signedIn } =
  await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))

function workspace() {
  const store = new Map()
  const fleet = { get: key => structuredClone(store.get(key) ?? null),
    put: (key, value) => store.set(key, structuredClone(value)), trust: (_u, _o, fn) => fn({ gate: () => ({}), paused: () => false }), storageReady: true, connected: () => true }
  const notify = notifier({}, () => {})
  const call = (path, data, method = data ? "POST" : "GET") =>
    mailRoute(fleet, {}, fleet.get("owner"), method, "/api/" + path, data ?? {}, notify)
  return { fleet, notify, call }
}

test("owner codes expire, are rate limited and single use, and reset signs out old sessions", async () => {
  const { fleet, notify, call } = workspace()
  const email = "owner@example.org"
  const result = await account(fleet, null, "/auth/setup", "POST", { invite_code: "TEST", username: "owner", password: "initial", email },
    false, false, undefined, false, notify, { BLASTO_INVITE_CODES: "TEST" })
  const request = new Request("https://core.example.org", { headers: { Cookie: result.headers.get("Set-Cookie") } })
  assert.ok(await signedIn(fleet.get("owner"), request))
  const session = request.headers.get("Cookie").split(";")[0]
  assert.match(session, /^blasto_core=/)
  const legacy = session.replace("blasto_core=", "foreman=")
  request.headers.set("Cookie", legacy)
  assert.ok(await signedIn(fleet.get("owner"), request))
  request.headers.set("Cookie", legacy + "; blasto_core=invalid")
  assert.equal(await signedIn(fleet.get("owner"), request), false)
  request.headers.set("Cookie", session)
  const logout = await account(fleet, fleet.get("owner"), "/auth/logout", "POST", {}, true, true)
  assert.deepEqual(logout.headers.getSetCookie().map(value => value.split("=")[0]), ["blasto_core", "foreman"])
  assert.deepEqual(outbox.map(m => m.kind), ["welcome_signup", "email_verification"])
  const verify = "auth/verify-email/confirm", token = outbox.at(-1).text.split(" ").at(-1)
  assert.ok((await call(verify, { token })).ok)
  assert.equal((await call(verify, { token })).status, 400)
  assert.ok((await (await call("email/status")).json()).verified)
  const forgot = "auth/forgot-password"
  assert.deepEqual(await (await call(forgot, { email: "unknown@example.org" })).json(),
    await (await call(forgot, { email })).json())
  await call(forgot, { email })
  assert.equal(outbox.length, 3)
  const data = { token: outbox.at(-1).text.split(" ").at(-1), password: "changed" }
  const reset = "auth/reset-password", owner = fleet.get("owner")
  assert.ok(!JSON.stringify(owner).includes(data.token))
  assert.equal(owner.password_reset.expires - owner.password_reset.issued, 1800000)
  fleet.put("owner", { ...owner, password_reset: { ...owner.password_reset, expires: Date.now() } })
  assert.equal((await call(reset, data)).status, 400)
  fleet.put("owner", owner)
  const responses = await Promise.all([call(reset, data), call(reset, data)])
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400])
  assert.equal((await call(reset, data)).status, 400)
  assert.equal(outbox.at(-1).kind, "security_alert")
  assert.equal(await signedIn(fleet.get("owner"), request), false)
})

test("walkthrough, preferences, test delivery and binding format", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const guide = "setup/walkthrough"
  await call(guide + "/progress", { client: "vibe-app", dismissed: true })
  const result = await (await call(guide)).json()
  assert.equal(result.progress.dismissed, true)
  assert.deepEqual(result.steps.map(s => s.status), ["complete","complete","pending","complete","optional","complete"])
  for (const client of ["bots-mobile", "vibe-mobile", "bots-app"]) {
    const progress = await (await call(guide + "/progress", { client })).json()
    assert.ok(progress.progress.clients.includes(client))
  }
  const prefs = "notifications/email/preferences"
  await call(prefs, { activity: false, security: false }, "PUT")
  assert.equal((await (await call(prefs)).json()).activity, false)
  for (const event of ["project_invite", "milestone", "2fa_disabled"]) await call("email/event", { event })
  assert.equal((await (await call("email/test", {})).json()).mode, "outbox")
  assert.deepEqual(outbox.slice(-3).map(m => m.kind), ["invite","security_alert","notification"])
  for (const m of outbox) assert.ok(m.text.includes("Blasto") && m.html.includes("Blasto"))
  let delivered
  await send({ EMAIL: { send: async m => delivered = m } }, "owner@example.org", "notification", "<test>")
  assert.ok(delivered.from.email && delivered.from.name && delivered.replyTo)
  assert.ok(delivered.html.includes("&lt;test&gt;") && delivered.text.includes("<test>"))
})

test("Worker router protects administrative mail operations and permits public recovery", async () => {
  const script = buildSync({ entryPoints: ["src/core_do.ts"], bundle: true, format: "esm",
    alias, external: ["cloudflare:workers"], write: false }).outputFiles[0].text
    .replace('import { DurableObject } from "cloudflare:workers";', "class DurableObject {}")
  const { ForemanState } = await import("data:text/javascript;base64," + Buffer.from(script).toString("base64"))
  const { fleet } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const state = Object.assign(Object.create(ForemanState.prototype), {
    env: { CORE_API_TOKEN: "test-admin", ...licenseEnv }, ctx: { storage: licenseStorage() }, fleet, initialize() {},
    access: { identify: (digest, bearer) => bearer ? { user: { id: "owner" }, kind: "service" } : null, authorize() {} },
  })
  const call = (path, method, token) => state.fetch(new Request("https://core.example.org/api/" + path, {
    method, headers: token ? { Authorization: "Bearer " + token } : {},
  }))
  assert.equal((await call("email/status", "GET")).status, 401)
  assert.equal((await call("email/test", "POST", "node-token")).status, 401)
  state.env.FOREMAN_API_TOKEN = "legacy-admin"
  assert.equal((await call("email/test", "POST", "legacy-admin")).status, 401)
  assert.equal((await call("email/test", "POST", "test-admin")).status, 200)
  delete state.env.CORE_API_TOKEN
  assert.equal((await call("email/test", "POST", "legacy-admin")).status, 200)
  assert.deepEqual(await (await call("auth/forgot-password", "POST")).json(), { ok: true })
})
