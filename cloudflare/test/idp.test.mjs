import assert from "node:assert/strict"
import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const build = (entry, options = {}) => buildSync({ entryPoints: [import.meta.dirname + "/../src/" + entry], bundle: true,
  format: "esm", write: false, alias: { "#blasto-program": "./test/fixtures/blasto.mjs" }, ...options }).outputFiles[0].text
const script = build("index.ts", { alias, external: ["cloudflare:workers"] })
const rbac = await import("data:text/javascript;base64," + Buffer.from(build("rbac.ts")).toString("base64"))

const origin = "https://core.test"
const callback = app => "https://" + app.replace("_", "-") + ".test/auth/callback"
const loopback = "http://127.0.0.1:*/auth/callback"
const native = { // client ID: app, name and redirect URIs
  "vibe-desktop": ["vibe", "Blasto Vibe Desktop", [loopback, "blasto-vibe://auth/callback"]],
  "vibe-mobile": ["vibe", "Blasto Vibe Mobile", ["blasto-vibe://auth/callback"]],
  "bots-desktop": ["bots", "Blasto Bots Desktop", [loopback, "blasto-bots://auth/callback"]],
  "bots-mobile": ["bots", "Blasto Bots Mobile", ["blasto-bots://auth/callback"]],
  "pulse-desktop": ["pulse", "Blasto Pulse Desktop", [loopback, "blasto-pulse://auth/callback"]],
  "pulse-mobile": ["pulse", "Blasto Pulse Mobile", ["blasto-pulse://auth/callback"]],
  "command-center-desktop": ["command_center", "Command Center Desktop", [loopback]],
  "command-center-mobile": ["command_center", "Command Center Mobile", ["blasto-command-center://auth/callback"]],
  "quick-desktop": ["core", "Blasto Forge Desktop", [loopback]],
  "node-desktop": ["core", "Blasto Node", ["blasto-node://auth/callback"]],
}
// A TOTP code for now, as an authenticator app computes it.
function totp(secret) {
  const bits = [...secret.replace(/=+$/, "")].map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("")
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const mac = createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))).update(counter).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, "0")
}
const challenge = verifier => createHash("sha256").update(verifier).digest("base64url")
const decode = part => JSON.parse(Buffer.from(part, "base64url"))
const service = { Authorization: "Bearer admin" }

/** A Core with an owner, a Vibe developer named sam and a confidential client for every app. */
async function start(t, bindings = {}) {
  const logouts = []
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin", ...bindings },
    outboundService: async request => {
      logouts.push({ url: request.url, token: new URLSearchParams(await request.text()).get("logout_token") })
      return new Response(null, { status: 200 })
    },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const request = async (path, { data, form, method, headers = {}, status = 200 } = {}) => {
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual", method: method ?? (data || form ? "POST" : "GET"),
      headers: { Origin: origin, ...(data && { "Content-Type": "application/json" }),
        ...(form && { "Content-Type": "application/x-www-form-urlencoded" }), ...headers },
      body: data ? JSON.stringify(data) : form && new URLSearchParams(form).toString() })
    const text = await response.text()
    assert.equal(response.status, status, path.split("?")[0] + " returned " + response.status)
    const cookies = response.headers.getSetCookie().map(value => value.split(";")[0])
    return { response, text, body: response.headers.get("Content-Type")?.includes("json") ? JSON.parse(text) : null,
      cookie: cookies.find(value => value.startsWith("blasto_core=")), location: response.headers.get("Location") }
  }
  const api = async (path, data, method, status) => (await request("/api/" + path, { data, method, status, headers: service })).body
  const owner = { username: "boss", password: randomUUID() }, sam = { username: "sam", password: randomUUID() }
  const setup = await request("/auth/setup", { data: { ...owner, invite_code: "TEST", setup_token: "admin" } })
  await api("users", { id: "sam", email: "sam@example.org", vibe_role: "developer", ...sam })
  const secrets = {}
  for (const app of ["vibe", "pulse", "admin", "command_center"])
    secrets[app] = (await api("admin/sso/clients", { client_id: app, app, redirect_uris: [callback(app)],
      post_logout_redirect_uris: ["https://" + app.replace("_", "-") + ".test/"],
      backchannel_logout_uri: "https://" + app.replace("_", "-") + ".test/logout" })).client_secret

  const query = (app, verifier, extra = {}) => ({ response_type: "code", client_id: app, redirect_uri: callback(app), state: "state-1",
    nonce: "nonce-1", scope: "openid profile email", code_challenge: challenge(verifier), code_challenge_method: "S256", ...extra })
  const authorize = (app, { cookie = "", verifier = randomBytes(32).toString("base64url"), extra, status = 302 } = {}) =>
    request("/authorize?" + new URLSearchParams(query(app, verifier, extra)), { headers: { Cookie: cookie }, status })
  const token = (app, fields, status = 200) =>
    request("/token", { form: { client_id: app, client_secret: secrets[app], ...fields }, status }).then(r => r.body)
  const login = async who => (await request("/auth/login", { data: who })).cookie
  const introspect = (app, value, extra = {}) => request("/introspect", { form: { client_id: app, client_secret: secrets[app],
    token: value, ...extra } }).then(r => r.body)
  /** Open an app with a Core cookie and exchange the code. */
  const open = async (app, cookie) => {
    const verifier = randomBytes(32).toString("base64url"), { location } = await authorize(app, { cookie, verifier })
    return token(app, { grant_type: "authorization_code", code: new URL(location).searchParams.get("code"),
      redirect_uri: callback(app), code_verifier: verifier })
  }
  return { request, api, owner, sam, secrets, setup, query, authorize, token, login, introspect, open, logouts }
}
const errorOf = location => new URL(location).searchParams.get("error")

