import assert from "node:assert/strict"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias,
  external: ["cloudflare:workers"], format: "esm", write: false }).outputFiles[0].text
const helper = buildSync({ entryPoints: [import.meta.dirname + "/../src/turnstile.ts"], bundle: true, alias,
  format: "esm", write: false }).outputFiles[0].text
const turnstile = await import("data:text/javascript;base64," + Buffer.from(helper).toString("base64"))

const siteverifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
const origin = "https://dashboard.test"
const keys = { TURNSTILE_SITE_KEY: "site-key", TURNSTILE_SECRET_KEY: "secret-key" }
const credentials = { username: "owner", password: randomUUID() }
const challenge = verifier => createHash("sha256").update(verifier).digest("base64url")

function siteverify(result = {}) {
  const next = typeof result === "function" ? result : () => result
  return async request => {
    if (request.url !== siteverifyUrl) return Response.error()
    const body = await request.text()
    const action = next(body)
    return Response.json({ success: true, hostname: "dashboard.test", action: "login", ...action })
  }
}

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", ...bindings }, outboundService,
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const request = async (path, data, headers = {}, status = 200) => {
    const form = headers["Content-Type"] === "application/x-www-form-urlencoded"
    const response = await mf.dispatchFetch(origin + path, { redirect: "manual",
      method: data ? "POST" : "GET",
      headers: { Origin: origin, "CF-Connecting-IP": "203.0.113.8",
        ...(data ? { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}),
        ...headers },
      body: data ? (form ? new URLSearchParams(data).toString() : JSON.stringify(data)) : undefined })
    if (status) assert.equal(response.status, status, path.split("?")[0] + " returned " + response.status)
    return response
  }
  return request
}

test("Turnstile stays optional and fails closed on partial config", () => {
  assert.equal(turnstile.mode({}), "disabled")
  assert.equal(turnstile.mode(keys), "enabled")
  assert.equal(turnstile.mode({ TURNSTILE_SITE_KEY: "site-key" }), "misconfigured")
  assert.equal(turnstile.mode({ TURNSTILE_REQUIRED: "true" }), "misconfigured")
  assert.equal(turnstile.widget({}, "login"), "")
  assert.match(turnstile.widget(keys, "login"), /data-action="login"/)
  assert.doesNotMatch(turnstile.loginCsp({}), /challenges\.cloudflare\.com/)
  assert.match(turnstile.loginCsp(keys), /script-src[^;]*challenges\.cloudflare\.com/)
  assert.match(turnstile.loginCsp(keys), /frame-src https:\/\/challenges\.cloudflare\.com/)
  assert.match(turnstile.loginCsp(keys), /connect-src[^;]*challenges\.cloudflare\.com/)
})

test("disabled forms work without a token and login pages stay unchanged", async t => {
  const request = server(t)
  const page = await request("/")
  assert.match(await page.text(), /data-turnstile=""/)
  assert.doesNotMatch(page.headers.get("Content-Security-Policy") || "", /challenges\.cloudflare\.com/)
  await request("/auth/setup", { invite_code: "TEST", ...credentials })
  await request("/auth/login", credentials)
  await request("/api/auth/forgot-password", { email: "nobody@example.org" })
})

test("enabled Turnstile checks token, hostname and action", async t => {
  const actions = ["setup", "login"]
  const request = server(t, keys, siteverify(() => ({ action: actions.shift() })))
  await request("/auth/setup", { invite_code: "TEST", ...credentials, "cf-turnstile-response": "ok" })
  await request("/auth/login", credentials, {}, 400)
  await request("/auth/login", { ...credentials, "cf-turnstile-response": "ok" })
  const reset = await request("/api/auth/reset-password", { token: "x", password: "changed-password" }, {}, 400)
  assert.notEqual((await reset.json()).code, "TURNSTILE_FAILED")
  const confirm = await request("/api/auth/verify-email/confirm", { token: "x" }, {}, 400)
  assert.notEqual((await confirm.json()).code, "TURNSTILE_FAILED")
  const page = await request("/")
  assert.match(await page.text(), /data-turnstile="site-key"/)
  assert.match(page.headers.get("Content-Security-Policy"), /challenges\.cloudflare\.com/)
})

test("enabled Turnstile rejects invalid siteverify results", async t => {
  for (const result of [{ success: false, action: "setup" }, { hostname: "evil.test", action: "setup" },
    { action: "recovery" }]) {
    const request = server(t, keys, siteverify(result))
    await request("/auth/setup", { invite_code: "TEST", ...credentials, "cf-turnstile-response": "ok" }, {}, 403)
  }
})

test("partial Turnstile config fails closed", async t => {
  const request = server(t, { TURNSTILE_SITE_KEY: "site-key" })
  const setup = await request("/auth/setup", { invite_code: "TEST", ...credentials }, {}, 503)
  assert.equal((await setup.json()).code, "TURNSTILE_MISCONFIGURED")
  const required = server(t, { TURNSTILE_REQUIRED: "true" })
  await required("/auth/setup", { invite_code: "TEST", ...credentials }, {}, 503)
})

