import { isBlastoRuntimeError } from "./blasto-runtime"
// Core as the OpenID Connect provider of the Blasto stack. Keep in sync with blasto_node/idp.py.
import { MFA_COOKIE, profile, userProfile, type Access, type Caller } from "./access"
import {
  authenticate, clearSession, endSessions, equal, extendSession, hash, liveSession, seconds, SESSION_COOKIE, sessionCookie,
  sessions, setCookie, startSession, type Owner, type Session,
} from "./auth"
import type { Notify } from "./email"
import type { Fleet } from "./fleet"
import { t } from "./i18n"
import type { Env } from "./index"
import type { Language } from "./languages"
import { allows, ask, decide, holds, urlFacts, verdict } from "./blasto-policy"
import { OWNER_ID, Refused, appAccess, check, type User } from "./rbac"
import { enforceMfaPolicy, resolvePolicy } from "./mfa"
import { clientIp, guard, idpCsp, mode, widget, type TurnstileEnv } from "./turnstile"
import { decode, digest, jwt, random } from "../sso-broker/src/keys"

type Data = Record<string, any>
type Text = Parameters<typeof t>[0]

export interface Client {
  client_id: string
  app: string
  name: string | null
  redirect_uris: string[]
  post_logout_redirect_uris: string[]
  backchannel_logout_uri: string | null
  public: boolean
  secret_hash?: string
}
export interface Context {
  fleet: Fleet
  access: Access
  env: Env
  origin: string
  lang: Language
  service: boolean // the installation bearer
  session: Session | null // from the Core cookie
  caller: Caller | null
  verified: string // digest of the MFA session token
  notify: Notify
  guard?: typeof guard
  propagate?: (error: unknown) => void
}
interface Grant {
  sid: string
  client_id: string
  surface: string
  nonce?: string
}

const CODE_S = 60, TOKEN_S = 300, REFRESH_S = 7 * 86400
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
const LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout"
const JWKS = "/.well-known/jwks.json"
export const handles = (path: string) => ask("idpRoute", "GET " + path) !== ""
export const manages = (path: string) => holds("idpManages", path)

/** The public origin that names this Core in its tokens. */
export const issuer = (env: Env, origin: string) =>
  new URL(env.BLASTO_PUBLIC_URL || env.FOREMAN_PUBLIC_URL || origin).origin

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } })
const fail = (error: string, status = 400) =>
  json({ error }, status, status === 401 ? { "WWW-Authenticate": 'Basic realm="Blasto Core"' } : {})
const live = (fleet: Fleet, name: string): Record<string, Data> => Object.fromEntries(
  Object.entries<Data>(fleet.get(name) ?? {}).filter(([, item]) => item.expires > seconds()))

// Signing keys and tokens

export interface VerificationKey { kid: string; publicJwk: JsonWebKey }

async function signingKey(fleet: Fleet): Promise<VerificationKey & { privateJwk: JsonWebKey }> {
  const saved = fleet.get("idp_key")
  if (saved) return saved
  const pair = await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]) as CryptoKeyPair
  const { kty, n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey
  // Another request may have saved a key while this one was generated.
  const latest = fleet.get("idp_key"), key = { kid: random(), privateJwk, publicJwk: { kty, n, e } }
  if (latest) return latest
  fleet.put("idp_key", key)
  return key
}

async function sign(fleet: Fleet, claims: Data, typ = "JWT") {
  const { kid, privateJwk } = await signingKey(fleet)
  return jwt({ alg: "RS256", kid, typ }, claims, await crypto.subtle.importKey("jwk", privateJwk, RSA, false, ["sign"]))
}

/** The claims of a token this Core signed, or null. stale accepts an expired one, which can only end a session. */
async function verify(fleet: Fleet, token: unknown, use: string, stale = false): Promise<Data | null> {
  try {
    return await verifySigned(await signingKey(fleet), token, use, stale)
  } catch {
    return null
  }
}

async function verifySigned({ kid, publicJwk }: VerificationKey, token: unknown, use: string, stale = false): Promise<Data | null> {
  try {
    const parts = String(token).split(".")
    const [header, claims] = parts.slice(0, 2).map((part) => JSON.parse(new TextDecoder().decode(decode(part))))
    const key = await crypto.subtle.importKey("jwk", publicJwk, RSA, false, ["verify"])
    const valid = parts.length === 3 && header.alg === "RS256" && header.kid === kid && header.typ === "JWT" &&
      await crypto.subtle.verify(RSA, key, decode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]))
    return valid && claims.token_use === use && (stale || claims.exp > seconds()) ? claims : null
  } catch {
    return null
  }
}

// Clients

function parseUrl(value: string) { try { return new URL(value) } catch { return null } }
const LOOPBACK = ["http://127.0.0.1:*/auth/callback", "http://localhost:*/auth/callback"]

/** Client addresses, all checked at once. Redirects may also be a loopback pattern or open a Blasto app. */
function uris(values: unknown, redirects = true): string[] {
  check(Array.isArray(values) && allows("clientUris", { redirects,
    uris: values.slice(0, 51).map((uri) => ({ uri, url: urlFacts(uri) })) }), "Invalid client URL")
  return [...new Set(values)]
}

/** True for an exactly registered URI, or any port of a registered loopback pattern. */
export const registered = (uris: string[], uri: unknown): uri is string =>
  typeof uri === "string" && allows("redirectRegistered", { uris, uri })

