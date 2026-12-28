import { failure } from "../contract"
import { ownsSyncWorker, readJob, type Heartbeat, type Job } from "../core_service"
import type { MailState, Notify } from "../email"
import type { Fleet } from "../fleet"
import type { Language } from "../languages"
import { reportedSyncJobs, reviewSyncJob, syncAudit, syncEventHistory, syncJobId, syncLiveReport, syncNotify,
  syncStatuses, syncStops } from "../sync_heartbeat"
import { insertIfAbsent, type Store } from "./store"
import { loadSyncWorker, syncHeartbeatWrites, syncLivenessWrites, syncWorkerScope } from "./sync_workers"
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
  for (const job of jobs) {
    const previous = before.jobs.get(key(job.task_id))
    if (previous && (previous.owner_user_id !== current || previous.project_id !== project)) return failure(409)
  }
  const live = syncLiveReport(body, scope.worker, at)
  const liveness = await syncLivenessWrites(store, scope.worker, at, live)
  const stored = new Map<string, string>()
  for (const row of before.jobs.values()) if (row.worker_id === scope.worker && row.data !== null) stored.set(row.id, row.data)
  const same = before.worker?.data === JSON.stringify(summary) && !events.length && !ack.length &&
    stored.size === jobs.length && jobs.every(job => stored.get(key(job.task_id)) === JSON.stringify(job))
  const finalJobs = same ? jobs : jobs.map(job => {
    const saved = stored.get(key(job.task_id))
    return reviewSyncJob(job, saved) ?? JSON.parse(saved!) as Job
  })
  const statuses = same ? [] : syncStatuses(project, jobs, stored)
  const reportedIds = new Set(jobs.map(job => key(job.task_id)))
  const removed = [...stored].filter(([id]) => !reportedIds.has(id)).map(([, data]) => readJob(data))

  const created = fleet.ensureProject(project, true)
  if (!same) syncAudit(fleet, current, statuses, events)
  const commands = same ? [] : syncStops(fleet, current, state.paused, statuses)
  const { statements, remaining } = await syncHeartbeatWrites(store, before, {
    seen: heartbeat, summary, jobs: finalJobs, events, ack, commands, eventLimit: syncEventHistory(),
  })
  if (removed.length) fleet.buryJobs(project, removed)
  unit.beside([...statements, ...liveness])
  if (created || statements.length) unit.beside([
    insertIfAbsent(store.dialect, "core_changes", ["project_id"], { project_id: project, revision: 0 }),
    { sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id=?", params: [project], requireChanges: 1 },
  ])
  if (!same) syncNotify(owner, notify, statuses, lang)
  return Response.json(remaining)
}
