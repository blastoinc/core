import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const build = (entry, options = {}) =>
  buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs", "cloudflare:sockets": "./test/fixtures/sockets.mjs" }, ...options }).outputFiles[0].text
const load = entry => import("data:text/javascript;base64," + Buffer.from(build(entry)).toString("base64"))
const script = build("src/index.ts", { alias, external: ["cloudflare:workers"] })
const mfa = await load("src/mfa.ts")
const rbac = await load("src/rbac.ts")

const origin = "https://core.test"
const step = () => Math.floor(Date.now() / 30000)
const person = (id, core_role = "member", fields = {}) =>
  ({ id, email: null, username: id, display_name: null, core_role, vibe_role: "none", projects: {}, active: true, mfa: [], ...fields })

// A software security key that signs with a real ES256 key.
const UP = 1, UV = 4, BE = 8, AT = 64
const sha256 = data => createHash("sha256").update(data).digest()
function cbor(value) {
  const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : Buffer.from([major << 5 | 24, n])
  if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value)
  if (typeof value === "string") return Buffer.concat([head(3, value.length), Buffer.from(value)])
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
  return Buffer.concat([head(5, value.size), ...[...value].flat().map(cbor)])
}
function authenticator(flags = UP | UV, site = origin) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), id = randomBytes(20)
  const key = {
    count: 0,
    data(extra = Buffer.alloc(0), more = 0) {
      const count = Buffer.alloc(4)
      count.writeUInt32BE(key.count)
      return Buffer.concat([sha256(new URL(site).hostname), Buffer.from([flags | more]), count, extra])
    },
    result: (type, challenge, response) => {
      const client = Buffer.from(JSON.stringify({ type, challenge, origin: site }))
      return { id: id.toString("base64url"), response: Object.fromEntries(Object.entries(
        { clientDataJSON: client, ...response(client) }).map(([k, v]) => [k, v.toString("base64url")])) }
    },
    create(challenge) {
      const { x, y } = publicKey.export({ format: "jwk" })
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]))
      const authData = key.data(Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]), AT)
      return key.result("webauthn.create", challenge, () => ({ attestationObject:
        cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]])) }))
    },
    get(challenge) {
      key.count++
      const data = key.data()
      return key.result("webauthn.get", challenge, client => ({ authenticatorData: data,
        signature: sign("SHA256", Buffer.concat([data, sha256(client)]), privateKey) }))
    },
  }
  return key
}

function server(t) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const request = async (path, data, { status = 200, method = data ? "POST" : "GET", headers = { Authorization: "Bearer admin" } } = {}) => {
    const response = await mf.dispatchFetch(origin + path, { method, redirect: "manual",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: data && JSON.stringify(data) })
    const text = await response.text()
    assert.equal(response.status, status, path + " " + text)
    return { body: text ? JSON.parse(text) : null, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" }
  }
  return { request, api: async (...args) => (await request(...args)).body }
}
const bearer = token => ({ headers: { Authorization: "Bearer " + token } })

