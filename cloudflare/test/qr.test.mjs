import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
  format: "esm", write: false }).outputFiles[0].text
const { totpCode } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
  entryPoints: [import.meta.dirname + "/../src/mfa.ts"], bundle: true, alias, external: ["cloudflare:workers"], format: "esm", write: false,
}).outputFiles[0].text).toString("base64"))
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]

function server(t, settings = {}) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "setup-token", ...settings },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  return async (path, data, headers = {}, status = 200, method = data ? "POST" : "GET") => {
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual", method,
      headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: data ? JSON.stringify(data) : undefined })
    if (status) assert.equal(response.status, status, path + " returned " + response.status)
    return response
  }
}

test("login form, association files and QR login", async t => {
  const request = server(t)
  const page = await (await request("/")).text()
  assert.match(page, /<form id="account" method="post" action="\/auth\/login">/)
  assert.match(page, /name="username"/)
  assert.match(page, /autocomplete="username"/)
  assert.match(page, /name="password"/)
  assert.match(page, /autocomplete="current-password"/)
  assert.match(page, /id="submit" type="submit"/)
  assert.match(page, /id="qrSignIn"/)
  const apple = await (await request("/.well-known/apple-app-site-association")).json()
  assert.deepEqual(apple.webcredentials.apps, [
    "4A65AJT797.dev.blasto.botsApp", "4A65AJT797.dev.blasto.vibeApp",
    "4A65AJT797.dev.blasto.pulseMobile", "4A65AJT797.dev.blasto.command.center.mobile",
  ])
  const android = await (await request("/.well-known/assetlinks.json")).json()
  assert.equal(android[0].target.package_name, "dev.blasto.botsApp")

  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "setup-token" })
  const login = await request("/auth/login", credentials)
  const session = { Cookie: cookie(login) }
  const linked = await (await request("/api/auth/qr/create", { mode: "link" }, session)).json()
  assert.match(linked.qrUri, /^blasto:\/\/qr-login\?v=1&/)
  const code = new URL(linked.qrUri.replace("blasto://", "https://")).searchParams.get("code")
  const redeemed = await (await request("/api/auth/qr/redeem", { code })).json()
  assert.equal(redeemed.coreUrl, origin)
  await request("/api/auth/qr/redeem", { code }, {}, 400)
  for (const [clientId, audience] of [["pulse-desktop", "pulse-desktop"], ["quick-desktop", "quick-desktop"], ["", "bots-mobile"], ["other-app", null]]) {
    const next = await (await request("/api/auth/qr/create", { mode: "link" }, session)).json()
    const { tokens } = await (await request("/api/auth/qr/redeem",
      { code: new URL(next.qrUri.replace("blasto://", "https://")).searchParams.get("code"), clientId })).json()
    const claims = tokens.accessToken && JSON.parse(Buffer.from(tokens.accessToken.split(".")[1], "base64url").toString())
    assert.equal(claims ? claims.aud : null, audience)
    assert.equal(!!tokens.refreshToken, !!audience)
  }

  const pending = await (await request("/api/auth/qr/create", { mode: "approve" })).json()
  const waiting = await (await request("/api/auth/qr/status?challengeId=" + pending.challengeId, undefined,
    { "X-QR-Poll-Token": pending.pollToken })).json()
  assert.equal(waiting.status, "pending")
  await request("/api/auth/qr/approve", { challengeId: pending.challengeId }, session)
  const approved = await request("/api/auth/qr/status?challengeId=" + pending.challengeId, undefined,
    { "X-QR-Poll-Token": pending.pollToken })
  assert.equal((await approved.json()).status, "approved")
  assert.match(approved.headers.get("Set-Cookie") || "", /blasto_core=/)
})