async function client(data: Data): Promise<Client> {
  const { client_id, app, name = null, redirect_uris = [], post_logout_redirect_uris = [], backchannel_logout_uri = null,
    public: open = false, client_secret, secret_hash } = data
  const secret = client_secret === undefined ? undefined : typeof client_secret === "string" ? client_secret.length : null
  const fault = decide("clientRecord", { client_id, app, name, public: open, secret, secret_hash })
  check(!fault, fault)
  const digested = client_secret === undefined ? secret_hash : await hash(client_secret)
  return {
    client_id, app, name, redirect_uris: uris(redirect_uris),
    post_logout_redirect_uris: uris(post_logout_redirect_uris),
    backchannel_logout_uri: backchannel_logout_uri === null ? null : uris([backchannel_logout_uri], false)[0],
    public: open, ...(!open && digested && { secret_hash: digested }),
  }
}

// Clients from SSO_APP_CLIENTS, an array of clients or a map of them by ID.
async function configured(env: Env) {
  const found: Record<string, Client> = {}
  try {
    const list = JSON.parse(env.SSO_APP_CLIENTS || "[]")
    const entries: Data[] = Array.isArray(list) ? list
      : Object.entries<Data>(list).map(([client_id, item]) => ({ client_id, ...item }))
    for (const item of entries) {
      const next = await client(item)
      found[next.client_id] = next
    }
  } catch (error) {
    // A policy runtime failure must fail closed, not fall back to the built-in clients.
    if (isBlastoRuntimeError(error)) throw error
    console.error("SSO_APP_CLIENTS has an invalid client")
  }
  return found
}

function native(client_id: string, app: string, name: string, scheme: string | null, loopback = false): Client {
  const link = scheme ? [scheme + "://auth/callback"] : []
  return { client_id, app, name, redirect_uris: loopback ? [LOOPBACK[0], ...link] : link,
    post_logout_redirect_uris: loopback ? [] : link, backchannel_logout_uri: null, public: true }
}
// The public clients of the Blasto desktop and mobile apps, which every Core has.
const BUILTIN: Record<string, Client> = Object.fromEntries([
  native("vibe-desktop", "vibe", "Blasto Vibe Desktop", "blasto-vibe", true),
  native("vibe-mobile", "vibe", "Blasto Vibe Mobile", "blasto-vibe"),
  native("bots-desktop", "bots", "Blasto Bots Desktop", "blasto-bots", true),
  native("bots-mobile", "bots", "Blasto Bots Mobile", "blasto-bots"),
  native("pulse-desktop", "pulse", "Blasto Pulse Desktop", "blasto-pulse", true),
  native("pulse-mobile", "pulse", "Blasto Pulse Mobile", "blasto-pulse"),
  native("command-center-desktop", "command_center", "Command Center Desktop", null, true),
  native("command-center-mobile", "command_center", "Command Center Mobile", "blasto-command-center"),
  native("quick-desktop", "core", "Blasto Forge Desktop", null, true),
  { ...native("node-desktop", "core", "Blasto Node", "blasto-node"), post_logout_redirect_uris: [] },
].map((client) => [client.client_id, client]))

/** Registered clients by ID. One saved in Core replaces the configured one, and both replace a built-in one. */
const clients = async (fleet: Fleet, env: Env): Promise<Record<string, Client>> =>
  ({ ...BUILTIN, ...await configured(env), ...fleet.get("idp_clients") })

/** The calling client and whether it proved a secret. Null means wrong credentials. */
function callingClient(c: Pick<Context, "fleet" | "env" | "service">, request: Request, data: Data) {
  return proveClient(request, data, c.service, async id => {
    const all = await clients(c.fleet, c.env)
    return typeof id === "string" && Object.hasOwn(all, id) ? all[id] : null
  })
}

async function proveClient(request: Request, data: Data, service: boolean, lookup: (id: unknown) => Promise<Client | null>) {
  let { client_id: id, client_secret: secret } = data
  const basic = request.headers.get("Authorization")?.match(/^Basic +(\S+)$/i)
  if (basic) {
    try {
      const pair = new TextDecoder().decode(decode(basic[1])), colon = pair.indexOf(":")
      const [name, value] = [pair.slice(0, colon), pair.slice(colon + 1)]
        .map((part) => decodeURIComponent(part.replaceAll("+", " ")))
      if (colon < 0 || (id !== undefined && id !== name)) return null
      id = name
      secret = value
    } catch {
      return null
    }
  }
  const found = await lookup(id)
  const matched = !!found?.secret_hash && typeof secret === "string" && equal(await hash(secret), found.secret_hash)
  if ((secret !== undefined && !matched) || (id !== undefined && !found)) return null
  return { client: found, proven: matched || service }
}

// Sessions and claims

/** A session with its user and what they may do in an app now, or null if any part of it was withdrawn. */
function resolve(c: Pick<Context, "fleet" | "access">, sid: unknown, app: string) {
  const session = liveSession(c.fleet, sid), user = session && c.access.users()[session.user_id]
  if (!session || !user) return null
  return resolveApp(session, user, app, () => c.access.status(user, ""))
}

function resolveApp(session: Session, user: User, app: string,
                    status: () => Pick<ReturnType<typeof enforceMfaPolicy>, "permitted" | "enrolled">) {
  const access = appAccess(user, app), mfa = status()
  const second = mfa.permitted || (mfa.enrolled && session.amr.includes("mfa"))
  return access.allowed && second ? { session, user, app, access } : null
}
type Resolved = NonNullable<ReturnType<typeof resolve>>

