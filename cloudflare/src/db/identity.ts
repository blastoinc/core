import { equal, hash, type Owner, type Session } from "../auth"
import { allows, decide } from "../blasto-policy"
import { introspectIndexed, type Client, type IntrospectionReads, type VerificationKey } from "../idp"
import type { Env } from "../index"
import { CORE_ROLES, OWNER_ID, fillOwnerApps, ownerUser, type User } from "../rbac"
import { CHUNKS } from "./legacy"
import { Conflict, marks, retrying, StorageUnavailable, type SqlValue, type Store } from "./store"

const SESSION = `SELECT s.data AS session_data, u.data AS user_data, u.active AS user_active, o.data AS owner_data,
  m.value AS mfa_policy, p.value AS preferences, s.revision AS session_revision, u.revision AS user_revision,
  o.revision AS owner_revision, m.revision AS mfa_revision, p.revision AS preferences_revision,
  s.sso_key, f.expires_at AS sso_expires, f.revision AS sso_revision
  FROM core_sessions s
  LEFT JOIN core_users u ON u.id=s.user_id
  LEFT JOIN core_owner o ON o.id=1 AND s.user_id='owner'
  LEFT JOIN core_auth_flows f ON f.kind='sso_sessions' AND f.id=s.sso_key
  LEFT JOIN core_settings m ON m.scope='global' AND m.owner_id='' AND m.k='mfa_policy'
  LEFT JOIN core_settings p ON p.scope='user' AND p.owner_id=s.user_id AND p.k='preferences'
  WHERE s.sid=? AND s.revoked=0 AND s.expires_at>?
    AND (s.sso_key IS NULL OR f.expires_at>?)`

/** Inline records take one lookup. Chunk keys can survive edits, so fence their contents with the pointing rows. */
function readIndexed(store: Store, sql: string, parameters: () => SqlValue[], fields: string[]) {
  const lookup = async () => (await store.query(sql, parameters()))[0]
  return retrying(async () => {
    const row = await lookup()
    if (!row) return null
    const split = fields.flatMap(field => {
      const value = row[field]
      if (typeof value !== "string" || !value.startsWith(CHUNKS)) return []
      const [, hash, parts] = value.split(":")
      const count = Number(parts)
      if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(count) || count < 1 || value !== CHUNKS + hash + ":" + count)
        throw new StorageUnavailable("invalid stored identity pointer")
      return [{ field, hash, count }]
    })
    if (!split.length) return row

    const hashes = [...new Set(split.map(piece => piece.hash))]
    const all = await store.query(`SELECT object_hash,part,data FROM core_object_chunks WHERE object_hash IN (${marks(hashes.length)})
      ORDER BY object_hash,part`, hashes)
    const current = await lookup()
    if (!current || Object.keys(row).some(field => current[field] !== row[field])) throw new Conflict("revision")
    for (const { field, hash, count } of split) {
      const parts = all.filter(part => part.object_hash === hash)
      if (parts.length !== count || parts.some((part, index) => Number(part.part) !== index || typeof part.data !== "string"))
        throw new StorageUnavailable("incomplete stored identity record")
      row[field] = parts.map(part => part.data).join("")
    }
    return row
  })
}

function record<T>(encoded: string | null | undefined): T | null {
  if (encoded == null) return null
  try { return JSON.parse(encoded) as T | null } catch { throw new StorageUnavailable("invalid stored identity record") }
}

/** Read session, account, SSO and policy from one snapshot. Each join is to a primary key. */
function identityReads(store: Store): IntrospectionReads {
  return {
    async client(id) {
      const row = await readIndexed(store, "SELECT data,revision FROM core_oidc_clients WHERE client_id=?", () => [id], ["data"])
      return record<Client>(row?.data)
    },
    async key() {
      const digest = await hash("idp_key")
      const row = await readIndexed(store, "SELECT value,revision FROM core_secrets WHERE key_hash=?", () => [digest], ["value"])
      return record<VerificationKey>(row?.value)
    },
    async session(sid) {
      const row = await readIndexed(store, SESSION, () => {
        const now = Date.now()
        return [sid, now, now]
      }, ["session_data", "user_data", "owner_data", "mfa_policy", "preferences"])
      if (!row) return null
      const session = record<Session>(row.session_data)
      if (!session) return null
      const saved = record<{ user?: User }>(row.user_data)?.user
      const owner = record<Owner>(row.owner_data)
      const role = saved?.core_role
      const source = decide("indexedIntrospectionUser", {
        canonical_owner: session.user_id === OWNER_ID, owner_present: !!owner,
        indexed_active: Number(row.user_active), saved_active: !!saved?.active,
        core_role: typeof role === "string" && Object.hasOwn(CORE_ROLES, role) ? role : "",
      })
      const user = source === "canonical-owner" ? owner && ownerUser(owner, saved)
        : source === "fill-owner-apps" ? saved && fillOwnerApps(saved) : source === "saved" ? saved : null
      if (!user) return null
      return { session, user, owner, policy: record(row.mfa_policy),
        theme: record<{ theme_preference?: string }>(row.preferences)?.theme_preference ?? undefined }
    },
  }
}

/** Introspection bypasses the Fleet loader. Storage failures propagate to the direct dispatcher's 503 handler. */
export async function introspectFromStore(request: Request, env: Env, store: Store) {
  const authorization = request.headers.get("Authorization") ?? ""
  const installation = env.CORE_API_TOKEN || env.FOREMAN_API_TOKEN
  const bearer = authorization.startsWith("Bearer ")
  const installationMatch = !!installation && equal(authorization, "Bearer " + installation)
  const [stored] = bearer && !installationMatch
    ? await store.query("SELECT user_id FROM core_api_tokens WHERE token_hash=?", [await hash(authorization.slice(7))]) : []
  const service = allows("indexedIntrospectionService", {
    bearer, installation_match: installationMatch, canonical_owner: stored?.user_id === OWNER_ID,
  })
  return introspectIndexed(env, service, identityReads(store), request)
}
