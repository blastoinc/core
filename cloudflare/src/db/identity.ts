import { equal, hash, type Owner, type Session } from "../auth"
import { introspectIndexed, type Client, type IntrospectionReads, type VerificationKey } from "../idp"
import type { Env } from "../index"
import { OWNER_ID, fillOwnerApps, ownerUser, type User } from "../rbac"
import type { Store } from "./store"

const SESSION = `SELECT s.data AS session_data, u.data AS user_data, o.data AS owner_data,
  m.value AS mfa_policy, p.value AS preferences
  FROM core_sessions s
  LEFT JOIN core_users u ON u.id=s.user_id AND u.active=1
  LEFT JOIN core_owner o ON o.id=1 AND s.user_id='owner'
  LEFT JOIN core_auth_flows f ON f.kind='sso_sessions' AND f.id=s.sso_key
  LEFT JOIN core_settings m ON m.scope='global' AND m.owner_id='' AND m.k='mfa_policy'
  LEFT JOIN core_settings p ON p.scope='user' AND p.owner_id=s.user_id AND p.k='preferences'
  WHERE s.sid=? AND s.revoked=0 AND s.expires_at>?
    AND (s.sso_key IS NULL OR f.expires_at>?)`

/** Read session, account, SSO and policy from one snapshot. Each join is to a primary key. */
function identityReads(store: Store): IntrospectionReads {
  return {
    async client(id) {
      const [row] = await store.query("SELECT data FROM core_oidc_clients WHERE client_id=?", [id])
      return row ? JSON.parse(row.data) as Client : null
    },
    async key() {
      const [row] = await store.query("SELECT value FROM core_secrets WHERE key_hash=?", [await hash("idp_key")])
      return row ? JSON.parse(row.value) as VerificationKey : null
    },
    async session(sid) {
      const now = Date.now()
      const [row] = await store.query(SESSION, [sid, now, now])
      if (!row) return null
      const session = JSON.parse(row.session_data) as Session
      const saved = row.user_data == null ? null : (JSON.parse(row.user_data) as { user?: User }).user
      const owner = row.owner_data == null ? null : JSON.parse(row.owner_data) as Owner
      const user = session.user_id === OWNER_ID ? owner && ownerUser(owner, saved ?? undefined)
        : saved?.active ? fillOwnerApps(saved) : null
      if (!user) return null
      return { session, user, owner, policy: row.mfa_policy == null ? null : JSON.parse(row.mfa_policy),
        theme: row.preferences == null ? undefined : JSON.parse(row.preferences)?.theme_preference ?? undefined }
    },
  }
}

/** Introspection bypasses the Fleet loader. Storage failures propagate to the direct dispatcher's 503 handler. */
export async function introspectFromStore(request: Request, env: Env, store: Store) {
  const authorization = request.headers.get("Authorization") ?? ""
  const installation = env.CORE_API_TOKEN || env.FOREMAN_API_TOKEN
  let service = !!installation && equal(authorization, "Bearer " + installation)
  if (!service && authorization.startsWith("Bearer ")) {
    const token = authorization.slice(7)
    const [stored] = await store.query("SELECT user_id FROM core_api_tokens WHERE token_hash=?", [await hash(token)])
    service = stored?.user_id === OWNER_ID
  }
  return introspectIndexed(env, service, identityReads(store), request)
}
