// Who is calling, what they may do, and their second factor. Keep in sync with blasto_node/access.py.
import { credentials, endSessions, equal, hash, passwordHash, setCookie, startSession } from "./auth"
import type { Fleet } from "./fleet"
import { tenantRoute } from "./tenants"
import * as mfa from "./mfa"
import {
  APP_ID, APP_ROLES, OWNER_ID, PERMISSIONS, PROJECT_ROLES, Refused, appAccess, appGrants, backfillOwnerApps, check,
  deleteUser, hasPermission, permissions, requirePermission, saveUser, usersOf, type User, type Users,
} from "./rbac"

type Data = Record<string, any>

const THEMES = ["system", "light", "dark"]
export const THEME_PATH = "/api/profile/theme"
export const isTheme = (value: unknown): value is string => typeof value === "string" && THEMES.includes(value)
export const userPreferences = (fleet: Fleet, id: string): Data => {
  const saved = fleet.get("user_preferences") ?? {}
  return Object.hasOwn(saved, id) ? saved[id] : {}
}
export const userTheme = (fleet: Fleet, id: string): string => userPreferences(fleet, id).theme_preference ?? "system"
export function savePreference(fleet: Fleet, id: string, values: Data) {
  fleet.put("user_preferences", { ...fleet.get("user_preferences"), [id]: { ...userPreferences(fleet, id), ...values } })
}
/** Share the choice with every Blasto app on this domain. The page script reads it, so it is not HttpOnly. */
export function themeCookie(theme: string, { hostname, protocol }: URL) {
  const shared = hostname === "blasto.dev" || hostname.endsWith(".blasto.dev")
  return "blasto_theme_preference=" + theme + "; Path=/; Max-Age=31536000; SameSite=Lax" +
    (shared ? "; Domain=.blasto.dev" : "") + (protocol === "https:" ? "; Secure" : "")
}

export const MFA_COOKIE = "blasto_core_mfa"
const CHALLENGE_S = 300, SESSION_S = 43200, MAX_FAILURES = 5, LOCK_S = 300

export interface Caller {
  user: User
  kind: "service" | "session" | "token" // installation bearer, browser or SSO session, or personal bearer
}
interface Challenge {
  user: string
  purpose: string
  type?: string
  expires: number
  challenge?: string
  secret?: string
  algorithm?: string
}
type Challenges = Record<string, Challenge>
type Sessions = Record<string, { user: string; method: string; expires: number }>

const seconds = () => Date.now() / 1000
const timestamp = () => new Date().toISOString()
const live = <T extends { expires: number }>(items: Record<string, T>) =>
  Object.fromEntries(Object.entries(items).filter(([, v]) => v.expires > seconds()))
const json = (data: unknown, status = 200, header = "") => Response.json(data, {
  status, headers: { "Cache-Control": "no-store", ...(header ? { "Set-Cookie": header } : {}) },
})
const missing = () => json({ error: "Not found" }, 404)

const publicMethod = ({ secret, public_key, last_counter, ...method }: mfa.Method) => method
const publicUser = ({ mfa: methods, token, token_surface, failures, password, salt, ...user }: User) =>
  ({ ...user, apps: appGrants(user as User), has_token: !!token, has_password: user.id === OWNER_ID || !!password,
    mfa_methods: methods.map(publicMethod) })

/** Who a user is and the role they have in each app they may open. */
export function profile(fleet: Fleet, user: User) {
  const apps: Record<string, string> = {}
  for (const app of Object.keys({ ...APP_ROLES, ...user.apps })) {
    const access = appAccess(user, app)
    if (access.allowed) apps[app] = access.role
  }
  const email: string | null = user.email ?? (user.id === OWNER_ID ? fleet.get("owner")?.email : null) ?? null
  return { id: user.id, username: user.username, email, display_name: user.display_name, core_role: user.core_role, apps,
    permissions: permissions(user), theme_preference: userTheme(fleet, user.id) }
}

