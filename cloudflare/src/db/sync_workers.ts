import { allows, ask, verdict } from "../blasto-policy"
import { ownsSyncWorker, type Heartbeat } from "../core_service"
import { syncJobId, syncWorkerName } from "../sync_heartbeat"
import { CHUNKS, limits, sha256, splitStoredText } from "./legacy"
import { Conflict, marks, revise, StorageUnavailable, type Statement, type Store } from "./store"

export interface SyncScope {
  worker: string
  project: string
  owner: string
}

interface StoredText {
  data: string | null
  pointer?: string | null
  revision?: number
}

interface WorkerRow extends StoredText {
  seen: string
  data: string
  revision: number
}

interface JobRow extends StoredText {
  id: string
  worker_id: string
  project_id: string
  owner_user_id: string
  data: string | null
  revision: number
}

interface CommandRow extends StoredText {
  id: string
  kind: string
  data: string
}

export type Command = { kind: "answer" | "append" | "control" | "task", data: object }
type JobStorage = { row: JobRow, action: "conflict" | "outside" | "keep" | "remove" }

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

export { syncJobId } from "../sync_heartbeat"

export function syncWorkerScope(project: string, worker: string, owner: string): SyncScope {
  return { project, owner, worker: syncWorkerName(project, worker, owner) }
}

function groups<T>(items: readonly T[], limit: number): T[][] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid sync batch size")
  const result: T[][] = []
  for (let index = 0; index < items.length; index += limit) result.push(items.slice(index, index + limit))
  return result
}

/** Put comparison facts through the storage policy without passing job IDs or payloads. */
export function syncStoredJobs(state: SyncWorkerState, incoming: ReadonlySet<string>): JobStorage[] {
  const { worker, project, owner } = state.scope
  return groups([...state.jobs.values()], 100).flatMap(rows => {
    const plan = verdict<JobStorage["action"][]>("syncStorageJobs", rows.map(row => ({
      incoming: incoming.has(row.id), worker: row.worker_id === worker,
      project: row.project_id === project, owner: row.owner_user_id === owner,
    })))
    if (plan.length !== rows.length) throw new StorageUnavailable("incomplete sync storage plan")
    return rows.map((row, index) => ({ row, action: plan[index] }))
  })
}

type TextTable = "core_sync_workers" | "core_sync_jobs" | "core_sync_events" | "core_worker_commands" | "core_node_live"
type TextPart = [hash: string, part: number, data: string]
type TextSource = { table: Exclude<TextTable, "core_sync_events">, id: string, row: StoredText }
const pointer = (value: string) => /^chunks:([0-9a-f]{64}):([1-9][0-9]*)$/.exec(value)

async function loadText(store: Store, sources: TextSource[]) {
  const split = sources.filter(({ row }) => row.data?.startsWith(CHUNKS))
  const batch = Math.floor(Number(ask("storeBatch", store.dialect)) / 2)
  for (const group of groups(split, batch)) {
    const pointers = group.map(({ row }) => pointer(row.data!))
    if (pointers.some(value => !value)) throw new StorageUnavailable("invalid sync payload pointer")
    const rows = await store.atomic([
      ...pointers.map(value => ({ sql: "SELECT part, data FROM core_object_chunks WHERE object_hash=? ORDER BY part", params: [value![1]] })),
      ...group.map(({ table, id, row }) => ({
        sql: "SELECT data" + (row.revision === undefined ? "" : ", revision") + " FROM " + table + " WHERE id=?", params: [id],
      })),
    ])
    for (const [index, { row }] of group.entries()) {
      const saved = rows[group.length + index].rows[0], parts = rows[index].rows
      if (!saved || saved.data !== row.data || String(saved.revision) !== String(row.revision)) throw new Conflict("revision")
      if (parts.length !== Number(pointers[index]![2]) || parts.some((part, at) => Number(part.part) !== at))
        throw new StorageUnavailable("incomplete sync payload")
      row.pointer = row.data
      row.data = parts.map(part => part.data).join("")
    }
  }
}

async function storageText(table: TextTable, id: string | undefined, data: string, chunks: TextPart[]) {
  if (data.length <= limits().part) return data
  const hash = await sha256("row:" + table + ":data:" + (id ?? crypto.randomUUID()))
  const parts = splitStoredText(data)
  parts.forEach((value, index) => chunks.push([hash, index, value]))
  return CHUNKS + hash + ":" + parts.length
}

