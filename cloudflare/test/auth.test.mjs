import assert from "node:assert/strict"
import { generateKeyPairSync, pbkdf2Sync, randomUUID, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
  format: "esm", write: false }).outputFiles[0].text
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]
const bearer = token => ({ Authorization: "Bearer " + token })

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings: { BLASTO_INVITE_CODES: "TEST", ...bindings }, outboundService,
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  return async (path, data, headers = {}, status = 200) => {
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual", method: data ? "POST" : "GET",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) })
    if (status) assert.equal(response.status, status, path + " returned " + response.status)
    return response
  }
}

test("setup chains six Worker-compatible PBKDF2 rounds", async () => {
  const source = buildSync({ entryPoints: [import.meta.dirname + "/../src/auth.ts"], bundle: true, format: "esm", write: false, alias }).outputFiles[0].text
  const { account } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
  const store = new Map([["owner", null]])
  await account({ get: key => store.get(key), put: (key, value) => store.set(key, value) },
    null, "/auth/setup", "POST", { ...credentials, invite_code: "TEST" }, false, false, undefined, false, undefined, { BLASTO_INVITE_CODES: "TEST" })
  const { salt, password } = store.get("owner")
  let input = Buffer.from(credentials.password)
  for (let i = 0; i < 6; i++) input = pbkdf2Sync(input, Buffer.from(salt, "base64"), 100000, 32, "sha256")
  assert.equal(password, "pbkdf2-sha256$6x100000$" + input.toString("base64"))
})

test("the owner signs in with the username, recovery email or user email", async () => {
  const source = buildSync({ entryPoints: [import.meta.dirname + "/../src/auth.ts"], bundle: true, format: "esm", write: false, alias }).outputFiles[0].text
  const { authenticate, credentials: stored } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
  const owner = "owner-password", sam = "sam-password", off = "off-password"
  const state = {
    owner: { username: "Boss", email: "Recovery@example.org", ...await stored(owner) },
    users: {
      // Listed first and holding the owner's address, so only the tie rule picks the owner.
      sam: { id: "sam", username: "sam", email: "signin@example.org", active: true, ...await stored(sam) },
      off: { id: "off", username: "off", email: "off@example.org", active: false, ...await stored(off) },
      owner: { id: "owner", email: "SignIn@example.org" },
    },
  }
  const fleet = { get: key => structuredClone(state[key]) }
  for (const [login, password, expected] of [
    ["boss", owner, "owner"], ["recovery@example.org", owner, "owner"], [" SIGNIN@example.org ", owner, "owner"],
    ["boss", "wrong"], ["recovery@example.org", "wrong"], ["signin@example.org", "wrong"],
    ["signin@example.org", sam], ["sam", sam, "sam"], ["sam", owner],
    ["off@example.org", off], ["stranger@example.org", owner],
  ]) assert.equal((await authenticate(fleet, login, password))?.id, expected, login + " " + password)
  for (const email of [null, ""]) { // an owner record without an email adds no name
    state.users.owner.email = email
    assert.equal((await authenticate(fleet, "signin@example.org", sam)).id, "sam")
    assert.equal(await authenticate(fleet, "signin@example.org", owner), null)
  }
})

test("setup is atomic without an environment secret", async t => {
  const request = server(t)
  assert.match(await (await request("/")).text(), /data-mode="setup"/)
  const results = await Promise.all(["first", "second"].map(username =>
    request("/auth/setup", { invite_code: "TEST", ...credentials, username }, {}, null)))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
})

test("upgrade, owner session, origin checks, worker and programmatic tokens", async t => {
  const setup_token = randomUUID()
  const request = server(t, { CORE_API_TOKEN: setup_token })
  for (const path of ["state", "events", "auth/me", "github/status", "openrouter/oauth/callback"])
    await request("/api/" + path, undefined, { "X-Blasto-Session": "1" }, 401)
  await request("/auth/setup", credentials, {}, 401)
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token })
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token }, {}, 409)
  await request("/auth/login", { ...credentials, password: "wrong" }, {}, 401)
  const login = await request("/auth/login", credentials)
  assert.match(login.headers.get("Set-Cookie"), /HttpOnly; Secure; SameSite=Lax/)
  const session = { Cookie: cookie(login) }
  await request("/api/state", undefined, session)
  await request("/api/state", undefined, { Cookie: session.Cookie + "x" }, 401)
  await request("/api/state", undefined, {}, 401)
  await request("/api/state", undefined, bearer(setup_token))
  await request("/api/auth/token", {}, bearer(setup_token), 401)
  await request("/api/auth/token", {}, { ...session, Origin: "https://other.test" }, 403)
  const rotate = async () => bearer((await (await request("/api/auth/token", {}, session)).json()).token)
  const first = await rotate()
  await request("/api/state", undefined, first)
  const second = await rotate()
  await request("/api/state", undefined, first, 401)
  const node = bearer((await (await request("/api/nodes/tokens", {}, second)).json()).token)
  await request("/api/auth/token", { revoke: true }, session)
  await request("/api/state", undefined, second, 401)
  await request("/api/nodes/register", { node_id: "node", providers: ["codex"] }, node)
  await request("/api/config", undefined, node)
  await request("/api/state", undefined, node, 401)
  const change = { username: "new", password: randomUUID(), current: credentials.password }
  await request("/api/auth/password", { ...change, current: "wrong" }, session, 403)
  await request("/api/auth/password", change, session)
  await request("/api/state", undefined, session, 401)
  const fresh = cookie(await request("/auth/login", change))
  assert.match((await request("/auth/logout", {}, { Cookie: fresh })).headers.get("Set-Cookie"), /Max-Age=0/)
})

