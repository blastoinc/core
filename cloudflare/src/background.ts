// What Core does by the clock once the database holds its data. Until then the Durable Object's alarm does it.
import type { Env } from "./index"
import { withDirectActivity } from "./db/reverse_freeze"
import { publishDueOutbox } from "./db/outbox_queue"
import { serviceTools } from "./db/request"
import { recoverWorkers } from "./db/recovery"
import { serves } from "./db/serve"
import { openStore, retrying, StorageUnavailable, type Store } from "./db/store"
import { Unit } from "./db/unit"
import { archiveJobs } from "./db/job_archive"
import { expireAuthRecords } from "./db/auth_maintenance"
import { expireAuthAttempts } from "./db/auth_rate"
import { expireDatabaseComponents } from "./db/component_updates"
import { expireRemoteFrameObjects } from "./db/remote_frame_objects"
import { expireRemoteFrames, frameClock } from "./db/remote_frames"
import { runDueSchedules } from "./db/schedules"
import { cloudMode } from "./db/managed"

export { consumeOutbox as queue } from "./db/outbox_queue"

export async function scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
  // A database that may not be served yet is left alone, as for a request. The requests say so with 503.
  if (cloudMode(env) !== "existing") return // Managed workspaces use their own object alarm.
  const mode = await serves(env).catch(error => {
    if (!(error instanceof StorageUnavailable)) throw error
  })
  if (mode !== "database") return
  let admitted = false
  try {
    await withDirectActivity(() => openStore(env), "scheduled", ctx, async () => {
      admitted = true
      await runScheduled(event, env)
    })
  } catch (error) {
    if (admitted || !(error instanceof StorageUnavailable)) throw error
  }
}

async function runScheduled(event: ScheduledController, env: Env) {
  if (event.cron === "0 * * * *") {
    const store = await openStore(env)
    try {
      await archiveJobs(store, event.scheduledTime)
    } finally {
      await store.close()
    }
    return
  }
  const store = await openStore(env)
  let now: number | undefined
  try {
    const clock = Date.now()
    await recoverWorkers(store, env, clock)
    await expirePreviews(store, env, clock)
    await expireAuthAttempts(store)
    await expireAuthRecords(store)
    await expireRemoteFrames(store)
    if (env.STORAGE_BUCKET) now = await frameClock(store)
    // The text an agent was writing goes with its lease.
    await store.run("DELETE FROM core_job_live WHERE NOT EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_job_live.project_id " +
      "AND j.task_id=core_job_live.task_id AND j.lease_id=core_job_live.lease_id AND j.status='running')", [])
    await runDueSchedules(store, env)
  } finally {
    await store.close()
  }
  if (env.STORAGE_BUCKET && now !== undefined) {
    await expireRemoteFrameObjects(env.STORAGE_BUCKET, now).catch(error =>
      console.error("remote frame cleanup", { detail: error instanceof Error ? error.name : "error" }))
  }
  await expireDatabaseComponents(env)
  // Last, since it waits on other services: the email, logout and token renewals that are due.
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
