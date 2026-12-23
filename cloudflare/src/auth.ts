import { failure as signupFailure, redeem, type SignupEnv } from "./signup"
import type { Language } from "./languages"
import { address, issue, type MailState, type Notify } from "./email"
import type { Fleet } from "./fleet"

export const equal = (a: string, b: string) => {
  let diff = a.length ^ b.length
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
export async function hash(token: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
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
    if (header.alg !== "RS256" || !header.kid || claims.iss !== issuer ||
        !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(config.aud) ||
        !Number.isFinite(claims.exp) || claims.exp <= now ||
        ("nbf" in claims && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
        claims.email.toLowerCase() !== config.email.toLowerCase()) return false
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
  } catch {
    return false
  }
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
  if (github && !(github.id && github.user && github.secret)) throw Error()
  if (access && (!access.aud || !access.email ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(access.domain))) throw Error()
  return { github, access }
}

const fail = (status: number) => new Response(null, { status })
const success = (value: string) => Response.json({}, {
  headers: { "Set-Cookie": setCookie(SESSION_COOKIE, value, 86400), "Cache-Control": "no-store" },
})

export async function account(fleet: Fleet, owner: Owner | null, path: string, method: string, data: Data,
                              signed: boolean, admin: boolean, setupToken?: string, legacy = false, notify?: Notify,
                              env: SignupEnv = {}, lang: Language = "en") {
  if (method === "GET" && path === "/api/auth/me" && admin)
    return Response.json({ authenticated: true, login: signed ? owner?.username : null })
  if (method === "GET" && path === "/api/auth/settings" && signed && owner) {
    const { username, github, access, token } = owner
    return Response.json({ username, github: github && { id: github.id, user: github.user }, access, token: !!token },
      { headers: { "Cache-Control": "no-store" } })
  }
  if (method !== "POST") return fail(401)
  // Recheck after asynchronous crypto. No await between comparison and SQLite write.
  const save = (next: Owner) => {
    if (JSON.stringify(fleet.get("owner")) !== JSON.stringify(owner)) return false
    fleet.put("owner", next)
    return true
  }
  if (path === "/auth/logout") return clearSession(Response.json({}, { headers: { "Cache-Control": "no-store" } }))
  let inviteCode = ""
  if (path === "/auth/setup") {
    if (owner) return fail(409)
    if (!setupToken && legacy) return fail(401)  // previously GitHub-protected: set CORE_API_TOKEN to claim it
    if (setupToken && (typeof data.setup_token !== "string" || !equal(data.setup_token, setupToken))) return fail(401)
    const raw = data.invite_code || data.inviteCode
    inviteCode = typeof raw === "string" ? raw.trim().toUpperCase() : ""
    if (!inviteCode) return signupFailure(400, "INVITE_REQUIRED", lang, "signup_required")
  } else if (path === "/auth/login") {
    if (!owner || owner.username !== data.username ||
        !equal(await passwordHash(data.password, owner.salt), owner.password)) return fail(401)
    notify?.(owner, "security_alert", "New password login to Blasto Core.")
    return success(await session(owner))
  } else if (!signed || !owner) return fail(401)
  else if (path === "/api/auth/providers") {
    if (!save({ ...owner, ...providers(data, owner) })) return fail(409)
    fleet.put("gh_flow", null)
    return Response.json({})
  } else if (path === "/api/auth/token") {
    const token = data.revoke ? null : random(32)
    if (!save({ ...owner, token: token ? await hash(token) : undefined })) return fail(409)
    return Response.json({ token }, { headers: { "Cache-Control": "no-store" } })
  } else if (path !== "/api/auth/password" ||
      !equal(await passwordHash(data.current, owner.salt), owner.password)) return fail(403)
  const username = data.username.trim(), salt = random(16)
  if (!username) return fail(400)
  const next: Owner = { ...(owner || providers(data, null)), username, salt, key: random(32),
    password: await passwordHash(data.password, salt) }
  let verification
  if (!owner) {
    next.email = address(data.email) || address(username) || address(next.access?.email)
    const error = await redeem(env, inviteCode, username, next.email || "", lang)
    if (error) return error
    if (next.email) verification = await issue(next, "email_verification")
  } else {
    delete next.password_reset
    if (!next.email && address(data.email)) {
      next.email = address(data.email)
      verification = await issue(next, "email_verification")
    }
  }
  if (!save(next)) return fail(409)
  fleet.put("gh_flow", null)
  if (verification) {
    if (!owner) notify?.(next, "welcome_signup", "Your workspace is ready. Open Settings to finish setup.")
    notify?.(next, "email_verification", verification)
  }
  if (owner) notify?.(next, "security_alert", "Your Blasto Core password changed.")
  return success(await session(next))
}


// An older deployment protected by GitHub sign-in through environment variables.
export const legacyGithub = (env: { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string; ALLOWED_GITHUB_USERS?: string }) =>
  !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.ALLOWED_GITHUB_USERS)