test("PKCE stays available and password grants need Turnstile when it is enabled", async t => {
  const actions = ["setup", "authorize", "authorize", "login"]
  const request = server(t, { ...keys, CORE_API_TOKEN: "admin" }, siteverify(() => ({ action: actions.shift() })))
  await request("/auth/setup", { invite_code: "TEST", ...credentials, setup_token: "admin", "cf-turnstile-response": "ok" })
  const secret = (await (await request("/api/admin/sso/clients", {
    client_id: "vibe", app: "vibe", redirect_uris: ["https://vibe.test/auth/callback"],
    post_logout_redirect_uris: ["https://vibe.test/"],
  }, { Authorization: "Bearer admin" })).json()).client_secret
  const verifier = randomBytes(32).toString("base64url")
  const query = { response_type: "code", client_id: "vibe", redirect_uri: "https://vibe.test/auth/callback", state: "state-1",
    nonce: "nonce-1", scope: "openid profile email", code_challenge: challenge(verifier), code_challenge_method: "S256" }
  const page = await request("/authorize?" + new URLSearchParams(query))
  assert.match(await page.text(), /cf-turnstile/)
  await request("/authorize", { ...query, ...credentials }, { "Content-Type": "application/x-www-form-urlencoded" }, 400)
  const signed = await request("/authorize", { ...query, ...credentials, "cf-turnstile-response": "ok" },
    { "Content-Type": "application/x-www-form-urlencoded" }, 302)
  const code = new URL(signed.headers.get("Location")).searchParams.get("code")
  const issued = await (await request("/token", { grant_type: "authorization_code", client_id: "vibe", client_secret: secret,
    code, redirect_uri: query.redirect_uri, code_verifier: verifier },
    { "Content-Type": "application/x-www-form-urlencoded" })).json()
  assert.ok(issued.access_token)
  const renewed = await (await request("/token", { grant_type: "refresh_token", client_id: "vibe", client_secret: secret,
    refresh_token: issued.refresh_token }, { "Content-Type": "application/x-www-form-urlencoded" })).json()
  assert.ok(renewed.access_token)
  await request("/token", { grant_type: "password", client_id: "vibe", client_secret: secret, ...credentials },
    { "Content-Type": "application/x-www-form-urlencoded" }, 400)
  const granted = await (await request("/token", { grant_type: "password", client_id: "vibe", client_secret: secret,
    ...credentials, "cf-turnstile-response": "ok" }, { "Content-Type": "application/x-www-form-urlencoded" })).json()
  assert.equal(granted.user.username, "owner")
  const session = await request("/auth/login", { ...credentials, "cf-turnstile-response": "ok" })
  await request("/api/auth/me", undefined, { Cookie: session.headers.get("Set-Cookie").split(";")[0] })
})

test("login, recovery and authorize password posts are rate limited", async t => {
  const request = server(t)
  await request("/auth/setup", { invite_code: "TEST", ...credentials })
  for (let i = 0; i < 20; i++) await request("/auth/login", { ...credentials, password: "wrong" }, {}, 401)
  assert.equal((await (await request("/auth/login", { ...credentials, password: "wrong" }, {}, 429)).json()).code, "RATE_LIMITED")
  for (let i = 0; i < 8; i++) await request("/api/auth/forgot-password", { email: "nobody@example.org" })
  await request("/api/auth/forgot-password", { email: "nobody@example.org" }, {}, 429)
  for (const path of ["/api/auth/reset-password", "/api/auth/verify-email/request", "/api/auth/verify-email/confirm"]) {
    const isolated = server(t)
    await isolated("/auth/setup", { invite_code: "TEST", username: "owner", password: randomUUID() })
    for (let i = 0; i < 10; i++)
      await isolated(path, { email: "nobody@example.org", token: "x", password: "changed-password" }, {}, null)
    await isolated(path, { email: "nobody@example.org", token: "x", password: "changed-password" }, {}, 429)
  }
  const authorize = server(t, { CORE_API_TOKEN: "admin" })
  const owner = { username: "boss", password: randomUUID() }
  await authorize("/auth/setup", { invite_code: "TEST", ...owner, setup_token: "admin" })
  await authorize("/api/admin/sso/clients", { client_id: "vibe", app: "vibe",
    redirect_uris: ["https://vibe.test/auth/callback"], post_logout_redirect_uris: ["https://vibe.test/"] },
    { Authorization: "Bearer admin" })
  const verifier = randomBytes(32).toString("base64url")
  const query = { response_type: "code", client_id: "vibe", redirect_uri: "https://vibe.test/auth/callback", state: "state-1",
    nonce: "nonce-1", scope: "openid profile email", code_challenge: challenge(verifier), code_challenge_method: "S256",
    username: "boss", password: "wrong" }
  for (let i = 0; i < 20; i++)
    await authorize("/authorize", query, { "Content-Type": "application/x-www-form-urlencoded" }, 401)
  await authorize("/authorize", query, { "Content-Type": "application/x-www-form-urlencoded" }, 429)
})
