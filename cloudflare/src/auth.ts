import { t } from "./i18n"
import type { Language } from "./languages"
import { allows, decide, holds, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { address, issue, type MailState, type Notify } from "./email"
import type { Fleet } from "./fleet"
import { OWNER_ID, backfillOwnerApps, check, usersOf, type User } from "./rbac"
import { random as randomId } from "../sso-broker/src/keys"

export const equal = (a: string, b: string) => {
  let diff = a.length ^ b.length
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
export async function hash(token: string | Uint8Array<ArrayBuffer>) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", typeof token === "string" ? new TextEncoder().encode(token) : token)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("")
}

type Data = Record<string, any>
type Access = { domain: string; aud: string; email: string }
export interface Owner extends MailState {
  username: string
  salt: string
  password: string
  key: string
  github: { id: string; secret: string; user: string } | null
  access: Access | null
  token?: string
}

const encoder = new TextEncoder()
const encode = (bits: ArrayBufferLike) => btoa(String.fromCharCode(...new Uint8Array(bits)))
const decode = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))
export const random = (size: number) => encode(crypto.getRandomValues(new Uint8Array(size)).buffer)

export function cookie(request: Request, name: string) {
  return request.headers.get("Cookie")?.split(/; */).find(c => c.startsWith(name + "="))?.slice(name.length + 1)
}

export function setCookie(name: string, value: string, age: number) {
  return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age
}

export const SESSION_COOKIE = "blasto_core"

export function sessionCookie(request: Request) {
  return cookie(request, SESSION_COOKIE) || cookie(request, "foreman")
}

export function clearSession(response: Response) {
  for (const name of [SESSION_COOKIE, "foreman"]) response.headers.append("Set-Cookie", setCookie(name, "", 0))
  return response
}