// Managers who are not owners may not hand out or take over access they do not have themselves.
function guard(caller: User, before: User | undefined, after: User) {
  if (caller.core_role === "owner") return
  const held = permissions(caller)
  const operator = (user?: User) => JSON.stringify(appAccess(user && { ...user, active: true }, "admin"))
  const core = (user?: User) => appAccess(user && { ...user, active: true }, "core").permissions
  if (after.core_role === "owner" || operator(before) !== operator(after))
    throw new Refused("Only an owner can change this access")
  if (core(after).some((p) => PERMISSIONS.includes(p) && !held.includes(p) && !core(before).includes(p)))
    throw new Refused("You cannot grant a permission you do not have")
}
function protect(caller: User, target: User) {
  if (caller.core_role === "owner" || caller.id === target.id) return
  const held = permissions(caller), core = appAccess({ ...target, active: true }, "core").permissions
  if (appAccess({ ...target, active: true }, "admin").allowed || core.some((p) => PERMISSIONS.includes(p) && !held.includes(p)))
    throw new Refused("Only an owner can change this user's credentials")
}

function label(value: unknown) {
  check(typeof value === "string" && value.trim() && value.trim().length <= 100 && !/\p{Cc}/u.test(value), "Invalid label")
  return value.trim()
}

// The project and permissions a request needs. Permissions are null for owner-only requests.
function needs(method: string, path: string, pid: string): [string, string[] | null] {
  const read = method === "GET", [area, key, action] = path.split("/").slice(2), route = path.slice(5)
  const tasks = read ? ["tasks:read", "project:read"] : ["tasks:write", "project:write"]
  if (area === "v1" && key === "schedules") return [pid, tasks.slice(0, 1)] // Project checked per schedule.
  if (area === "trust" || path.startsWith("/api/v1/core-safety/bundles/")) return [pid, ["fleet:manage"]]
  if (area === "admin" && key === "sso" && ["clients", "sessions"].includes(action)) return [pid, ["settings:write"]]
  if (["rbac/roles", "rbac/check", "auth/me"].includes(route)) return [pid, []]
  if (route === "mfa/policy") return [pid, read ? [] : ["mfa:policy"]]
  if (area === "ai" && key === "keys" && action === "user") return [pid, ["settings:read"]]
  if (route === "ai/models" && read) return [pid, ["settings:read"]]
  if (route === "connections/context" && read) return [pid, tasks]
  if (["connections", "secrets"].includes(area)) return [pid, ["settings:write"]]
  if (["config", "voice-models", "update"].includes(area)) return [pid, [read ? "settings:read" : "settings:write"]]
  if (read && (route === "tenants/me" || route === "projects/shared")) return [pid, []]
  if (area === "projects" && key && action === "shares") return [key, ["project:manage"]]
  if (route === "projects") return [pid, [read ? "tasks:read" : "settings:write"]]
  if (area === "projects" && key && action === undefined) return [key, ["project:manage"]]
  if (route === "nodes" && read) return [pid, ["tasks:read"]]
  if (["nodes", "control", "sync"].includes(area)) return [pid, ["fleet:manage"]]
  if (route === "review" || route === "github/pulls/merge" || route === "github/pulls/link") return [pid, ["tasks:write", "project:approve"]]
  if (["state", "events", "jobs", "tasks", "github"].includes(area)) return [pid, tasks]
  return [pid, null]
}

export class Access {
  constructor(private fleet: Fleet) {}

  users(): Users {
    backfillOwnerApps(this.fleet)
    return usersOf(this.fleet)
  }

  private save(users: Users) {
    this.fleet.put("users", users)
  }

  /** The caller, or null for workers and strangers. digest is empty without a bearer token. */
  identify(digest: string, service: boolean, session: boolean): Caller | null {
    const users = this.users()
    if (service || session) return { user: users[OWNER_ID], kind: service ? "service" : "session" }
    const user = digest && Object.values(users).find((u) => u.active && u.token === digest)
    return user ? { user, kind: "token" } : null
  }

