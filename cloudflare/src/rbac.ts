// Users, roles and permissions. Keep in sync with blasto_node/rbac.py.
import { invoke } from "./blasto-runtime"
import type { Owner } from "./auth"
import type { Fleet } from "./fleet"
import type { Method } from "./mfa"

type Data = Record<string, any>

/** What a user may do in one app. scopes carries app-specific limits, such as store IDs. */
export interface AppGrant {
  role: string
  allow?: string[]
  deny?: string[]
  scopes?: Data
  derived?: boolean
}
export interface User {
  id: string
  email: string | null
  username: string | null
  display_name: string | null
  core_role: string
  vibe_role: string
  projects: Record<string, string>
  apps?: Record<string, AppGrant>
  active: boolean
  created_at: string | null
  updated_at: string | null
  mfa: Method[]
  token?: string | null
  token_surface?: string | null
  failures?: { count: number; until: number }
  password?: string | null
  salt?: string | null
}
export type Users = Record<string, User>

export const OWNER_ID = "owner" // the account that signs in to the dashboard

const core = ["tasks:read", "tasks:write", "settings:read", "settings:write", "fleet:manage", "users:manage", "mfa:policy"]
const vibe = ["vibe:read", "vibe:chat", "vibe:code", "vibe:admin"]
const bots = ["bots:read", "bots:chat", "bots:manage", "bots:admin"]
const pulse = ["pulse:read", "pulse:research", "pulse:manage", "pulse:admin"]
const command = ["command_center:read", "command_center:operate", "command_center:manage", "command_center:admin"]
const operate = ["admin:read", "admin:operate", "admin:manage", "admin:admin"]
const project = ["project:read", "project:write", "project:approve", "project:manage"]
export const PERMISSIONS = [...core, ...vibe, ...project]
type Roles = Record<string, string[]>
export const CORE_ROLES: Roles = {
  owner: core, admin: core.slice(0, 6), member: core.slice(0, 3), viewer: core.slice(0, 1), none: [],
}
export const VIBE_ROLES: Roles = { admin: vibe, developer: vibe.slice(0, 3), viewer: vibe.slice(0, 1), none: [] }
export const PROJECT_ROLES: Roles = {
  owner: project, maintainer: project.slice(0, 3), contributor: project.slice(0, 2), viewer: project.slice(0, 1),
}
/** The roles of every canonical app, highest first. Only owners get the operator app, admin, without a grant. */
export const APP_ROLES: Record<string, Roles> = {
  core: CORE_ROLES, vibe: VIBE_ROLES,
  bots: { admin: bots, member: bots.slice(0, 3), viewer: bots.slice(0, 1), none: [] },
  pulse: { admin: pulse, analyst: pulse.slice(0, 2), viewer: pulse.slice(0, 1), none: [] },
  command_center: {
    owner: command, admin: command, manager: command.slice(0, 3), operator: command.slice(0, 2),
    viewer: command.slice(0, 1), none: [],
  },
  admin: { admin: operate, operator: operate.slice(0, 2), none: [] },
}
export const APP_ID = /^[a-z][a-z0-9_-]{0,31}$/
/** Full roles stored for the sign-in owner and any other Core owner. */
export const OWNER_APP_ROLES: Record<string, string> = {
  core: "owner", vibe: "admin", pulse: "admin", bots: "admin", command_center: "owner", admin: "admin",
}

/** A request that is understood but not allowed. The control plane answers with status and body. */
export class Refused extends Error {
  body: Data
  constructor(error: string, public status = 403, body: Data = {}) {
    super(error)
    this.body = { error, ...body }
  }
}

export function check(ok: unknown, message = "Invalid request"): asserts ok {
  if (!ok) throw Error(message)
}

/** Workspace owners and admins own every project. Everyone else needs a role on it. */
export const projectRole = (user: User, id: string): string | undefined =>
  ["owner", "admin"].includes(user.core_role) ? "owner"
    : Object.hasOwn(user.projects, id) ? user.projects[id] : undefined

const storedGrant = ({ derived, ...grant }: AppGrant): AppGrant => grant

/** Fill missing canonical app roles for a Core owner. An explicit grant, including none, stays. */
export function fillOwnerApps(user: User): User {
  const missing: { app: string; role: string }[] = JSON.parse(invoke("fillOwnerApps",
    [user.id, user.core_role, Object.keys(user.apps ?? {}).join(",")].join("\n")))
  if (!missing.length) return user
  const apps = { ...user.apps }
  for (const { app, role } of missing) apps[app] = { role, derived: true }
  return { ...user, apps }
}