export async function session(owner: Owner, expires = String(Date.now() + 86400000)) {
  const key = await crypto.subtle.importKey("raw", decode(owner.key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(expires))
  return expires + "." + btoa(String.fromCharCode(...new Uint8Array(signature)))
}

export async function passwordHash(password: string, salt: string) {
  if (!password || typeof password !== "string") throw Error()
  // Hosted Workers cap each PBKDF2 call at 100,000 iterations.
  const params = { name: "PBKDF2", hash: "SHA-256", iterations: 100000, salt: decode(salt) }
  let input = encoder.encode(password)
  for (let round = 0; round < 6; round++) {
    const key = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"])
    input = new Uint8Array(await crypto.subtle.deriveBits(params, key, 256))
  }
  return "pbkdf2-sha256$6x100000$" + encode(input.buffer)
}

let cached: { issuer: string; expires: number; keys: (JsonWebKey & { kid: string })[] } | undefined

async function accessLogin(config: Access, assertion: string) {
  try {
    const parts = assertion.split(".")
    if (parts.length !== 3) return false
    const [header, claims] = parts.slice(0, 2).map(p => JSON.parse(new TextDecoder().decode(decode(p))))
    const issuer = "https://" + config.domain
    const now = Date.now() / 1000
    const { iss, aud, exp, nbf, email } = claims
    if (!allows("accessClaims", { alg: header.alg, kid: !!header.kid, iss, issuer, now, exp, nbf,
      aud: Array.isArray(aud) ? aud : [aud], expected_aud: config.aud,
      email: email.toLowerCase(), expected_email: config.email.toLowerCase() })) return false
    if (!cached || cached.issuer !== issuer || cached.expires <= now) {
      const res = await fetch(issuer + "/cdn-cgi/access/certs", { redirect: "manual" })
      if (!res.ok) return false
      cached = { issuer, expires: now + 300, keys: (await res.json<Data>()).keys }
    }
    const jwk = cached.keys.find(k => k.kty === "RSA" && k.kid === header.kid)
    if (!jwk) return false
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"])
    return await crypto.subtle.verify(algorithm, key, decode(parts[2]), encoder.encode(parts[0] + "." + parts[1]))
  } catch (e) {
    // A policy runtime failure is a service failure, not an invalid assertion.
    if (isBlastoRuntimeError(e)) throw e
    return false
  }
}

/** A browser or app sign-in to Core. Every app session belongs to one, so ending it signs the user out everywhere. */
export interface Session {
  sid: string
  user_id: string
  auth_time: number
  expires: number // seconds
  amr: string[]
  sso?: string // key of the identity broker session it came from
  revoked?: boolean
}
const SESSION_S = 86400
export const seconds = () => Math.floor(Date.now() / 1000)

export const sessions = (fleet: Fleet): Record<string, Session> => Object.fromEntries(
  Object.entries<Session>(fleet.get("idp_sessions") ?? {}).filter(([, s]) => s.expires > seconds() && !s.revoked))

/** The session with this ID, if it is still good and its user is active. */
export function liveSession(fleet: Fleet, sid: unknown): Session | null {
  const all = sessions(fleet), found = typeof sid === "string" && Object.hasOwn(all, sid) ? all[sid] : null
  if (!found || !usersOf(fleet)[found.user_id]?.active) return null
  return !found.sso || fleet.get("sso_sessions")?.[found.sso]?.expires > seconds() ? found : null
}

/** The session of a "<sid>.<expires>.<signature>" cookie. */
export async function cookieSession(fleet: Fleet, owner: Owner | null, request: Request) {
  const value = sessionCookie(request) ?? "", [sid, expires, signature] = value.split(".")
  if (!owner || !signature || !(Number(expires) > Date.now())) return null
  return equal(value, await session(owner, sid + "." + expires)) ? liveSession(fleet, sid) : null
}

const life = (facts: { expires: number; app: boolean; holder: boolean; broker: boolean; own?: boolean }) =>
  verdict<{ expires: number; cookie_age: number }>("sessionLife", { now: seconds(), ...facts })

/** The browser cookie of a session, or "" for an age of 0. */
const coreCookie = async (fleet: Fleet, sid: string, expires: number, age: number) =>
  age ? setCookie(SESSION_COOKIE, await session(fleet.get("owner"), sid + "." + expires * 1000), age) : ""

/** Extend a live session for app use. Returns a new cookie if this browser holds the session and needs one, or "". */
export async function extendSession(fleet: Fleet, sid: string, holder: boolean) {
  // Saved before the first await, so callers can check and extend a session in one step.
  const all = sessions(fleet), found = all[sid]
  const { expires, cookie_age } = life({ expires: found.expires, app: true, holder, broker: !!found.sso })
  fleet.put("idp_sessions", { ...all, [sid]: { ...found, expires } })
  return coreCookie(fleet, sid, expires, cookie_age)
}

/** Start a session and return it with its cookie. The same user signing in again keeps the old session. */
export async function startSession(fleet: Fleet, user_id: string, amr: string[], old?: Session | null, sso?: string,
  own = false) {
  const kept = old?.user_id === user_id ? old : null
  if (old && !kept) endSessions(fleet, (s) => s.sid === old.sid)
  const sid = kept?.sid ?? randomId()
  const { expires, cookie_age } = life({ expires: kept?.expires ?? 0, app: false, holder: true, broker: !!sso, own })
  const saved: Session = { sid, user_id, auth_time: seconds(), expires, amr, ...(sso && { sso }) }
  fleet.put("idp_sessions", { ...sessions(fleet), [sid]: saved })
  return { session: saved, cookie: await coreCookie(fleet, sid, expires, cookie_age) }
}

/** End the matching sessions with everything issued from them. fleet.ended holds them until apps are told. */
export function endSessions(fleet: Fleet, match: (session: Session) => boolean) {
  const all = Object.values(sessions(fleet)), ended = all.filter(match)
  if (!ended.length) return
  const sids = new Set(ended.map((s) => s.sid)), parents = new Set(ended.map((s) => s.sso))
  fleet.put("idp_sessions", Object.fromEntries(all.filter((s) => !sids.has(s.sid)).map((s) => [s.sid, s])))
  const drop = (name: string, gone: (key: string, item: Data) => boolean) => {
    const items: Record<string, Data> | null = fleet.get(name)
    if (items) fleet.put(name, Object.fromEntries(Object.entries(items).filter(([key, item]) => !gone(key, item))))
  }
  for (const name of ["idp_codes", "idp_refresh"]) drop(name, (_, item) => sids.has(item.sid))
  drop("sso_sessions", (key) => parents.has(key))
  ;(fleet.ended ??= []).push(...ended)
}

/** Stored fields for a new user password. null removes it. */
export async function credentials(password: unknown) {
  if (password === null) return { password, salt: null }
  check(typeof password === "string" && allows("passwordOk", password.length), "Use 8 to 1024 characters")
  const salt = random(16)
  return { password: await passwordHash(password, salt), salt }
}

/** The active user with this username or email and password. The sign-in owner wins a tie. */
export async function authenticate(fleet: Fleet, login: unknown, password: unknown): Promise<User | null> {
  const owner: Owner | null = fleet.get("owner")
  if (!owner || typeof login !== "string" || !login.trim() || typeof password !== "string" || !password) return null
  const name = login.trim().toLowerCase(), named = (value?: string | null) => value?.trim().toLowerCase() === name
  const find = () => {
    const now: Owner = fleet.get("owner"), users = usersOf(fleet)
    // The owner user record can hold a different email from the recovery email. Password reset accepts both.
    if (named(now.username) || named(now.email) || named(users[OWNER_ID].email))
      return { user: users[OWNER_ID], salt: now.salt, password: now.password }
    const user = Object.values(users).find((u) => u.id !== OWNER_ID && u.active && u.password && u.salt &&
      (named(u.username) || named(u.email)))
    return user && { user, salt: user.salt!, password: user.password! }
  }
  // Unknown names cost the same as wrong passwords.
  const found = find(), hashed = await passwordHash(password, found?.salt ?? random(16)), latest = find()
  return found && latest && latest.user.id === found.user.id && equal(hashed, latest.password) ? latest.user : null
}

export async function signedIn(owner: Owner | null, request: Request) {
  if (!owner) return false
  const value = sessionCookie(request) || ""
  const expires = value.split(".")[0]
  if (Number(expires) > Date.now() && equal(value, await session(owner, expires))) return true
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion")
  return !!(assertion && owner.access && await accessLogin(owner.access, assertion))
}

function providers(data: Data, owner: Owner | null) {
  const gh = data.github, cf = data.access
  const github = gh ? { id: gh.id.trim(), user: gh.user.trim(), secret: (gh.secret || owner?.github?.secret).trim() } : null
  const access = cf ? { domain: cf.domain.trim().toLowerCase(), aud: cf.aud.trim(), email: cf.email.trim() } : null
  // The client secret stays here. The policy only learns whether one is set.
  if (!allows("signInProviders", { github: github && { ...github, secret: !!github.secret }, access })) throw Error()
  return { github, access }
}

const fail = (status: number) => new Response(null, { status })
const success = (cookie: string) => Response.json({}, { headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } })

