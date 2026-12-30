// Users, roles and permissions. Keep in sync with blasto_node/rbac.py.
import { allows, ask, decide, verdict } from "./blasto-policy"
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
  node_access?: "all" | "none" | string[]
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

const core = ["tasks:read", "tasks:write", "settings:read", "connections:manage", "settings:write", "fleet:manage", "users:manage",
  "mfa:policy"]
const vibe = ["vibe:read", "vibe:chat", "vibe:code", "vibe:admin"]
const bots = ["bots:read", "bots:chat", "bots:manage", "bots:admin"]
const pulse = ["pulse:read", "pulse:research", "pulse:manage", "pulse:admin"]
const command = ["command_center:read", "command_center:operate", "command_center:manage", "command_center:admin"]
const operate = ["admin:read", "admin:operate", "admin:manage", "admin:admin"]
const project = ["project:read", "project:write", "project:approve", "project:manage"]
export const PERMISSIONS = [...core, ...vibe, ...project]
type Roles = Record<string, string[]>
export const CORE_ROLES: Roles = {
  owner: core, admin: core.slice(0, 7), member: core.slice(0, 4), viewer: core.slice(0, 1), none: [],
}
export const VIBE_ROLES: Roles = { admin: vibe, developer: vibe.slice(0, 3), viewer: vibe.slice(0, 1), none: [] }
export const PROJECT_ROLES: Roles = {
  owner: project, maintainer: project.slice(0, 3), contributor: project.slice(0, 2), viewer: project.slice(0, 1),
}
/** The published role catalog, highest role first. blasto/rbac.blasto decides; tests keep the two equal. Only owners get the operator app, admin, without a grant. */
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

/** The account that signs in has its security settings with the other users and its username with the owner. */
export function ownerUser(owner: Pick<Owner, "username"> | null, saved?: Partial<User>): User {
  return fillOwnerApps({
    id: OWNER_ID, email: null, display_name: null, projects: {}, created_at: null, updated_at: null, mfa: [],
    ...saved, username: owner?.username ?? OWNER_ID, core_role: "owner", vibe_role: "admin", active: true,
  })
}

/** Users by ID. The account that signs in is always listed, as an active owner. */
export function usersOf(fleet: Fleet): Users {
  const users: Users = fleet.get("users") ?? {}, owner: Owner | null = fleet.get("owner")
  users[OWNER_ID] = ownerUser(owner, users[OWNER_ID])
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

const roleFacts = ({ id, active, core_role, vibe_role }: User) => ({ id, active, core_role, vibe_role })
const limits = (grant?: AppGrant) => grant && { role: grant.role, allow: grant.allow, deny: grant.deny }

/** What a user may do in an app: the permissions of their role, plus allow, minus deny. */
export function appAccess(user: User | undefined, appId: string) {
  const none = { allowed: false, role: "none", permissions: [] as string[], scopes: {} as Data }
  if (!user?.active) return none
  const grants = user.apps ?? {}, grant = Object.hasOwn(grants, appId) ? grants[appId] : undefined
  const access = verdict<{ allowed: boolean; role: string; permissions: string[] }>("appAccess",
    { ...roleFacts(user), app: appId, grant: limits(grant) })
  return { ...access, scopes: grant?.scopes ?? {} }
}

/** Everything an active user may do, with project permissions if a project is given. */
export function permissions(user: User | undefined, id?: string | null): string[] {
  if (!user?.active) return []
  return verdict("permissions", { ...roleFacts(user), core: limits(user.apps?.core), vibe: limits(user.apps?.vibe),
    project: !!id, project_role: id && Object.hasOwn(user.projects, id) ? user.projects[id] : "" })
}

export function hasPermission(user: User | undefined, permission: string, id?: string | null) {
  check(PERMISSIONS.includes(permission), "Unknown permission")
  return permissions(user, id).includes(permission)
}

export function requirePermission(user: User | undefined, permission: string, id?: string | null) {
  if (!hasPermission(user, permission, id)) throw new Refused("Missing permission " + permission, 403, { permission })
}

export const isOwner = (user?: User) => !!user?.active && user.core_role === "owner"

// userRecord has already checked the text.
function name(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null
  return (value as string).trim()
}

const isMap = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value)

function appGrant(app: string, value: unknown): AppGrant {
  const { role = "none", allow = [], deny = [], scopes = {}, derived } = isMap(value) ? value : {}
  // The host only measures scopes, which are app-specific data.
  const refused = decide("appGrant", { app, scopes: isMap(scopes) && JSON.stringify(scopes).length <= 8192,
    grant: isMap(value) ? { ...value, ...(value.scopes !== undefined && { scopes: true }) } : value })
  check(!refused, refused)
  const list = (items: string[]) => [...new Set(items)]
  return {
    role, ...(list(allow).length ? { allow: list(allow) } : {}), ...(list(deny).length ? { deny: list(deny) } : {}),
    ...(Object.keys(scopes).length ? { scopes } : {}), ...(derived === true ? { derived: true } : {}),
  }
}

