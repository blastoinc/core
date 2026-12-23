// Users, roles and permissions. Keep in sync with agent_foreman/rbac.py.
import type { Method } from "./mfa"

type Data = Record<string, any>

export interface User {
  id: string
  email: string | null
  username: string | null
  display_name: string | null
  core_role: string
  vibe_role: string
  projects: Record<string, string>
  active: boolean
  created_at: string | null
  updated_at: string | null
  mfa: Method[]
  token?: string | null
  token_surface?: string | null
  failures?: { count: number; until: number }
}
export type Users = Record<string, User>

export const OWNER_ID = "owner" // the account that signs in to the dashboard

const core = ["tasks:read", "tasks:write", "settings:read", "settings:write", "fleet:manage", "users:manage", "mfa:policy"]
const vibe = ["vibe:read", "vibe:chat", "vibe:code", "vibe:admin"]
const project = ["project:read", "project:write", "project:approve", "project:manage"]
export const PERMISSIONS = [...core, ...vibe, ...project]
type Roles = Record<string, string[]>
export const CORE_ROLES: Roles = { owner: core, admin: core.slice(0, 6), member: core.slice(0, 3), viewer: core.slice(0, 1) }
export const VIBE_ROLES: Roles = { admin: vibe, developer: vibe.slice(0, 3), viewer: vibe.slice(0, 1), none: [] }
export const PROJECT_ROLES: Roles = {
  owner: project, maintainer: project.slice(0, 3), contributor: project.slice(0, 2), viewer: project.slice(0, 1),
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

/** Everything an active user may do, with project permissions if a project is given. */
export function permissions(user: User | undefined, id?: string | null): string[] {
  if (!user?.active) return []
  const role = id ? projectRole(user, id) : undefined
  return [...CORE_ROLES[user.core_role], ...VIBE_ROLES[user.core_role === "owner" ? "admin" : user.vibe_role],
    ...(role ? PROJECT_ROLES[role] : [])]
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

/** Create users[id], or change the given fields of an existing user, and return it. */
export function saveUser(users: Users, id: unknown, data: Data, projects: Data, now: string): User {
  check(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !(id in Object.prototype),
    "Invalid user ID")
  const { id: given = id, mfa_methods, created_at, updated_at, has_token, ...fields } = data
  const editable = ["email", "username", "display_name", "core_role", "vibe_role", "projects", "active"]
  check(given === id && Object.keys(fields).every((k) => editable.includes(k)), "Invalid user field")
  const old: User | undefined = users[id]
  const user: User = {
    id, email: null, username: null, display_name: null, core_role: "member", vibe_role: "none", projects: {},
    active: true, created_at: now, mfa: [], ...(old as Partial<User> | undefined), ...fields, updated_at: now,
  }
  user.email = name(user.email, 254)
  user.username = name(user.username)
  user.display_name = name(user.display_name)
  check(!user.email || /^[^\s@]+@[^\s@]+$/.test(user.email), "Invalid email")
  check(user.email || user.username, "Email or username is required")
  check(Object.hasOwn(CORE_ROLES, user.core_role) && Object.hasOwn(VIBE_ROLES, user.vibe_role) &&
    typeof user.active === "boolean", "Invalid role")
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