// Command Center reads its tenant, scopes and entitlements from the token. See its web/worker/sso.ts.
function commandCenter({ access: { role, scopes } }: Resolved, surface: string) {
  const issued_at = seconds(), tenant_id = scopes.tenant_id || "default"
  const products = ["command-center", "core", "vibe", "bots", "pulse"]
  // It refuses "*". For its owners and admins an empty list already means every store and team.
  const every = ["owner", "admin"].includes(role) ? [] : ["*"]
  return {
    tenant_id, role: role === "manager" ? "store_manager" : role, store_ids: scopes.store_ids || every,
    team_ids: scopes.team_ids || every, product_scopes: scopes.product_scopes || products,
    surface: scopes.surface || surface,
    manifest: {
      status: "active", plan: "enterprise", package_tier: "enterprise", products, limits: {},
      bots: ["support", "developer", "business", "qa", "design", "chief_of_staff", "outbound_prospecting",
        "executive_assistant", "custom"],
      standards: ["pulse", "vibe"], policy: "fair_use_pause", revision: 1, monthly_allowance: 1000000, rpm: 600,
      tpm: 1000000, issued_at, expires_at: issued_at + TOKEN_S, ...scopes.manifest, tenant_id,
    },
  }
}

function claims(c: Context, found: Resolved, surface: string) {
  return sessionClaims(found, surface, profile(c.fleet, found.user), c.fleet.get("owner"))
}

type UserProfile = ReturnType<typeof userProfile>
type OwnerEmail = Pick<Owner, "email" | "verified">
function sessionClaims(found: Resolved, surface: string, current: UserProfile, owner: OwnerEmail | null) {
  const { session, app, access } = found
  const { id, username, email, display_name, core_role, apps, theme_preference } = current
  const email_verified = id === OWNER_ID && !!owner?.verified && email?.toLowerCase() === owner.email?.toLowerCase()
  return {
    sub: id, sid: session.sid, auth_time: session.auth_time, amr: session.amr, ...(email && { email, email_verified }),
    preferred_username: username || email, name: display_name || username || email, core_role, app, app_role: access.role,
    permissions: access.permissions, apps, theme_preference, ...(app === "command_center" && commandCenter(found, surface)),
  }
}

/** The user and session behind a Blasto app's own access token, or null unless Blasto lets it act on this route. */
export async function appSession(c: Pick<Context, "fleet" | "access">, route: string, bearer: string, rule = "qrAppToken") {
  const token = bearer ? await verify(c.fleet, bearer, "access") : null
  const found = token && resolve(c, token.sid, token.app)
  return allows(rule, { route, client: token?.azp ?? "", valid: !!token, builtin: !!token && Object.hasOwn(BUILTIN, token.azp),
    active: !!found, match: !!found && found.user.id === token.sub }) ? found : null
}

/** The caller behind Forge's access token on a work request. resolve() has already applied the MFA policy to its session. */
export async function appCaller(c: Pick<Context, "fleet" | "access">, route: string, bearer: string): Promise<Caller | null> {
  if (bearer.split(".").length !== 3) return null // A worker or personal token, not one that Core signed.
  const found = await appSession(c, route, bearer, "forgeToken")
  return found && { user: found.user, kind: "app" }
}

/**
 * The person behind an app's own request to the AI route: the app proves its client secret and names a live session.
 * resolve() checks the user, their role in that app and the MFA policy, as it does for introspection.
 */
export async function clientCaller(c: Pick<Context, "fleet" | "access" | "env">, request: Request):
  Promise<{ caller: Caller; app: string } | null> {
  const calling = await callingClient({ ...c, service: false } as Context, request, {})
  const app = calling?.client?.app
  const found = app ? resolve(c, request.headers.get("X-Blasto-Session"), app) : null
  // Blasto decides whether the client and the session may act together.
  const allowed = allows("aiCaller", { proven: !!calling?.proven, app, session: !!found })
  return allowed && found && app ? { caller: { user: found.user, kind: "app" }, app } : null
}

const isoExpires = (stamp: number) => new Date(stamp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")

/** Issue app tokens for a QR sign-in. Empty when the user cannot open any built-in app. */
export async function qrTokens(c: Context, user: User, session: Session, surface = "mobile", client_id = "") {
  const all = await clients(c.fleet, c.env)
  // Blasto decides which apps may get tokens and in which order.
  for (const candidate of ask("qrClients", client_id).split(" ").filter(Boolean)) {
    const client = all[candidate]
    if (!client || !appAccess(user, client.app).allowed) continue
    const use = decide("qrSurface", { surface, client: candidate })
    const issued = await issue(c, client, { sid: session.sid, client_id: candidate, surface: use })
    if (!issued) continue
    const tokens = await issued.json<Data>()
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: isoExpires(seconds() + TOKEN_S) }
  }
  return { accessToken: "", refreshToken: "", expiresAt: isoExpires(seconds()) }
}

/** The response with fresh tokens for a session, or null if it may not use the client's app any more. */
async function issue(c: Context, client: Client, grant: Grant, extra: Data = {}) {
  const found = resolve(c, grant.sid, client.app)
  if (!found) return null
  const iat = seconds(), refresh_token = random(), key = await digest(refresh_token)
  const body = { ...claims(c, found, grant.surface), iss: issuer(c.env, c.origin), aud: client.client_id,
    azp: client.client_id, iat, exp: iat + TOKEN_S }
  const id_token = await sign(c.fleet, { ...body, token_use: "id", ...(grant.nonce && { nonce: grant.nonce }) })
  const access_token = await sign(c.fleet, { ...body, token_use: "access" })
  // The session may have ended while the tokens were signed.
  if (!resolve(c, grant.sid, client.app)) return null
  const { sid, client_id, surface } = grant, expires = seconds() + REFRESH_S
  const renewed = extendSession(c.fleet, sid, c.session?.sid === sid)
  c.fleet.put("idp_refresh", { ...live(c.fleet, "idp_refresh"), [key]: { sid, client_id, surface, expires } })
  const cookie = await renewed
  return json({ access_token, id_token, refresh_token, token_type: "Bearer", expires_in: TOKEN_S,
    scope: "openid profile email offline_access", ...extra }, 200, cookie ? { "Set-Cookie": cookie } : {})
}

