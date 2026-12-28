import { ask } from "../blasto-policy"
import { ownsSyncWorker, type Heartbeat } from "../core_service"
import { Conflict, marks, revise, type Statement, type Store } from "./store"

export interface SyncScope {
  worker: string
  project: string
  owner: string
}

interface WorkerRow {
  seen: string
  data: string
  revision: number
}

interface JobRow {
  id: string
  worker_id: string
  project_id: string
  owner_user_id: string
  data: string | null
  revision: number
}

interface CommandRow {
  id: string
  kind: string
  data: string
}

type Command = { kind: "answer" | "append" | "control" | "task", data: object }

export interface SyncWorkerState {
  scope: SyncScope
  worker: WorkerRow | undefined
  jobs: ReadonlyMap<string, JobRow>
  reported: ReadonlySet<string>
  commands: readonly CommandRow[]
}

export interface SyncWorkerWrite {
  seen: string
  summary: Omit<Heartbeat["state"], "jobs">
  /** The final snapshot after applying the heartbeat, pending-delete and review rules. */
  jobs: readonly Heartbeat["state"]["jobs"][number][]
  events: readonly Heartbeat["events"][number][]
  ack: readonly string[]
  commands?: readonly Command[]
  /** How much sync event history the handler keeps. */
  eventLimit: number
}

export const syncJobId = (project: string, task: string) => project === "default" ? task : project + "/" + task

function groups<T>(items: readonly T[], limit: number): T[][] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid sync batch size")
  const result: T[][] = []
  for (let index = 0; index < items.length; index += limit) result.push(items.slice(index, index + limit))
  return result
}

const pending = (worker: string): Statement => ({
  sql: "SELECT id, kind, data FROM core_worker_commands WHERE worker_id=? ORDER BY seq",
  params: [worker],
})

/** Read the one worker, its jobs and commands, and the identities of any other reported jobs. */
export async function loadSyncWorker(store: Store, scope: SyncScope, tasks: readonly string[]): Promise<SyncWorkerState> {
  if (!ownsSyncWorker(scope.worker, scope.owner)) throw new Conflict("duplicate")
  const { worker, project, owner } = scope
  const reported = new Set(tasks.map(task => syncJobId(project, task)))
  const values = Number(ask("storeValues", store.dialect)), batch = Number(ask("storeBatch", store.dialect))
  const reads: Statement[] = [
    // Read this guard first, so MySQL READ COMMITTED cannot pair a new revision with older jobs or commands.
    { sql: "SELECT seen, data, revision FROM core_sync_workers WHERE id=?", params: [worker] },
    { sql: "SELECT id, worker_id, project_id, owner_user_id, data, revision FROM core_sync_jobs " +
      "WHERE worker_id=? AND project_id=? AND owner_user_id=?", params: [worker, project, owner] },
    pending(worker),
    ...groups([...reported], values).map((ids): Statement => ({
      sql: "SELECT id, worker_id, project_id, owner_user_id, revision FROM core_sync_jobs WHERE id IN (" + marks(ids.length) + ")",
      params: ids,
    })),
  ]
  const results: Awaited<ReturnType<Store["atomic"]>> = []
  for (const part of groups(reads, batch)) results.push(...await store.atomic(part))
  const [saved, own, commands, ...identified] = results
  const jobs = new Map<string, JobRow>()
  for (const row of identified.flatMap(result => result.rows)) jobs.set(String(row.id), { ...row, data: null } as JobRow)
  for (const row of own.rows) jobs.set(String(row.id), row as JobRow)
  return { scope, worker: saved.rows[0] as WorkerRow | undefined, jobs, reported, commands: commands.rows as CommandRow[] }
}

const slots = { answer: "answers", append: "appends", control: "commands", task: "tasks" } as const

function commandReply(rows: readonly CommandRow[]) {
  const result: Record<typeof slots[keyof typeof slots], Record<string, unknown>[]> = { answers: [], appends: [], commands: [], tasks: [] }
  for (const { id, kind, data } of rows) {
    if (Object.hasOwn(slots, kind)) result[slots[kind as keyof typeof slots]].push({ ...JSON.parse(data), id })
  }
  return result
}

/** Keep each command type in delivery order and expose the storage ID used for acknowledgement. */
export async function readSyncCommands(store: Store, worker: string) {
  const { sql, params } = pending(worker)
  return commandReply(await store.query(sql, params) as CommandRow[])
}

function inserts(table: string, columns: string[], rows: (string | number)[][], values: number): Statement[] {
  const tuple = "(" + marks(columns.length) + ")"
  return groups(rows, Math.floor(values / columns.length)).map(group => ({
    sql: "INSERT INTO " + table + " (" + columns.join(",") + ") VALUES " + group.map(() => tuple).join(","),
    params: group.flat(), requireChanges: group.length,
  }))
}

function commandRows(commands: readonly Command[]): CommandRow[] {
  return commands.map(command => ({ id: crypto.randomUUID(), kind: command.kind, data: JSON.stringify(command.data) }))
}

function commandInserts(worker: string, commands: readonly CommandRow[], values: number) {
  return inserts("core_worker_commands", ["id", "worker_id", "kind", "data"],
    commands.map(command => [command.id, worker, command.kind, command.data]), values)
}