test("TOTP matches the RFC 6238 vectors, tolerates drift and refuses replays", async () => {
  const sha1 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" // 12345678901234567890
  assert.equal(await mfa.totpCode(sha1, 1), "287082")
  assert.equal(await mfa.totpCode(sha1, Math.floor(1111111109 / 30)), "081804")
  assert.equal(await mfa.totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA", 1, "SHA256"), "119246")
  const secret = mfa.totpSecret(), code = await mfa.totpCode(secret, 100)
  const at = (n, last) => mfa.verifyTotp(secret, code, { now: n * 30, last })
  assert.deepEqual([await at(98), await at(99), await at(101), await at(102)], [null, 100, 100, null])
  assert.equal(await at(100, 100), null)
})

test("WebAuthn accepts real ES256 credentials and nothing altered", async () => {
  for (const [kind, flags] of [["security_key", UP], ["passkey", UP | UV | BE]]) {
    const key = authenticator(flags)
    const method = { type: kind, ...await mfa.verifyRegistration(key.create("abc"), "abc", origin, kind) }
    assert.equal(await mfa.verifyAssertion(key.get("xyz"), "xyz", origin, method), 1)
    const forged = key.get("xyz")
    forged.response.signature = authenticator().get("xyz").response.signature
    await assert.rejects(mfa.verifyAssertion(forged, "xyz", origin, method))
    await assert.rejects(mfa.verifyAssertion(key.get("xyz"), "other", origin, method))
    await assert.rejects(mfa.verifyAssertion(key.get("xyz"), "xyz", "https://other.test", method))
    await assert.rejects(mfa.verifyAssertion(key.get("xyz"), "xyz", origin, { ...method, sign_count: key.count }))
  }
  const register = (key, kind = "security_key") => mfa.verifyRegistration(key.create("abc"), "abc", origin, kind)
  await assert.rejects(register(authenticator(UP, "https://evil.test")))
  await assert.rejects(register(authenticator(0)))
  await assert.rejects(register(authenticator(UP), "passkey"))
  await assert.rejects(register(authenticator(UP | UV | BE)))
})

test("Policies apply to everyone, some roles or nobody", () => {
  const reason = (policy, user) => mfa.enforceMfaPolicy(user, mfa.resolvePolicy(policy)).reason
  const totp = person("a", "admin", { mfa: [{ id: "1", type: "totp" }] })
  assert.equal(reason(null, person("a")), "permitted")
  assert.equal(reason({ mode: "required" }, person("a")), "enrollment_required")
  assert.equal(reason({ mode: "required" }, totp), "verification_required")
  assert.equal(reason({ mode: "required", required_methods: ["passkey"] }, totp), "enrollment_required")
  const roles = { mode: "required_for_roles", required_roles: ["admin"] }
  assert.equal(reason(roles, totp), "verification_required")
  assert.equal(reason(roles, person("m")), "permitted")
  assert.ok(mfa.enforceMfaPolicy(totp, mfa.resolvePolicy(roles), "totp").permitted)
  for (const bad of [{ mode: "sometimes" }, { mode: "required_for_roles" }, { allowed_methods: [] }, { allowed_methods: ["sms"] },
    { allowed_methods: ["totp"], required_methods: ["passkey"] }, { other: 1 }])
    assert.throws(() => mfa.resolvePolicy(bad), undefined, JSON.stringify(bad))
})

test("Roles, project roles and the last owner", () => {
  const member = person("m", "member", { projects: { web: "contributor" } })
  assert.ok(rbac.hasPermission(member, "project:write", "web"))
  assert.ok(!rbac.hasPermission(member, "project:approve", "web") && !rbac.hasPermission(member, "project:read", "other"))
  assert.ok(rbac.hasPermission(person("a", "admin"), "project:manage", "any"))
  assert.ok(!rbac.hasPermission(person("a", "admin"), "mfa:policy"))
  for (const [role, allowed] of [["owner", true], ["admin", true], ["member", true], ["viewer", false], ["none", false]])
    assert.equal(rbac.hasPermission(person("r", role), "connections:manage"), allowed, role)
  assert.ok(!rbac.hasPermission(member, "settings:write"))
  assert.ok(!rbac.hasPermission(person("o", "owner", { active: false }), "tasks:read"))
  const users = { a: person("a", "owner"), b: person("b", "owner", { active: false }) }
  assert.throws(() => rbac.saveUser(users, "a", { core_role: "admin" }, {}, "now"), { status: 409 })
  assert.throws(() => rbac.deleteUser(users, "a"), { status: 409 })
  rbac.saveUser(users, "b", { active: true }, {}, "now")
  rbac.deleteUser(users, "a")
  assert.deepEqual(Object.keys(users), ["b"])
})

test("Demoting a secondary owner withdraws derived app grants", () => {
  const users = { owner: person("owner", "owner"), pat: person("pat", "member") }
  rbac.saveUser(users, "pat", { core_role: "owner" }, {}, "now")
  assert.equal(users.pat.apps.admin.role, "admin")
  assert.equal(users.pat.apps.admin.derived, true)
  rbac.saveUser(users, "pat", { core_role: "viewer" }, {}, "now")
  for (const app of ["admin", "command_center", "bots"]) {
    assert.equal(users.pat.apps[app], undefined)
    assert.equal(rbac.appAccess(users.pat, app).allowed, false)
  }
  rbac.saveUser(users, "kim", { username: "kim", core_role: "owner" }, {}, "now")
  rbac.saveUser(users, "kim", { apps: { admin: { role: "admin" } } }, {}, "now")
  rbac.saveUser(users, "kim", { core_role: "viewer" }, {}, "now")
  assert.equal(users.kim.apps.admin.role, "admin")
  assert.equal(rbac.appAccess(users.kim, "admin").allowed, true)
  assert.equal(rbac.appAccess(users.kim, "bots").allowed, false)
})

test("Users, tokens and permissions over the API", async t => {
  const { api } = server(t)
  await api("/api/projects", { id: "demo", name: "Demo", repos: ["org/api"] })
  assert.deepEqual((await api("/api/users")).users.map(u => u.id), ["owner"])
  await api("/api/users/owner", undefined, { method: "DELETE", status: 409 })
  await api("/api/users/owner", { core_role: "member" }, { method: "PATCH", status: 409 })
  await api("/api/users", { id: "sam", username: "sam", projects: { demo: "contributor" } })
  await api("/api/users", { username: "SAM" }, { status: 409 })
  await api("/api/users", { username: "x", core_role: "king" }, { status: 400 })
  const { token } = await api("/api/users/sam/token", {}), sam = bearer(token), denied = { ...sam, status: 403 }
  assert.ok(!JSON.stringify(await api("/api/users")).includes(createHash("sha256").update(token).digest("hex")))
  await api("/api/state?project=demo", undefined, sam)
  await api("/api/tasks/submit?project=demo", { id: "T", spec: "x" }, sam)
  assert.deepEqual((await api("/api/projects?project=demo", undefined, sam)).projects.map(p => p.id), ["demo"])
  assert.equal((await api("/api/rbac/check", { permission: "project:write", project: "demo" }, sam)).allowed, true)
  for (const [path, data, method] of [["state"], ["tasks/submit", { spec: "x" }], ["users"], ["connectors/shares"],
    ["connectors/1password/status"], ["secrets/match?domain=example.org"],
    ["nodes/tokens", {}], ["voice-models", {}, "PUT"], ["users/sam", { core_role: "owner" }, "PATCH"],
    ["review?project=demo", { action: "approve", items: [] }], ["auth/token", {}]])
    await api("/api/" + path, data, { ...denied, ...(method ? { method } : {}) })
  await api("/api/users/sam", { active: false }, { method: "PATCH" })
  await api("/api/users/sam", undefined, { ...sam, status: 401 })
  await api("/api/users/sam", undefined, { method: "DELETE" })
  await api("/api/users/sam", undefined, { status: 404 })
})

test("New members and admins can use Vibe unless the request says otherwise", async t => {
  const { api } = server(t)
  const role = async (id, fields = {}, options = {}) => {
    const user = await api("/api/users", { id, username: id, ...fields }, options)
    assert.equal(user.apps.vibe.role, user.vibe_role)
    return user.vibe_role
  }
  assert.equal(await role("sam"), "developer")
  for (const [permission, allowed] of [["vibe:code", true], ["vibe:admin", false]])
    assert.equal((await api("/api/rbac/check", { user_id: "sam", app: "vibe", permission })).allowed, allowed)
  assert.equal(await role("ada", { core_role: "admin" }), "developer")
  assert.equal(await role("vic", { core_role: "viewer" }), "none")
  assert.equal(await role("val", { apps: { core: { role: "viewer" } } }), "none")
  assert.equal(await role("nia", { core_role: "none" }), "none")
  // The request's own choice wins, and a later change does not bring the default back.
  assert.equal(await role("kim", { vibe_role: "none" }), "none")
  assert.equal(await role("pat", { apps: { vibe: { role: "viewer" } } }), "viewer")
  assert.equal((await api("/api/users/kim", { display_name: "Kim" }, { method: "PATCH" })).vibe_role, "none")
  assert.equal(await role("one", {}, bearer((await api("/api/users/ada/token", {})).token)), "developer")
})

test("New users start with the owner's default projects unless the request names projects", async t => {
  const { api } = server(t), path = "/api/rbac/defaults", put = { method: "PUT" }
  assert.deepEqual(await api(path), { projects: {}, sso_role: "viewer" })
  await api("/api/projects", { id: "site", name: "Site", repos: ["org/site"] })
  const projects = { default: "contributor", site: "viewer" }
  assert.deepEqual(await api(path, { projects }, put), { projects, sso_role: "viewer" })
  assert.deepEqual(await api(path, { sso_role: "member" }, put), { projects, sso_role: "member" })
  for (const bad of [{ sso_role: "admin" }, { sso_role: "owner" }, { projects: { missing: "viewer" } }, { projects: { site: "king" } },
    { projects: [] }, { core_role: "member" }])
    await api(path, bad, { ...put, status: 400 })
  const start = async (id, fields = {}) => (await api("/api/users", { id, username: id, ...fields })).projects
  assert.deepEqual(await start("sam"), projects)
  assert.deepEqual(await start("vic", { core_role: "viewer" }), projects)
  // The request's own choice wins, and someone without a role in Core gets no project.
  assert.deepEqual(await start("kim", { projects: {} }), {})
  assert.deepEqual(await start("nia", { core_role: "none" }), {})
  assert.deepEqual((await api("/api/users/kim", { display_name: "Kim" }, { method: "PATCH" })).projects, {})
  // A long list keeps every project that still exists.
  const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ["p" + i, "viewer"])), { p7, ...rest } = many
  assert.deepEqual(rbac.newUserDefaults({ projects: many, sso_role: "member" }, rest), { projects: rest, sso_role: "member" })
  // Whoever manages users sees the defaults. Only an owner changes them.
  await start("ada", { core_role: "admin" })
  const [ada, sam] = [await api("/api/users/ada/token", {}), await api("/api/users/sam/token", {})].map(({ token }) => bearer(token))
  assert.equal((await api(path, undefined, ada)).sso_role, "member")
  await api(path, { sso_role: "viewer" }, { ...ada, ...put, status: 403 })
  await api(path, undefined, { ...sam, status: 403 })
})