/** Sign Blasto Node in with a Core session of its own, as an approved QR code does. Node registers nodes, which Core
 * refuses to an app's tokens, so it gets the session cookie instead. Null if the person may not use Core any more. */
const grantKind = (client: Client) =>
  decide("codeGrant", { builtin: client === BUILTIN[client.client_id], client: client.client_id })

/** The cookie of a new second-factor session copied from a live one, or "" without one. */
async function copyProof(c: Context, userId: string, proof: string) {
  const { fleet, access } = c, user = access.users()[userId], token = random(), key = await hash(token)
  // Read after the await, so a proof removed meanwhile is not copied.
  const all = fleet.get("mfa_sessions") ?? {}, current = proof && Object.hasOwn(all, proof) ? all[proof] : null
  const { age } = verdict<{ age: number }>("proofAge", {
    now: Math.floor(seconds()), expires: Math.floor(current?.expires ?? 0), found: !!current,
    owned: current?.user === userId, verified: access.status(user, proof).verified,
  })
  if (!age) return ""
  fleet.put("mfa_sessions", { ...all, [key]: { ...current } })
  return setCookie(MFA_COOKIE, token, age)
}

async function nodeSession(c: Context, sid: string, proof: string) {
  const found = resolve(c, sid, "core")
  if (!found) return null
  const { user_id, amr, sso } = found.session
  const { session, cookie } = await startSession(c.fleet, user_id, amr, null, sso, true)
  const second = await copyProof(c, user_id, proof)
  const response = json({ token_type: "session", expires_in: Math.max(0, Math.floor(session.expires - seconds())) }, 200,
    { "Set-Cookie": cookie })
  if (second) response.headers.append("Set-Cookie", second)
  return response
}

/** Check a TOTP code. Attempts count toward the same limit as in the dashboard. */
async function secondFactor(c: Context, user: User, code: string) {
  const response = await c.access.handle({ user, kind: "session" }, "POST", "/api/users/" + user.id + "/mfa/verify",
    { code }, c.origin, "")
  return response.ok ? await response.json<{ mfa_token: string; status: { permitted: boolean } }>() : null
}

function signInAlert(c: Context, user: User) {
  if (user.id === OWNER_ID) c.notify(c.fleet.get("owner"), "security_alert", "New password login to Blasto Core.")
}

// Pages

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => "&#" + char.charCodeAt(0) + ";")
const STYLE = `:root{color-scheme:light dark}body{max-width:460px;margin:6vh auto;padding:0 20px;font:16px/1.5 system-ui}
h1{margin:.25em 0}label{display:block;margin:.8em 0}
input,button{display:block;box-sizing:border-box;width:100%;padding:.7em;border:1px solid #8888;border-radius:8px;font:inherit}
button{background:#315ac6;color:white;cursor:pointer;margin:1em 0;font-weight:600}a{color:LinkText}
.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:#9b1c1c;color:#fff;border:3px solid #5c1010;border-radius:10px;font-size:1.2rem;font-weight:700;line-height:1.4}
.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:#fff;color:#9b1c1c;display:inline-flex;align-items:center;justify-content:center;font-size:1.15em;font-weight:800}
.login-error strong{font-weight:800}`
const banner = (message: string) =>
  `<div id="loginError" class="login-error" role="alert" aria-live="assertive"><span class="login-error-icon" aria-hidden="true">!</span><strong>${message}</strong></div>`

function page(lang: Language, title: Text, body: string, status = 200, cookies: string[] = [], env: TurnstileEnv = {}) {
  const text = (key: Text) => escape(t(key, lang))
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    // No form-action: browsers apply it to the redirect back to the app as well.
    "Content-Security-Policy": idpCsp(env),
  })
  for (const value of cookies) headers.append("Set-Cookie", value)
  return new Response(`<!doctype html><html lang="${lang}" dir="ltr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${text(title)}</title><style>${STYLE}</style>
<body><strong>${text("blasto_core")}</strong><h1>${text(title)}</h1>${body}`, { status, headers })
}
const hidden = (fields: Data) => Object.entries(fields)
  .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(String(value))}">`).join("")

