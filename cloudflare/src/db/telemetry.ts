import { ask, holds, verdict } from "../blasto-policy"
import type { IntakeBatch } from "../intake-bridge"
import policy from "../../../blasto_node/intake.json"
import { CHUNKS, limits, sha256, splitStoredText } from "./legacy"
import { Conflict, insertIfAbsent, marks, StorageUnavailable, type Statement, type Store } from "./store"

interface TelemetryPermit {
  allowed: true
  owner: string
  receivedAt: number
  statements: Statement[]
}

type TelemetryWindow = { start: number; limit: number; retry_after: number }

const pendingCeiling = policy.limits.find(rule => rule.name === "max_pending_queue_depth")!.high
type IntakeJob = { task_id: string, status: string, pr?: boolean, merge_status?: string }

/** Intake needs status for linked jobs and a count of waiting jobs up to its highest cap. */
export async function intakeJobs(store: Store, owner: string, linked: string[]) {
  const project = " WHERE project_id='default' AND owner_user_id=?"
  const waiting = await store.query("SELECT task_id,status FROM core_jobs" + project + " AND status='waiting' ORDER BY task_id LIMIT ?", [owner, pendingCeiling])
  const jobs = new Map<string, IntakeJob>(waiting.map(row => [row.task_id, { task_id: row.task_id, status: row.status }]))
  const read = [...new Set(linked)]
  // D1 accepts at most 100 bindings. All joins use known table names and the same user and project.
  const limit = Math.floor(Number(ask("storeValues", store.dialect)) / 2) - 1
  if (!(limit > 0)) throw new StorageUnavailable("missing intake job batch size")
  for (let from = 0; from < read.length; from += limit) {
    const ids = read.slice(from, from + limit), lookup = project + " AND task_id IN (" + marks(ids.length) + ")"
    const columns = "SELECT task_id,status,revision,data, "
    const rows = await store.query(columns + "'archive' AS source FROM core_job_archive" + lookup + " UNION ALL " +
      columns + "'live' AS source FROM core_jobs" + lookup, [owner, ...ids, owner, ...ids])
    for (const row of rows) {
      const table = row.source === "archive" ? "core_job_archive" : "core_jobs"
      let data = String(row.data)
      if (data.startsWith(CHUNKS)) {
        const [hash, count] = data.slice(CHUNKS.length).split(":")
        const parts = await store.query("SELECT part,data FROM core_object_chunks WHERE object_hash=? ORDER BY part", [hash])
        const [same] = await store.query("SELECT 1 FROM " + table + " WHERE project_id='default' AND task_id=? AND owner_user_id=? AND revision=?",
          [row.task_id, owner, row.revision])
        if (!same) throw new Conflict("revision")
        if (parts.length !== Number(count) || parts.some((part, i) => Number(part.part) !== i))
          throw new StorageUnavailable("invalid intake job record")
        data = parts.map(part => part.data).join("")
      }
      let job
      try { job = JSON.parse(data) } catch { throw new StorageUnavailable("invalid intake job record") }
      jobs.set(row.task_id, { task_id: row.task_id, status: row.status, pr: Boolean(job.pr || (!job.pr_unlinked && job.pr_url)),
        merge_status: job.merge_status })
    }
  }
  return [...jobs.values()]
}

/** The intake submission only needs to find ID collisions and count active jobs for a free license. */
export async function intakeSubmission(store: Store, ids: string[], countActive: boolean) {
  const existing = new Set<string>()
  const limit = Number(ask("storeValues", store.dialect))
  if (!(limit > 0)) throw new StorageUnavailable("missing intake job batch size")
  for (let start = 0; start < ids.length; start += limit) {
    const group = ids.slice(start, start + limit)
    const rows = await store.query("SELECT task_id FROM core_jobs WHERE project_id='default' AND task_id IN (" + marks(group.length) + ")", group)
    for (const row of rows) existing.add(row.task_id)
  }
  let active = 0
  if (countActive) {
    const totals = await store.query("SELECT status,COUNT(*) AS total FROM core_jobs GROUP BY status")
    for (const row of totals) if (holds("freePremiumActive", row.status)) active += Number(row.total)
  }
  return { existing, active }
}

/** Check admission before parsing the body. Commit the returned guard with the intake changes. */
export async function admitTelemetry(store: Store, owner: string, now = Date.now()):
    Promise<TelemetryPermit | { allowed: false; retryAfter: number }> {
  const policy = verdict<TelemetryWindow | null>("telemetryDatabaseWindow", { now })
  if (!policy) throw new StorageUnavailable("invalid telemetry window")
  const { start, limit, retry_after } = policy
  const bucket = "telemetry:" + await sha256(owner)
  const slot = [bucket, start, limit]
  const full = await store.query("SELECT 1 FROM core_rate_limits WHERE bucket=? AND window_start=? AND count>=?", slot)
  if (full.length) return { allowed: false, retryAfter: retry_after }
  // The check above avoids planning saturated requests. This guard settles races at commit time.
  return { allowed: true, owner, receivedAt: now, statements: [
    insertIfAbsent(store.dialect, "core_rate_limits", ["bucket", "window_start"], { bucket, window_start: start, count: 0 }),
    { sql: "UPDATE core_rate_limits SET count=count+1 WHERE bucket=? AND window_start=? AND count<?", params: slot, requireChanges: 1 },
  ] }
}

/** Keep only the canonical events returned by intakePlan, after synchronous intake succeeds. */
export async function processedTelemetry(store: Store, permit: TelemetryPermit, batch: IntakeBatch,
    id: string = crypto.randomUUID()): Promise<Statement[]> {
  const { owner, receivedAt } = permit
  let payload = JSON.stringify(batch)
  const writes: Statement[] = []
  if (payload.length > limits().part) {
    const hash = await sha256("row:core_telemetry:payload:" + id), parts = splitStoredText(payload)
    const tuple = "(" + marks(3) + ")"
    const size = Math.floor(Number(ask("storeValues", store.dialect)) / 3)
    const rows = parts.map((data, part) => [hash, part, data])
    for (let start = 0; start < rows.length; start += size) {
      const group = rows.slice(start, start + size)
      writes.push({ sql: "INSERT INTO core_object_chunks (object_hash, part, data) VALUES " + group.map(() => tuple).join(","),
        params: group.flat(), requireChanges: group.length })
    }
    payload = CHUNKS + hash + ":" + parts.length
  }
  writes.push({ sql: "INSERT INTO core_telemetry (id, owner_user_id, received_at, status, payload) VALUES (?,?,?,?,?)",
    params: [id, owner, receivedAt, "processed", payload], requireChanges: 1 })
  return writes
}
