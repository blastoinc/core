import assert from "node:assert/strict"
import { generateKeyPairSync, pbkdf2Sync, randomUUID, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response, signed } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
  format: "esm", write: false }).outputFiles[0].text
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]
const bearer = token => ({ Authorization: "Bearer " + token })

function server(t, bindings = {}, outboundService, license) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings: { BLASTO_INVITE_CODES: "TEST", ...bindings }, outboundService, license,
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

test("local suspension, owner activation and revoked grace", async t => {
  const { key, signed } = await import("./licensed.mjs")
  let status = 200
  let token = signed()
  const request = server(t, { LICENSE_TENANT_ID: "t1", CORE_API_TOKEN: "admin", BLASTO_LICENSE_KEY: "", BLASTO_LOCAL_MODE: "true",
    ADMIN_PUBLIC_URL: "https://admin.test" }, async req => {
    if (req.url.endsWith("/redeem")) return Response.json({ license_key: key })
    assert.equal(req.url, "https://admin.test/api/v1/licenses/checkin")
    assert.deepEqual(await req.json(), { license_key: key, tenant_id: "t1" })
    return Response.json({ ok: status === 200, signed: status === 403 ? undefined : token }, { status })
  })
  const headers = bearer("admin")
  const api = async (path, body) => (await request("/api/license/" + path, body, headers)).json()
  await request("/api/license/status", undefined, bearer("worker"), 401)
  const blocked = await request("/api/nodes/register", {}, headers, 402)
  assert.equal((await blocked.json()).code, "LICENSE_SUSPENDED")
  const bad = signed().split(".")[0] + "." + signed({ plan: "other" }).split(".")[1]
  for (token of [bad, signed({ expires_at: "2000-01-01T00:00:00Z" }),
    signed({ tenant_id: "other" }), signed({ entitlements: { products: ["bots"] } }), signed({ state: "revoked" })]) {
    assert.equal((await api("activate", { key })).valid, false)
  }
  token = signed()
  assert.equal((await api("redeem", { code: "invite" })).plan, "team")
  status = 503
  assert.equal((await api("status")).mode, "grace")
  status = 402
  token = signed({ access: "suspended_unpaid", state: "suspended_unpaid" })
  assert.equal((await api("status")).renewUrl, "https://admin.test/pay")
  const denied = await request("/api/nodes/register", {}, headers, 402)
  assert.equal((await denied.json()).code, "LICENSE_SUSPENDED")
  status = 503
  assert.equal((await api("status")).valid, false)
  status = 200
  token = signed({ entitlements: { products: ["*"] } })
  assert.equal((await api("status")).valid, true)
  status = 403
  assert.equal((await api("status")).status, "suspended_unpaid")
  status = 503
  assert.equal((await api("status")).valid, false)
})

test("missing service secret blocks setup before contacting Admin", async t => {
  let calls = 0
  const request = server(t, { BLASTO_INVITE_CODES: "" }, async () => {
    calls++
    return new Response(null, { status: 503 })
  })
  const result = await request("/auth/setup", { ...credentials, invite_code: "TEST" }, {}, 503)
  assert.equal((await result.json()).error, "INVITE_SERVICE_UNAVAILABLE")
  assert.equal(calls, 0)
})

test("owner creation requires Admin redemption and login does not", async t => {
  const calls = []
  const request = server(t, { BLASTO_INVITE_CODES: "", BLASTO_INVITE_SERVICE_SECRET: "fixture",
    ADMIN_API_URL: "https://admin.test/" }, async req => {
    assert.equal(req.headers.get("X-Blasto-Service-Secret"), "fixture")
    assert.equal(req.headers.has("Origin"), false)
    assert.equal(req.headers.has("Sec-Fetch-Mode"), false)
    const data = await req.json()
    calls.push([req.url, data])
    if (["401", "503", "429"].includes(data.code)) return new Response(null, { status: Number(data.code) })
    if (data.code === "TEST") return Response.json({ ok: true, api_version: "1", data: { redeemed: true } })
    return Response.json({ ok: false, api_version: "1", error: "INVITE_" + data.code, message: "Rejected", locale: "en" },
      { status: data.code === "INVALID" ? 404 : 410 })
  })
  for (const path of ["/auth/setup", "/api/auth/password"])
    assert.equal((await (await request(path, credentials, {}, 400)).json()).error, "INVITE_REQUIRED")
  assert.equal(calls.length, 0)
  for (const invite_code of ["401", "503", "429"]) {
    const limited = invite_code === "429"
    const result = await request("/auth/setup", { ...credentials, invite_code }, {}, limited ? 429 : 503)
    assert.equal((await result.json()).error, limited ? "RATE_LIMITED" : "INVITE_SERVICE_UNAVAILABLE")
  }
  for (const invite_code of ["INVALID", "REVOKED", "EXPIRED", "EXHAUSTED"]) {
    const result = await request("/auth/setup", { ...credentials, invite_code }, {}, invite_code === "INVALID" ? 404 : 410)
    assert.equal((await result.json()).error, "INVITE_" + invite_code)
  }
  await request("/api/auth/password", { ...credentials, inviteCode: " test " })
  await request("/auth/login", credentials)
  assert.equal(calls.length, 8)
  assert.deepEqual(calls.at(-1), ["https://admin.test/api/v1/invites/redeem",
    { code: "TEST", username: "owner", product: "core", email: "" }])
})