function redirect(target: string, params: Record<string, string | undefined>, cookies: string[] = []) {
  const url = new URL(target)
  for (const [name, value] of Object.entries(params)) if (value) url.searchParams.set(name, value)
  const headers = new Headers({ Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
  for (const value of cookies) headers.append("Set-Cookie", value)
  return new Response(null, { status: 302, headers })
}

// Endpoints

const PARAMETERS = ["client_id", "redirect_uri", "response_type", "scope", "state", "nonce", "code_challenge",
  "code_challenge_method", "prompt", "surface"]

async function authorize(c: Context, request: Request, data: Data) {
  const { fleet, access, lang } = c, post = request.method === "POST"
  let cookies: string[] = []
  const text = (key: Text, values?: Record<string, string>) => escape(t(key, lang, values))
  const all = await clients(fleet, c.env)
  const client = Object.hasOwn(all, data.client_id) ? all[data.client_id] : null, uri = data.redirect_uri
  // Never redirect to an address that the client did not register.
  if (!client || !registered(client.redirect_uris, uri) || !data.state)
    return page(lang, "idp_invalid", banner(text("idp_invalid_body")), 400, [], c.env)
  const answer = (params: Record<string, string>) => redirect(uri, { ...params, state: data.state }, cookies)
  const prompts = (data.prompt ?? "").split(" "), silent = prompts.includes("none")
  const { response_type, code_challenge_method, code_challenge, prompt, surface, scope } = data
  const error = decide("authorizeRequest", { response_type, code_challenge_method, code_challenge, prompt, surface, scope })
  if (error) return answer({ error })
  const params = Object.fromEntries(PARAMETERS.filter((key) => data[key]).map((key) => [key, data[key]]))
  const form = (body: string, button: Text) => `<form method="post" action="/authorize">${hidden(params)}${body}
<button>${text(button)}</button></form>`
  const again = "/authorize?" + new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([key]) => key !== "prompt")))
  const ssoAlert = data.sso === "denied" ? t("sso_denied", lang) : data.sso === "login_required" ? t("sso_login_required", lang) :
    data.sso === "error" ? t("sso_error", lang) : ""
  const signIn = (error = false, alert = ssoAlert, status = error ? 401 : 200) => {
    const sso = fleet.get("sso"), enabled = !!sso?.sso_broker_enabled
    return page(lang, "sign_in", `<p>${text("idp_continue", { app: client.name || client.app })}</p>` +
      (alert || error ? banner(alert ? escape(alert) : text("check_your_credentials_or_sign")) : "") +
      (enabled ? `<p><a href="/api/auth/sso/start?${escape(new URLSearchParams({ next: again }).toString())}">${text("sso_sign")}</a></p>` : "") +
      form(`<label>${text("idp_login")}<input name="username" autocomplete="username" required autofocus></label>
<label>${text("password")}<input name="password" type="password" autocomplete="current-password" required></label>${widget(c.env, "authorize")}`, "sign_in"),
      status, [], c.env)
  }

  let { session } = c, { verified } = c
  if (post && data.username !== undefined) {
    const blocked = await (c.guard ?? guard)("/authorize", data, c.env, clientIp(request), new URL(c.origin).hostname, lang, "core", true)
    if (blocked) return signIn(true, t(blocked.status === 503 ? "turnstile_misconfigured" : blocked.status === 429 ? "too_many_attempts" : "turnstile_failed", lang), blocked.status)
    const user = await authenticate(fleet, data.username, data.password)
    if (!user) return signIn(true)
    const started = await startSession(fleet, user.id, ["pwd"], session)
    session = started.session
    cookies.push(started.cookie)
    signInAlert(c, user)
  } else if (prompts.includes("login") && !post) return signIn()
  else if (!session && c.caller?.kind === "session") {
    // Another way in, such as the identity broker, that has no session of its own here yet.
    const value = sessionCookie(request) ?? "", parent = value.startsWith("sso.") ? await digest(value) : undefined
    const bridged = parent && Object.values(sessions(fleet)).find((s) => s.sso === parent)
    const started = bridged ? null : await startSession(fleet, c.caller.user.id, parent ? ["fed"] : [], null, parent)
    session = bridged || started!.session
    if (started && !parent) cookies.push(started.cookie)
  }
  if (!session) return silent ? answer({ error: "login_required" }) : signIn()

  const user = access.users()[session.user_id], denied = !appAccess(user, client.app).allowed
  if (denied && silent) return answer({ error: "access_denied" })
  if (denied)
    return page(lang, "idp_denied", banner(text("idp_denied_body", { user: user.username || user.email!, app: client.name || client.app })) +
`<p><a href="/">${text("idp_back")}</a></p><form method="post" action="/logout">
${hidden({ post_logout_redirect_uri: c.origin + again })}<button>${text("sign_out")}</button></form>`, 403, cookies, c.env)

  const grant = grantKind(client), node = grant === "session"
  let status = access.status(user, verified), wrong = false
  if (!status.permitted && post && data.mfa_code) {
    const factor = await secondFactor(c, user, data.mfa_code)
    wrong = !factor
    if (factor) {
      verified = await hash(factor.mfa_token)
      status = access.status(access.users()[user.id], verified)
      cookies.push(setCookie(MFA_COOKIE, factor.mfa_token, 43200))
    }
  }
  if (status.verified && status.permitted && !session.amr.includes("mfa")) {
    const all = sessions(fleet), current = all[session.sid]
    if (current) fleet.put("idp_sessions", { ...all, [session.sid]: { ...current, amr: [...current.amr, "mfa"] } })
  } else if (allows("asksFactor", { permitted: status.permitted, grant, resolved: !!resolve(c, session.sid, client.app) })) {
    if (silent) return answer({ error: "interaction_required" })
    const totp = status.enrolled && user.mfa.some((method) => method.type === "totp" && status.accepted_methods.includes("totp"))
    return page(lang, "idp_mfa", (wrong ? banner(text("idp_mfa_wrong")) : "") + (totp
      ? form(`<label>${text("idp_mfa_code")}<input name="mfa_code" inputmode="numeric" autocomplete="one-time-code" required autofocus></label>`, "sign_in")
      : `<p>${text("idp_mfa_body")}</p><p><a href="/">${text("idp_back")}</a></p>`), wrong ? 401 : 403, cookies, c.env)
  }

  const code = random(), key = await digest(code)
  if (!resolve(c, session.sid, client.app)) return silent ? answer({ error: "login_required" }) : signIn()
  fleet.put("idp_codes", { ...live(fleet, "idp_codes"), [key]: {
    sid: session.sid, client_id: client.client_id, redirect_uri: uri, code_challenge: data.code_challenge, nonce: data.nonce,
    surface: data.surface || "web", expires: seconds() + CODE_S, proof: node && status.verified ? verified : "",
  } })
  // The app keeps this session for seven days, so the browser does too. This replaces a cookie from signing in just now.
  const renewed = await extendSession(fleet, session.sid, true)
  if (renewed) cookies = [...cookies.filter((value) => !value.startsWith(SESSION_COOKIE + "=")), renewed]
  return answer({ code })
}