test("App access combines roles, custom permissions and the operator-only rule", () => {
  const person = fields => ({ id: "a", email: null, username: "a", display_name: null, core_role: "member", vibe_role: "none",
    projects: {}, active: true, mfa: [], ...fields })
  const none = { allowed: false, role: "none", permissions: [], scopes: {} }
  assert.deepEqual(rbac.appAccess(undefined, "vibe"), none)
  assert.deepEqual(rbac.appAccess(person({ active: false, core_role: "owner" }), "vibe"), none)
  const owner = person({ core_role: "owner", apps: { admin: { role: "none", deny: ["admin:admin"] }, pulse: { role: "none" },
    bots: { role: "viewer", deny: ["bots:admin"] } } })
  for (const app of ["core", "vibe", "command_center", "admin"])
    assert.deepEqual(rbac.appAccess(owner, app).permissions, Object.values(rbac.APP_ROLES[app])[0], app)
  assert.equal(rbac.appAccess(owner, "pulse").allowed, false)
  assert.deepEqual(rbac.appAccess(owner, "bots").permissions, ["bots:read", "bots:chat", "bots:manage"])
  assert.equal(rbac.appAccess(owner, "custom").allowed, false)
  assert.equal(rbac.appAccess(person({ core_role: "admin" }), "admin").allowed, false)
  const custom = person({ apps: { pulse: { role: "analyst", allow: ["pulse:export"], deny: ["pulse:research"] },
    kiosk: { role: "none", allow: ["kiosk:open"], scopes: { store: 1 } } } })
  assert.deepEqual(rbac.appAccess(custom, "pulse").permissions, ["pulse:read", "pulse:export"])
  assert.deepEqual(rbac.appAccess(custom, "kiosk"),
    { allowed: true, role: "none", permissions: ["kiosk:open"], scopes: { store: 1 } })
})

test("Core and Vibe roles stay in sync with app roles", () => {
  const users = {}
  const save = data => rbac.saveUser(users, "a", data, {}, "now")
  assert.equal(save({ username: "a", vibe_role: "viewer" }).apps.vibe.role, "viewer")
  assert.equal(save({ apps: { vibe: { role: "developer" }, core: { role: "viewer" } } }).vibe_role, "developer")
  assert.equal(users.a.core_role, "viewer")
  assert.equal(save({ core_role: "member" }).apps.core.role, "member")
  assert.equal(save({ apps: users.a.apps, vibe_role: "admin" }).apps.vibe.role, "admin")
  for (const apps of [{ "Bad App": { role: "none" } }, { pulse: { role: "king" } }, { pulse: { role: "viewer", extra: 1 } },
    { pulse: { role: "viewer", allow: ["a b"] } }, []])
    assert.throws(() => save({ apps }), undefined, JSON.stringify(apps))
})

test("Discovery and JWKS describe Core as the issuer", async t => {
  const { request } = await start(t)
  const { body } = await request("/.well-known/openid-configuration")
  assert.equal(body.issuer, origin)
  for (const [field, path] of Object.entries({ authorization_endpoint: "/authorize", token_endpoint: "/token",
    userinfo_endpoint: "/userinfo", jwks_uri: "/.well-known/jwks.json", introspection_endpoint: "/introspect",
    revocation_endpoint: "/revoke", end_session_endpoint: "/logout" })) assert.equal(body[field], origin + path)
  assert.deepEqual(body.response_types_supported, ["code"])
  assert.deepEqual(body.grant_types_supported, ["authorization_code", "refresh_token", "password"])
  assert.deepEqual(body.code_challenge_methods_supported, ["S256"])
  const { body: { keys } } = await request("/.well-known/jwks.json")
  assert.equal(keys.length, 1)
  assert.deepEqual(Object.keys(keys[0]).sort(), ["alg", "e", "kid", "kty", "n", "use"])
  assert.deepEqual((await request("/.well-known/jwks.json")).body.keys, keys)
})

