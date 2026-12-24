// Blasto Core identities and project grants live in the existing fleet transaction.
import { metadata } from "./contract"
import { canonicalPick } from "./routing"

export const { api_version, capabilities } = metadata

type Data = Record<string, any>
const json = (data: Data) => Response.json({ api_version, ...data }, { headers: { "Cache-Control": "no-store" } })
const field = (value: unknown) => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw Error()
  return value.trim()
}

export function validateUserId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Array.from(value).length > 128 ||
      /[\p{Cc}\p{Cs}/\\]|\.\./u.test(value)) throw Error()
  return value
}

export function userKey(key: string, current: string) {
  return current === "owner" ? key : key + ":" + encodeURIComponent(current)
}

/** Project picks use the reader's settings. Schedules always run as their owner. */
export function migratedPick(state: Data, uid: string, item: Data): Data {
  if (!item.model) return item
  const config = uid === "owner" ? state.config : Object.hasOwn(state.user_configs ?? {}, uid) && state.user_configs[uid]
  return { ...item, model: canonicalPick(config || {}, item.provider, item.model) }
}

// Escape uppercase and punctuation (including the escape marker) without collisions.
function workspaces(user_id: string) {
  const slug = user_id.replace(/[^a-z0-9-]/gu, c => "_" + c.codePointAt(0)!.toString(16) + "_")
  const space = (service: string) => ({ id: "ws_" + service + "_" + slug, service, user_id })
  return { bots: space("bots"), vibe: space("vibe") }
}

function identity(user: Data) {
  const { id, email, display_name } = user
  const spaces = workspaces(id)
  return { user, workspaces: spaces, claims: {
    sub: id, user_id: id, email, display_name, bots_workspace_id: spaces.bots.id,
    vibe_workspace_id: spaces.vibe.id, issued_at: new Date().toISOString(),
  } }
}

export function tenantRoute(s: Data, method: string, path: string, data: Data, current: string, ownerName = "owner") {
  const users = s.tenant_users ?? {}
  const grants = s.project_shares ?? {}
  const profile = (id: string) => Object.hasOwn(users, id) ? users[id] : {
    id, email: "", display_name: id === "owner" ? ownerName : id, role: id === "owner" ? "owner" : "member",
  }
  if (method === "GET") {
    if (path === "/api/tenants/me") return json({ ...identity(profile(validateUserId(current))), capabilities })
    const match = path.match(/^\/api\/users\/([^/]+)\/workspaces$/)
    if (match) {
      const user_id = validateUserId(decodeURIComponent(match[1]))
      return json({ user_id, workspaces: workspaces(user_id) })
    }
    if (path === "/api/projects/shared") {
      const uid = validateUserId(current)
      const projects = Object.entries<Data>(grants).flatMap(([pid, shares]) =>
        Object.hasOwn(shares, uid) && Object.hasOwn(s.projects, pid)
          ? [{ ...migratedPick(s, uid, s.projects[pid]), role: shares[uid].role }] : [])
      return json({ projects })
    }
  }
  if (method === "POST" && path === "/api/tenants/provision") {
    const uid = validateUserId(data.user_id)
    const user = { ...profile(uid) }
    for (const key of ["display_name", "role", "email"]) if (key in data) user[key] = field(data[key])
    const email = user.email = user.email.toLowerCase()
    if (email && Object.values<Data>(users).some(u => u.email === email && u.id !== uid))
      return new Response(null, { status: 409 })
    const created = !Object.hasOwn(users, uid)
    s.tenant_users = { ...users, [uid]: user }
    // Bind email invitations once so a later email change cannot transfer access.
    const key = "\0" + email
    for (const [pid, shares] of Object.entries<Data>(grants)) {
      if (Object.hasOwn(shares, key)) {
        const invite = shares[key]
        delete shares[key]
        delete invite.pending
        if (!Object.hasOwn(shares, uid)) grants[pid] = { ...shares, [uid]: { ...invite, user_id: uid } }
      }
    }
    return json({ ...identity(user), created })
  }

  const match = path.match(/^\/api\/projects\/([\w.-]+)\/shares(?:\/([^/]+))?$/)
  if (!match) return
  const [, pid, target] = match
  if (!Object.hasOwn(s.projects, pid)) return new Response(null, { status: 404 })
  const shares = Object.hasOwn(grants, pid) ? grants[pid] : {}
  if (target) {
    if (method !== "DELETE") return
    const id = field(decodeURIComponent(target))
    const key = Object.hasOwn(shares, id) ? id : "\0" + id
    const deleted = Object.hasOwn(shares, key)
    delete shares[key]
    return json({ ok: true, deleted })
  }
  if (method === "GET") return json({ shares: Object.values(shares) })
  if (method === "POST") {
    const role = data.role
    if (!["viewer", "collaborator", "editor", "admin"].includes(role)) throw Error()
    const email = "email" in data ? field(data.email).toLowerCase() : ""
    const uid = "user_id" in data ? validateUserId(data.user_id) : Object.values<Data>(users).find(u => email && u.email === email)?.id
    // Pending emails and user IDs occupy separate key spaces.
    const key = uid || "\0" + field(email)
    const user = uid ? profile(uid) : { display_name: email }
    const share = { project_id: pid, user_id: uid || email, role, email: email || user.email,
      display_name: "display_name" in data ? field(data.display_name) : user.display_name,
      ...(!uid && { pending: true }) }
    s.project_shares = { ...grants, [pid]: { ...shares, [key]: share } }
    return json({ share })
  }
}