test("an app's own token creates and approves QR sign-ins", async t => {
  const request = server(t), bearer = token => ({ Authorization: "Bearer " + token })
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "setup-token" })
  const link = async headers => {
    const { qrUri } = await (await request("/api/auth/qr/create", { mode: "link" }, headers)).json()
    const code = new URL(qrUri.replace("blasto://", "https://")).searchParams.get("code")
    return (await (await request("/api/auth/qr/redeem", { code, clientId: "vibe-mobile" })).json()).tokens
  }
  const first = await link({ Cookie: cookie(await request("/auth/login", credentials)) })
  const app = await link(bearer(first.accessToken))
  assert.ok(app.accessToken)

  const approve = async (token, status) => {
    const { challengeId, pollToken } = await (await request("/api/auth/qr/create", { mode: "approve" })).json()
    await request("/api/auth/qr/approve", { challengeId }, bearer(token), status)
    const poll = await request("/api/auth/qr/status?challengeId=" + challengeId, undefined, { "X-QR-Poll-Token": pollToken })
    assert.equal((await poll.json()).status, status === 200 ? "approved" : "pending")
  }
  await approve(app.accessToken, 200)

  // Nothing else takes the token, and nothing but an app's access token works.
  await request("/api/auth/me", undefined, bearer(app.accessToken), 401)
  await request("/api/auth/token", {}, bearer(app.accessToken), 401)
  const { client_secret } = await (await request("/api/admin/sso/clients", { client_id: "web-vibe", app: "vibe",
    redirect_uris: ["https://vibe.example.org/callback"] }, bearer("setup-token"))).json()
  const web = await (await request("/token", { client_id: "web-vibe", client_secret, grant_type: "password", ...credentials })).json()
  const renewed = await (await request("/token", { client_id: "vibe-mobile", grant_type: "refresh_token",
    refresh_token: app.refreshToken })).json()
  await approve(renewed.access_token, 200)
  for (const token of [web.access_token, renewed.id_token, renewed.refresh_token, renewed.access_token + "x", "a.b.c"]) {
    assert.ok(token)
    await approve(token, 401)
    await request("/api/auth/qr/create", { mode: "link" }, bearer(token), 401)
  }

  // Ending the app's session also ends what its token may do.
  await request("/revoke", { token: renewed.access_token })
  await approve(renewed.access_token, 401)
})

test("Core without a GitHub app has no public ID to give", async t => {
  const request = server(t)
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "setup-token" })
  await request("/api/github/app", undefined, { Authorization: "Bearer setup-token" }, 400)
})

test("Core gives its GitHub app's public ID without an HTTPS address of its own", async t => {
  const request = server(t, { BLASTO_PUBLIC_URL: "http://192.0.2.1", GITHUB_CLIENT_ID: "local-app", GITHUB_CLIENT_SECRET: "test-confidential" })
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "setup-token" })
  const body = await (await request("/api/github/app", undefined, { Authorization: "Bearer setup-token" })).text()
  assert.deepEqual(JSON.parse(body), { client_id: "local-app" })
})