test("Members manage only their own connections", async t => {
  const { api } = server(t)
  const user = async (id, core_role) => {
    await api("/api/users", { id, username: id, core_role })
    return bearer((await api("/api/users/" + id + "/token", {})).token)
  }
  const sam = await user("sam", "member"), kim = await user("kim", "member"), vic = await user("vic", "viewer")
  const saved = await api("/api/connections", { provider: "github", account_label: "Mine", token: "sam-sample" }, sam)
  const { account } = await api("/api/connectors/accounts", { provider: "gitlab", credentials: { token: "sam-gitlab" } }, sam)
  assert.equal((await api("/api/connections", undefined, sam)).connections.length, 1)
  assert.deepEqual((await api("/api/connectors/accounts", undefined, sam)).accounts.map(a => a.id), [account.id])
  assert.ok((await api("/api/connectors/providers", undefined, sam)).providers.length)
  for (const other of [kim, {}]) { // Another member and the owner.
    assert.deepEqual((await api("/api/connections", undefined, other)).connections, [])
    assert.deepEqual((await api("/api/connectors/accounts", undefined, other)).accounts, [])
    await api("/api/connections/" + saved.id, undefined, { ...other, method: "DELETE", status: 404 })
    await api("/api/connectors/accounts/" + account.id, undefined, { ...other, method: "DELETE", status: 400 })
  }
  for (const path of ["connections", "secrets", "connectors/accounts", "connectors/providers"])
    await api("/api/" + path, undefined, { ...vic, status: 403 })
  await api("/api/connections/" + saved.id, undefined, { ...sam, method: "DELETE" })
  await api("/api/connectors/accounts/" + account.id, undefined, { ...sam, method: "DELETE" })
  assert.deepEqual((await api("/api/connectors/accounts", undefined, sam)).accounts, [])
})

