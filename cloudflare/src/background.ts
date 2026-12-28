// What Core does by the clock once the database holds its data. Until then the Durable Object's alarm does it.
import type { Env } from "./index"
import { publishDueOutbox } from "./db/outbox_queue"
import { serviceTools, workOn } from "./db/request"
import { serves } from "./db/serve"
import { openStore, retrying, StorageUnavailable, type Store } from "./db/store"
import { Unit } from "./db/unit"
export { consumeOutbox as queue } from "./db/outbox_queue"

/** Every minute: give back the jobs of workers that stopped reporting, drop memory import previews that expired and live text nobody writes any more, and do the outbox work that waits. */
export async function scheduled(_: ScheduledController, env: Env) {
  // A database that may not be served yet is left alone, as for a request. The requests say so with 503.
  const mode = await serves(env).catch(error => {
    if (!(error instanceof StorageUnavailable)) throw error
  })
  if (mode !== "database") return
  const store = await openStore(env)
  try {
    const now = Date.now(), ttl = (Number(env.LEASE_TTL) || 120) * 1000
    // One unit binds both candidate lists together. D1 allows 100 parameters per statement.
    const nodes = await store.query("SELECT id FROM core_nodes WHERE revoked=0 AND drained=0 AND " +
      "role NOT IN ('model_server','file_server') AND (last_heartbeat IS NULL OR last_heartbeat<=? OR " +
      "(last_heartbeat<=? AND (health IS NULL OR health<>'degraded')) OR health IN ('offline','unhealthy')) " +
      "ORDER BY last_heartbeat,id LIMIT 50", [now - ttl, now - ttl / 2])
    const expired = await store.query("SELECT lease_id FROM core_jobs WHERE status='running' AND lease_id IS NOT NULL " +
      "AND lease_expires_at<? ORDER BY lease_expires_at,project_id,task_id LIMIT 50", [now])
    if (nodes.length || expired.length) await workOn(store, env, "cron:worker-recovery", fleet => fleet.expireStaleLeases(), {
      recovery: { nodes: nodes.map(row => String(row.id)), leases: expired.map(row => String(row.lease_id)) },
    })
    await expirePreviews(store, env, now)
    // The text an agent was writing goes with its lease.
    await store.run("DELETE FROM core_job_live WHERE NOT EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_job_live.project_id " +
      "AND j.task_id=core_job_live.task_id AND j.lease_id=core_job_live.lease_id AND j.status='running')", [])
  } finally {
    await store.close()
  }
  // Last, since it waits on other services: the email and token renewals that are due.
  await publishDueOutbox(env)
}

async function expirePreviews(store: Store, env: Env, now: number) {
  const rows = await store.query("SELECT original_key FROM core_context WHERE expires_at<=? ORDER BY expires_at,key_hash LIMIT 500", [now])
  if (!rows.length) return
  const cutoff = new Date(now).toISOString(), tools = serviceTools(env, store)
  for (let start = 0; start < rows.length; start += 8) {
    const keys = rows.slice(start, start + 8).map(row => String(row.original_key))
    await retrying(async () => {
      const unit = await Unit.open(store, keys.map(key => "cred:" + key), tools)
      for (const key of keys) {
        const expiry = unit.get(key)?.expires_at
        if (typeof expiry === "string" && expiry <= cutoff) unit.delete(key)
      }
      await unit.commit()
    })
  }
}