test("Core has no waitlist and leaves an earlier copy alone", async t => {
  const calls = [], saved = [{ id: "a", status: "pending", email: "ana@example.org" }]
  const source = buildSync({ stdin: { resolveDir: import.meta.dirname, contents: `
    import worker, { ForemanState } from "../src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === "/fixture/seed") this.fleet.put("waitlist", await request.json())
        return pathname.startsWith("/fixture/") ? Response.json(this.fleet.get("waitlist")) : super.fetch(request)
      }
    }` }, bundle: true, alias, external: ["cloudflare:workers"], format: "esm", write: false }).outputFiles[0].text
  const mf = new Miniflare({ script: source, modules: true, compatibilityDate: "2026-01-01",
    bindings: { CORE_API_TOKEN: "fixture", BLASTO_ADMIN_URL: "https://admin.test" },
    outboundService: req => { calls.push(req.url); return Response.json({}) },
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } } })
  t.after(() => mf.dispose())
  const send = (path, method = "GET", data, headers) => mf.dispatchFetch(origin + path, { method,
    headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) })
  const { capabilities } = await (await send("/api/capabilities")).json()
  assert.equal(capabilities.invite_codes, true)
  assert.ok(!("waitlist" in capabilities) && !("waitlist_enabled" in capabilities))
  const project = { id: "demo", name: "Demo", repos: ["org/api"] }
  assert.equal((await send("/api/projects", "POST", project, bearer("fixture"))).status, 200)
  assert.deepEqual(await (await send("/fixture/seed", "POST", saved)).json(), saved)
  const join = { name: "Ana", email: "ana@example.org" }
  for (const path of ["/api/waitlist", "/api/v1/waitlist"]) {
    const preflight = await send(path, "OPTIONS")
    assert.equal(preflight.ok, false)
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null)
    assert.equal((await send(path, "POST", join)).status, 401)
    assert.equal((await send(path, "POST", join, bearer("fixture"))).status, 404)
    assert.equal((await send(path, "GET", undefined, bearer("fixture"))).status, 404)
  }
  assert.equal((await send("/api/waitlist/a", "DELETE", undefined, bearer("fixture"))).status, 404)
  assert.equal((await send("/api/waitlist/bulk-approve", "POST", { ids: ["a"] }, bearer("fixture"))).status, 404)
  assert.deepEqual(calls, [])
  assert.deepEqual(await (await send("/fixture/read")).json(), saved)
})

test("URL-encoded setup", async t => {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "FIRST, TEST" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const response = await mf.dispatchFetch(origin + "/auth/setup", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...credentials, inviteCode: "test" }).toString(),
  })
  assert.equal(response.status, 200)
})

test("switcher authenticates before checking the license and serves verified apps only", async t => {
  const request = server(t, { CORE_API_TOKEN: "fixture", CORE_PUBLIC_URL: origin, VIBE_URL: "https://vibe.test" })
  await request("/api/app-switcher", undefined, {}, 401)
  const response = await request("/api/app-switcher", undefined, bearer("fixture"))
  assert.equal(response.headers.get("cache-control"), "no-store")
  const body = await response.json()
  assert.equal(body.api_version, "1")
  assert.deepEqual(body.switcher.entitled_apps.map(app => app.id), ["core", "admin"])
  const suspended = server(t, { CORE_API_TOKEN: "fixture", BLASTO_LICENSE_KEY: "" })
  const blocked = await suspended("/api/app-switcher", undefined, bearer("fixture"), 402)
  assert.equal((await blocked.json()).code, "LICENSE_SUSPENDED")
})

test("a browser-session owner sees every licensed switcher app", async t => {
  const ids = ["command-center", "core", "vibe", "pulse", "bots", "admin"]
  // ADMIN_PUBLIC_URL is the license check-in origin in this harness, so leave it unset.
  const urls = Object.fromEntries(ids.filter(id => id !== "admin")
    .map(id => [id.toUpperCase().replace("-", "_") + "_PUBLIC_URL", "https://" + id + ".test"]))
  const request = server(t, { CORE_API_TOKEN: "fixture", CORE_PUBLIC_URL: origin, ...urls }, undefined,
    { ok: true, signed: signed({ entitlements: { products: ["*"] } }) })
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "fixture" })
  const session = { Cookie: cookie(await request("/auth/login", credentials)) }
  const body = await (await request("/api/app-switcher", undefined, session)).json()
  assert.deepEqual(body.switcher.entitled_apps.map(app => app.id), ids)
  const bearerBody = await (await request("/api/app-switcher", undefined, bearer("fixture"))).json()
  assert.deepEqual(bearerBody.switcher.entitled_apps.map(app => app.id), ids)
})
