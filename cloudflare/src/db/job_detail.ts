import { CHUNKS } from "./legacy"
import { Conflict, retrying, StorageUnavailable, type SqlValue, type Store } from "./store"

type Data = Record<string, any>
type Authorize = (row: { owner_user_id: string }, projectId: string) => boolean | Promise<boolean>
type PartialOutput = { node_id: string; lease_id: string; text: string }

export type JobDetail =
  | { source: "fleet" | "archive"; job: Data; revision: string; partial?: PartialOutput; node?: Data }
  | { source: "sync"; id: string; job: Data; revision: string }
  | { source: "tombstone"; tombstone: Data }

// Only text from the current running lease is visible. A freeze can precede the next cleanup pass.
export const currentLiveJob = "EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_job_live.project_id " +
  "AND j.task_id=core_job_live.task_id AND j.lease_id=core_job_live.lease_id AND j.status='running')"

// Each branch names the one record it can return. Choose precedence from one snapshot, including
// when the job moves between the queue and the archive.
const DETAIL = `SELECT 0 AS rank_hint, j.data, j.owner_user_id, j.revision, j.node_id, j.lease_id, l.partial, NULL AS expires_at, j.created_at
  FROM core_jobs j LEFT JOIN core_job_live l
    ON l.project_id=j.project_id AND l.task_id=j.task_id AND l.lease_id=j.lease_id AND j.status='running'
  WHERE j.project_id=? AND j.task_id=?
  UNION ALL SELECT 1, data, owner_user_id, revision, NULL, NULL, NULL, NULL, created_at
    FROM core_job_archive WHERE project_id=? AND task_id=?
  UNION ALL SELECT 2, data, owner_user_id, revision, NULL, NULL, NULL, NULL, NULL
    FROM core_sync_jobs WHERE id=? AND project_id=?
  UNION ALL SELECT 3, data, owner_user_id, NULL, NULL, NULL, NULL, expires_at, NULL
    FROM core_job_tombstones WHERE project_id=? AND task_id=?
  ORDER BY rank_hint LIMIT 1`

async function decode<T>(store: Store, data: string): Promise<T> {
  if (data.startsWith(CHUNKS)) {
    const [hash, count] = data.slice(CHUNKS.length).split(":")
    const parts = await store.query("SELECT part,data FROM core_object_chunks WHERE object_hash=? ORDER BY part", [hash])
    if (!parts.length || parts.length !== Number(count) || parts.some((row, i) => Number(row.part) !== i))
      throw new Conflict("revision")
    data = parts.map(row => row.data).join("")
  }
  try { return JSON.parse(data) as T } catch { throw new StorageUnavailable("invalid stored job detail") }
}

/** Read just the selected job and its children. The caller supplies access and renders the response. */
export function readJobDetail(store: Store, projectId: string, taskId: string, authorize: Authorize): Promise<JobDetail | null> {
  const key = [projectId, taskId], syncId = projectId === "default" ? taskId : projectId + "/" + taskId
  return retrying(async () => {
    const [row] = await store.query(DETAIL, [...key, ...key, syncId, projectId, ...key])
    if (!row || !await authorize({ owner_user_id: row.owner_user_id }, projectId)) return null
    const rank = Number(row.rank_hint)
    const data = await decode<Data>(store, row.data)
    if (rank === 3) {
      if (row.data.startsWith(CHUNKS)) {
        const [same] = await store.query("SELECT 1 FROM core_job_tombstones WHERE project_id=? AND task_id=? AND owner_user_id=? AND data=? AND expires_at=?",
          [...key, row.owner_user_id, row.data, row.expires_at])
        if (!same) throw new Conflict("revision")
      }
      return { source: "tombstone", tombstone: data }
    }

    const synced = rank === 2
    const events = synced
      ? (await store.query("SELECT data FROM core_sync_events WHERE job_id=? ORDER BY id DESC LIMIT 100", [syncId])).reverse()
      : await store.query("SELECT data FROM core_job_events WHERE project_id=? AND task_id=? ORDER BY event_key", key)
    if (events.length || synced) {
      data.events = []
      for (const event of events) data.events.push(await decode(store, event.data))
    }

    // Events and split values can be read by separate statements at READ COMMITTED. Reject a
    // mixture from different versions before returning anything the caller could render.
    const table = synced ? "core_sync_jobs" : rank === 1 ? "core_job_archive" : "core_jobs"
    const where = synced ? "id=? AND project_id=?" : "project_id=? AND task_id=? AND created_at=?"
    const params: SqlValue[] = [...(synced ? [syncId, projectId] : [...key, row.created_at]), row.owner_user_id, row.revision]
    const [same] = await store.query(`SELECT 1 FROM ${table} WHERE ${where} AND owner_user_id=? AND revision=?`, params)
    if (!same) throw new Conflict("revision")
    const revision = String(row.revision)
    if (synced) return { source: "sync", id: syncId, job: data, revision }
    const partial = row.partial && row.node_id && row.lease_id
      ? { node_id: row.node_id, lease_id: row.lease_id, text: row.partial } : undefined
    const [nodeRow] = row.node_id && data.status === "running"
      ? await store.query("SELECT data FROM core_nodes WHERE id=?", [row.node_id]) : []
    const node = nodeRow && await decode<Data>(store, nodeRow.data)
    return { source: rank === 1 ? "archive" : "fleet", job: data, revision, ...(partial && { partial }), ...(node && { node }) }
  })
}