function removeParts(records: readonly StoredText[], values: number): Statement[] {
  const hashes = new Set(records.flatMap(({ pointer: value }) => value ? [pointer(value)?.[1]] : []).filter((hash): hash is string => !!hash))
  return groups([...hashes], values).map(ids => ({
    sql: "DELETE FROM core_object_chunks WHERE object_hash IN (" + marks(ids.length) + ")", params: ids,
  }))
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
    ...groups([...reported], values - 2).map((ids): Statement => ({
      sql: "SELECT id, worker_id, project_id, owner_user_id, revision, CASE WHEN owner_user_id=? AND data LIKE ? THEN data END AS pointer " +
        "FROM core_sync_jobs WHERE id IN (" + marks(ids.length) + ")", params: [owner, CHUNKS + "%", ...ids],
    })),
  ]
  const results: Awaited<ReturnType<Store["atomic"]>> = []
  for (const part of groups(reads, batch)) results.push(...await store.atomic(part))
  const [saved, own, commands, ...identified] = results
  const jobs = new Map<string, JobRow>()
  for (const row of identified.flatMap(result => result.rows)) jobs.set(String(row.id), { ...row, data: null } as JobRow)
  for (const row of own.rows) jobs.set(String(row.id), row as JobRow)
  const storedWorker = saved.rows[0] as WorkerRow | undefined, storedCommands = commands.rows as CommandRow[]
  await loadText(store, [
    ...(storedWorker ? [{ table: "core_sync_workers" as const, id: worker, row: storedWorker }] : []),
    ...own.rows.map(row => ({ table: "core_sync_jobs" as const, id: String(row.id), row: row as JobRow })),
    ...storedCommands.map(row => ({ table: "core_worker_commands" as const, id: row.id, row })),
  ])
  return { scope, worker: storedWorker, jobs, reported, commands: storedCommands }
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
  const rows = await store.query(sql, params) as CommandRow[]
  await loadText(store, rows.map(row => ({ table: "core_worker_commands", id: row.id, row })))
  return commandReply(rows)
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

async function commandInserts(worker: string, commands: readonly CommandRow[], values: number, chunks: TextPart[]) {
  return inserts("core_worker_commands", ["id", "worker_id", "kind", "data"],
    await Promise.all(commands.map(async ({ id, kind, data }) =>
      [id, worker, kind, await storageText("core_worker_commands", id, data, chunks)])), values)
}

/** Queue commands for an existing sync worker without racing the snapshot that reads them. */
export async function syncCommandWrites(store: Store, state: Pick<SyncWorkerState, "scope" | "worker">, commands: readonly Command[]): Promise<Statement[]> {
  if (!commands.length) return []
  if (!state.worker) throw new Conflict("revision")
  return guardedCommands(store, state.scope.worker, Number(state.worker.revision), commands)
}

async function guardedCommands(store: Store, worker: string, revision: number, commands: readonly Command[]) {
  const values = Number(ask("storeValues", store.dialect)), chunks: TextPart[] = []
  const queued = await commandInserts(worker, commandRows(commands), values, chunks)
  return [revise("core_sync_workers", {}, { id: worker }, revision),
    ...inserts("core_object_chunks", ["object_hash", "part", "data"], chunks, values), ...queued]
}