test("GitHub matches only the configured username", async t => {
  let login = "Jo"
  const request = server(t, {}, req => {
    if (req.url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: randomUUID() })
    assert.equal(req.url, "https://api.github.com/user")
    return Response.json({ login })
  })
  const github = { id: "client", secret: randomUUID(), user: "Sam" }
  const session = { Cookie: cookie(await request("/auth/setup", { invite_code: "TEST", ...credentials, github })) }
  assert.ok(!(await (await request("/api/auth/settings", undefined, session)).text()).includes(github.secret))
  for (login of ["Jo", "sam"]) {
    const start = await request("/auth/github/login", undefined, {}, 302)
    const state = new URL(start.headers.get("Location")).searchParams.get("state")
    const path = "/auth/github/callback?code=test&state=" + state
    const missing = await request(path, undefined, {}, 302)
    assert.match(missing.headers.get("Location"), /\/\?oauth=error$/)
    const cancelled = await request("/auth/github/callback?error=access_denied&state=" + state, undefined, { Cookie: cookie(start) }, 302)
    assert.match(cancelled.headers.get("Location"), /\/\?oauth=error$/)
    assert.match(await (await request(path, undefined, { Cookie: cookie(start) })).text(), /method="post"/)
    const result = await request(path, {}, { Cookie: cookie(start) }, 302)
    if (login === "Jo") assert.match(result.headers.get("Location"), /\/\?oauth=error$/)
    else await request("/api/state", undefined, { Cookie: cookie(result) })
  }
  await request("/api/auth/providers", {}, session)
  await request("/auth/github/login", undefined, {}, 403)
})

test("Access verifies signed claims against cached team JWKS", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const access = { domain: "team.cloudflareaccess.com", aud: "app", email: "Sam@example.org" }
  const claims = { iss: "https://" + access.domain, aud: ["app"], email: "sam@example.org", exp: Date.now()/1000+60 }
  let calls = 0
  const request = server(t, {}, req => {
    assert.equal(req.url, claims.iss + "/cdn-cgi/access/certs")
    calls++
    return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key" }] })
  })
  const session = { Cookie: cookie(await request("/auth/setup", { ...credentials, invite_code: "TEST" })) }
  await request("/api/auth/providers", { access: { ...access, domain: "localhost" } }, session, 400)
  await request("/api/auth/providers", { access }, session)
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url")
  for (const change of [{}, { aud: "wrong" }, { email: "jo" }, { iss: "other" }, { exp: 1 }, { nbf: claims.exp }, { bad: true }]) {
    const msg = encode({ kid: "key", alg: "RS256" }) + "." + encode({ ...claims, ...change })
    const signature = sign("RSA-SHA256", Buffer.from(msg), privateKey)
    if (change.bad) signature[0] ^= 1
    await request("/api/state", undefined, { "Cf-Access-Jwt-Assertion": msg + "." + signature.toString("base64url") },
      Object.keys(change).length ? 401 : 200)
  }
  assert.equal(calls, 1)
})

test("old license settings limit nothing and Core contacts no one", async t => {
  const calls = []
  const request = server(t, { CORE_API_TOKEN: "admin", BLASTO_INVITE_CODES: "", BLASTO_LICENSE_KEY: "expired-key",
    LICENSE_ED25519_PUBLIC_KEY: "other", LICENSE_TENANT_ID: "other", ADMIN_PUBLIC_URL: "https://admin.test",
    BLASTO_INVITE_SERVICE_SECRET: "old" }, req => { calls.push(req.url); return Response.error() })
  const admin = bearer("admin")
  const read = async (path, body, headers = admin) => (await request(path, body, headers)).json()
  await request("/api/license/status", undefined, bearer("worker"), 401)
  const status = await read("/api/license/status")
  assert.deepEqual([status.valid, status.status, status.plan, status.entitlements],
    [true, "active", "community", { products: ["*"] }])
  assert.deepEqual(await read("/api/license/activate", { license_key: "issued-key" }), status)
  assert.deepEqual(await read("/api/license/redeem", { code: "invite" }), status)
  await request("/auth/setup", { ...credentials, setup_token: "admin" })
  const joined = (await read("/api/waitlist", { name: "Ana", email: "ana@example.org" }, {})).data.request
  assert.equal(joined.status, "pending")
  assert.deepEqual((await read("/api/waitlist")).requests.map(row => row.id), [joined.id])

  const node = bearer((await read("/api/nodes/tokens", {})).token)
  // Older workers still send a machine hash. Core does not check or keep it.
  await request("/api/nodes/register", { node_id: "n1", providers: ["codex"], machine_hash: "old" }, node)
  assert.equal("machine_hash" in (await read("/api/workers")).workers[0], false)
  // The old free plan stopped at 50 tasks a day.
  await request("/api/tasks/submit", { tasks: Array.from({ length: 60 }, (_, i) => ({ id: "job-" + i, prompt: "work" })) }, admin)
  assert.deepEqual(calls, [])
})

