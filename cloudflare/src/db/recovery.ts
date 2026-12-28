import { ask } from "../blasto-policy"
import type { Env } from "../index"
import { workOn } from "./request"
import type { Store } from "./store"
import type { LeaseRecoveryScope } from "./unit"

/** One clock pass gives back a bounded set of leases and records recovery in small commits. */
export async function recoverWorkers(store: Store, env: Env, now = Date.now()) {
  const limit = 50
  // A changed row takes a statement and a revision guard. Leave room for the recovery log and parts.
  const batch = Math.max(2, Math.floor(Number(ask("storeBatch", store.dialect)) / 12))
  const ttl = (Number(env.LEASE_TTL) || 120) * 1000
  const nodes = await store.query("SELECT id FROM core_nodes WHERE revoked=0 AND drained=0 AND " +
    "role NOT IN ('model_server','file_server') AND (last_heartbeat IS NULL OR last_heartbeat<=? OR " +
    "(last_heartbeat<=? AND (health IS NULL OR health<>'degraded')) OR health IN ('offline','unhealthy')) " +
    "ORDER BY last_heartbeat,id LIMIT ?", [now - ttl, now - ttl / 2, limit])

  let page: LeaseRecoveryScope = { nodes: [], jobs: [] }, unfinished: string[] = []
  const keys = (rows: Record<string, any>[]): LeaseRecoveryScope["jobs"] => rows.map(row => [String(row.project_id), String(row.task_id)])
  const commit = async () => {
    if (!page.nodes.length && !page.jobs.length) return
    await workOn(store, env, "cron:worker-recovery", (fleet, unit) => {
      for (const id of page.nodes) unit.holdWorker(id)
      fleet.expireStaleLeases(unfinished)
    }, { recovery: page })
    page = { nodes: [], jobs: [] }
    unfinished = []
  }

  let remaining = limit
  for (const { id } of nodes) {
    for (;;) {
      const count = Math.min(remaining, batch - 1)
      const rows = await store.query("SELECT project_id,task_id FROM core_jobs WHERE node_id=? AND status='running' " +
        "ORDER BY project_id,task_id LIMIT ?", [id, count + 1])
      const more = rows.length > count
      if (more && !count) break
      const jobs = keys(rows.slice(0, count))
      if (page.nodes.length + page.jobs.length + 1 + jobs.length > batch) await commit()
      page.nodes.push(id)
      page.jobs.push(...jobs)
      remaining -= jobs.length
      if (!more) break
      unfinished.push(id)
      await commit()
    }
  }
  await commit()

  // Deadline expiry is independent of a worker's health. Take another bounded page after recovery
  // so a lease just given back above does not occupy a place in this pass.
  const expired = keys(await store.query("SELECT project_id,task_id FROM core_jobs WHERE status='running' AND lease_id IS NOT NULL " +
    "AND lease_expires_at<=? ORDER BY lease_expires_at,project_id,task_id LIMIT ?", [now, limit]))
  for (let from = 0; from < expired.length; from += batch) {
    page.jobs = expired.slice(from, from + batch)
    await commit()
  }
}