/** Build the complete atomic write, suitable for Unit.beside when the heartbeat changes fleet state too. */
export async function syncHeartbeatWrites(store: Store, state: SyncWorkerState, write: SyncWorkerWrite,
    planned?: readonly JobStorage[]) {
  const { project, owner, worker } = state.scope
  const values = Number(ask("storeValues", store.dialect))
  const data = JSON.stringify(write.summary), chunks: TextPart[] = []
  const incoming = new Map(write.jobs.map(job => [syncJobId(project, job.task_id), { ...job, owner_user_id: owner }]))
  const plan = planned ?? syncStoredJobs(state, new Set(incoming.keys()))
  if (plan.some(({ action }) => action === "conflict")) throw new Conflict("duplicate")
  const removed = plan.filter(({ action }) => action === "remove").map(({ row }) => row)
  const changed: { original: JobRow, data: string }[] = [], added: string[][] = [], unchanged = new Map<string, JobRow>()
  for (const [id, job] of incoming) {
    if (!state.reported.has(id)) throw new RangeError("sync job was not read")
    const original = state.jobs.get(id), saved = JSON.stringify(job)
    if (!original) added.push([id, project, worker, owner, await storageText("core_sync_jobs", id, saved, chunks)])
    else {
      if (original.worker_id !== worker || original.data !== saved)
        changed.push({ original, data: await storageText("core_sync_jobs", id, saved, chunks) })
      else unchanged.set(id, original)
    }
  }
  const events = write.events.flatMap(event => {
    const id = syncJobId(project, event.task_id)
    return incoming.has(id) ? [[id, JSON.stringify(event)]] : []
  })
  const eventOnlyJobs = [...new Set(events.map(([id]) => id))].flatMap(id => {
    const row = unchanged.get(id)
    return row ? [row] : []
  })
  const ack = new Set(write.ack), commands = commandRows(write.commands ?? [])
  const remaining = commandReply([...state.commands.filter(row => !ack.has(row.id)), ...commands])
  const statements: Statement[] = []
  if (allows("syncSnapshotUnchanged", { summary: state.worker?.data === data, job_count: true,
    job_changes: removed.length + changed.length + added.length, events: write.events.length,
    ack: ack.size, commands: commands.length })) return { statements, remaining }
  // Every mutation advances the worker guard. An unchanged heartbeat does no writes.
  const workerChanged = state.worker?.data !== data
  const stored = workerChanged ? await storageText("core_sync_workers", worker, data, chunks) : state.worker?.pointer ?? data
  statements.push(state.worker
    ? revise("core_sync_workers", { seen: write.seen, data: stored }, { id: worker }, Number(state.worker.revision))
    : { sql: "INSERT INTO core_sync_workers (id, seen, data) VALUES (?,?,?)", params: [worker, write.seen, stored], requireChanges: 1 })
  statements.push(...removeParts([...removed, ...changed.map(row => row.original), ...state.commands.filter(row => ack.has(row.id)),
    ...(workerChanged && state.worker ? [state.worker] : [])], values))
  for (const rows of groups(removed, Math.floor((values - 3) / 2))) {
    statements.push({ sql: "DELETE FROM core_sync_jobs WHERE worker_id=? AND project_id=? AND owner_user_id=? AND (" +
      rows.map(() => "(id=? AND revision=?)").join(" OR ") + ")",
      params: [worker, project, owner, ...rows.flatMap(row => [row.id, Number(row.revision)])], requireChanges: rows.length })
  }
  for (const rows of groups(removed, values - 1)) {
    const clause = "job_id IN (" + marks(rows.length) + ")", params = rows.map(row => row.id)
    statements.push({ sql: "DELETE FROM core_object_chunks WHERE object_hash IN (SELECT substr(data,8,64) FROM core_sync_events " +
      "WHERE data LIKE ? AND " + clause + ")", params: [CHUNKS + "%", ...params] },
    { sql: "DELETE FROM core_sync_events WHERE " + clause, params })
  }
  for (const rows of groups(changed, Math.floor((values - 3) / 5))) {
    statements.push({ sql: "UPDATE core_sync_jobs SET worker_id=?, data=CASE id " + rows.map(() => "WHEN ? THEN ?").join(" ") +
      " ELSE data END, revision=revision+1 WHERE project_id=? AND owner_user_id=? AND (" +
      rows.map(() => "(id=? AND worker_id=? AND revision=?)").join(" OR ") + ")",
      params: [worker, ...rows.flatMap(row => [row.original.id, row.data]), project, owner,
        ...rows.flatMap(({ original }) => [original.id, original.worker_id, Number(original.revision)])], requireChanges: rows.length })
  }
  // Job detail reads the event history separately, so event-only updates must advance its fence too.
  for (const rows of groups(eventOnlyJobs, Math.floor((values - 3) / 2))) {
    statements.push({ sql: "UPDATE core_sync_jobs SET revision=revision+1 WHERE worker_id=? AND project_id=? AND owner_user_id=? AND (" +
      rows.map(() => "(id=? AND revision=?)").join(" OR ") + ")",
      params: [worker, project, owner, ...rows.flatMap(row => [row.id, Number(row.revision)])], requireChanges: rows.length })
  }
  statements.push(...inserts("core_sync_jobs", ["id", "project_id", "worker_id", "owner_user_id", "data"], added, values))
  const encodedEvents = await Promise.all(events.map(async ([id, value]) =>
    [id, await storageText("core_sync_events", undefined, value, chunks)]))
  for (const rows of groups(encodedEvents, Math.floor((values - 3) / 2))) {
    // A job can change workers after the read. Treat an event for a job that moved as a conflict.
    const insert = "INSERT INTO core_sync_events (job_id, data) SELECT incoming.job_id, incoming.payload FROM ", suffix =
      " JOIN core_sync_jobs AS job ON job.id=incoming.job_id WHERE job.worker_id=? AND job.project_id=? " +
      "AND job.owner_user_id=? ORDER BY incoming.ordinal"
    // D1 limits compound SELECT terms independently of how many bound parameters it allows.
    const sql = store.dialect === "d1"
      ? "WITH incoming(job_id, payload, ordinal) AS (VALUES " + rows.map((_, index) => "(?,?," + index + ")").join(",") +
        ") " + insert + "incoming" + suffix
      : insert + "(" + rows.map((_, index) => index ? "SELECT ?,?," + index : "SELECT ? AS job_id, ? AS payload, 0 AS ordinal")
        .join(" UNION ALL ") + ") AS incoming" + suffix
    statements.push({ sql, params: [...rows.flat(), worker, project, owner], requireChanges: rows.length })
  }
  // The derived aggregate keeps the retention delete portable to MySQL, which rejects reading its target directly.
  if (events.length) {
    const tail = await store.query("SELECT id, data AS pointer FROM core_sync_events WHERE data LIKE ? " +
      "AND id <= (SELECT max(id) FROM core_sync_events) + ? - ?", [CHUNKS + "%", events.length, write.eventLimit])
    // Use the same observed IDs for split values and their rows, even when another worker appends events.
    statements.push(...removeParts(tail.map(row => ({ data: null, pointer: String(row.pointer) })), values))
    for (const rows of groups(tail, values)) statements.push({
      sql: "DELETE FROM core_sync_events WHERE id IN (" + marks(rows.length) + ")", params: rows.map(row => Number(row.id)),
    })
    statements.push({ sql: "DELETE FROM core_sync_events WHERE data NOT LIKE ? AND id <= (SELECT latest FROM " +
      "(SELECT max(id) AS latest FROM core_sync_events) AS high_water) - ?", params: [CHUNKS + "%", write.eventLimit] })
  }
  for (const ids of groups([...ack], values - 1)) statements.push({
    sql: "DELETE FROM core_worker_commands WHERE worker_id=? AND id IN (" + marks(ids.length) + ")", params: [worker, ...ids],
  })
  statements.push(...await commandInserts(worker, commands, values, chunks),
    ...inserts("core_object_chunks", ["object_hash", "part", "data"], chunks, values))
  return { statements, remaining }
}

