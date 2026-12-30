import assert from "node:assert/strict"
import { generateKeyPairSync, pbkdf2Sync, randomUUID, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./harness.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
  format: "esm", write: false }).outputFiles[0].text
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]
const bearer = token => ({ Authorization: "Bearer " + token })

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings: { BLASTO_SETUP_CODE: "TEST", ...bindings }, outboundService,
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
    null, "/auth/setup", "POST", { ...credentials, setup_code: "TEST" }, false, { env: { BLASTO_SETUP_CODE: "TEST" } })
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

test("two people cannot both claim an instance", async t => {
  const request = server(t)
  assert.match(await (await request("/")).text(), /data-mode="protected"/)
  const results = await Promise.all(["first", "second"].map(username =>
    request("/auth/setup", { setup_code: "TEST", ...credentials, username }, {}, null)))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
})

test("upgrade, owner session, origin checks, worker and programmatic tokens", async t => {
  const setup_token = randomUUID()
  const request = server(t, { CORE_API_TOKEN: setup_token })
  for (const path of ["state", "events", "auth/me", "github/status", "openrouter/oauth/callback"])
    await request("/api/" + path, undefined, { "X-Blasto-Session": "1" }, 401)
  await request("/auth/setup", credentials, {}, 403)
  await request("/auth/setup", { ...credentials, setup_token })
  await request("/auth/setup", { ...credentials, setup_token }, {}, 409)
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
  const session = { Cookie: cookie(await request("/auth/setup", { setup_code: "TEST", ...credentials, github })) }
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
  const session = { Cookie: cookie(await request("/auth/setup", { ...credentials, setup_code: "TEST" })) }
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

test("license routes answer free without reading a key or contacting anyone", async t => {
  const free = { ok: true, api_version: "1", mode: "free", valid: true, status: "active", plan: "community", is_comped: false,
    is_trial: false, trial_days_remaining: null, expires_at: null, entitlements: { products: ["*"] }, grace_until: null }
  const calls = [], secret = randomUUID()
  // Settings from before Blasto was free. A deployment that still has them keeps working.
  const request = server(t, { CORE_API_TOKEN: "admin", BLASTO_LICENSE_KEY: "old", LICENSE_ED25519_PUBLIC_KEY: "broken",
    LICENSE_TENANT_ID: "t1", LICENSE_OFFLINE_GRACE_HOURS: "x", BLASTO_ADMIN_URL: "https://admin.test",
    ADMIN_PUBLIC_URL: "https://admin.test", BLASTO_INVITE_SERVICE_SECRET: "old", BLASTO_INVITE_CODES: "OLD" },
    req => { calls.push(req.url) })
  const headers = bearer("admin")
  await request("/api/license/status", undefined, bearer("worker"), 401)
  for (const [path, body] of [["status"], ["activate", { license_key: secret }], ["redeem", { code: secret }]]) {
    const response = await request("/api/license/" + path, body, headers)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.deepEqual(await response.json(), free)
  }
  await request("/api/license/other", undefined, headers, 404)
  await request("/api/license/status", {}, headers, 404)
  const node = bearer((await (await request("/api/nodes/tokens", {}, headers)).json()).token)
  await request("/api/nodes/register", { node_id: "node", providers: ["codex"], machine_hash: "a".repeat(64) }, node)
  await request("/api/nodes/node/heartbeat", {}, node)
  for (let i = 0; i < 30; i++) // more than the old free plan allowed at once
    await request("/api/tasks/submit", { id: "job-" + i, prompt: "work" }, headers)
  const state = await (await request("/api/state", undefined, headers)).text()
  assert.ok(!state.includes(secret) && !state.includes("a".repeat(64)))
  assert.deepEqual(calls, [])
})

test("setup needs the operator's code unless Core runs in local mode on this computer", async t => {
  const send = async (request, data, status, error) => {
    const body = await (await request("/auth/setup", { ...credentials, ...data }, {}, status)).json()
    assert.equal(body.error, error)
    if (error) assert.deepEqual([body.ok, body.api_version, body.locale, body.message.length > 20], [false, "1", "en", true])
  }
  const required = async request => (await (await request("/api/capabilities")).json()).capabilities.setup_code_required
  // Nobody set a code, so nobody can claim this address. Local mode does not open it to other hosts either.
  for (const bindings of [{}, { BLASTO_LOCAL_MODE: "true" }, { BLASTO_INVITE_CODES: "OLD", BLASTO_SETUP_CODE: "  " }]) {
    const request = server(t, { BLASTO_SETUP_CODE: "", ...bindings })
    assert.match(await (await request("/")).text(), /data-mode="unconfigured"/)
    assert.equal(await required(request), true)
    await send(request, { setup_code: "", invite_code: "OLD" }, 503, "SETUP_CODE_NOT_CONFIGURED")
  }
  const request = server(t, { BLASTO_SETUP_CODE: " long-code ", CORE_API_TOKEN: "api-token" })
  assert.match(await (await request("/")).text(), /data-mode="protected"/)
  for (const data of [{}, { setup_code: "" }, { setup_code: "wrong" }, { setup_code: ["long-code"] }, { setup_code: "LONG-CODE" }])
    await send(request, data, 403, "SETUP_CODE_INVALID")
  await send(request, { setup_code: "long-code" }, 200)
  for (const name of ["setup_token", "invite_code", "inviteCode"]) // apps from before setup codes
    await send(server(t, { BLASTO_SETUP_CODE: "long-code", CORE_API_TOKEN: "api-token" }), { [name]: " api-token " }, 200)
  // An older deployment behind GitHub sign-in is never open.
  const legacy = { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret", ALLOWED_GITHUB_USERS: "sam", BLASTO_SETUP_CODE: "" }
  await send(server(t, legacy), {}, 503, "SETUP_CODE_NOT_CONFIGURED")
})

test("local mode on this computer needs no code, and a set code still counts", async t => {
  for (const [bindings, required, status] of [[{}, false, 200], [{ BLASTO_SETUP_CODE: "long-code" }, true, 403]]) {
    const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings: { BLASTO_LOCAL_MODE: "true", ...bindings },
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
    t.after(() => mf.dispose())
    const local = "http://localhost:8787"
    const { capabilities } = await (await mf.dispatchFetch(local + "/api/capabilities")).json()
    assert.equal(capabilities.setup_code_required, required)
    const response = await mf.dispatchFetch(local + "/auth/setup", { method: "POST",
      headers: { Origin: local, "Content-Type": "application/json" }, body: JSON.stringify(credentials) })
    assert.equal(response.status, status)
  }
})

test("guessing the setup code is limited", async t => {
  const request = server(t)
  for (let i = 0; i < 10; i++) await request("/auth/setup", { ...credentials, setup_code: "guess-" + i }, {}, 403)
  await request("/auth/setup", { ...credentials, setup_code: "TEST" }, {}, 429)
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
  for (const name of ["invite_only_signup", "invite_codes", "waitlist", "waitlist_enabled"]) assert.equal(capabilities[name], false)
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
    bindings: { BLASTO_SETUP_CODE: "test" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const response = await mf.dispatchFetch(origin + "/auth/setup", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...credentials, inviteCode: "test" }).toString(),
  })
  assert.equal(response.status, 200)
})

test("switcher requires sign-in and lists the apps that have an address", async t => {
  const request = server(t, { CORE_API_TOKEN: "fixture", CORE_PUBLIC_URL: origin, VIBE_URL: "https://vibe.test",
    ADMIN_PUBLIC_URL: "https://admin.test" })
  await request("/api/app-switcher", undefined, {}, 401)
  const response = await request("/api/app-switcher", undefined, bearer("fixture"))
  assert.equal(response.headers.get("cache-control"), "no-store")
  const body = await response.json()
  assert.equal(body.api_version, "1")
  assert.deepEqual(body.switcher.entitled_apps.map(app => app.id), ["core", "vibe"])
})

test("a browser-session owner sees every app", async t => {
  const ids = ["command-center", "core", "vibe", "pulse", "bots"]
  const urls = Object.fromEntries(ids.map(id => [id.toUpperCase().replace("-", "_") + "_PUBLIC_URL", "https://" + id + ".test"]))
  const request = server(t, { CORE_API_TOKEN: "fixture", ...urls, CORE_PUBLIC_URL: origin })
  await request("/auth/setup", { ...credentials, setup_code: "fixture" })
  const session = { Cookie: cookie(await request("/auth/login", credentials)) }
  const body = await (await request("/api/app-switcher", undefined, session)).json()
  assert.deepEqual(body.switcher.entitled_apps.map(app => app.id), ids)
  const bearerBody = await (await request("/api/app-switcher", undefined, bearer("fixture"))).json()
  assert.deepEqual(bearerBody.switcher.entitled_apps.map(app => app.id), ids)
})
