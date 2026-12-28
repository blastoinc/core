import { allows } from "../blasto-policy"
import { failure } from "../contract"
import { ownsSyncWorker, readJob, type Heartbeat, type Job } from "../core_service"
import type { MailState, Notify } from "../email"
import type { Fleet } from "../fleet"
import type { Language } from "../languages"
import { reportedSyncJobs, reviewSyncJob, syncAudit, syncEventHistory, syncJobId, syncLiveReport, syncNotify,
  syncStatuses, syncStops } from "../sync_heartbeat"
import { insertIfAbsent, type Store } from "./store"
import { loadSyncWorker, syncHeartbeatWrites, syncLivenessWrites, syncStoredJobs, syncWorkerScope } from "./sync_workers"
import type { Unit } from "./unit"

/** Stage one authenticated sync request in its existing request unit, including its change notice. */
export async function syncHeartbeat(store: Store, unit: Unit, fleet: Fleet, body: Heartbeat, owner: MailState, notify: Notify,
    current: string, lang?: Language): Promise<Response> {
  const { project, state, heartbeat, events, ack } = body, at = Date.now()
  const scope = syncWorkerScope(project, body.worker, current)
  if (!ownsSyncWorker(scope.worker, current)) return failure(400)
  const { jobs: reported, ...summary } = state, key = (task: string) => syncJobId(project, task)
  const before = await loadSyncWorker(store, scope, reported.map(job => job.task_id))
  const jobs = reportedSyncJobs(reported, before.commands, ack).map(job => ({ ...job, owner_user_id: current }))
  const plan = syncStoredJobs(before, new Set(jobs.map(job => key(job.task_id))))
  if (plan.some(({ action }) => action === "conflict")) return failure(409)
  const live = syncLiveReport(body, scope.worker, at)
  const liveness = await syncLivenessWrites(store, scope.worker, at, live)
  const stored = new Map<string, string>()
  const removed: Job[] = []
  for (const { row, action } of plan) {
    if ((action === "keep" || action === "remove") && row.data !== null) stored.set(row.id, row.data)
    if (action === "remove" && row.data !== null) removed.push(readJob(row.data))
  }
  const same = allows("syncSnapshotUnchanged", { summary: before.worker?.data === JSON.stringify(summary),
    job_count: stored.size === jobs.length, job_changes: jobs.filter(job => stored.get(key(job.task_id)) !== JSON.stringify(job)).length,
    events: events.length, ack: ack.length, commands: 0 })
  const finalJobs = same ? jobs : jobs.map(job => {
    const saved = stored.get(key(job.task_id))
    return reviewSyncJob(job, saved) ?? JSON.parse(saved!) as Job
  })
  const statuses = same ? [] : syncStatuses(project, jobs, stored)

  const created = fleet.ensureProject(project, true)
  if (!same) syncAudit(fleet, current, statuses, events)
  const commands = same ? [] : syncStops(fleet, current, state.paused, statuses)
  const { statements, remaining } = await syncHeartbeatWrites(store, before, {
    seen: heartbeat, summary, jobs: finalJobs, events, ack, commands, eventLimit: syncEventHistory(),
  }, plan)
  if (removed.length) fleet.buryJobs(project, removed)
  unit.beside([...statements, ...liveness])
  if (created || statements.length) unit.beside([
    insertIfAbsent(store.dialect, "core_changes", ["project_id"], { project_id: project, revision: 0 }),
    { sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id=?", params: [project], requireChanges: 1 },
  ])
  if (!same) syncNotify(owner, notify, statuses, lang)
  return Response.json(remaining)
}
