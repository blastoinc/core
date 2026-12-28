// What Core does by the clock once the database holds its data. Until then the Durable Object's alarm does it.
import type { Env } from "./index"
import { archiveJobs } from "./db/job_archive"
import { drain } from "./db/outbox"
import { withFleet } from "./db/request"
import { runDueSchedules } from "./db/schedules"
import { serves } from "./db/serve"
import { openStore, StorageUnavailable } from "./db/store"

export async function scheduled(event: ScheduledController, env: Env) {
  // A database that may not be served yet is left alone, as for a request. The requests say so with 503.
  const mode = await serves(env).catch(error => {
    if (!(error instanceof StorageUnavailable)) throw error
  })
  if (mode !== "database") return
  if (event.cron === "0 * * * *") {
    const store = await openStore(env)
    try {
      await archiveJobs(store, event.scheduledTime)
    } finally {
      await store.close()
    }
    return
  }
  // Minute maintenance recovers stale leases and clears expired scratch state before the outbox.
  await withFleet(env, [], fleet => {
    fleet.expireStaleLeases()
    fleet.expireContextPreviews()
  }, "cron:expire")
  // The text an agent was writing goes with its lease.
  const store = await openStore(env)
  try {
    await store.run("DELETE FROM core_job_live WHERE NOT EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_job_live.project_id " +
      "AND j.task_id=core_job_live.task_id AND j.lease_id=core_job_live.lease_id AND j.status='running')", [])
    await runDueSchedules(store, env)
  } finally {
    await store.close()
  }
  // Last, since it waits on other services: the email and token renewals that are due.
  await drain(env)
}