interface SetupEnv {
  CORE_API_TOKEN?: string
  FOREMAN_API_TOKEN?: string
  BLASTO_SETUP_CODE?: string
  BLASTO_LOCAL_MODE?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  ALLOWED_GITHUB_USERS?: string
}

// An older deployment protected by GitHub sign-in through environment variables.
export const legacyGithub = (env: SetupEnv) =>
  !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.ALLOWED_GITHUB_USERS)

/** The operator's own codes. Either one lets a person claim an instance that has no owner. */
const setupCodes = (env: SetupEnv) =>
  [env.CORE_API_TOKEN || env.FOREMAN_API_TOKEN, env.BLASTO_SETUP_CODE].map(code => code?.trim()).filter(code => !!code) as string[]

const setupFacts = (env: SetupEnv, host: string) => ({ setup_code: !!setupCodes(env).length, legacy: legacyGithub(env),
  local: env.BLASTO_LOCAL_MODE === "true" && holds("host", host) })

/** Whether claiming this instance is open, needs a code or waits for the operator to set one. */
export const setupMode = (env: SetupEnv, host: string) =>
  decide("setupMode", setupFacts(env, host)) as "open" | "code" | "missing"

/** Apps from before setup codes send the code as setup_token or as an invite code. */
function codeMatches(env: SetupEnv, data: Data) {
  const given = [data.setup_code, data.setup_token, data.invite_code, data.inviteCode]
    .flatMap(code => typeof code === "string" && code.trim() ? [code.trim()] : [])
  let found = false
  for (const code of setupCodes(env)) for (const entry of given) if (equal(entry, code)) found = true
  return found
}