// The PKCE verifier stays here. The policy gets only its length and whether it uses allowed characters.
function verifierShape(value: unknown) {
  const verifier = String(value ?? "")
  return { length: verifier.length, charset: /^[A-Za-z0-9_.~-]+$/.test(verifier) }
}

async function token(c: Context, request: Request, data: Data) {
  const { fleet } = c, calling = await callingClient(c, request, data), client = calling?.client
  if (!calling || !client || (!client.public && !calling.proven)) return fail("invalid_client", 401)
  if (data.grant_type === "authorization_code") {
    const key = await digest(String(data.code)), challenge = await digest(String(data.code_verifier))
    const codes = live(fleet, "idp_codes"), grant = codes[key]
    if (!grant) return fail("invalid_grant")
    // Any attempt spends the code. No await between reading and removing it.
    delete codes[key]
    fleet.put("idp_codes", codes)
    if (grant.client_id !== client.client_id || grant.redirect_uri !== data.redirect_uri ||
        !allows("codeVerifier", verifierShape(data.code_verifier)) || !equal(challenge, grant.code_challenge)) return fail("invalid_grant")
    if (grantKind(client) === "session")
      return await nodeSession(c, String(grant.sid), String(grant.proof ?? "")) ?? fail("invalid_grant")
    return await issue(c, client, grant as Grant & Data) ?? fail("invalid_grant")
  }
  if (data.grant_type === "refresh_token") {
    const key = await digest(String(data.refresh_token)), grants = live(fleet, "idp_refresh"), grant = grants[key]
    if (!grant || grant.client_id !== client.client_id) return fail("invalid_grant")
    delete grants[key]
    fleet.put("idp_refresh", grants)
    return await issue(c, client, grant as Grant & Data) ?? fail("invalid_grant")
  }
  if (data.grant_type !== "password") return fail("unsupported_grant_type")
  if (mode(c.env) !== "disabled") {
    const blocked = await (c.guard ?? guard)("/token", data, c.env, clientIp(request), new URL(c.origin).hostname, c.lang, "core", true)
    if (blocked) return blocked
  }
  if (client.public || !calling.proven) return fail("unauthorized_client")
  if (data.surface && !(typeof data.surface === "string" && holds("appSurface", data.surface))) return fail("invalid_request")
  const user = await authenticate(fleet, data.username || data.email, data.password)
  if (!user) return fail("invalid_grant")
  const access = appAccess(user, client.app)
  if (!access.allowed) return fail("access_denied", 403)
  const factor = data.mfa_code ? await secondFactor(c, user, String(data.mfa_code)) : null
  if (!factor?.status.permitted && !c.access.status(user, "").permitted) return fail("mfa_required", 403)
  const { session } = await startSession(fleet, user.id, factor ? ["pwd", "mfa"] : ["pwd"])
  const issued = await issue(c, client, { sid: session.sid, client_id: client.client_id, surface: data.surface || "web" },
    { sid: session.sid, user: profile(fleet, user), app: client.app, role: access.role, permissions: access.permissions })
  if (!issued) return fail("invalid_grant")
  signInAlert(c, user)
  return issued
}

async function userinfo(c: Context, request: Request) {
  const bearer = request.headers.get("Authorization")?.match(/^Bearer +(\S+)$/i)?.[1]
  const token = bearer ? await verify(c.fleet, bearer, "access") : null
  const found = token && resolve(c, token.sid, token.app)
  if (!found || found.user.id !== token.sub)
    return json({ error: "invalid_token" }, 401, { "WWW-Authenticate": 'Bearer error="invalid_token"' })
  return json(claims(c, found, token.surface || "web"))
}

async function introspect(c: Context, request: Request, data: Data) {
  return answerIntrospection(data, await callingClient(c, request, data), token => verify(c.fleet, token, "access"), (sid, app) => {
    const found = resolve(c, sid, app)
    return found && { found, current: profile(c.fleet, found.user), owner: c.fleet.get("owner") }
  })
}

type IntrospectionProfile = { found: Resolved; current: UserProfile; owner: OwnerEmail | null }
async function answerIntrospection(data: Data, calling: Awaited<ReturnType<typeof proveClient>>,
    verifyToken: (token: unknown) => Promise<Data | null>,
    load: (sid: unknown, app: string) => IntrospectionProfile | null | Promise<IntrospectionProfile | null>) {
  if (!calling?.proven) return fail("invalid_client", 401)
  const jwt = String(data.token).includes("."), token = jwt ? await verifyToken(data.token) : null
  const app = data.app || calling.client?.app || token?.app || "core"
  const saved = jwt && !token ? null : await load(token?.sid ?? data.token, String(app))
  if (!saved || (token && token.sub !== saved.found.user.id)) return json({ active: false })
  const { found, current, owner } = saved, { username, email, display_name } = current
  return json({ active: true, ...sessionClaims(found, token?.surface || "web", current, owner), username, email, display_name,
    ...(token ? { client_id: token.azp, iss: token.iss, iat: token.iat, exp: token.exp } : { exp: found.session.expires }) })
}

