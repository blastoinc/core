// What Core does by the clock once the database holds its data. Until then the Durable Object's alarm does it.
import type { Env } from "./index"
import { expireAuthRecords } from "./db/auth_maintenance"
import { expireAuthAttempts } from "./db/auth_rate"
import { expireDatabaseComponents } from "./db/component_updates"
import { drain } from "./db/outbox"
import { expireRemoteFrameObjects } from "./db/remote_frame_objects"
import { expireRemoteFrames, frameClock } from "./db/remote_frames"
import { withFleet } from "./db/request"
import { serves } from "./db/serve"
import { cloudMode } from "./db/managed"
import { openStore, StorageUnavailable } from "./db/store"

/** Every minute: give back the jobs of workers that stopped reporting, drop memory import previews that expired and live text nobody writes any more, and do the outbox work that waits. */
export async function scheduled(_: ScheduledController, env: Env) {
  // A database that may not be served yet is left alone, as for a request. The requests say so with 503.
  if (cloudMode(env) !== "existing") return // Managed workspaces use their own object alarm.
  const mode = await serves(env).catch(error => {
    if (!(error instanceof StorageUnavailable)) throw error
  })
  if (mode !== "database") return
  await withFleet(env, [], fleet => {
    fleet.expireStaleLeases()
    fleet.expireContextPreviews()
  }, "cron:expire")
  // The text an agent was writing goes with its lease.
  const store = await openStore(env)
  let now: number | undefined
  try {
    await expireAuthAttempts(store)
    await expireAuthRecords(store)
    await expireRemoteFrames(store)
    if (env.STORAGE_BUCKET) now = await frameClock(store)
    await store.run("DELETE FROM core_job_live WHERE NOT EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_job_live.project_id " +
      "AND j.task_id=core_job_live.task_id AND j.lease_id=core_job_live.lease_id AND j.status='running')", [])
  } finally {
    await store.close()
  }
  if (env.STORAGE_BUCKET && now !== undefined) {
    await expireRemoteFrameObjects(env.STORAGE_BUCKET, now).catch(error =>
      console.error("remote frame cleanup", { detail: error instanceof Error ? error.name : "error" }))
  }
  await expireDatabaseComponents(env)
  // Last, since it waits on other services: the email, logout and token renewals that are due.
  await drain(env)
}