/** Sync workers keep a liveness report even when their durable snapshot is unchanged. */
export async function syncLivenessWrites(store: Store, worker: string, at: number, report: object): Promise<Statement[]> {
  const id = "sync:" + worker
  const [old] = await store.query("SELECT data, last_heartbeat, revision FROM core_node_live WHERE node_id=?", [id])
  if (old && Number(old.last_heartbeat) > at) return []
  const chunks: TextPart[] = [], values = Number(ask("storeValues", store.dialect))
  const data = await storageText("core_node_live", id, JSON.stringify(report), chunks)
  const update: Statement = old ? revise("core_node_live", { last_heartbeat: at, data }, { node_id: id }, Number(old.revision))
    : { sql: "INSERT INTO core_node_live (node_id, last_heartbeat, data) VALUES (?,?,?)", params: [id, at, data], requireChanges: 1 }
  return [update, ...removeParts(old ? [{ data: null, pointer: String(old.data) }] : [], values),
    ...inserts("core_object_chunks", ["object_hash", "part", "data"], chunks, values)]
}

/** The pending command and the observed worker/job revisions commit with the caller's fleet changes. */
export function commandStore(store: Store, unit: import("./unit").Unit) {
  const workers = new Map<string, number>()
  let job: JobRow | undefined
  return {
    async workers() {
      for (const row of await store.query("SELECT id,revision FROM core_sync_workers ORDER BY id"))
        workers.set(row.id, Number(row.revision))
      return [...workers.keys()]
    },
    async job(id: string) {
      const [row] = await store.query("SELECT j.*, w.revision AS worker_revision FROM core_sync_jobs j " +
        "LEFT JOIN core_sync_workers w ON w.id=j.worker_id WHERE j.id=?", [id])
      if (!row) return
      job = row as JobRow
      if (row.worker_revision != null) workers.set(job.worker_id, Number(row.worker_revision))
      await loadText(store, [{ table: "core_sync_jobs", id, row: job }])
      return { data: job.data, worker: job.worker_id }
    },
    async enqueue(worker: string, kind: Command["kind"], data: object) {
      const revision = workers.get(worker)
      if (revision === undefined) throw new Conflict("revision")
      unit.beside(await guardedCommands(store, worker, revision, [{ kind, data }]))
      if (job) unit.beside([revise("core_sync_jobs", {}, { id: job.id, worker_id: worker }, Number(job.revision))])
    },
    remove(id: string) {
      if (!job || job.id !== id) throw new Conflict("revision")
      unit.beside([
        { sql: "DELETE FROM core_sync_jobs WHERE id=? AND revision=?", params: [id, Number(job.revision) + 1], requireChanges: 1 },
        ...removeParts([job], Number(ask("storeValues", store.dialect))),
        { sql: "DELETE FROM core_object_chunks WHERE object_hash IN (SELECT substr(data,8,64) FROM core_sync_events " +
          "WHERE data LIKE ? AND job_id=?)", params: [CHUNKS + "%", id] },
        { sql: "DELETE FROM core_sync_events WHERE job_id=?", params: [id] },
      ])
    },
  }
}
