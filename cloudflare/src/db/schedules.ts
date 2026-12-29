import { ask } from "../blasto-policy"
import type { Fleet } from "../fleet"
import type { Env } from "../index"
import { Licensing } from "../licensing"
import { base } from "../schedules"
import { licenseKeys } from "./license_keys"
import { workOn } from "./request"
import { insertIfAbsent, type Store } from "./store"

interface ScheduleSlot { id: string; owner: string; project: string; due: number }

/** Select due slots by the schedule index, including a slot missed while Core was offline. */
export async function dueSchedules(store: Store, now = Date.now()): Promise<ScheduleSlot[]> {
  const limit = Number(ask("storeBatch", store.dialect))
  const rows = await store.query("SELECT id, owner_user_id, project_id, next_run_at FROM core_schedules " +
    "WHERE status='active' AND next_run_at<=? ORDER BY next_run_at, id LIMIT ?", [now, limit])
  return rows.map(row => ({ id: row.id, owner: row.owner_user_id, project: row.project_id, due: Number(row.next_run_at) }))
}

/** Run the selected slot once. Retrying the unit reads the live schedule and checks the due time again. */
export function runScheduleSlot(store: Store, env: Env, slot: ScheduleSlot, license: Fleet["license"]) {
  const url = new URL(base + "/" + encodeURIComponent(slot.id) + "/run", "https://core.blasto.dev")
  return workOn(store, env, "cron:schedule", async (fleet, unit) => {
    fleet.license = license
    const response = await fleet.schedule(url, "POST", {}, slot.owner, undefined, !license?.valid, slot.due)
    const { run } = await response.json<{ run?: Record<string, unknown> }>()
    if (run) unit.beside([
      insertIfAbsent(store.dialect, "core_changes", ["project_id"], { project_id: slot.project, revision: 0 }),
      { sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id=?", params: [slot.project], requireChanges: 1 },
    ])
    return run
  }, { scheduleId: slot.id })
}

export async function runDueSchedules(store: Store, env: Env) {
  const slots = await dueSchedules(store)
  if (!slots.length) return
  // The license check can reach Admin, so it stays outside the units that may be retried.
  const licensing = new Licensing(env, licenseKeys(store, env.LICENSE_TENANT_ID?.trim() || "owner"), true)
  const license = await licensing.periodicStatus()
  for (const slot of slots) {
    try { await runScheduleSlot(store, env, slot, license) }
    catch (error) { console.error("scheduled task", error instanceof Error ? error.name : "error") }
  }
}