  private policy() {
    return mfa.resolvePolicy(this.fleet.get("mfa_policy"))
  }

  /** Apply the policy to a user and the digest of the MFA session token they sent. */
  status(user: User, verified: string) {
    const sessions: Sessions = this.fleet.get("mfa_sessions") ?? {}
    const found = verified && Object.hasOwn(sessions, verified) ? sessions[verified] : null
    const method = found && found.user === user.id && found.expires > seconds() &&
      user.mfa.find((m) => m.id === found.method)?.id
    return { ...mfa.enforceMfaPolicy(user, this.policy(), method || null), verified: !!method }
  }

  /** Throw Refused unless the caller passed MFA, where it applies, and holds the permissions needed.
   * MFA is optional by default. Trust, Vibe and owner or admin calls proceed when the saved policy
   * does not require a second factor, including when the user has not enrolled. */
  authorize({ user, kind }: Caller, method: string, path: string, pid: string, verified: string) {
    const status = this.status(user, verified), own = "/api/users/" + user.id + "/mfa"
    // How a caller completes MFA must work before it. Only the first method needs no proof of an earlier one.
    const open = method === "GET" ? ["/api/mfa/policy", "/api/auth/me", own].includes(path)
      : method === "POST" && ([own + "/challenge", own + "/verify"].includes(path) ||
          (path === own && (status.verified || !user.mfa.length)))
    if (kind !== "service" && !status.permitted && !open) throw new Refused("MFA required", 403, { mfa: status })
    if (path === "/api/users" || path.startsWith("/api/users/")) return // handle() decides per user
    if (path === THEME_PATH || (method === "GET" && (path === "/api/help/docs" || path === "/api/app-switcher")) ||
        (method === "POST" && (path === "/api/help/ask" || path === "/api/auth/sso/link/confirm"))) return
    const [project, needed] = needs(method, path, pid)
    if (!needed && user.core_role !== "owner") throw new Refused("Only an owner can do this")
    for (const permission of needed ?? []) requirePermission(user, permission, project)
  }

  static handles = (path: string) => /^\/api\/(?:users(?:\/.*)?|rbac\/(?:roles|check)|mfa\/policy|auth\/me)$/.test(path)

  /** Serve the users, RBAC and MFA endpoints. */
  async handle(caller: Caller, method: string, path: string, d: Data, origin: string, verified: string) {
    const { user } = caller
    if (method === "GET" && path === "/api/auth/me")
      return json({ authenticated: true, login: caller.kind === "session" ? user.username : null,
        user: profile(this.fleet, user) })
    if (method === "GET" && path === "/api/rbac/roles")
      return json({ ...APP_ROLES, apps: APP_ROLES, project: PROJECT_ROLES, permissions: PERMISSIONS })
    if (method === "POST" && path === "/api/rbac/check") {
      const user_id: string = d.user_id || user.id, { app, permission, project = null } = d
      if (user_id !== user.id) requirePermission(user, "users:manage")
      const users = this.users(), target = Object.hasOwn(users, user_id) ? users[user_id] : undefined
      if (app !== undefined) {
        check(typeof app === "string" && APP_ID.test(app) && ["string", "undefined"].includes(typeof permission), "Invalid app")
        const { allowed, role, permissions, scopes } = appAccess(target, app)
        return json({ allowed: permission === undefined ? allowed : permissions.includes(permission), user_id, app,
          permission: permission ?? null, project, role, permissions, scopes })
      }
      return json({ allowed: hasPermission(target, permission, project), user_id, permission, project,
        permissions: permissions(target, project) })
    }
    if (path === "/api/mfa/policy" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") this.fleet.put("mfa_policy", mfa.resolvePolicy({ ...this.policy(), ...d }))
      return json({ policy: this.policy(), status: this.status(user, verified) })
    }
    return path.startsWith("/api/users") ? this.manage(caller, method, path.split("/").slice(3), d, origin, verified)
      : missing()
  }