/** Indexed reads used by the database route. The session lookup includes all state used to compute live claims. */
export interface IntrospectionReads {
  client(id: string): Promise<Client | null>
  key(): Promise<VerificationKey | null>
  session(sid: string): Promise<{
    session: Session; user: User; owner: OwnerEmail | null; policy: Data | null; theme?: string
  } | null>
}

/** The database version reads only the requested records and never creates a signing key. */
export async function introspectIndexed(env: Env, service: boolean, read: IntrospectionReads, request: Request) {
  if (ask("idpRoute", request.method + " " + new URL(request.url).pathname) === "method") return fail("invalid_request", 405)
  let data: Data
  try {
    data = await parameters(request)
  } catch {
    return fail("invalid_request")
  }
  const calling = await proveClient(request, data, service, async id => {
    if (typeof id !== "string") return null
    const saved = await read.client(id)
    if (saved) return saved
    const all = { ...BUILTIN, ...await configured(env) }
    return Object.hasOwn(all, id) ? all[id] : null
  })
  return answerIntrospection(data, calling, async token => {
    const key = await read.key()
    return key && verifySigned(key, token, "access")
  }, async (sid, app) => {
    if (typeof sid !== "string") return null
    const saved = await read.session(sid)
    if (!saved) return null
    const { session, user, owner, policy, theme } = saved
    const found = resolveApp(session, user, app, () => enforceMfaPolicy(user, resolvePolicy(policy)))
    return found && { found, current: userProfile(user, owner?.email, theme), owner }
  })
}

async function revoke(c: Context, data: Data) {
  const value = String(data.token)
  const sid = value.includes(".") ? (await verify(c.fleet, value, "access", true))?.sid
    : live(c.fleet, "idp_refresh")[await digest(value)]?.sid ?? value
  endSessions(c.fleet, (session) => session.sid === sid)
  return json({ ok: true })
}

async function logout(c: Context, request: Request, data: Data) {
  const post = request.method === "POST", { fleet } = c, uri = data.post_logout_redirect_uri
  // Another site may send people here with a link, but may not post with their cookie.
  const trusted = !post || request.headers.get("Origin") === c.origin
  const hint = data.id_token_hint ? (await verify(fleet, data.id_token_hint, "id", true))?.sid : undefined
  const value = trusted ? sessionCookie(request) ?? "" : "", parent = value.startsWith("sso.") ? await digest(value) : ""
  const ending = [data.sid, hint, trusted ? c.session?.sid : undefined]
  const all = await clients(fleet, c.env)
  endSessions(fleet, (session) => ending.includes(session.sid) || (!!parent && session.sso === parent))
  if (parent) {
    const { [parent]: _, ...rest } = fleet.get("sso_sessions") ?? {}
    fleet.put("sso_sessions", rest)
  }
  const known = Object.values(all).some((client) => registered(client.post_logout_redirect_uris, uri))
  const local = typeof uri === "string" && !!parseUrl(uri) && new URL(uri).origin === c.origin
  const response = post && request.headers.get("Content-Type")?.startsWith("application/json") ? json({ ok: true })
    : redirect(known || local ? uri : c.origin + "/", known ? { state: data.state } : {})
  if (!trusted) return response
  response.headers.append("Set-Cookie", setCookie(MFA_COOKIE, "", 0))
  return clearSession(response)
}

