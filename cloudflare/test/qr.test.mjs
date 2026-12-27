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
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }
const cookie = res => res.headers.get("Set-Cookie").split(";")[0]

function server(t) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "setup-token" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  return async (path, data, headers = {}, status = 200) => {
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual", method: data ? "POST" : "GET",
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