/** Queue commands for an existing sync worker without racing the snapshot that reads them. */
export function syncCommandWrites(store: Store, state: Pick<SyncWorkerState, "scope" | "worker">, commands: readonly Command[]): Statement[] {
  if (!commands.length) return []
  if (!state.worker) throw new Conflict("revision")
  const { worker } = state.scope
  return [revise("core_sync_workers", {}, { id: worker }, Number(state.worker.revision)),
    ...commandInserts(worker, commandRows(commands), Number(ask("storeValues", store.dialect)))]
}

/** Build the complete atomic write, suitable for Unit.beside when the heartbeat changes fleet state too. */
export function syncHeartbeatWrites(store: Store, state: SyncWorkerState, write: SyncWorkerWrite) {
  const { project, owner, worker } = state.scope
  const values = Number(ask("storeValues", store.dialect))
  const data = JSON.stringify(write.summary)
  const incoming = new Map(write.jobs.map(job => [syncJobId(project, job.task_id), { ...job, owner_user_id: owner }]))
  const removed = [...state.jobs.values()].filter(row => row.worker_id === worker && row.project_id === project &&
    row.owner_user_id === owner && !incoming.has(row.id))
  const changed: { original: JobRow, data: string }[] = [], added: string[][] = []
  for (const [id, job] of incoming) {
    if (!state.reported.has(id)) throw new RangeError("sync job was not read")
    const original = state.jobs.get(id), saved = JSON.stringify(job)
    if (!original) added.push([id, project, worker, owner, saved])
    else {
      if (original.owner_user_id !== owner || original.project_id !== project) throw new Conflict("duplicate")
      if (original.worker_id !== worker || original.data !== saved) changed.push({ original, data: saved })
    }
  }
  const events = write.events.flatMap(event => {
    const id = syncJobId(project, event.task_id)
    return incoming.has(id) ? [[id, JSON.stringify(event)]] : []
  })
  const ack = new Set(write.ack), commands = commandRows(write.commands ?? [])
  const remaining = commandReply([...state.commands.filter(row => !ack.has(row.id)), ...commands])
  const statements: Statement[] = []
  if (state.worker && state.worker.data === data && !removed.length && !changed.length && !added.length &&
      !write.events.length && !ack.size && !commands.length) return { statements, remaining }
  // Every mutation advances the worker guard. An unchanged heartbeat does no writes.
  statements.push(state.worker
    ? revise("core_sync_workers", { seen: write.seen, data }, { id: worker }, Number(state.worker.revision))
    : { sql: "INSERT INTO core_sync_workers (id, seen, data) VALUES (?,?,?)", params: [worker, write.seen, data], requireChanges: 1 })
  for (const rows of groups(removed, Math.floor((values - 3) / 2))) {
    statements.push({ sql: "DELETE FROM core_sync_jobs WHERE worker_id=? AND project_id=? AND owner_user_id=? AND (" +
      rows.map(() => "(id=? AND revision=?)").join(" OR ") + ")",
      params: [worker, project, owner, ...rows.flatMap(row => [row.id, Number(row.revision)])], requireChanges: rows.length })
  }
  for (const rows of groups(removed, values)) statements.push({
    sql: "DELETE FROM core_sync_events WHERE job_id IN (" + marks(rows.length) + ")", params: rows.map(row => row.id),
  })
  for (const rows of groups(changed, Math.floor((values - 3) / 5))) {
    statements.push({ sql: "UPDATE core_sync_jobs SET worker_id=?, data=CASE id " + rows.map(() => "WHEN ? THEN ?").join(" ") +
      " ELSE data END, revision=revision+1 WHERE project_id=? AND owner_user_id=? AND (" +
      rows.map(() => "(id=? AND worker_id=? AND revision=?)").join(" OR ") + ")",
      params: [worker, ...rows.flatMap(row => [row.original.id, row.data]), project, owner,
        ...rows.flatMap(({ original }) => [original.id, original.worker_id, Number(original.revision)])], requireChanges: rows.length })
  }
  statements.push(...inserts("core_sync_jobs", ["id", "project_id", "worker_id", "owner_user_id", "data"], added, values))
  for (const rows of groups(events, Math.floor((values - 3) / 2))) statements.push({
    // A job can change workers after the read. Treat an event for a job that moved as a conflict.
    sql: "INSERT INTO core_sync_events (job_id, data) SELECT incoming.job_id, incoming.payload FROM (" +
      rows.map((_, index) => index ? "SELECT ?,?," + index : "SELECT ? AS job_id, ? AS payload, 0 AS ordinal").join(" UNION ALL ") +
      ") AS incoming JOIN core_sync_jobs AS job ON job.id=incoming.job_id " +
      "WHERE job.worker_id=? AND job.project_id=? AND job.owner_user_id=? ORDER BY incoming.ordinal",
    params: [...rows.flat(), worker, project, owner], requireChanges: rows.length,
  })
  // The derived aggregate keeps the retention delete portable to MySQL, which rejects reading its target directly.
  if (events.length) statements.push({
    sql: "DELETE FROM core_sync_events WHERE id <= (SELECT latest FROM " +
      "(SELECT max(id) AS latest FROM core_sync_events) AS high_water) - ?",
    params: [write.eventLimit],
  })
  for (const ids of groups([...ack], values - 1)) statements.push({
    sql: "DELETE FROM core_worker_commands WHERE worker_id=? AND id IN (" + marks(ids.length) + ")", params: [worker, ...ids],
  })
  statements.push(...commandInserts(worker, commands, values))
  return { statements, remaining }
}