  private async manage(caller: Caller, method: string, parts: string[], data: Data, origin: string, verified: string) {
    const { password, current_password, ...d } = data, manage = hasPermission(caller.user, "users:manage")
    const id: string = parts.length ? parts[0] : d.id || crypto.randomUUID(), rest = parts.slice(1)
    const editing = ["POST", "PUT", "PATCH"].includes(method) && (!rest.length || rest[0] === "password")
    // Hash before loading users, so that no await splits a read from its write.
    const secret = editing && password !== undefined && (manage || id === caller.user.id) ? await credentials(password) : null
    if (secret && id === OWNER_ID) throw new Refused("Change the sign-in owner's password under Auth & Security", 409)
    const known = this.fleet.get("users")?.[id]
    const proof = secret && !manage && known?.password && typeof current_password === "string" && current_password &&
      equal(await passwordHash(current_password, known.salt), known.password) ? known.password : null
    const users = this.users()
    const own = id === caller.user.id, target = Object.hasOwn(users, id) ? users[id] : undefined
    if (!parts.length) {
      requirePermission(caller.user, "users:manage")
      if (method === "GET") return json({ users: Object.values(users).map(publicUser) })
      if (method !== "POST") return missing()
    }
    if (!manage && !(own && (method === "GET" || ["mfa", "password"].includes(rest[0]))))
      throw new Refused("Missing permission users:manage", 403, { permission: "users:manage" })
    if (method === "GET" && rest.length === 1 && rest[0] === "workspaces")
      return tenantRoute({}, method, "/api/users/" + id + "/workspaces", d, caller.user.id)!
    if (method !== "GET" && caller.user.core_role !== "owner" &&
        (d.core_role === "owner" || target?.core_role === "owner"))
      throw new Refused("Only an owner can change an owner")
    if (!parts.length) {
      if (target) throw new Refused("That user ID is taken", 409)
      const user = saveUser(users, id, d, this.fleet.projects(), timestamp())
      guard(caller.user, undefined, user)
      this.save({ ...users, [id]: { ...user, ...secret } })
      return json(publicUser({ ...user, ...secret }))
    }
    if (!target) return missing()
    if (!rest.length) {
      if (method === "GET") return json(publicUser(target))
      if (method === "PUT" || method === "PATCH") {
        const user = saveUser(users, id, d, this.fleet.projects(), timestamp())
        guard(caller.user, target, user)
        if (secret) protect(caller.user, target)
        Object.assign(user, secret)
        this.save(users)
        if (secret || !user.active) endSessions(this.fleet, (s) => s.user_id === id)
        return json(publicUser(this.users()[id]))
      }
      if (method === "DELETE") {
        deleteUser(users, id)
        this.fleet.clearAIKeys(id)
        const { [id]: _, ...preferences } = this.fleet.get("user_preferences") ?? {}
        this.fleet.put("user_preferences", preferences)
        this.save(users)
        endSessions(this.fleet, (s) => s.user_id === id)
        for (const name of ["mfa_sessions", "mfa_challenges", "sso_sessions", "sso_links", "sso_handoffs"]) {
          const items: Record<string, { user: string }> = this.fleet.get(name) ?? {}
          this.fleet.put(name, Object.fromEntries(Object.entries(items).filter(([, v]) => v.user !== id)))
        }
        return json({ ok: true })
      }
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "password") {
      check(secret, "A password is required")
      if (!manage && (!proof || proof !== target.password)) throw new Refused("Enter your current password")
      protect(caller.user, target)
      Object.assign(target, secret, { updated_at: timestamp() })
      this.save(users)
      endSessions(this.fleet, (s) => s.user_id === id)
      const renewed = own && caller.kind === "session" ? (await startSession(this.fleet, id, ["pwd"])).cookie : ""
      return json({ ok: true, has_password: !!target.password }, 200, renewed)
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "token") {
      if (id === OWNER_ID) throw new Refused("Manage the sign-in owner's token under Auth & Security", 409)
      protect(caller.user, target)
      const token = d.revoke ? null : mfa.random(32), digest = token && await hash(token)
      const latest = this.users()
      check(Object.hasOwn(latest, id))
      latest[id].token_surface = String(d.surface).trim().toLowerCase() === "carplay" ? "carplay" : null
      latest[id].token = digest
      this.save(latest)
      return json({ token })
    }
    if (rest[0] === "mfa" && rest.length < 3)
      return this.methods(caller, target, method, rest[1], d, origin, verified)
    return missing()
  }

