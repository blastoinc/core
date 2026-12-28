import { ask, decide, verdict } from "./blasto-policy"
import { readJob, reviewResult, type Heartbeat, type Job } from "./core_service"
import type { MailState, Notify } from "./email"
import type { Fleet } from "./fleet"
import { t } from "./i18n"
import type { Language } from "./languages"
import { ensureReview } from "./review"
import { workerReport } from "./routing"
import { userKey } from "./tenants"

export const syncJobId = (project: string, task: string) => project === "default" ? task : project + "/" + task

export function syncWorkerName(project: string, worker: string, owner: string) {
  const local = syncJobId(project, worker)
  return owner === "owner" ? local : userKey("user_sync", owner) + "/" + local
}

export function syncLiveReport(body: Heartbeat, worker: string, at: number) {
  const { capabilities = {}, telemetry = {} } = workerReport(body)
  const { max_concurrency, active_jobs } = body.capabilities ?? {}
  return { node_id: worker, worker_id: worker, kind: "sync", version: body.state.version,
    last_heartbeat: at / 1000, telemetry,
    capabilities: { toolchains: {}, features: [], ...capabilities, max_concurrency, active_jobs } }
}

/** Ignore a report for a deleted job while the worker still owes Core that command's acknowledgement. */
export function reportedSyncJobs(jobs: Job[], commands: readonly { id: string, kind: string, data: string }[], ack: string[]) {
  const acknowledged = new Set(ack)
  const deleting = new Set(commands.filter(command => command.kind === "task" && !acknowledged.has(command.id))
    .map(command => JSON.parse(command.data)).filter(command => command.action === "delete").map(command => command.task_id))
  return jobs.filter(job => !deleting.has(job.task_id))
}

type Status = { audit: "reported" | "finish" | "", mail: "human_needed" | "activity" | "", stoppable: boolean }
type JobPlan = { job: Job, status: Status }

export function syncStatuses(project: string, jobs: Job[], stored: ReadonlyMap<string, string>): JobPlan[] {
  return jobs.map(job => {
    const before = stored.get(syncJobId(project, job.task_id))
    return { job, status: verdict<Status>("syncJobStatus", { status: job.status, previous: before === undefined ? null : readJob(before).status }) }
  })
}

/** An unchanged result keeps the stored record exactly, including its review version. */
export function reviewSyncJob(job: Job, saved: string | undefined) {
  const { review: _, ...next } = job
  if (saved !== undefined) {
    const { review, ...before } = JSON.parse(saved) as Job
    const choice = decide("syncReview", { unchanged: JSON.stringify(before) === JSON.stringify(next),
      review: !!review, same_result: reviewResult(before) === reviewResult(next) })
    if (choice === "keep") return undefined
    if (choice === "carry") Object.assign(next, { review })
  }
  ensureReview(next)
  return next
}

export function syncAudit(fleet: Fleet, current: string, jobs: JobPlan[], events: Heartbeat["events"]) {
  const byTask = new Map(jobs.map(({ job }) => [job.task_id, job]))
  fleet.trust(current, "worker", policy => {
    for (const event of events) {
      const job = byTask.get(event.task_id)
      if (job) policy.reportTools(job, [event])
    }
    for (const { job, status } of jobs) {
      if (status.audit === "reported") policy.audit("jobs.run", "reported", job, { prompt: job.prompt })
      if (status.audit === "finish") policy.finishRun(job, job)
    }
  })
}

export function syncNotify(owner: MailState, notify: Notify, jobs: JobPlan[], lang: Language = "en") {
  if (!owner?.email) return
  for (const { job, status } of jobs) if (status.mail)
    notify(owner, "notification", t("sync_review_task_notice", lang, { task_id: job.task_id, status: job.status }), status.mail)
}

export function syncStops(fleet: Fleet, current: string, reportedPaused: boolean, jobs: JobPlan[]) {
  const commands: { kind: "control" | "task", data: object }[] = []
  // An emergency stop also covers workers that joined after the stop was issued.
  fleet.trust(current, "worker", policy => {
    const paused = policy.paused({})
    if (paused && !reportedPaused) commands.push({ kind: "control", data: { action: "pause" } })
    for (const { job, status } of jobs)
      if (status.stoppable && (paused || policy.paused(job))) commands.push({ kind: "task", data: { task_id: job.task_id, action: "stop" } })
  }, true)
  return commands
}

export const syncEventHistory = () => Number(ask("syncEventLimit", ""))