/** Create users[id], or change the given fields of an existing user, and return it. */
export function saveUser(users: Users, id: unknown, data: Data, projects: Data, now: string): User {
  const { id: given = id, mfa_methods, created_at, updated_at, has_token, has_password, ...fields } = data
  const refused = decide("userId", { id, same: given === id,
    fields: Object.fromEntries(Object.keys(fields).map((k) => [k, true])) })
  check(!refused && typeof id === "string", refused)
  const old: User | undefined = users[id]
  const user: User = {
    id, email: null, username: null, display_name: null, core_role: "member", vibe_role: "none", projects: {},
    active: true, created_at: now, mfa: [], ...(old as Partial<User> | undefined), ...fields, updated_at: now,
  }
  check(allows("nodeAccess", { grant: user.node_access }), "Invalid node access")
  if (fields.apps !== undefined) {
    check(isMap(fields.apps) && Object.keys(fields.apps).length <= 50, "Invalid app grant")
    user.apps = Object.fromEntries(Object.entries(fields.apps).map(([app, value]) => [app, appGrant(app, value)]))
    // A changed core_role or vibe_role wins, so that a client may edit it and send a whole user back.
    for (const [app, field] of [["core", "core_role"], ["vibe", "vibe_role"]] as const) {
      const role = Object.hasOwn(fields.apps, app) ? fields.apps[app].role : undefined
      if (role !== undefined && (fields[field] === undefined || fields[field] === old?.[field])) user[field] = role
    }
  }
  const { email, username, display_name, core_role, vibe_role, active } = user
  const invalid = decide("userRecord", { email, username, display_name, core_role, vibe_role, active })
  check(!invalid, invalid)
  user.email = name(user.email)
  user.username = name(user.username)
  user.display_name = name(user.display_name)
  if (user.core_role === "owner" && fields.vibe_role === undefined &&
      !(fields.apps && Object.hasOwn(fields.apps, "vibe")) && (!old || old.core_role !== "owner"))
    user.vibe_role = "admin"
  user.apps = persistApps(user, old, fields.apps === undefined ? [] :
    Object.entries(fields.apps).filter(([, value]) => !isMap(value) || value.derived !== true).map(([app]) => app))
  check(isMap(user.projects) && allows("projectRoles", { roles: [...new Set(Object.values(user.projects))],
    projects: Object.keys(user.projects).every((p) => Object.hasOwn(projects, p)) }), "Invalid project role")
  for (const field of ["email", "username"] as const) {
    const value = user[field]?.toLowerCase()
    if (value && Object.values(users).some((u) => u.id !== id && u[field]?.toLowerCase() === value))
      throw new Refused("That " + field + " is taken", 409)
  }
  keepOwner(users, id, user)
  return users[id] = user
}

export type NewUserDefaults = { projects: Record<string, string>; sso_role: string }

/** What the owner chose for new users, without the projects deleted since. */
export function newUserDefaults(saved: Partial<NewUserDefaults> | undefined, projects: Data): NewUserDefaults {
  const grants = Object.entries(saved?.projects ?? {})
  const { sso_role, keep }: { sso_role: string; keep: number[] } = JSON.parse(ask("currentUserDefaults",
    (saved?.sso_role ?? "") + "\n" + grants.map(([id]) => Object.hasOwn(projects, id) ? "1" : "0").join("")))
  return { projects: Object.fromEntries(keep.map(i => grants[i])), sso_role }
}

export function changeNewUserDefaults(saved: Partial<NewUserDefaults> | undefined, data: Data, projects: Data): NewUserDefaults {
  const next = { ...newUserDefaults(saved, projects), ...data }
  check(isMap(next.projects), "Invalid project role")
  const refused = decide("newUserDefaults", { fields: Object.keys(data), sso_role: next.sso_role,
    roles: [...new Set(Object.values(next.projects))], projects: Object.keys(next.projects).every((p) => Object.hasOwn(projects, p)) })
  check(!refused, refused)
  return next
}

/** Fill in the Vibe role and the projects that the request for a new user leaves out. */
export function newUserData(data: Data, defaults: NewUserDefaults): Data {
  const core_role = data.core_role ?? data.apps?.core?.role ?? "member"
  const vibe_role = decide("newVibeRole", { core_role, given: data.vibe_role !== undefined || data.apps?.vibe !== undefined })
  return { ...data, ...(vibe_role && { vibe_role }),
    ...(allows("newUserProjects", { core_role, given: data.projects !== undefined }) && { projects: defaults.projects }) }
}

export function deleteUser(users: Users, id: string) {
  keepOwner(users, id)
  delete users[id]
}

// Refuse a change that takes owner access from the sign-in account or the last active owner.
function keepOwner(users: Users, id: string, after?: User) {
  const others = Object.values(users).some((u) => u.id !== id && isOwner(u))
  if (!allows("keepsOwner", { before: isOwner(users[id]), after: isOwner(after), sign_in: id === OWNER_ID, others }))
    throw new Refused("The last owner and the sign-in owner cannot be demoted, deactivated or removed", 409)
}