  private async methods(caller: Caller, user: User, method: string, action: string | undefined, d: Data,
    origin: string, verified: string) {
    const policy = this.policy(), own = user.id === caller.user.id
    if (method === "GET" && !action)
      return json({ methods: user.mfa.map(publicMethod), status: this.status(user, verified) })
    if (method === "POST" && action === "challenge") return this.challenge(user, policy, d, origin)
    if (method === "POST" && (!action || action === "verify")) {
      const failures = user.failures ?? { count: 0, until: 0 }
      if (failures.until > seconds()) return json({ error: "Too many failed codes. Try again in a few minutes." }, 429)
      // Count the attempt before any await, so that parallel guesses cannot outrun the limit.
      const users = this.users(), locked = failures.count + 1 >= MAX_FAILURES
      users[user.id].failures = { count: locked ? 0 : failures.count + 1, until: locked ? seconds() + LOCK_S : 0 }
      this.save(users)
      let found: mfa.Method
      try {
        found = await (action ? this.verify(user, d, origin) : this.enroll(user, policy, d, origin))
      } catch {
        return json({ error: "That code or security key was not accepted. Try again." }, 403)
      }
      // An administrator adding a method for someone else does not become verified as them.
      if (!action && !own) return json({ method: publicMethod(found) })
      const token = mfa.random(32), digest = await hash(token), expires = seconds() + SESSION_S
      const sessions: Sessions = live<Sessions[string]>(this.fleet.get("mfa_sessions") ?? {})
      this.fleet.put("mfa_sessions", { ...sessions, [digest]: { user: user.id, method: found.id, expires } })
      return json({ method: publicMethod(found), mfa_token: token, expires_at: expires,
        status: this.status(this.users()[user.id], digest) },
        200, own && caller.kind === "session" ? setCookie(MFA_COOKIE, token, SESSION_S) : "")
    }
    const users = this.users(), latest = users[user.id], found = latest.mfa.find((m) => m.id === action)
    if (!found) return missing()
    if (method === "PATCH") {
      found.label = label(d.label)
      this.save(users)
      return json(publicMethod(found))
    }
    if (method === "DELETE") {
      const before = mfa.qualifyingMethods(latest, policy).length
      latest.mfa = latest.mfa.filter((m) => m !== found)
      const override = d.override === true && hasPermission(caller.user, "users:manage")
      if (before && !mfa.userSatisfiesMfaPolicy(latest, policy) && !override)
        throw new Refused("MFA is required, so the last accepted method cannot be removed", 409)
      this.save(users)
      return json({ ok: true })
    }
    return missing()
  }

  private challenge(user: User, policy: mfa.Policy, d: Data, origin: string) {
    const { purpose, type } = d, enroll = purpose === "enroll"
    check(enroll || purpose === "verify", "Invalid purpose")
    if (enroll) check(policy.allowed_methods.includes(type), "This MFA method is not allowed")
    else if (!user.mfa.some((m) => m.type !== "totp")) throw new Refused("No security key or passkey to verify", 409)
    const challenge_id = crypto.randomUUID(), expires = seconds() + CHALLENGE_S
    const record: Challenge = { user: user.id, purpose, type, expires }
    const result: Data = { challenge_id, expires_at: expires }
    if (enroll && type === "totp") {
      const { algorithm = "SHA1" } = d, secret = mfa.totpSecret()
      check(["SHA1", "SHA256"].includes(algorithm), "Invalid TOTP algorithm")
      Object.assign(record, { secret, algorithm })
      Object.assign(result, { secret, otpauth_uri: mfa.totpUri(secret, (user.email || user.username)!, algorithm) })
    } else {
      const challenge = record.challenge = mfa.random(32)
      result.options = enroll ? mfa.creationOptions(challenge, origin, user, type)
        : mfa.requestOptions(challenge, origin, user)
    }
    // A new challenge replaces the user's earlier one for the same purpose.
    const pending = Object.entries(live<Challenge>(this.fleet.get("mfa_challenges") ?? {}))
      .filter(([, v]) => v.user !== user.id || v.purpose !== purpose)
    this.fleet.put("mfa_challenges", { ...Object.fromEntries(pending), [challenge_id]: record })
    return json(result)
  }

