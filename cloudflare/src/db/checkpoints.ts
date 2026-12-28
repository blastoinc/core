import { equal } from "../auth"
import { allows, verdict } from "../blasto-policy"
import { StorageUnavailable, type Statement, type Store } from "./store"

/** Read one worker token and its job. The policy decides which indexed facts authorize the checkpoint. */
export async function authorizeCheckpoint(store: Store, token: string, digest: string, scope: string, lease?: string) {
  const job = verdict<[string, string] | null>("checkpointLookup", { scope })
  if (!job) return
  const tokenId = token.split(".")[0]
  const [row] = await store.query(
    "SELECT t.token_hash,t.data,t.revision AS token_revision,j.revision AS job_revision," +
    "j.project_id,j.task_id,j.owner_user_id,j.status,j.lease_id,j.lease_expires_at,n.revoked FROM core_node_tokens t " +
    "JOIN core_jobs j ON j.node_id=t.node_id LEFT JOIN core_nodes n ON n.id=t.node_id " +
    "WHERE t.id=? AND j.project_id=? AND j.task_id=?",
    [tokenId, ...job])
  if (!row || !equal(digest, row.token_hash)) return
  let role
  try { role = JSON.parse(String(row.data)).role } catch { throw new StorageUnavailable("invalid worker token record") }
  if (!allows("checkpointEligible", {
    scope, project: row.project_id, task: row.task_id, role, revoked: Number(row.revoked ?? 0) !== 0, status: row.status,
    lease: row.lease_id, requested_lease: lease, expires: row.lease_expires_at == null ? null : Number(row.lease_expires_at), now: Date.now(),
  })) return

  const owner = String(row.owner_user_id)
  if (lease === undefined) return { owner }
  // Keep the authorization current until the checkpoint head and this guard commit together.
  const now = store.dialect === "mysql" ? "UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000" : "unixepoch('subsec')*1000"
  const guard: Statement = {
    sql: "UPDATE core_jobs SET revision=revision WHERE project_id=? AND task_id=? AND owner_user_id=? AND revision=? " +
      "AND lease_id=? AND status='running' AND lease_expires_at>" + now + " AND EXISTS (SELECT 1 FROM core_node_tokens t " +
      "LEFT JOIN core_nodes n ON n.id=t.node_id WHERE t.id=? AND t.token_hash=? AND t.revision=? " +
      "AND t.node_id=core_jobs.node_id AND COALESCE(n.revoked,0)=0)",
    params: [...job, owner, Number(row.job_revision), lease, tokenId, digest, Number(row.token_revision)], requireChanges: 1,
  }
  return { owner, guard }
}