function persistApps(user: User, previous?: User, explicit: string[] = []): Record<string, AppGrant> {
  let apps: Record<string, AppGrant> = { ...user.apps }
  if (user.id === OWNER_ID || user.core_role === "owner") apps = fillOwnerApps({ ...user, apps }).apps ?? apps
  const synced: Record<string, AppGrant> = {
    ...apps, core: { ...apps.core, role: user.core_role },
    vibe: { ...apps.vibe, role: user.vibe_role },
  }
  if (user.id === OWNER_ID) {
    return Object.fromEntries(Object.entries(synced).map(([app, grant]) => [app, storedGrant(grant)]))
  }
  if (user.core_role === "owner") return synced
  const keep: string[] = JSON.parse(invoke("withdrawOwnerApps", [
    user.core_role, previous?.core_role === "owner", explicit.join(","),
    ...Object.entries(synced).map(([app, grant]) => [app, grant.role, grant.derived === true,
      Object.keys(grant).every((key) => key === "role" || key === "derived")].join("\t")),
  ].join("\n")))
  const kept = Object.fromEntries(keep.map((app) => [app, storedGrant(synced[app])]))
  return { ...kept, core: { ...kept.core, role: user.core_role }, vibe: { ...kept.vibe, role: user.vibe_role } }
}

/** Users by ID. The account that signs in is always listed, as an active owner. */
export function usersOf(fleet: Fleet): Users {
  const users: Users = fleet.get("users") ?? {}, owner: Owner | null = fleet.get("owner")
  const saved: Partial<User> | undefined = users[OWNER_ID]
  users[OWNER_ID] = fillOwnerApps({
    id: OWNER_ID, email: null, display_name: null, projects: {}, created_at: null, updated_at: null, mfa: [],
    ...saved, username: owner?.username ?? OWNER_ID, core_role: "owner", vibe_role: "admin", active: true,
  })
  for (const user of Object.values(users))
    if (user.id !== OWNER_ID && user.core_role === "owner") users[user.id] = fillOwnerApps(user)
  return users
}

/** Persist missing owner app roles so existing installs match a fresh bootstrap. */
export function backfillOwnerApps(fleet: Fleet) {
  if (!fleet.get("owner")) return
  const stored: Users = fleet.get("users") ?? {}, users = usersOf(fleet)
  let dirty = !stored[OWNER_ID]
  const next: Users = { ...stored }
  for (const user of Object.values(users)) {
    if (user.core_role !== "owner") continue
    const before = stored[user.id]?.apps ?? {}
    if (!stored[user.id] || Object.keys(OWNER_APP_ROLES).some((app) => !Object.hasOwn(before, app))) {
      next[user.id] = { ...stored[user.id], ...user, apps: persistApps(user) }
      dirty = true
    }
  }
  if (dirty) fleet.put("users", next)
}

/** A user's grants by app. core_role and vibe_role are the source of truth for those two apps. */
export function appGrants(user: User): Record<string, AppGrant> {
  const filled = fillOwnerApps(user)
  return {
    ...filled.apps, core: { ...filled.apps?.core, role: filled.core_role },
    vibe: { ...filled.apps?.vibe, role: filled.vibe_role },
  }
}

/** What a user may do in an app: the permissions of their role, plus allow, minus deny. */
export function appAccess(user: User | undefined, appId: string) {
  const none = { allowed: false, role: "none", permissions: [] as string[], scopes: {} as Data }
  if (!user?.active) return none
  const grants = appGrants(user), grant = Object.hasOwn(grants, appId) ? grants[appId] : undefined
  const roles = Object.hasOwn(APP_ROLES, appId) ? APP_ROLES[appId] : {}
  // Owners hold the top role of every canonical app. An explicit "none" or a deny list can only narrow the others.
  const owner = user.core_role === "owner" && Object.hasOwn(APP_ROLES, appId)
  const always = owner && ["core", "admin"].includes(appId)
  const role = owner && (always || appId === "vibe" || grant?.role !== "none") ? Object.keys(roles)[0] : grant?.role ?? "none"
  const base = Object.hasOwn(roles, role) ? roles[role] : [], deny = always ? [] : grant?.deny ?? []
  const permissions = [...new Set([...base, ...(grant?.allow ?? [])])].filter((p) => !deny.includes(p))
  return { allowed: role !== "none" || permissions.length > 0, role, permissions, scopes: grant?.scopes ?? {} }
}

/** Everything an active user may do, with project permissions if a project is given. */
export function permissions(user: User | undefined, id?: string | null): string[] {
  if (!user?.active) return []
  const role = id ? projectRole(user, id) : undefined
  // Custom grants never reach project permissions, which need a role on that project.
  const held = (app: string, known: string[]) => appAccess(user, app).permissions.filter((p) => known.includes(p))
  return [...held("core", core), ...held("vibe", vibe), ...(role ? PROJECT_ROLES[role] : [])]
}

export function hasPermission(user: User | undefined, permission: string, id?: string | null) {
  check(PERMISSIONS.includes(permission), "Unknown permission")
  return permissions(user, id).includes(permission)
}

export function requirePermission(user: User | undefined, permission: string, id?: string | null) {
  if (!hasPermission(user, permission, id)) throw new Refused("Missing permission " + permission, 403, { permission })
}