test("a public deployment needs a setup token or an invite code before anyone can claim it", async t => {
  const open = server(t, { BLASTO_INVITE_CODES: "" })
  assert.match(await (await open("/")).text(), /data-invites="false"/)
  const refused = await (await open("/auth/setup", credentials, {}, 403)).json()
  assert.equal(refused.error, "SETUP_TOKEN_REQUIRED")
  assert.match(refused.message, /CORE_API_TOKEN/)

  const coded = server(t, { BLASTO_INVITE_CODES: "First, TEST" })
  assert.match(await (await coded("/")).text(), /data-invites="true"/)
  for (const path of ["/auth/setup", "/api/auth/password"]) {
    assert.equal((await (await coded(path, credentials, {}, 400)).json()).error, "INVITE_REQUIRED")
    assert.equal((await (await coded(path, { ...credentials, invite_code: "OTHER" }, {}, 404)).json()).error, "INVITE_INVALID")
  }
  await coded("/api/auth/password", { ...credentials, inviteCode: " first " })
  await coded("/auth/login", credentials)

  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const local = await mf.dispatchFetch("http://localhost:8787/auth/setup", { method: "POST",
    headers: { Origin: "http://localhost:8787", "Content-Type": "application/json" }, body: JSON.stringify(credentials) })
  assert.equal(local.status, 200)
})

test("public waitlist validates fields and proxies only signup data", async t => {
  const calls = []
  const success = { ok: true, api_version: "1", data: { request: { id: "a", status: "pending" } } }
  const error = { ok: false, api_version: "1", error: "Invalid input", message: "Rejected", locale: "en" }
  const request = server(t, { BLASTO_ADMIN_URL: "https://admin.test" }, async req => {
    calls.push([req.url, await req.json()])
    return calls.length === 1 ? Response.json(success) : Response.json(error, { status: 400 })
  })
  const data = { name: "Ana", email: "ana@example.org", language: "es", source: "core", company: "Example", use_case: "Docs" }
  await request("/api/waitlist", { ...data, name: " " }, {}, 400)
  await request("/api/v1/waitlist", { ...data, email: "bad" }, {}, 400)
  assert.equal(calls.length, 0)
  const result = await request("/api/waitlist", { ...data, password: "omit" }, { Origin: "https://blasto.dev" })
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*")
  assert.deepEqual(await result.json(), success)
  assert.deepEqual(calls, [["https://admin.test/api/v1/waitlist", data]])
  assert.deepEqual(await (await request("/api/v1/waitlist", data, {}, 400)).json(), error)
})

test("public waitlist preflight and URL-encoded setup", async t => {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "FIRST, TEST" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  for (const path of ["/api/waitlist", "/api/v1/waitlist"]) {
    const response = await mf.dispatchFetch(origin + path, { method: "OPTIONS" })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*")
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null)
  }
  const response = await mf.dispatchFetch(origin + "/auth/setup", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...credentials, inviteCode: "test" }).toString(),
  })
  assert.equal(response.status, 200)
})

test("switcher needs a session and lists every app to an owner", async t => {
  const ids = ["command-center", "core", "vibe", "pulse", "bots", "admin"]
  const urls = Object.fromEntries(ids.map(id => [id.toUpperCase().replace("-", "_") + "_PUBLIC_URL", "https://" + id + ".test"]))
  const request = server(t, { CORE_API_TOKEN: "fixture", ...urls, CORE_PUBLIC_URL: origin })
  await request("/api/app-switcher", undefined, {}, 401)
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "fixture" })
  const session = { Cookie: cookie(await request("/auth/login", credentials)) }
  for (const headers of [session, bearer("fixture")]) {
    const response = await request("/api/app-switcher", undefined, headers)
    assert.equal(response.headers.get("cache-control"), "no-store")
    const body = await response.json()
    assert.equal(body.api_version, "1")
    assert.deepEqual(body.switcher.entitled_apps.map(app => app.id), ids)
  }
})