test("MFA stays optional until a policy requires it", async t => {
  const { request, api } = server(t)
  const setup = await request("/auth/setup", { username: "owner", password: randomUUID(), invite_code: "TEST", setup_token: "admin" }, { headers: {} })
  const session = { headers: { Cookie: setup.cookie } }
  assert.equal((await api("/api/mfa/policy", undefined, session)).policy.mode, "optional")
  await api("/api/state", undefined, session)
  await api("/api/users", undefined, session)
  await api("/api/trust/caps", undefined, session)
})

test("A required policy holds until a second factor is verified", async t => {
  const { request, api } = server(t), path = "/api/users/owner/mfa"
  const setup = await request("/auth/setup", { username: "owner", password: randomUUID(), invite_code: "TEST", setup_token: "admin" }, { headers: {} })
  const session = (proof = "", rest = {}) => ({ headers: { Cookie: setup.cookie + "; " + proof }, ...rest })
  await api("/api/mfa/policy", { mode: "required" }, session("", { method: "PUT" }))
  assert.equal((await api("/api/state", undefined, session("", { status: 403 }))).mfa.reason, "enrollment_required")
  await api("/api/state") // the owner's API token is exempt

  const totp = await api(path + "/challenge", { purpose: "enroll", type: "totp" }, session())
  const enroll = code => ({ challenge_id: totp.challenge_id, code })
  await api(path, enroll("wrong"), session("", { status: 403 }))
  const used = step(), first = await request(path, enroll(await mfa.totpCode(totp.secret, used)), session())
  assert.match(first.cookie, /^blasto_core_mfa=/)
  await api("/api/state", undefined, session(first.cookie.replace("blasto_core_mfa=", "foreman_mfa=")))
  for (const header of ["X-Blasto-MFA", "X-Foreman-MFA"])
    await api("/api/state", undefined, { headers: { Cookie: setup.cookie, [header]: first.body.mfa_token } })
  await api("/api/state", undefined, session(first.cookie))
  assert.equal((await api("/api/state", undefined, session("", { status: 403 }))).mfa.reason, "verification_required")
  await api(path + "/verify", { code: await mfa.totpCode(totp.secret, used) }, session("", { status: 403 }))
  await api(path + "/verify", { code: await mfa.totpCode(totp.secret, used + 1) }, session())
  assert.ok(!JSON.stringify(await api("/api/users")).includes(totp.secret))

  // Now only a security key will do. The verified TOTP session may add one.
  await api("/api/mfa/policy", { required_methods: ["security_key"] }, session(first.cookie, { method: "PUT" }))
  await api("/api/state", undefined, session(first.cookie, { status: 403 }))
  await api(path + "/challenge", { purpose: "enroll", type: "security_key" }, session())
  const added = await api(path + "/challenge", { purpose: "enroll", type: "security_key" }, session(first.cookie))
  const key = authenticator(), data = { challenge_id: added.challenge_id, credential: key.create(added.options.challenge) }
  await api(path, data, session("", { status: 403 }))
  const proof = (await request(path, data, session(first.cookie))).cookie
  await api("/api/state", undefined, session(proof))
  await api(path, data, session(proof, { status: 403 })) // the challenge was consumed
  const verify = async status => {
    const { challenge_id, options } = await api(path + "/challenge", { purpose: "verify" }, session())
    return api(path + "/verify", { challenge_id, credential: key.get(options.challenge) }, session("", { status }))
  }
  await verify(200)
  key.count = 0 // a clone starts from an old count
  await verify(403)

  const { methods } = await api(path, undefined, session(proof))
  assert.deepEqual(methods.map(m => m.type), ["totp", "security_key"])
  await api(path + "/" + methods[1].id, { label: "Desk key" }, session(proof, { method: "PATCH" }))
  await api(path + "/" + methods[1].id, undefined, session(proof, { method: "DELETE", status: 409 }))
  await api(path + "/" + methods[1].id, { override: true }, session(proof, { method: "DELETE" }))
  await api("/api/state", undefined, session(proof, { status: 403 }))
})