export const isOwner = (user?: User) => !!user?.active && user.core_role === "owner"

function name(value: unknown, limit = 100): string | null {
  if (value === null || value === undefined || value === "") return null
  check(typeof value === "string" && value.trim() && value.trim().length <= limit && !/\p{Cc}/u.test(value),
    "Invalid name or email")
  return value.trim()
}

const isMap = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value)

function appGrant(app: string, value: unknown): AppGrant {
  check(APP_ID.test(app) && isMap(value), "Invalid app grant")
  const { role = "none", allow = [], deny = [], scopes = {}, derived, ...rest } = value
  check(!Object.keys(rest).length && typeof role === "string" && (derived === undefined || derived === true) &&
    (Object.hasOwn(APP_ROLES, app) ? Object.hasOwn(APP_ROLES[app], role) : APP_ID.test(role)), "Invalid app role")
  const list = (items: unknown): string[] => {
    check(Array.isArray(items) && items.length <= 100 &&
      items.every((p) => typeof p === "string" && /^[\x21-\x7e]{1,100}$/.test(p)), "Invalid app permission")
    return [...new Set<string>(items)]
  }
  check(isMap(scopes) && JSON.stringify(scopes).length <= 8192, "Invalid app scopes")
  return {
    role, ...(list(allow).length ? { allow: list(allow) } : {}), ...(list(deny).length ? { deny: list(deny) } : {}),
    ...(Object.keys(scopes).length ? { scopes } : {}), ...(derived === true ? { derived: true } : {}),
  }
}

/** Create users[id], or change the given fields of an existing user, and return it. */
export function saveUser(users: Users, id: unknown, data: Data, projects: Data, now: string): User {
  check(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !(id in Object.prototype),
    "Invalid user ID")
  const { id: given = id, mfa_methods, created_at, updated_at, has_token, has_password, ...fields } = data
  const editable = ["email", "username", "display_name", "core_role", "vibe_role", "projects", "apps", "active"]
  check(given === id && Object.keys(fields).every((k) => editable.includes(k)), "Invalid user field")
  const old: User | undefined = users[id]
  const user: User = {
    id, email: null, username: null, display_name: null, core_role: "member", vibe_role: "none", projects: {},
    active: true, created_at: now, mfa: [], ...(old as Partial<User> | undefined), ...fields, updated_at: now,
  }
  if (fields.apps !== undefined) {
    check(isMap(fields.apps) && Object.keys(fields.apps).length <= 50, "Invalid app grant")
    user.apps = Object.fromEntries(Object.entries(fields.apps).map(([app, value]) => [app, appGrant(app, value)]))
    // A changed core_role or vibe_role wins, so that a client may edit it and send a whole user back.
    for (const [app, field] of [["core", "core_role"], ["vibe", "vibe_role"]] as const) {
      const role = Object.hasOwn(fields.apps, app) ? fields.apps[app].role : undefined
      if (role !== undefined && (fields[field] === undefined || fields[field] === old?.[field])) user[field] = role
    }
  }
  user.email = name(user.email, 254)
  user.username = name(user.username)
  user.display_name = name(user.display_name)
  check(!user.email || /^[^\s@]+@[^\s@]+$/.test(user.email), "Invalid email")
  check(user.email || user.username, "Email or username is required")
  check(Object.hasOwn(CORE_ROLES, user.core_role) && Object.hasOwn(VIBE_ROLES, user.vibe_role) &&
    typeof user.active === "boolean", "Invalid role")
  if (user.core_role === "owner" && fields.vibe_role === undefined &&
      !(fields.apps && Object.hasOwn(fields.apps, "vibe")) && (!old || old.core_role !== "owner"))
    user.vibe_role = "admin"
  user.apps = persistApps(user, old, fields.apps === undefined ? [] :
    Object.entries(fields.apps).filter(([, value]) => !isMap(value) || value.derived !== true).map(([app]) => app))
  check(user.projects && typeof user.projects === "object" && !Array.isArray(user.projects) &&
    Object.entries(user.projects).every(([p, role]) => Object.hasOwn(projects, p) && Object.hasOwn(PROJECT_ROLES, role)),
    "Invalid project role")
  for (const field of ["email", "username"] as const) {
    const value = user[field]?.toLowerCase()
    if (value && Object.values(users).some((u) => u.id !== id && u[field]?.toLowerCase() === value))
      throw new Refused("That " + field + " is taken", 409)
  }
  keepOwner(users, id, user)
  return users[id] = user
}

export function deleteUser(users: Users, id: string) {
  keepOwner(users, id)
  delete users[id]
}

// Refuse a change that takes owner access from the sign-in account or the last active owner.
function keepOwner(users: Users, id: string, after?: User) {
  const others = Object.values(users).some((u) => u.id !== id && isOwner(u))
  if (isOwner(users[id]) && !isOwner(after) && (id === OWNER_ID || !others))
    throw new Refused("The last owner and the sign-in owner cannot be demoted, deactivated or removed", 409)
}
