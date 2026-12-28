// What Core does by the clock once the database holds its data. Until then the Durable Object's alarm does it.
import type { Env } from "./index"
import { withFleet } from "./db/request"
import { serves } from "./db/serve"
import { StorageUnavailable } from "./db/store"

/** Every minute: give back the jobs of workers that stopped reporting, and drop memory import previews that expired. */
export async function scheduled(_: ScheduledController, env: Env) {
  // A database that may not be served yet is left alone, as for a request. The requests say so with 503.
  const mode = await serves(env).catch(error => {
    if (!(error instanceof StorageUnavailable)) throw error
  })
  if (mode !== "database") return
  await withFleet(env, [], fleet => {
    fleet.expireStaleLeases()
    fleet.expireContextPreviews()
  }, "cron:expire")
}