test("Wrong codes lock verification, even in parallel", async t => {
  const { api } = server(t)
  await api("/api/users", { id: "sam", username: "sam" })
  const sam = bearer((await api("/api/users/sam/token", {})).token), path = "/api/users/sam/mfa"
  const { challenge_id, secret } = await api(path + "/challenge", { purpose: "enroll", type: "totp" }, sam)
  await api(path, { challenge_id, code: await mfa.totpCode(secret, step()) }, sam)
  await Promise.all(Array.from({ length: 5 }, () => api(path + "/verify", { code: "wrong" }, { ...sam, status: 403 })))
  await api(path + "/verify", { code: "wrong" }, { ...sam, status: 429 })
})

test("Submissions and voice settings show the resolved model", async t => {
  const { api } = server(t)
  await api("/api/config", { providers: { claude: {}, codex: {} }, router: { auto_model_selection: true } }, { method: "PUT" })
  const { routes } = await api("/api/tasks/submit", { id: "ui", spec: "Restyle the login button" })
  const route = { provider: "claude", model: "sonnet", family: "Claude", speed: "standard", speed_mode: "standard", work_type: "ui_ux" }
  assert.deepEqual(routes, [{ task_id: "ui", ...route }])
  assert.deepEqual((await api("/api/jobs/ui")).resolved, route)
  assert.deepEqual((await api("/api/state")).jobs[0].resolved, route)
  await api("/api/tasks/submit", { spec: "x", work_type: "other" }, { status: 400 })
  const saved = await api("/api/voice-models", { default_model: "grok-voice" }, { method: "PUT" })
  assert.equal(saved.resolved.provider, "xai")
  assert.deepEqual(await api("/api/voice-models"), saved)
  assert.equal((await api("/api/config")).config.voice_models.default_model, "grok-voice")
  await api("/api/voice-models", { default_model: "nope" }, { method: "PUT", status: 400 })
})

