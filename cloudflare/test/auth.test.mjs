import assert from "node:assert/strict"
import { generateKeyPairSync, pbkdf2Sync, randomUUID, sign } from "node:crypto"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, external: ["cloudflare:workers"],
  format: "esm", write: false }).outputFiles[0].text
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]
const bearer = token => ({ Authorization: "Bearer " + token })

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings, outboundService,
    durableObjects: { FOREMAN_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  return async (path, data, headers = {}, status = 200) => {
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual", method: data ? "POST" : "GET",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) })
    if (status) assert.equal(response.status, status, path + " returned " + response.status)
    return response
  }
}

test("setup chains six Worker-compatible PBKDF2 rounds", async () => {
  const source = buildSync({ entryPoints: [import.meta.dirname + "/../src/auth.ts"], bundle: true, format: "esm", write: false }).outputFiles[0].text
  const { account } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
  const store = new Map([["owner", null]])
  await account({ get: key => store.get(key), put: (key, value) => store.set(key, value) },
    null, "/auth/setup", "POST", credentials, false, false)
  const { salt, password } = store.get("owner")
  let input = Buffer.from(credentials.password)
  for (let i = 0; i < 6; i++) input = pbkdf2Sync(input, Buffer.from(salt, "base64"), 100000, 32, "sha256")
  assert.equal(password, "pbkdf2-sha256$6x100000$" + input.toString("base64"))
})

test("setup is atomic without an environment secret", async t => {
  const request = server(t)
  assert.match(await (await request("/")).text(), /data-mode="setup"/)
  const results = await Promise.all(["first", "second"].map(username =>
    request("/auth/setup", { ...credentials, username }, {}, null)))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
})

test("upgrade, owner session, origin checks, worker and programmatic tokens", async t => {
  const setup_token = randomUUID()
  const request = server(t, { FOREMAN_API_TOKEN: setup_token })
  for (const path of ["state", "events", "auth/me", "github/status", "openrouter/oauth/callback"])
    await request("/api/" + path, undefined, { "X-Foreman-Session": "1" }, 401)
  await request("/auth/setup", credentials, {}, 401)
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
  const session = { Cookie: cookie(await request("/auth/setup", { ...credentials, github })) }
  assert.ok(!(await (await request("/api/auth/settings", undefined, session)).text()).includes(github.secret))
  for (login of ["Jo", "sam"]) {
    const start = await request("/auth/github/login", undefined, {}, 302)
    const state = new URL(start.headers.get("Location")).searchParams.get("state")
    const path = "/auth/github/callback?code=test&state=" + state
    await request(path, undefined, {}, 403)
    assert.match(await (await request(path, undefined, { Cookie: cookie(start) })).text(), /method="post"/)
    const result = await request(path, {}, { Cookie: cookie(start) }, login === "Jo" ? 403 : 302)
    if (result.status === 302) await request("/api/state", undefined, { Cookie: cookie(result) })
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
  const session = { Cookie: cookie(await request("/auth/setup", credentials)) }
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
  const request = server(t, { LICENSE_TENANT_ID: "t1", FOREMAN_API_TOKEN: "admin", BLASTO_LICENSE_KEY: "", BLASTO_LOCAL_MODE: "true",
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
