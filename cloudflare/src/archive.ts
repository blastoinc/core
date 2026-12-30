import { allows, decide, verdict } from "./blasto-policy"
import type { FleetState } from "./fleet_state"
import { t } from "./i18n"

type Data = Record<string, any>

// The state document says what is in the archive, so the two never disagree. A job whose only event is a notice has
// its patch, activity and reply there. An audit log that starts with a notice has its first `rows` rows there. Anything else
// in the archive is a leftover, which the next move replaces or removes. A Worker from before the archive shows the
// notices as they are, so it never hides that something is missing.
const NOTICE = "archived"
const notice = (key: "archived_job" | "archived_audit") => t(key, "en") + " " + t(key, "es")

const movedJob = (job?: Data) => job?.events?.[0]?.[NOTICE] === true
/** How many of a user's audit rows are in the archive. */
export const movedRows = (audit?: Data[]): number => audit?.[0]?.id === NOTICE ? audit[0].outputs.rows : 0

/** A job with its patch, activity and reply. Its fields keep their order. */
export function wholeJob(state: FleetState, project: string, job: Data): Data {
  const saved = movedJob(job) && state.archivedJob(project, job.task_id)
  return saved ? { ...job, ...JSON.parse(saved) } : job
}

/** Put the patch, activity and reply back into the stored job, before anything changes it. */
export function reopenJob(state: FleetState, project: string, job: Data) {
  Object.assign(job, wholeJob(state, project, job))
}

/** Remove what the document no longer refers to, such as the patch of a deleted job. */
export function dropLeftovers(state: FleetState, s: Data) {
  for (const { project, id } of state.archivedJobs())
    if (!movedJob(s.queues[project]?.[id])) state.dropArchivedJob(project, id)
}

/**
 * Move one batch out of the document. Run it in a transaction that also saves the document.
 * The policy picks what moves and how much fits in one batch, so a large document takes several steps.
 */
export function moveBatch(state: FleetState, s: Data) {
  state.createArchive()
  dropLeftovers(state, s)
  let moved = 0, changed = false, more = false
  for (const [project, queue] of Object.entries<Data>(s.queues))
    for (const [id, job] of Object.entries<Data>(queue)) {
      if (movedJob(job) || job.task_id !== id || !Array.isArray(job.events)) continue
      const { patch, events, report } = job
      const text = JSON.stringify({ patch, events, report })
      const choice = decide("archiveJob", { status: job.status, late: !!job.lost_lease, size: text.length, moved })
      more ||= choice === "later"
      if (choice !== "move") continue
      state.archiveJob(project, id, text)
      if (patch !== undefined) job.patch = ""
      if (report !== undefined) job.report = ""
      job.events = [{ ...events.at(-1)?.timestamp !== undefined && { timestamp: events.at(-1).timestamp },
        type: "status", summary: notice("archived_job"), [NOTICE]: true }]
      moved += text.length
      changed = true
    }
  for (const [key, db] of Object.entries<Data>(s.trust ?? {})) {
    if (!key.startsWith("u:") || !Array.isArray(db.audit)) continue
    const user = key.slice(2), before = movedRows(db.audit)
    const rows: Data[] = before ? db.audit.slice(1) : db.audit
    const texts = rows.map(row => JSON.stringify(row))
    let at = 0
    for (;;) {
      const plan = verdict<{ move: number, later: boolean }>("archiveAudit", { rows: rows.length - at, moved,
        newest: texts.slice(at).slice(-100).reverse().map(text => text.length), oldest: texts.slice(at, at + 100).map(text => text.length) })
      more ||= plan.later
      if (!plan.move) break
      if (!at) state.dropArchivedAudit(user, before)
      for (const text of texts.slice(at, at + plan.move)) {
        state.archiveAudit(user, before + ++at, text)
        moved += text.length
      }
    }
    if (!at) continue
    db.audit = [{ id: NOTICE, at: rows[at - 1].at, actor: user, tenant: user, surface: "api", action: "audit.archive",
      risk_tier: "read", decision: NOTICE, inputs: notice("archived_audit"), outputs: { rows: before + at } }, ...rows.slice(at)]
    changed = true
  }
  return { changed, more }
}

/** Whether the document grew enough since the last look to look again. */
export const archiveDue = (size: number, seen: number) => allows("archiveDue", { size, seen })
