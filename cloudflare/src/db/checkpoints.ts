import { equal } from "../auth"
import { StorageUnavailable, type Statement, type Store } from "./store"

function jobScope(scope: string) {
  if (typeof scope !== "string") return
  const split = scope.indexOf(":")
  if (split < 1 || split === scope.length - 1) return
  return [scope.slice(0, split), scope.slice(split + 1)]
}

/** Authorize a worker against just its token and the current lease for this checkpoint scope. */
export async function checkpointOwner(store: Store, token: string, digest: string, scope: string, lease?: string) {
  const job = jobScope(scope)
  if (!job) return
  const [row] = await store.query(
    "SELECT t.token_hash,t.data,j.owner_user_id FROM core_node_tokens t " +
    "JOIN core_jobs j ON j.node_id=t.node_id LEFT JOIN core_nodes n ON n.id=t.node_id " +
    "WHERE t.id=? AND j.project_id=? AND j.task_id=? AND j.status='running' AND j.lease_expires_at>? " +
    "AND COALESCE(n.revoked,0)=0" + (lease === undefined ? "" : " AND j.lease_id=?"),
    [token.split(".")[0], ...job, Date.now(), ...(lease === undefined ? [] : [lease])])
  if (!row || !equal(digest, row.token_hash)) return
  let role
  try { role = JSON.parse(String(row.data)).role } catch { throw new StorageUnavailable("invalid worker token record") }
  if (role !== "model_server" && role !== "file_server") return String(row.owner_user_id)
}

/** Commit the head only if the same worker still owns the running lease. */
export function checkpointGuard(dialect: Store["dialect"], token: string, digest: string, scope: string, lease: string, owner: string): Statement {
  const job = jobScope(scope)
  if (!job) throw new TypeError("invalid checkpoint scope")
  const now = dialect === "mysql" ? "UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000" : "unixepoch('subsec')*1000"
  return { sql: "UPDATE core_jobs SET revision=revision WHERE project_id=? AND task_id=? AND owner_user_id=? " +
    "AND lease_id=? AND status='running' AND lease_expires_at>" + now + " AND EXISTS (SELECT 1 FROM core_node_tokens t " +
    "LEFT JOIN core_nodes n ON n.id=t.node_id WHERE t.id=? AND t.token_hash=? AND t.node_id=core_jobs.node_id AND COALESCE(n.revoked,0)=0)",
    params: [...job, owner, lease, token.split(".")[0], digest], requireChanges: 1 }
}
