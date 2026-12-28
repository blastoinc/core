import { ask, verdict } from "../blasto-policy"
import { insertIfAbsent, marks, retrying, StorageUnavailable, type Statement, type Store } from "./store"

type ArchivePlan = { before: number; limit: number; statuses: string[] }
type JobRow = { project_id: string; task_id: string; created_at: number; revision: number }

const columns = ["project_id", "task_id", "tenant_id", "owner_user_id", "status", "node_id", "lease_id",
  "lease_expires_at", "created_at", "updated_at", "finished_at", "revision", "data"]
// A job saved before the finish timestamp was added can age from the last direct write. Unknown
// legacy timestamps were stored as zero, so migration alone cannot make a job old enough.
const finished = "COALESCE(NULLIF(finished_at,0), NULLIF(updated_at,0))"
const copied = columns.map(column => column === "finished_at" ? finished : column).join(", ")

/** Move one bounded batch of jobs and announce the project change in the same transaction. */
export async function archiveJobs(store: Store, now = Date.now()): Promise<number> {
  const plan = verdict<ArchivePlan | null>("jobArchivePlan", { now })
  if (!plan) throw new StorageUnavailable("invalid archive time")
  const { statuses, before, limit } = plan
  const room = Math.floor((Number(ask("storeValues", store.dialect)) - 1) / 4)
  return retrying(async () => {
    const jobs = await store.query("SELECT project_id, task_id, created_at, revision FROM core_jobs " +
      "WHERE status IN (" + marks(statuses.length) + ") AND " + finished + " > 0 AND " + finished + " < ? " +
      "AND NOT EXISTS (SELECT 1 FROM core_job_archive a WHERE a.project_id=core_jobs.project_id AND a.task_id=core_jobs.task_id) " +
      "ORDER BY " + finished + ", project_id, task_id LIMIT ?", [...statuses, before, limit]) as JobRow[]
    if (!jobs.length) return 0
    const writes: Statement[] = []
    for (let offset = 0; offset < jobs.length; offset += room) {
      const batch = jobs.slice(offset, offset + room)
      const guard = batch.map(() => "(project_id=? AND task_id=? AND created_at=? AND revision=?)").join(" OR ")
      const args = batch.flatMap(job => [job.project_id, job.task_id, Number(job.created_at), Number(job.revision)])
      writes.push({ sql: "INSERT INTO core_job_archive (" + columns.join(", ") + ", archived_at) " +
        "SELECT " + copied + ", ? FROM core_jobs WHERE " + guard, params: [now, ...args], requireChanges: batch.length },
      { sql: "DELETE FROM core_jobs WHERE " + guard, params: args, requireChanges: batch.length },
      { sql: "DELETE FROM core_job_live WHERE " + batch.map(() => "(project_id=? AND task_id=?)").join(" OR "),
        params: batch.flatMap(job => [job.project_id, job.task_id]) })
    }
    // Event lists, dependencies and split data keep their original project/task keys.
    const projects = [...new Set(jobs.map(job => job.project_id))]
    for (const project of projects) writes.push(insertIfAbsent(store.dialect, "core_changes", ["project_id"], { project_id: project, revision: 0 }))
    writes.push({ sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id IN (" + marks(projects.length) + ")",
      params: projects, requireChanges: projects.length })
    await store.atomic(writes)
    return jobs.length
  })
}