test("Sign in on the authorize page, exchange the code with PKCE and refresh", async t => {
  const { request, authorize, query, sam, token, introspect } = await start(t), verifier = randomBytes(32).toString("base64url")
  const page = await authorize("vibe", { verifier, status: 200 })
  assert.match(page.response.headers.get("Content-Type"), /^text\/html/)
  assert.match(page.text, /name="username"[^]*name="password"/)
  assert.ok(!/https?:\/\/(?!vibe\.test)/.test(page.text.replace(/&#\d+;/g, "")), "the page loads nothing from elsewhere")
  assert.equal(errorOf((await authorize("vibe", { extra: { prompt: "none" } })).location), "login_required")

  const fields = { ...query("vibe", verifier), ...sam }
  const failed = await request("/authorize", { form: { ...fields, password: "wrong" }, status: 401 })
  assert.match(failed.text, /id="loginError"/)
  assert.match(failed.text, /role="alert"/)
  assert.match(failed.text, /aria-live="assertive"/)
  assert.match(failed.text, /login-error/)
  await request("/authorize", { form: fields, headers: { Origin: "https://other.test" }, status: 403 })
  const signed = await request("/authorize", { form: { ...fields, username: "SAM@example.org" }, status: 302 })
  assert.match(signed.cookie, /^blasto_core=[\w-]+\.\d+\.[^.]+$/)
  const back = new URL(signed.location), code = back.searchParams.get("code")
  assert.equal(back.origin + back.pathname, callback("vibe"))
  assert.equal(back.searchParams.get("state"), "state-1")

  const grant = { grant_type: "authorization_code", code, redirect_uri: callback("vibe"), code_verifier: verifier }
  await token("vibe", { ...grant, client_secret: "wrong" }, 401)
  const issued = await token("vibe", grant)
  assert.deepEqual([issued.token_type, issued.expires_in], ["Bearer", 300])
  assert.equal((await token("vibe", grant, 400)).error, "invalid_grant") // single use
  const [header, body, signature] = issued.id_token.split("."), claims = decode(body)
  const { body: { keys: [jwk] } } = await request("/.well-known/jwks.json")
  assert.equal(decode(header).kid, jwk.kid)
  assert.ok(verify("sha256", Buffer.from(header + "." + body), createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(signature, "base64url")))
  const { iss, sub, aud, azp, nonce, email, core_role, app, app_role, permissions, apps } = claims
  assert.deepEqual({ iss, sub, aud, azp, nonce, email, core_role, app, app_role, permissions, apps }, {
    iss: origin, sub: "sam", aud: "vibe", azp: "vibe", nonce: "nonce-1", email: "sam@example.org", core_role: "member",
    app: "vibe", app_role: "developer", permissions: ["vibe:read", "vibe:chat", "vibe:code"],
    apps: { core: "member", vibe: "developer" } })
  assert.equal(claims.exp - claims.iat, 300)

  const info = headers => request("/userinfo", { headers, status: headers.Authorization.endsWith(issued.access_token) ? 200 : 401 })
  assert.equal((await info({ Authorization: "Bearer " + issued.access_token })).body.app_role, "developer")
  await info({ Authorization: "Bearer " + issued.id_token }) // an ID token is not an access token
  assert.equal((await introspect("vibe", issued.id_token)).active, false)

  const refresh = refresh_token => ({ grant_type: "refresh_token", refresh_token })
  await token("pulse", refresh(issued.refresh_token), 400) // another client's token
  const renewed = await token("vibe", refresh(issued.refresh_token))
  await token("vibe", refresh(issued.refresh_token), 400) // rotated
  assert.equal(decode(renewed.id_token.split(".")[1]).sid, claims.sid)
})

const WEEK = 604800
const coreCookies = response => response.headers.getSetCookie().filter(value => value.startsWith("blasto_core="))
/** The one Core cookie of a response. Its signed expiry, attributes and age must agree. */
function sevenDays(response) {
  const [value, ...others] = coreCookies(response), [pair, ...attributes] = value.split("; ")
  assert.equal(others.length, 0, "one Core cookie")
  assert.deepEqual(attributes, ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=" + WEEK])
  const expires = Number(pair.split(".")[1]) / 1000
  assert.ok(Math.abs(expires - Date.now() / 1000 - WEEK) < 30, "the signature covers the same seven days")
  return pair
}

test("Opening an app renews the Core cookie for the seven days that the session lasts", async t => {
  const { request, api, authorize, query, login, sam } = await start(t)
  const first = await request("/auth/login", { data: sam })
  assert.match(coreCookies(first.response)[0], /; Max-Age=86400$/)
  const verifier = randomBytes(32).toString("base64url")

  // Silent and interactive redirects both carry the cookie, and it still belongs to the same session.
  const silent = await authorize("vibe", { cookie: first.cookie, verifier, extra: { prompt: "none" } })
  const renewed = sevenDays(silent.response)
  assert.equal(renewed.split(".")[0], first.cookie.split(".")[0])
  assert.ok(new URL(silent.location).searchParams.get("code"))
  await request("/api/auth/me", { headers: { Cookie: renewed } })
  const [session] = (await api("admin/sso/sessions")).sessions
  assert.ok(Math.abs(session.expires - Date.now() / 1000 - WEEK) < 30)
  sevenDays((await authorize("vibe", { cookie: renewed })).response)
  const signed = await request("/authorize", { form: { ...query("vibe", verifier), ...sam }, status: 302 })
  sevenDays(signed.response) // replaces the one-day cookie from the password

  // An app's server redeems codes and refresh tokens. It never receives the Core cookie.
  const redeem = (fields, headers) => request("/token", { form: { client_id: "vibe", ...fields }, headers })
  const { client_secret } = await api("admin/sso/clients", { client_id: "vibe", rotate_secret: true })
  const issued = await redeem({ client_secret, grant_type: "authorization_code", redirect_uri: callback("vibe"), code_verifier: verifier,
    code: new URL(silent.location).searchParams.get("code") })
  assert.deepEqual(coreCookies(issued.response), [])
  const refresh = (value, headers) => redeem({ client_secret, grant_type: "refresh_token", refresh_token: value }, headers)
  const other = await refresh(issued.body.refresh_token, { Cookie: await login(sam) }) // another session's browser
  assert.deepEqual(coreCookies(other.response), [])
  const own = await refresh(other.body.refresh_token, { Cookie: renewed })
  assert.equal(sevenDays(own.response).split(".")[0], renewed.split(".")[0])
  const grant = await redeem({ client_secret, grant_type: "password", ...sam })
  assert.deepEqual(coreCookies(grant.response), [])

  // Signing in again keeps the session, so its cookie is not cut back to one day.
  const again = await request("/auth/login", { data: sam, headers: { Cookie: renewed } })
  const age = Number(coreCookies(again.response)[0].match(/Max-Age=(\d+)$/)[1])
  assert.ok(age > WEEK - 30 && age <= WEEK)
})

test("A refused request to open an app does not renew the Core cookie", async t => {
  const { request, authorize, login, sam } = await start(t), cookie = await login(sam)
  assert.deepEqual(coreCookies((await authorize("pulse", { cookie, status: 403 })).response), [])
  for (const extra of [{ prompt: "none" }, { response_type: "token" }])
    assert.deepEqual(coreCookies((await authorize("pulse", { cookie, extra })).response), [])
  await request("/auth/logout", { data: {}, headers: { Cookie: cookie } })
  const ended = await authorize("vibe", { cookie, extra: { prompt: "none" } })
  assert.equal(errorOf(ended.location), "login_required")
  assert.deepEqual(coreCookies(ended.response), [])
})

test("Authorize refuses unregistered redirects and weak requests", async t => {
  const { request, api, authorize, login, sam, token } = await start(t), cookie = await login(sam)
  for (const extra of [{ redirect_uri: "https://evil.test/auth/callback" }, { redirect_uri: callback("vibe") + "/x" },
    { client_id: "nobody" }, { state: "" }]) {
    const { location } = await authorize("vibe", { cookie, extra, status: 400 })
    assert.equal(location, null)
  }
  assert.equal(errorOf((await authorize("vibe", { cookie, extra: { response_type: "token" } })).location), "unsupported_response_type")
  for (const extra of [{ code_challenge_method: "plain" }, { code_challenge: "" }])
    assert.equal(errorOf((await authorize("vibe", { cookie, extra })).location), "invalid_request")

  const verifier = randomBytes(32).toString("base64url")
  const { location } = await authorize("vibe", { cookie, verifier }), code = new URL(location).searchParams.get("code")
  const grant = { grant_type: "authorization_code", code, redirect_uri: callback("vibe") }
  await token("vibe", { ...grant, code_verifier: randomBytes(32).toString("base64url") }, 400)
  await token("vibe", { ...grant, code_verifier: verifier }, 400) // the failed attempt spent it

  // A desktop app has no secret and listens on any loopback port.
  const native = { client_id: "vibe-desktop", app: "vibe", public: true, redirect_uris: ["http://127.0.0.1:*/auth/callback"] }
  assert.ok(!("client_secret" in await api("admin/sso/clients", native)))
  const uri = "http://127.0.0.1:45678/auth/callback"
  const opened = await authorize("vibe", { cookie, verifier, extra: { client_id: "vibe-desktop", redirect_uri: uri } })
  const form = { grant_type: "authorization_code", client_id: "vibe-desktop", redirect_uri: uri, code_verifier: verifier,
    code: new URL(opened.location).searchParams.get("code") }
  assert.ok((await request("/token", { form })).body.access_token)
  await authorize("vibe", { cookie, extra: { client_id: "vibe-desktop", redirect_uri: "http://127.0.0.1.evil.test:1/auth/callback" }, status: 400 })
  await request("/token", { form: { ...form, grant_type: "password", ...sam }, status: 400 })
})

test("Each app checks its own role, and Admin is for operators", async t => {
  const { request, api, authorize, login, open, introspect, owner, sam } = await start(t)
  const cookie = await login(sam), vibe = await open("vibe", cookie)
  for (const app of ["pulse", "admin"]) {
    const denied = await authorize(app, { cookie, status: 403 })
    assert.match(denied.text, /action="\/logout"/)
    assert.equal(errorOf((await authorize(app, { cookie, extra: { prompt: "none" } })).location), "access_denied")
    assert.deepEqual(await introspect(app, vibe.access_token), { active: false })
  }
  const boss = await login(owner)
  for (const app of ["vibe", "pulse", "admin"]) assert.ok((await open(app, boss)).access_token, app)
  const stored = await api("users/owner")
  assert.deepEqual(Object.fromEntries(Object.entries(rbac.OWNER_APP_ROLES).map(([app, role]) => [app, stored.apps[app].role])),
    rbac.OWNER_APP_ROLES)
  assert.deepEqual((await request("/api/auth/me", { headers: { Cookie: boss } })).body.user.apps, rbac.OWNER_APP_ROLES)

  // Grants apply at once. An administrator may give access to Pulse, but not to Admin.
  await api("users", { id: "ann", username: "ann", core_role: "admin" })
  const ann = { Authorization: "Bearer " + (await api("users/ann/token", {})).token }
  const grant = (apps, status) => request("/api/users/sam", { data: { apps }, method: "PATCH", headers: ann, status })
  await grant({ vibe: { role: "developer" }, admin: { role: "operator" } }, 403)
  await grant({ vibe: { role: "viewer" }, pulse: { role: "analyst", allow: ["pulse:export"] } })
  assert.deepEqual((await introspect("pulse", (await open("pulse", cookie)).access_token)).permissions,
    ["pulse:read", "pulse:research", "pulse:export"])
  assert.equal((await introspect("vibe", vibe.access_token)).app_role, "viewer")
  await api("users/sam", { vibe_role: "none" }, "PATCH")
  assert.deepEqual(await introspect("vibe", vibe.access_token), { active: false })

  const check = await api("rbac/check", { user_id: "sam", app: "pulse", permission: "pulse:export" })
  assert.deepEqual([check.allowed, check.role], [true, "analyst"])
  const roles = await api("rbac/roles")
  assert.deepEqual(Object.keys(roles.apps), ["core", "vibe", "bots", "pulse", "command_center", "admin"])
  assert.deepEqual(roles.vibe, roles.apps.vibe)
})

test("Demoting a secondary owner revokes derived app grants", async t => {
  const { api, login, open, authorize, request } = await start(t)
  const pat = { username: "pat", password: randomUUID() }
  await api("users", { id: "pat", core_role: "owner", ...pat })
  const stored = (await api("users/pat")).apps
  assert.deepEqual(Object.fromEntries(Object.entries(rbac.OWNER_APP_ROLES).map(([app, role]) => [app, stored[app].role])),
    rbac.OWNER_APP_ROLES)
  assert.ok(["admin", "command_center", "bots", "pulse"].every(app => stored[app].derived))
  assert.ok((await open("admin", await login(pat))).access_token)
  const demoted = await api("users/pat", { core_role: "viewer" }, "PATCH")
  assert.equal(demoted.core_role, "viewer")
  for (const app of ["admin", "command_center", "bots", "pulse"]) {
    assert.equal(demoted.apps[app], undefined)
    assert.equal((await api("rbac/check", { user_id: "pat", app, permission: rbac.APP_ROLES[app][rbac.OWNER_APP_ROLES[app]][0] })).allowed, false)
  }
  await authorize("admin", { cookie: await login(pat), status: 403 })
  await api("users", { id: "kim", username: "kim", core_role: "owner" })
  await api("users/kim", { apps: { admin: { role: "admin" } } }, "PATCH")
  assert.equal((await api("users/kim")).apps.admin.derived, undefined)
  const kept = await api("users/kim", { core_role: "viewer" }, "PATCH")
  assert.equal(kept.apps.admin.role, "admin")
  assert.equal((await api("rbac/check", { user_id: "kim", app: "admin", permission: "admin:admin" })).allowed, true)
  assert.equal((await api("rbac/check", { user_id: "kim", app: "bots", permission: "bots:read" })).allowed, false)
  assert.equal((await request("/api/auth/me", { headers: { Cookie: await login(pat) } })).body.user.apps.admin, undefined)
})

test("Command Center gets its own claims", async t => {
  const { api, login, open, owner, sam, request, authorize } = await start(t)
  await api("admin/sso/clients", { client_id: "command-center", app: "command_center",
    redirect_uris: [callback("command-center")], post_logout_redirect_uris: ["https://command-center.test/"] })
  const cookie = await login(owner)
  const opened = await authorize("command-center", { cookie })
  assert.ok(new URL(opened.location).searchParams.get("code"))
  const claims = decode((await open("command_center", cookie)).id_token.split(".")[1])
  assert.deepEqual([claims.tenant_id, claims.role, claims.store_ids, claims.surface, claims.manifest.status],
    ["default", "owner", [], "web", "active"])
  await api("users/sam", { apps: { command_center: { role: "manager", scopes: { store_ids: ["one"], team_ids: ["two"] } } } }, "PATCH")
  const manager = decode((await open("command_center", await login(sam))).id_token.split(".")[1])
  assert.deepEqual([manager.app_role, manager.role, manager.store_ids, manager.team_ids], ["manager", "store_manager", ["one"], ["two"]])
})

test("Introspection needs a client secret or the installation bearer", async t => {
  const { request, introspect, login, open, sam } = await start(t)
  const { access_token } = await open("vibe", await login(sam)), { sid } = decode(access_token.split(".")[1])
  await request("/introspect", { form: { token: access_token }, status: 401 })
  await request("/introspect", { form: { client_id: "vibe", client_secret: "wrong", token: access_token }, status: 401 })
  const found = await introspect("vibe", access_token)
  assert.deepEqual([found.active, found.sub, found.username, found.app_role], [true, "sam", "sam", "developer"])
  assert.equal((await request("/introspect", { data: { token: sid, app: "vibe" }, headers: service })).body.active, true)
  assert.equal((await request("/introspect", { data: { token: sid, app: "pulse" }, headers: service })).body.active, false)
  assert.deepEqual(await introspect("vibe", access_token.slice(0, -4) + "AAAA"), { active: false })
})

test("Blasto Vibe's Coding page acts as the signed-in person", async t => {
  const { request, api, sam, secrets, login, open } = await start(t)
  await api("users/sam", { projects: { default: "contributor" } }, "PATCH")
  const cookie = await login(sam)
  const sid = decode((await open("vibe", cookie)).access_token.split(".")[1]).sid
  // A server sends no browser origin and no cookie. The user header never picks another person.
  const as = (path, { app = "vibe", secret = secrets[app], session = sid, headers = {}, ...options } = {}) => request("/api/" + path, {
    ...options, headers: { Origin: "https://vibe.test", "X-Blasto-User-Id": "owner",
      Authorization: "Basic " + Buffer.from(app + ":" + secret).toString("base64"), ...(session && { "X-Blasto-Session": session }), ...headers } })
  await request("/api/profile/chat", { data: { chat_send_mode: "steer" }, method: "PUT", headers: { Cookie: cookie } })
  assert.equal((await as("profile/chat")).body.chat_send_mode, "steer")
  assert.deepEqual((await as("projects")).body.projects.map(row => row.id), ["default"])
  assert.deepEqual((await as("connections")).body.connections, [])
  const { task_ids: [id] } = (await as("tasks/submit", { data: { prompt: "Say hello" } })).body
  assert.equal((await as("jobs/" + id)).body.task_id, id)
  assert.equal((await as("v1/schedules")).body.ok, true)
  // The person's own permissions still apply.
  await as("projects", { data: { id: "site", name: "Site" }, status: 403 })
  await as("nodes/tokens", { data: {}, status: 403 })
  // Everything outside the Coding page is refused, and so is every weaker proof.
  for (const path of ["secrets", "users", "auth/me", "config", "admin/sso", "projects/shared", "connections/providers"])
    await as(path, { status: 401 })
  await as("connections/oauth/github/start", { data: {}, status: 401 })
  await as("projects", { secret: "wrong", status: 401 })
  await as("projects", { app: "vibe-desktop", secret: "", status: 401 })
  await as("projects", { app: "pulse", status: 401 })
  await as("projects", { session: "", status: 401 })
  await as("projects", { session: "unknown", status: 401 })
  await api("users/sam", { vibe_role: "none" }, "PATCH")
  await as("projects", { status: 401 })
  await api("users/sam", { vibe_role: "developer" }, "PATCH")
  await as("projects")
  await request("/auth/logout", { method: "POST", headers: { Cookie: cookie } })
  await as("projects", { status: 401 })
})

test("Signing out or revoking ends the session in every app", async t => {
  const { request, api, login, open, introspect, token, owner, logouts } = await start(t)
  const ended = async (sessions, cookie) => {
    for (const [app, issued] of Object.entries(sessions)) {
      assert.deepEqual(await introspect(app, issued.access_token), { active: false })
      await token(app, { grant_type: "refresh_token", refresh_token: issued.refresh_token }, 400)
    }
    await request("/api/auth/me", { headers: { Cookie: cookie }, status: 401 })
  }
  const enter = async () => {
    const cookie = await login(owner)
    return { cookie, sessions: { vibe: await open("vibe", cookie), pulse: await open("pulse", cookie) } }
  }
  let { cookie, sessions } = await enter()
  const { sid } = decode(sessions.vibe.access_token.split(".")[1])
  assert.equal(decode(sessions.pulse.access_token.split(".")[1]).sid, sid)
  const out = await request("/logout?" + new URLSearchParams({ post_logout_redirect_uri: "https://vibe.test/", state: "bye" }),
    { headers: { Cookie: cookie }, status: 302 })
  assert.equal(out.location, "https://vibe.test/?state=bye")
  assert.equal(out.cookie, "blasto_core=")
  await ended(sessions, cookie)
  for (let i = 0; i < 100 && logouts.length < 4; i++) await new Promise(done => setTimeout(done, 20))
  const sent = logouts.find(item => item.url === "https://vibe.test/logout"), [header, body] = sent.token.split(".").map((p, i) => i < 2 && decode(p))
  assert.equal(header.typ, "logout+jwt")
  assert.deepEqual([body.aud, body.sid, body.events], ["vibe", sid, { "http://schemas.openid.net/event/backchannel-logout": {} }])
  assert.ok(!("nonce" in body))

  ;({ cookie, sessions } = await enter())
  assert.deepEqual((await request("/revoke", { form: { token: sessions.pulse.refresh_token } })).body, { ok: true })
  await ended(sessions, cookie)

  ;({ cookie, sessions } = await enter())
  await request("/auth/logout", { data: {}, headers: { Cookie: cookie } })
  await ended(sessions, cookie)

  ;({ cookie, sessions } = await enter())
  const { sessions: [active] } = await api("admin/sso/sessions")
  assert.equal(active.user_id, "owner")
  assert.notEqual(active.id, decode(sessions.vibe.access_token.split(".")[1]).sid)
  await api("admin/sso/sessions/" + active.id, undefined, "DELETE")
  await ended(sessions, cookie)
  assert.equal((await request("/logout?post_logout_redirect_uri=https://evil.test/", { status: 302 })).location, origin + "/")
})

test("The password grant is for confidential clients", async t => {
  const { request, api, token, introspect, sam } = await start(t), grant = { grant_type: "password", ...sam }
  await request("/token", { form: { client_id: "vibe", ...grant }, status: 401 })
  assert.equal((await token("vibe", { ...grant, password: "wrong" }, 400)).error, "invalid_grant")
  assert.equal((await token("pulse", grant, 403)).error, "access_denied")
  const issued = await token("vibe", grant)
  assert.deepEqual([issued.app, issued.role, issued.user.id, issued.expires_in], ["vibe", "developer", "sam", 300])
  assert.equal((await introspect("vibe", issued.sid)).active, true)
  assert.equal((await request("/token", { form: { client_id: "vibe", ...grant }, headers: service })).body.user.id, "sam")
  await api("mfa/policy", { mode: "required" }, "PUT")
  assert.equal((await token("vibe", grant, 403)).error, "mfa_required")
  assert.equal((await introspect("vibe", issued.access_token)).active, false)
})

test("Users sign in to Core with their own password, which is never returned", async t => {
  const { request, api, login, open, introspect, sam, setup, authorize } = await start(t)
  const user = (await api("users")).users.find(item => item.id === "sam")
  assert.equal(user.has_password, true)
  assert.ok(!("password" in user) && !("salt" in user))
  const cookie = await login({ ...sam, username: "sam@example.org" })
  const { body: me } = await request("/api/auth/me", { headers: { Cookie: cookie } })
  assert.deepEqual([me.authenticated, me.login, me.user.id, me.user.apps], [true, "sam", "sam", { core: "member", vibe: "developer" }])
  // Any signed-in user may choose a theme, and every app can read it.
  assert.equal(me.user.theme_preference, "system")
  await request("/api/profile/theme", { data: { theme_preference: "dark" }, headers: { Cookie: cookie } })
  assert.equal((await request("/api/auth/me", { headers: { Cookie: cookie } })).body.user.theme_preference, "dark")
  await request("/api/users", { headers: { Cookie: cookie }, status: 403 })
  await request("/api/admin/sso/sessions", { headers: { Cookie: cookie }, status: 403 })

  const issued = await open("vibe", cookie), password = randomUUID()
  const change = (data, status) => request("/api/users/sam/password", { data, headers: { Cookie: cookie }, status })
  await change({ password }, 403)
  await change({ password, current_password: "wrong" }, 403)
  const changed = await change({ password, current_password: sam.password })
  assert.equal((await introspect("vibe", issued.access_token)).active, false)
  await request("/api/auth/me", { headers: { Cookie: changed.cookie } })
  await request("/auth/login", { data: sam, status: 401 })
  await api("users/sam", { active: false }, "PATCH")
  await request("/api/auth/me", { headers: { Cookie: changed.cookie }, status: 401 })
  await request("/auth/login", { data: { username: "sam", password }, status: 401 })

  // The cookie from before app sessions still works and gets a session of its own here.
  assert.match(setup.cookie, /^blasto_core=\d+\.[^.]+$/)
  const upgraded = await authorize("vibe", { cookie: setup.cookie, extra: { prompt: "none" } })
  assert.ok(new URL(upgraded.location).searchParams.get("code"))
  assert.match(upgraded.cookie, /^blasto_core=[\w-]+\.\d+\.[^.]+$/)
})

test("The owner signs in with the email on the owner user record", async t => {
  const { request, api, login, owner } = await start(t)
  await api("users/owner", { email: "signin@example.org" }, "PATCH")
  const cookie = await login({ ...owner, username: "SignIn@example.org" })
  assert.equal((await request("/api/auth/me", { headers: { Cookie: cookie } })).body.user.id, "owner")
  await request("/auth/login", { data: { username: "signin@example.org", password: "wrong" }, status: 401 })
})

test("Clients keep their secret private and can come from the environment", async t => {
  const secret = randomBytes(24).toString("hex")
  const { request, api, secrets } = await start(t, { SSO_APP_CLIENTS: JSON.stringify([
    { client_id: "bots", app: "bots", redirect_uris: [callback("bots")], client_secret: secret }]) })
  const { clients } = await api("admin/sso/clients")
  assert.deepEqual(clients.filter(client => !client.builtin).map(client => client.client_id).sort(), ["admin", "bots", "command_center", "pulse", "vibe"])
  assert.ok(!JSON.stringify(clients).includes("secret_hash"))
  await api("admin/sso/clients/bots", undefined, "DELETE", 409)
  const kept = await api("admin/sso/clients", { client_id: "vibe", name: "Vibe" })
  assert.ok(!("client_secret" in kept) && kept.redirect_uris.length === 1)
  const rotated = await api("admin/sso/clients", { client_id: "vibe", rotate_secret: true })
  assert.ok(rotated.client_secret && rotated.client_secret !== secrets.vibe)
  for (const redirect_uris of [["https://*.test/"], ["http://vibe.test/"], ["https://a@vibe.test/"], ["javascript:alert(1)"]])
    await api("admin/sso/clients", { client_id: "bad", app: "vibe", redirect_uris }, "POST", 400)
  await api("admin/sso/clients/vibe", undefined, "DELETE")
  await request("/introspect", { form: { client_id: "vibe", client_secret: rotated.client_secret, token: "x" }, status: 401 })
})

test("The Blasto desktop and mobile apps are built-in public clients", async t => {
  const { request, api, authorize, login, owner } = await start(t), cookie = await login(owner)
  const { clients } = await api("admin/sso/clients")
  assert.deepEqual(Object.fromEntries(clients.filter(client => client.builtin).map(client => [client.client_id, client])),
    Object.fromEntries(Object.entries(native).map(([client_id, [app, name, redirect_uris]]) => [client_id, { client_id, app, name,
      redirect_uris, post_logout_redirect_uris: client_id.endsWith("-mobile") ? redirect_uris : [], backchannel_logout_uri: null,
      public: true, has_secret: false, configured: false, builtin: true }])))
  for (const [client_id, [app, , uris]] of Object.entries(native)) {
    for (const redirect_uri of uris.flatMap(uri => uri === loopback ? ["1024", "65535"].map(port => uri.replace("*", port)) : uri)) {
      const verifier = randomBytes(32).toString("base64url")
      const { location } = await authorize(app, { cookie, verifier, extra: { client_id, redirect_uri } })
      assert.equal(location.split("?")[0], redirect_uri)
      const { body } = await request("/token", { form: { grant_type: "authorization_code", client_id, redirect_uri,
        code_verifier: verifier, code: new URL(location).searchParams.get("code") } })
      if (client_id !== "node-desktop") assert.equal(decode(body.access_token.split(".")[1]).app, app)
      const plain = await authorize(app, { cookie, extra: { client_id, redirect_uri, code_challenge_method: "plain" } })
      assert.equal(errorOf(plain.location), "invalid_request")
    }
    await authorize(app, { cookie, extra: { client_id, redirect_uri: "https://evil.test/auth/callback" }, status: 400 })
    const refused = await request("/token", { form: { grant_type: "password", client_id, ...owner }, status: 400 })
    assert.equal(refused.body.error, "unauthorized_client")
    await api("admin/sso/clients/" + client_id, undefined, "DELETE", 409)
  }
})

test("Blasto Node exchanges its code for a Core session of its own", async t => {
  const { request, authorize, login, owner } = await start(t), browser = await login(owner)
  const verifier = randomBytes(32).toString("base64url"), redirect_uri = "blasto-node://auth/callback"
  const { location } = await authorize("vibe", { cookie: browser, verifier, extra: { client_id: "node-desktop", redirect_uri } })
  const form = { grant_type: "authorization_code", client_id: "node-desktop", redirect_uri, code_verifier: verifier,
    code: new URL(location).searchParams.get("code") }
  const { body, cookie } = await request("/token", { form })
  assert.deepEqual([Object.keys(body).sort(), body.token_type], [["expires_in", "token_type"], "session"])
  assert.notEqual(cookie.split(".")[0], browser.split(".")[0])
  const { body: me } = await request("/api/auth/me", { headers: { Cookie: cookie } })
  assert.deepEqual([me.authenticated, me.login], [true, owner.username])
  await request("/token", { form, status: 400 }) // single use
})

test("Blasto Node gets a second factor session of its own", async t => {
  const { request, api, authorize, login, owner } = await start(t), browser = await login(owner)
  const asSam = cookie => ({ headers: { Cookie: cookie } })
  const { body: setup } = await request("/api/users/owner/mfa/challenge",
    { data: { purpose: "enroll", type: "totp" }, ...asSam(browser) })
  const enrolled = await request("/api/users/owner/mfa",
    { data: { challenge_id: setup.challenge_id, code: totp(setup.secret) }, ...asSam(browser) })
  const proof = "blasto_core_mfa=" + enrolled.body.mfa_token
  await api("mfa/policy", { mode: "required" }, "PUT")
  const verifier = randomBytes(32).toString("base64url"), redirect_uri = "blasto-node://auth/callback"
  const extra = { client_id: "node-desktop", redirect_uri }
  const { location } = await authorize("vibe", { cookie: browser + "; " + proof, verifier, extra })
  const { response } = await request("/token", { form: { grant_type: "authorization_code", client_id: "node-desktop",
    redirect_uri, code_verifier: verifier, code: new URL(location).searchParams.get("code") } })
  const [session, second] = response.headers.getSetCookie()
  const app = session.split(";")[0], copy = second.split(";")[0]
  assert.match(copy, /^blasto_core_mfa=/)
  assert.notEqual(copy, proof)
  assert.ok(Number(second.split("Max-Age=")[1]) <= 43200)
  await request("/api/nodes/tokens", { data: { role: "worker" }, ...asSam(app + "; " + copy) })
  await request("/api/nodes/tokens", { data: { role: "worker" }, ...asSam(app), status: 403 })
  // The browser session passed a factor, but without a live proof Blasto Node asks again.
  await authorize("vibe", { cookie: browser, extra, status: 403 })
})

test("Configured and saved clients replace a built-in one with the same ID", async t => {
  const configured = "https://configured.test/callback", saved = "https://saved.test/callback"
  const client = { client_id: "vibe-desktop", app: "vibe", public: true, redirect_uris: [configured] }
  const { api, authorize, login, owner } = await start(t, { SSO_APP_CLIENTS: JSON.stringify([client]) })
  const cookie = await login(owner)
  const open = (client_id, redirect_uri, status) => authorize("vibe", { cookie, extra: { client_id, redirect_uri }, status })
  const found = async id => {
    const { clients } = await api("admin/sso/clients")
    const { redirect_uris, public: open, configured, builtin } = clients.find(item => item.client_id === id)
    return [redirect_uris, open, configured, builtin]
  }
  assert.deepEqual(await found("vibe-desktop"), [[configured], true, true, false])
  await open("vibe-desktop", configured)
  await open("vibe-desktop", "blasto-vibe://auth/callback", 400)
  await api("admin/sso/clients", { ...client, redirect_uris: [saved] })
  assert.deepEqual(await found("vibe-desktop"), [[saved], true, true, false])
  await open("vibe-desktop", saved)
  await open("vibe-desktop", configured, 400)

  // Nothing is copied from the built-in client, so a request without public still makes a confidential one.
  assert.ok((await api("admin/sso/clients", { client_id: "vibe-mobile", app: "vibe", redirect_uris: [saved] })).client_secret)
  assert.deepEqual(await found("vibe-mobile"), [[saved], false, false, false])
  await api("admin/sso/clients/vibe-mobile", undefined, "DELETE")
  assert.deepEqual(await found("vibe-mobile"), [native["vibe-mobile"][2], true, false, true])
})