function configuration(c: Context) {
  const base = issuer(c.env, c.origin)
  return Response.json({
    issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token",
    userinfo_endpoint: base + "/userinfo", jwks_uri: base + JWKS, introspection_endpoint: base + "/introspect",
    revocation_endpoint: base + "/revoke", end_session_endpoint: base + "/logout",
    response_types_supported: ["code"], response_modes_supported: ["query"], subject_types_supported: ["public"],
    grant_types_supported: ["authorization_code", "refresh_token", "password"], code_challenge_methods_supported: ["S256"],
    id_token_signing_alg_values_supported: ["RS256"], scopes_supported: ["openid", "profile", "email", "offline_access"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    prompt_values_supported: ["none", "login"], backchannel_logout_supported: true, backchannel_logout_session_supported: true,
  }, { headers: { "Cache-Control": "public, max-age=300" } })
}

// String parameters of a query, form or JSON object. A repeated parameter is ambiguous, so it is refused.
async function parameters(request: Request): Promise<Data> {
  const type = request.headers.get("Content-Type") ?? "", body = request.method === "POST" ? await request.text() : ""
  if (type.startsWith("application/json")) {
    const data = JSON.parse(body || "{}")
    check(data && typeof data === "object" && Object.values(data).every((value) => typeof value === "string"))
    return data
  }
  const values = request.method === "POST" ? new URLSearchParams(body) : new URL(request.url).searchParams
  const names = [...values.keys()]
  check(new Set(names).size === names.length)
  return Object.fromEntries(values)
}

export async function route(c: Context, request: Request): Promise<Response> {
  const { pathname } = new URL(request.url), post = request.method === "POST"
  const endpoint = ask("idpRoute", request.method + " " + pathname)
  if (endpoint === "method") return fail("invalid_request", 405)
  try {
    if (endpoint === "configuration") return configuration(c)
    if (endpoint === "keys") {
      const { kid, publicJwk } = await signingKey(c.fleet)
      return Response.json({ keys: [{ ...publicJwk, kid, use: "sig", alg: "RS256" }] },
        { headers: { "Cache-Control": "public, max-age=300" } })
    }
    if (endpoint === "userinfo") return await userinfo(c, request)
    if (endpoint === "authorize" && post && request.headers.get("Origin") !== c.origin) return fail("invalid_request", 403)
    const data = await parameters(request)
    if (endpoint === "authorize") return await authorize(c, request, data)
    if (endpoint === "token") return await token(c, request, data)
    if (endpoint === "introspect") return await introspect(c, request, data)
    return await (endpoint === "revoke" ? revoke(c, data) : logout(c, request, data))
  } catch (error) {
    // A policy runtime failure is a service failure, not an invalid request.
    c.propagate?.(error)
    if (isBlastoRuntimeError(error)) throw error
    return fail("invalid_request")
  }
}

/** Client and session management for callers that authorize() let through. */
export async function manage(c: Context, method: string, path: string, data: Data) {
  const { fleet } = c, [kind, id] = path.split("/").slice(4)
  if (kind === "sessions") {
    const users = c.access.users()
    const list = await Promise.all(Object.values(sessions(fleet)).map(async (s) => ({ session: s, id: await digest(s.sid) })))
    if (method === "GET" && !id) return json({ sessions: list.filter(({ session }) => liveSession(fleet, session.sid))
      .map(({ session: { sid, user_id, auth_time, expires, amr }, id }) => ({ id, user_id, username: users[user_id].username,
        email: users[user_id].email, auth_time, expires, amr, current: sid === c.session?.sid }))
      .sort((a, b) => b.auth_time - a.auth_time) })
    const found = id && list.find((item) => item.id === id || item.session.sid === id)
    if (method !== "DELETE" || !found) return json({ error: "Not found" }, 404)
    endSessions(fleet, (session) => session.sid === found.session.sid)
    return json({ ok: true })
  }
  const preset = await configured(c.env)
  const view = (item: Client) => {
    const { secret_hash, ...client } = item
    return { ...client, has_secret: !!secret_hash, configured: Object.hasOwn(preset, client.client_id),
      builtin: item === BUILTIN[client.client_id] }
  }
  const saved: Record<string, Client> = fleet.get("idp_clients") ?? {}, all: Record<string, Client> = { ...preset, ...saved }
  const guard = (app?: string) => {
    if (app === "admin" && c.caller?.user.core_role !== "owner") throw new Refused("Only an owner can change this client")
  }
  if (method === "GET" && !id) return json({ clients: Object.values({ ...BUILTIN, ...all }).map(view) })
  if (method === "POST" && !id) {
    const { rotate_secret = false, ...fields } = data
    check(typeof fields.client_id === "string" && typeof rotate_secret === "boolean", "Invalid client ID")
    // A built-in client is replaced as a whole, never merged.
    const old = Object.hasOwn(all, fields.client_id) ? all[fields.client_id] : undefined
    const known = ["client_id", "app", "name", "redirect_uris", "post_logout_redirect_uris", "backchannel_logout_uri", "public",
      "client_secret"]
    const given = Object.fromEntries(Object.entries(fields).filter(([key]) => known.includes(key)))
    const next: Data = { ...old, ...given }
    if (next.public) delete next.secret_hash
    else if (next.client_secret === undefined && (rotate_secret || !next.secret_hash)) next.client_secret = random()
    guard(old?.app)
    guard(next.app)
    const made = await client(next)
    fleet.put("idp_clients", { ...fleet.get("idp_clients"), [made.client_id]: made })
    return json({ ...view(made), ...(next.client_secret !== undefined && { client_secret: next.client_secret }) })
  }
  if (method === "DELETE" && id && Object.hasOwn(all, id)) {
    guard(all[id].app)
    if (!Object.hasOwn(saved, id)) throw new Refused("This client is set in SSO_APP_CLIENTS", 409)
    delete saved[id]
    fleet.put("idp_clients", saved)
    return json({ ok: true })
  }
  if (method === "DELETE" && id && Object.hasOwn(BUILTIN, id)) throw new Refused("This client is built in to Core", 409)
  return json({ error: "Not found" }, 404)
}

export interface LogoutRequest { url: string; logout_token: string }

/** Prepare signed notifications without contacting the apps. */
export async function logoutRequests(fleet: Fleet, env: Env, origin: string,
                                     ended: Pick<Session, "sid" | "user_id">[]): Promise<LogoutRequest[]> {
  const targets = Object.values(await clients(fleet, env)).filter((client) => client.backchannel_logout_uri)
  const requests = await Promise.allSettled(ended.flatMap(({ sid, user_id }) => targets.map(async (client) => {
    const iat = seconds()
    const logout_token = await sign(fleet, { iss: issuer(env, origin), sub: user_id, aud: client.client_id,
      azp: client.client_id, sid, jti: random(), iat, exp: iat + 120, events: { [LOGOUT_EVENT]: {} } }, "logout+jwt")
    return { url: client.backchannel_logout_uri!, logout_token }
  })))
  return requests.flatMap(request => request.status === "fulfilled" ? [request.value] : [])
}

/** Best-effort delivery. Apps also check the session with Core. */
export async function sendLogoutRequests(requests: LogoutRequest[]) {
  const attempts = await Promise.allSettled(requests.map(({ url, logout_token }) =>
    fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ logout_token }) })))
  return attempts.map(attempt => attempt.status === "fulfilled" ? attempt.value.status : 0)
}

export async function notifyLogout(fleet: Fleet, env: Env, origin: string, ended: Session[]) {
  await sendLogoutRequests(await logoutRequests(fleet, env, origin, ended))
}