test("policy runtime failures during security key enrollment and verification propagate instead of HTTP 403", async () => {
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const { Access } = await load("src/access.ts")
  const st = { users: { owner: person("owner", "owner") } }
  const fleet = { get: k => st[k], put: (k, v) => { st[k] = v }, projects: () => ({}) }
  const access = new Access(fleet), caller = { user: st.users.owner, kind: "session" }
  const key = authenticator()
  const challenge = async purpose => (await (await access.handle(caller, "POST", "/api/users/owner/mfa/challenge",
    { purpose, type: "security_key" }, origin, "")).json())
  const enroll = async fault => {
    const c = await challenge("enroll")
    const restore = fault ? faultBlastoOps(["mfaFlags"]) : () => {}
    try {
      return await access.handle(caller, "POST", "/api/users/owner/mfa",
        { challenge_id: c.challenge_id, credential: key.create(c.options.challenge) }, origin, "")
    } finally { restore() }
  }
  const verify = async (fault, ops = ["mfaCounter"]) => {
    const c = await challenge("verify")
    const restore = fault ? faultBlastoOps(ops) : () => {}
    try {
      return await access.handle(caller, "POST", "/api/users/owner/mfa/verify",
        { challenge_id: c.challenge_id, credential: key.get(c.options.challenge) }, origin, "")
    } finally { restore() }
  }
  await assert.rejects(() => enroll(true), error => error.name === "BlastoRuntimeError")
  // An invalid credential is still refused with 403.
  const bad = await challenge("enroll")
  assert.equal((await access.handle(caller, "POST", "/api/users/owner/mfa", { challenge_id: bad.challenge_id, credential: {} }, origin, "")).status, 403)
  assert.equal((await enroll(false)).status, 200)
  await assert.rejects(() => verify(true, ["mfaFlags"]), error => error.name === "BlastoRuntimeError")
  await assert.rejects(() => verify(true), error => error.name === "BlastoRuntimeError")
  assert.equal((await verify(false)).status, 200)
})

test("Node visibility and revocable connector actions follow the signed-in user", async t => {
  const { api } = server(t)
  await api("/api/users", { id: "sam", username: "sam", node_access: ["two"] })
  const sam = bearer((await api("/api/users/sam/token", {})).token)
  for (const node_id of ["one", "two"]) {
    const { token } = await api("/api/nodes/tokens", {})
    await api("/api/nodes/register", { node_id, providers: ["codex"], max_concurrency: 1 }, bearer(token))
  }
  assert.deepEqual((await api("/api/nodes", undefined, sam)).nodes.map(n => n.node_id), ["two"])
  await api("/api/users/sam", { node_access: "none" }, { method: "PATCH" })
  assert.deepEqual((await api("/api/nodes", undefined, sam)).nodes, [])
  const { account } = await api("/api/connectors/accounts", { provider: "apple", auth_mode: "device_bridge" })
  await api("/api/connectors/apple/device-bridge", { snapshot: { reminders: [{ title: "Shared" }], contacts: [{ name: "Private" }] } })
  const path = "/api/connectors/shares", shared = "/api/connectors/shared"
  const request = { user_id: "sam", account_id: account.id, action: "tasks" }
  await api(path, request, { ...sam, status: 403 })
  await api(path, { ...request, action: "merge" }, { status: 403 })
  const { grant } = await api(path, request)
  assert.deepEqual((await api(shared, undefined, sam)).grants, [grant])
  const result = await api(shared, { id: grant.id, action: "contacts" }, sam)
  assert.equal(result.items[0].title, "Shared")
  await api(path, { revoke: grant.id })
  await api(shared, { id: grant.id }, { ...sam, status: 403 })
  assert.deepEqual((await api(path)).history.map(e => e.event), ["grant", "request", "completed", "revoke"])
})