  // Find a challenge, and consume it unless kept. Runs before any await, so it cannot be used twice.
  private take(user: User, id: unknown, purpose: string, keepTotp = false) {
    const pending: Challenges = this.fleet.get("mfa_challenges") ?? {}
    check(typeof id === "string" && Object.hasOwn(pending, id))
    const record = pending[id]
    check(record.user === user.id && record.purpose === purpose && record.expires > seconds())
    if (keepTotp && !record.challenge) return record
    delete pending[id]
    this.fleet.put("mfa_challenges", pending)
    return record
  }

  // State may change during crypto, so checks that depend on it run again on what is stored now.
  private finish(user: User, change: (latest: User) => mfa.Method) {
    const users = this.users()
    check(Object.hasOwn(users, user.id))
    const method = change(users[user.id])
    delete users[user.id].failures
    this.save(users)
    return method
  }

  private async enroll(user: User, policy: mfa.Policy, d: Data, origin: string) {
    // A TOTP setup stays open so that a mistyped code can be corrected.
    const record = this.take(user, d.challenge_id, "enroll", true), type = record.type!
    check(policy.allowed_methods.includes(type))
    const names: Record<string, string> = {
      totp: "Authenticator app", security_key: "Security key", passkey: "Passkey",
    }
    const base = { id: crypto.randomUUID(), type, label: label(d.label || names[type]), created_at: timestamp(),
      last_used_at: null }
    if (type === "totp") {
      const { secret, algorithm } = record
      const last_counter = await mfa.verifyTotp(secret!, d.code, { algorithm })
      check(last_counter !== null)
      this.take(user, d.challenge_id, "enroll")
      return this.finish(user, (latest) => {
        const method: mfa.Method = { ...base, secret, algorithm, last_counter }
        latest.mfa.push(method)
        return method
      })
    }
    const fields = await mfa.verifyRegistration(d.credential, record.challenge!, origin, type)
    return this.finish(user, (latest) => {
      check(latest.mfa.every((m) => m.credential_id !== fields.credential_id))
      const method: mfa.Method = { ...base, ...fields }
      latest.mfa.push(method)
      return method
    })
  }

  private async verify(user: User, d: Data, origin: string) {
    if ("code" in d) {
      for (const method of user.mfa) {
        if (method.type !== "totp" || (d.method_id ?? method.id) !== method.id) continue
        const { secret, algorithm, last_counter: last } = method
        const counter = await mfa.verifyTotp(secret!, d.code, { algorithm, last })
        if (counter === null) continue
        return this.finish(user, (latest) => {
          const m = latest.mfa.find((m) => m.id === method.id)
          check(m && counter > m.last_counter!)
          return Object.assign(m, { last_counter: counter, last_used_at: timestamp() })
        })
      }
      throw Error("Wrong code")
    }
    const record = this.take(user, d.challenge_id, "verify")
    const method = user.mfa.find((m) => m.credential_id && m.credential_id === d.credential.id)
    check(method)
    const sign_count = await mfa.verifyAssertion(d.credential, record.challenge!, origin, method)
    return this.finish(user, (latest) => {
      const m = latest.mfa.find((m) => m.id === method.id)
      check(m && (sign_count > m.sign_count! || (sign_count === 0 && m.sign_count === 0)))
      return Object.assign(m, { sign_count, last_used_at: timestamp() })
    })
  }
}