test("Forge's own token sends work to Core as its user and nothing else", async t => {
  const request = server(t, { BLASTO_CONNECTOR_KEY: "test-encryption", BLASTO_OAUTH_GITHUB_CLIENT_ID: "github-app",
    BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "test-confidential" })
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "setup-token" })
  const bearer = token => ({ Authorization: "Bearer " + token })
  const link = async (who, clientId = "quick-desktop") => {
    const { qrUri } = await (await request("/api/auth/qr/create", { mode: "link" }, { Cookie: cookie(await request("/auth/login", who)) })).json()
    const code = new URL(qrUri.replace("blasto://", "https://")).searchParams.get("code")
    return (await (await request("/api/auth/qr/redeem", { code, clientId })).json()).tokens
  }
  const forge = await link(credentials), mine = bearer(forge.accessToken)
  assert.ok((await (await request("/api/ai/models", undefined, mine)).json()).providers)
  const { task_ids: [id] } = await (await request("/api/tasks/submit", { prompt: "Draw a clock", kind: "code" }, mine)).json()
  assert.equal((await (await request("/api/jobs/" + id, undefined, mine)).json()).prompt, "Draw a clock")
  await request("/api/jobs/" + id + "/append", { text: "Make it blue" }, mine)
  assert.notEqual((await request("/api/github/repos", undefined, mine, 0)).status, 401)
  const app = "/api/github/app"
  assert.deepEqual(await (await request(app, undefined, mine)).json(), { client_id: "github-app" })
  await request(app, undefined, {}, 401)
  const oauth = "/api/connectors/oauth/github/"
  const started = await (await request(oauth + "start", {}, mine)).json()
  assert.match(started.authorize_url, /^https:\/\/github\.com\/login\/oauth\/authorize\?.*client_id=github-app/)
  await request(oauth + "callback?code=x&state=" + started.state, undefined, mine, 401)
  for (const [path, data] of [["/api/auth/me"], ["/api/users"], ["/api/state"], ["/api/config"], ["/api/config", {}], ["/api/ai/models", {}],
    ["/api/jobs/" + id + "/delete", {}], ["/api/jobs/" + id + "/stop", {}], [app, {}], [oauth + "start"], [oauth + "callback", {}],
    [oauth + "revoke", {}], ["/api/connectors/oauth/gitlab/start", {}], ["/api/connectors/accounts"],
    ["/api/github/pulls/merge", {}]]) await request(path, data, mine, 401)

  const other = await link(credentials, "vibe-mobile")
  const renewed = await (await request("/token", { client_id: "quick-desktop", grant_type: "refresh_token",
    refresh_token: forge.refreshToken })).json()
  for (const token of [other.accessToken, renewed.id_token, renewed.refresh_token, renewed.access_token + "x", "a.b.c"]) {
    assert.ok(token)
    await request("/api/ai/models", undefined, bearer(token), 401)
    await request("/api/tasks/submit", { prompt: "No" }, bearer(token), 401)
  }

  // The user's own permissions still apply. Sam may read the default project, not change it, and has no role in another one.
  const sam = { username: "sam", password: randomUUID() }
  await request("/api/users", { id: "sam", email: "sam@example.org", core_role: "member", projects: { default: "viewer" }, ...sam },
    bearer("setup-token"), 0)
  const viewer = bearer((await link(sam)).accessToken)
  await request("/api/ai/models", undefined, viewer)
  await request("/api/jobs/" + id, undefined, viewer)
  await request("/api/jobs/" + id + "?project=other", undefined, viewer, 403)
  await request("/api/jobs/" + id + "/append", { text: "No" }, viewer, 403)
  await request("/api/tasks/submit", { prompt: "No" }, viewer, 403)
  await request("/api/github/repos", { name: "no" }, viewer, 403)
  // A member connects a GitHub account of their own. A Core viewer may not.
  await request(oauth + "start", {}, viewer)
  await request("/api/users/sam", { core_role: "viewer" }, bearer("setup-token"), 200, "PATCH")
  await request(oauth + "start", {}, viewer, 403)
  await request("/api/users/sam", { core_role: "member" }, bearer("setup-token"), 200, "PATCH")

  // Anyone signed in may read the GitHub app's public ID, even without a project.
  const kim = { username: "kim", password: randomUUID() }
  await request("/api/users", { id: "kim", email: "kim@example.org", core_role: "member", projects: {}, ...kim }, bearer("setup-token"), 0)
  for (const token of [viewer, bearer((await link(kim)).accessToken)])
    assert.deepEqual(await (await request(app, undefined, token)).json(), { client_id: "github-app" })
  await request("/api/github/repos", undefined, bearer((await link(kim)).accessToken), 403)

  // A required second factor stops a session without one. A session that passed it needs no other code.
  const session = cookie(await request("/auth/login", sam)), path = "/api/users/sam/mfa"
  const { challenge_id, secret } = await (await request(path + "/challenge", { purpose: "enroll", type: "totp" }, { Cookie: session })).json()
  const enrolled = await request(path, { challenge_id, code: await totpCode(secret, Math.floor(Date.now() / 30000)) }, { Cookie: session })
  await request("/api/mfa/policy", { mode: "required" }, bearer("setup-token"), 200, "PUT")
  await request("/api/ai/models", undefined, viewer, 401)
  await request(app, undefined, viewer, 401)
  const { qrUri } = await (await request("/api/auth/qr/create", { mode: "link" }, { Cookie: session + "; " + cookie(enrolled) })).json()
  const code = new URL(qrUri.replace("blasto://", "https://")).searchParams.get("code")
  const { tokens } = await (await request("/api/auth/qr/redeem", { code, clientId: "quick-desktop" })).json()
  await request("/api/ai/models", undefined, bearer(tokens.accessToken))
  await request("/api/mfa/policy", { mode: "optional" }, bearer("setup-token"), 200, "PUT")

  // Ending the session ends the token.
  await request("/revoke", { token: renewed.access_token })
  await request("/api/ai/models", undefined, bearer(renewed.access_token), 401)
  await request("/api/ai/models", undefined, mine, 401)
})

test("a code used while another one is created stays used", async () => {
  const code = buildSync({ stdin: { contents: 'export { create } from "./src/qr_login"', resolveDir: import.meta.dirname + "/.." },
    bundle: true, alias, external: ["cloudflare:workers"], format: "esm", write: false }).outputFiles[0].text
  const { create } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))
  const now = Math.floor(Date.now() / 1000)
  for (const mode of ["link", "approve"]) {
    const saved = { qr_challenges: { used: { mode: "link", expires: now + 60 } } }
    const fleet = { get: key => saved[key], put: (key, value) => { saved[key] = value } }
    const created = create({ fleet, origin, access: { status: () => ({}) } }, { mode }, { id: "owner" }, null, "", now)
    saved.qr_challenges = {} // Another request redeems the first code while this one hashes its own.
    const { challengeId } = await (await created).json()
    assert.deepEqual(Object.keys(saved.qr_challenges), [challengeId])
  }
})
