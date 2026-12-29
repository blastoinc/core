import { allows, decide } from "../blasto-policy"
import { revised } from "../job_waits"
import type { Store } from "./store"

type OpenStore = () => Promise<Pick<Store, "query" | "close">>
type Read = () => Promise<{ response: Response; user: string }>

// Use one snapshot of the job and its live text and fallbacks. Every lookup is by a key, and the
// synced history lookup uses the index on (job_id, id). No job body is fetched by a poll.
const MARK = `SELECT j.revision AS job_revision, j.created_at,
  CASE WHEN j.status='running' THEN j.lease_expires_at END AS running_lease_expires_at, l.revision AS live_revision, l.updated_at,
  a.revision AS archive_revision, a.archived_at, t.expires_at AS tombstone_expiry,
  s.revision AS sync_revision, (SELECT max(e.id) FROM core_sync_events e WHERE e.job_id=s.id) AS sync_event,
  (SELECT v FROM core_meta WHERE k='config_version') AS config_version
FROM (SELECT ? AS project_id, ? AS task_id, ? AS sync_id) AS wanted
LEFT JOIN core_jobs j ON j.project_id=wanted.project_id AND j.task_id=wanted.task_id
LEFT JOIN core_job_live l ON l.project_id=j.project_id AND l.task_id=j.task_id AND l.lease_id=j.lease_id AND j.status='running'
LEFT JOIN core_job_archive a ON a.project_id=wanted.project_id AND a.task_id=wanted.task_id
LEFT JOIN core_job_tombstones t ON t.project_id=wanted.project_id AND t.task_id=wanted.task_id AND t.expires_at>?
LEFT JOIN core_sync_jobs s ON s.id=wanted.sync_id`

async function mark(open: OpenStore, project: string, task: string, now: number) {
  const store = await open()
  try {
    const [row] = await store.query(MARK, [project, task, project === "default" ? task : project + "/" + task, now])
    if (row?.job_revision != null) {
      const leaseExpired = row.running_lease_expires_at != null &&
        allows("leaseExpiredFlag", { expires: Number(row.running_lease_expires_at), now })
      return JSON.stringify(["job", row.job_revision, row.created_at, row.live_revision, row.updated_at, row.config_version, leaseExpired])
    }
    return JSON.stringify(["fallback", row?.archive_revision, row?.archived_at, row?.config_version,
      row?.tombstone_expiry, row?.sync_revision, row?.sync_event])
  } finally {
    await store.close()
  }
}

function delay(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/** Polls one job while the shared wait policy allows. Keep one instance per Worker isolate. */
export class DirectJobWaits {
  private held = new Map<string, number>()

  constructor(private interval: (poll: number) => number, private now = Date.now, private pause = delay) {}

  /** Every answer, including the one at the deadline, comes from the caller's authorized read. */
  async answer(params: URLSearchParams, task: string, open: OpenStore, read: Read, signal?: AbortSignal,
      cancelled?: () => void) {
    const checkAbort = () => {
      if (!signal?.aborted) return
      cancelled?.()
      signal.throwIfAborted()
    }
    const fresh = async () => {
      checkAbort()
      const { response, user } = await read()
      return revised(response, user)
    }
    const after = params.get("after"), wait = params.get("wait")
    if (!after || !wait) return (await fresh()).response
    const project = params.get("project") || "default"
    checkAbort()
    // Take the marker before the first full read, so a change between reads is seen at the next poll.
    let seen = await mark(open, project, task, this.now())
    const initial = await fresh(), { status, revision, user } = initial
    const mine = this.held.get(user) ?? 0
    const total = [...this.held.values()].reduce((sum, count) => sum + count, 0)
    const ms = Number(decide("jobWait", { wait, after, revision, status, mine, total }))
    if (!ms) return initial.response
    this.held.set(user, mine + 1)
    const deadline = this.now() + ms
    try {
      for (let poll = 0; ; poll++) {
        const remaining = deadline - this.now()
        if (remaining <= 0) break
        const interval = this.interval(poll)
        if (!(interval > 0) || !Number.isFinite(interval)) throw new RangeError("invalid job poll interval")
        await this.pause(Math.min(interval, remaining), signal)
        checkAbort()
        if (this.now() >= deadline) break
        const next = await mark(open, project, task, this.now())
        if (next === seen) continue
        seen = next
        const answer = await fresh()
        if (answer.revision !== after) return answer.response
      }
      return (await fresh()).response
    } finally {
      const left = this.held.get(user)! - 1
      if (left) this.held.set(user, left)
      else this.held.delete(user)
    }
  }
}