export async function account(fleet: Fleet, owner: Owner | null, path: string, method: string, data: Data,
                              signed: boolean, { env = {}, host = "" }: { env?: SetupEnv, host?: string } = {}, notify?: Notify,
                              lang: Language = "en", current?: Session | null) {
  const gate = decide("accountGate", { method, path, signed, owner: !!owner,
    ...(path === "/auth/setup" && { ...setupFacts(env, host), code_matches: codeMatches(env, data) }) })
  if (gate === "settings" && owner) {
    const { username, github, access, token } = owner
    return Response.json({ username, github: github && { id: github.id, user: github.user }, access, token: !!token },
      { headers: { "Cache-Control": "no-store" } })
  }
  if (/^\d+$/.test(gate)) return fail(Number(gate))
  if (/^\d+ /.test(gate)) {
    const [status, error] = gate.split(" ")
    return Response.json({ ok: false, api_version: "1", error, message: t(error.toLowerCase() as Parameters<typeof t>[0], lang), locale: lang },
      { status: Number(status), headers: { "Cache-Control": "no-store" } })
  }
  // Recheck after asynchronous crypto. No await between comparison and SQLite write.
  const save = (next: Owner) => {
    if (JSON.stringify(fleet.get("owner")) !== JSON.stringify(owner)) return false
    fleet.put("owner", next)
    return true
  }
  if (gate === "logout" && current) endSessions(fleet, (s) => s.sid === current.sid)
  if (gate === "logout") return clearSession(Response.json({}, { headers: { "Cache-Control": "no-store" } }))
  if (gate === "login") {
    const user = await authenticate(fleet, data.username || data.email, data.password)
    if (!user || !owner) return fail(401)
    if (user.id === OWNER_ID) notify?.(owner, "security_alert", "New password login to Blasto Core.")
    return success((await startSession(fleet, user.id, ["pwd"], current)).cookie)
  } else if (gate === "setup") { // nothing else to check
  } else if (!owner) return fail(401)
  else if (gate === "providers") {
    if (!save({ ...owner, ...providers(data, owner) })) return fail(409)
    fleet.put("gh_flow", null)
    return Response.json({})
  } else if (gate === "token") {
    const token = data.revoke ? null : random(32)
    if (!save({ ...owner, token: token ? await hash(token) : undefined })) return fail(409)
    return Response.json({ token }, { headers: { "Cache-Control": "no-store" } })
  } else if (!equal(await passwordHash(data.current, owner.salt), owner.password)) return fail(403)
  const username = data.username.trim(), salt = random(16)
  if (!username) return fail(400)
  const next: Owner = { ...(owner || providers(data, null)), username, salt, key: random(32),
    password: await passwordHash(data.password, salt) }
  let verification
  if (!owner) {
    next.email = address(data.email) || address(username) || address(next.access?.email)
    if (next.email) verification = await issue(next, "email_verification")
  } else {
    delete next.password_reset
    if (!next.email && address(data.email)) {
      next.email = address(data.email)
      verification = await issue(next, "email_verification")
    }
  }
  if (!save(next)) return fail(409)
  if (!owner) backfillOwnerApps(fleet)
  fleet.put("gh_flow", null)
  if (verification) {
    if (!owner) notify?.(next, "welcome_signup", "Your workspace is ready. Open Settings to finish setup.")
    notify?.(next, "email_verification", verification)
  }
  if (owner) {
    // The new key already voids every cookie. This also ends the app sessions behind them.
    endSessions(fleet, () => true)
    notify?.(next, "security_alert", "Your Blasto Core password changed.")
  }
  return success(setCookie(SESSION_COOKIE, await session(next), SESSION_S))
}
