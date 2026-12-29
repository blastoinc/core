import { currentLiveJob } from "./job_detail"
import { readGate } from "./reverse_freeze"
import { allows, holds } from "../blasto-policy"
import { CHUNKS, KEYS, legacyRows, limits, LISTS, localCheckpointObjectKey, sha256, type Legacy, type LegacyCheckpoint, type Row } from "./legacy"
import { MOVED, REVERSE_FREEZE } from "./serve"
import { marks, StorageUnavailable, type SqlValue, type Store } from "./store"
import { Unit, type Tools } from "./unit"

export { REVERSE_FREEZE } from "./serve"
export type ReverseFreeze = { id: string; object_id: string; frozen_at: number }
type Data = Record<string, any>
type TableCheck = { table: string; count: number; sha256: string }
type StoredRow = Record<string, SqlValue>
const auxiliaryKeys = {
  core_telemetry: ["id"], core_rate_limits: ["bucket", "window_start"], core_remote_frames: ["session_id"],
  core_containers: ["node_id"], core_outbox: ["id"],
} as const
export type ReverseAuxiliaryTable = keyof typeof auxiliaryKeys
export const reverseAuxiliaryTables = Object.keys(auxiliaryKeys) as ReverseAuxiliaryTable[]
export type ReverseSidecar = {
  legacyCheckpoints: StoredRow[]; unownedCheckpoints: StoredRow[]; unownedCheckpointParts: StoredRow[]
  auxiliary: Map<ReverseAuxiliaryTable, StoredRow[]>; auxiliaryParts: StoredRow[]
}
export type ReverseSnapshot = { source: Legacy; checks: TableCheck[]; sidecar: ReverseSidecar; forwardFrozenAt: number }

const fields = ["nodes", "tokens", "projects", "reservations", "schedules", "schedule_runs", "free_premium_usage",
  "config", "worker_updates", "user_configs", "config_version", "paused", "trust_global", "trust_stopped_at", "sso",
  "recoveries", "tombstones", "project_shares", "trust", "intake", "queues", "workspaces", "file_secrets"]
const fixedCredentials = ["owner", "users", "idp_sessions", "idp_clients", "idp_codes", "idp_refresh", "sso_links", "sso_audit",
  "storage", "email_provider", "sso", "mfa_policy", "preferred_language", "user_email_preferences", "user_preferences",
  "sso_flows", "sso_handoffs", "sso_sessions", "sso_revoked", "mfa_sessions", "mfa_challenges", "qr_challenges", "gh_flow",
  "browser", "stack_updates", "component-updates", "update", "cutover", "waitlist"]

// Cache data and internal concurrency counters have no meaning in the Durable Object.
const scratch = new Set(["core_github_repos", "core_github_cache", "core_changes", "core_locks"])
const moveKeys = new Set([MOVED, REVERSE_FREEZE])

class ReverseSnapshotRefusal extends StorageUnavailable {}
const refuse = (reason: string) => new ReverseSnapshotRefusal("reverse snapshot " + reason)
const text = (value: unknown) => typeof value === "string" && value.length > 0
const number = (value: unknown) => {
  const result = Number(value)
  if (value == null || !Number.isSafeInteger(result)) throw refuse("contains an invalid integer")
  return result
}
function json(value: unknown): any {
  try { return JSON.parse(String(value)) } catch { throw refuse("contains an unreadable record") }
}

export async function checkFrozenReverse(store: Store, expected: ReverseFreeze) {
  const invalid = () => refuse("requires a drained direct freeze for the verified destination")
  const { rows, scope, gate, phase } = await readGate(store).catch(error => {
    if (error instanceof StorageUnavailable) throw invalid()
    throw error
  })
  if (!allows("reverseTransportInput", { kind: "frozen-target", phase,
    same_object: scope.object_id === expected.object_id && gate?.state === "frozen" && gate.id === expected.id,
    same_time: gate?.state === "frozen" && gate.frozen_at === expected.frozen_at })) throw invalid()
  if ((await store.query("SELECT 1 FROM core_auth_flows WHERE kind='reverse_activity' LIMIT 1")).length)
    throw refuse("still has active database operations")
  return { evidence: JSON.stringify(rows), forwardFrozenAt: scope.forward_frozen_at }
}

async function inspectSchema(store: Store, preserveHistory: boolean) {
  const rows = await store.query(store.dialect === "d1"
    ? "SELECT name FROM sqlite_schema WHERE type='table' AND (lower(substr(name,1,5))='core_' OR lower(name)='foreman_checkpoints')"
    : "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' " +
      "AND (lower(LEFT(TABLE_NAME,5))='core_' OR lower(TABLE_NAME)='foreman_checkpoints')")
  const tables = new Set(rows.map(row => row.name))
  const legacyHistory = tables.delete("foreman_checkpoints")
  const auxiliary: ReverseAuxiliaryTable[] = []
  if (!tables.delete("core_job_archive")) throw refuse("is missing a mapped table")
  for (const table of Object.keys(KEYS)) if (!tables.has(table)) throw refuse("is missing a mapped table")
  for (const table of tables) {
    if (Object.hasOwn(KEYS, table) || scratch.has(table)) continue
    if (Object.hasOwn(auxiliaryKeys, table)) {
      if (preserveHistory) { auxiliary.push(table as ReverseAuxiliaryTable); continue }
    } else if (table !== "core_tx_guard") throw refuse("uses an unknown table")
    if ((await store.query("SELECT 1 FROM " + table + " LIMIT 1")).length) throw refuse("has records in " + table)
  }
  if (legacyHistory && !preserveHistory && (await store.query("SELECT 1 FROM foreman_checkpoints LIMIT 1")).length)
    throw refuse("has legacy checkpoint history without a restore mapping")
  return { archive: (await store.query("SELECT 1 FROM core_job_archive LIMIT 1")).length > 0, legacyHistory, auxiliary }
}

/** Read one page by a table's stable ordering. Only internal calls supply table and column names. */
async function* ordered(store: Store, table: string, columns: string[], filter = "", args: SqlValue[] = []) {
  const { rows: rowLimit, chars, part } = limits(), columnsSql = columns.join(",")
  const pageSize = table === "core_object_chunks" ? Math.max(1, Math.min(rowLimit, Math.floor(chars / part))) : rowLimit
  let prior: SqlValue[] | undefined
  for (;;) {
    const next = prior ? (columns.length === 1 ? columnsSql + ">?" : `(${columnsSql})>(${marks(columns.length)})`) : ""
    const conditions = [filter, next].filter(Boolean).join(" AND ")
    const rows = await store.query(`SELECT * FROM ${table}${conditions ? " WHERE " + conditions : ""} ORDER BY ${columnsSql} LIMIT ?`,
      [...args, ...(prior ?? []), pageSize])
    for (const row of rows) yield row
    if (rows.length < pageSize) return
    const cursor = columns.map(column => rows[rows.length - 1][column])
    if (cursor.some(value => typeof value !== "string" && !Number.isSafeInteger(value)) ||
        JSON.stringify(cursor) === JSON.stringify(prior)) throw refuse("cannot continue a table scan")
    prior = cursor
  }
}

async function credentialsAndFleet(store: Store, tools: Tools) {
  const names = new Set(fixedCredentials)
  for await (const row of ordered(store, "core_secrets", KEYS.core_secrets)) if (row.kind !== "file_secret") names.add(row.original_key)
  for await (const row of ordered(store, "core_context", KEYS.core_context)) names.add(row.original_key)
  for await (const row of ordered(store, "core_checkpoint_heads", KEYS.core_checkpoint_heads))
    names.add(row.owner_user_id === "owner" ? "checkpoint:" + row.scope_id : `user_checkpoint:${encodeURIComponent(row.owner_user_id)}:${row.scope_id}`)
  for await (const row of ordered(store, "core_settings", KEYS.core_settings)) if (row.scope === "user" && row.k.startsWith("vcs:"))
    names.add(row.owner_id === "owner" ? row.k : `${row.k}:${encodeURIComponent(row.owner_id)}`)
  const unit = await Unit.open(store, [...fields.map(name => "doc:" + name), ...[...names].map(name => "cred:" + name)],
    { tenant: tools.tenant, open: tools.open, seal: tools.seal })
  const credentials = Object.fromEntries([...names].flatMap(name => {
    const saved = unit.get(name)
    return saved === null ? [] : [[name, saved]]
  }))
  return { doc: json(unit.doc), credentials }
}

const jobOrder = ["project_id", "created_at", "task_id"]
const encoder = new TextEncoder()
function compareText(left: string, right: string) {
  if (left === right) return 0
  const a = encoder.encode(left), b = encoder.encode(right)
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}

/** Both dialects order keys with binary collation. The merge needs only one page per source. */
async function* jobsInOrder(store: Store, archive: boolean) {
  const active = ordered(store, "core_jobs", jobOrder)
  if (!archive) {
    for await (const record of active) yield { record, archived: false }
    return
  }
  const saved = ordered(store, "core_job_archive", jobOrder)
  let current = await active.next(), history = await saved.next()
  const compare = (left: Data, right: Data) => compareText(left.project_id, right.project_id) ||
    number(left.created_at) - number(right.created_at) || compareText(left.task_id, right.task_id)
  while (!current.done || !history.done) {
    if (!history.done && (current.done || compare(history.value, current.value) < 0)) {
      yield { record: history.value, archived: true }
      history = await saved.next()
    } else if (!current.done) {
      yield { record: current.value, archived: false }
      current = await active.next()
    }
  }
}

async function splitParts(store: Store, encoded: string, kind: "archive" | "checkpoint" | "sync" | ReverseAuxiliaryTable) {
  const [, hash, count] = encoded.split(":")
  const total = number(count)
  if (!/^[a-f0-9]{64}$/.test(hash) || total < 1 || encoded !== CHUNKS + hash + ":" + total)
    throw refuse(`contains an invalid ${kind} pointer`)
  const parts: StoredRow[] = []
  for await (const part of ordered(store, "core_object_chunks", ["part"], "object_hash=?", [hash])) {
    if (number(part.part) !== parts.length || typeof part.data !== "string" || parts.length >= total)
      throw refuse(`contains incomplete ${kind} parts`)
    parts.push(part)
  }
  if (parts.length !== total) throw refuse(`contains incomplete ${kind} parts`)
  return parts
}

async function archiveValue(store: Store, encoded: string) {
  if (!encoded.startsWith(CHUNKS)) return json(encoded)
  return json((await splitParts(store, encoded, "archive")).map(part => part.data).join(""))
}

async function mergeArchives(store: Store, doc: Data) {
  const active = doc.queues ?? {}, queues: Record<string, Data> = Object.create(null)
  for (const project of Object.keys(active)) queues[project] = Object.create(null)
  for await (const { record, archived } of jobsInOrder(store, true)) {
    const { project_id: pid, task_id: task } = record
    const queue = queues[pid] ??= Object.create(null)
    if (Object.hasOwn(queue, task)) throw refuse("has a job key in both active and archive storage")
    if (archived && !holds("jobArchiveTerminal", record.status)) throw refuse("has a nonterminal archive job")
    const job = archived ? await archiveValue(store, record.data) : active[pid]?.[task]
    if (!job || typeof job !== "object" || Array.isArray(job)) throw refuse("contains an unreadable job")
    queue[task] = job
  }
  const matched = "EXISTS (SELECT 1 FROM core_job_archive a WHERE a.project_id=core_job_events.project_id " +
    "AND a.task_id=core_job_events.task_id)"
  for await (const row of ordered(store, "core_job_events", KEYS.core_job_events, matched)) {
    const job = queues[row.project_id]?.[row.task_id]
    if (!job) throw refuse("has an unmatched archive event")
    const events = job.events ??= []
    events.push(await archiveValue(store, row.data))
  }
  doc.queues = queues
}

async function legacyExtras(store: Store, source: Legacy, frozenAt: number, eventHashes: Map<string, string>) {
  const payload = async (row: Data, event = false) => {
    if (typeof row.data !== "string") throw refuse("contains an unreadable sync payload")
    if (!row.data.startsWith(CHUNKS)) return row.data
    const parts = await splitParts(store, row.data, "sync")
    // New events get their parts before the auto-incrementing event ID is known.
    if (event) eventHashes.set(String(row.id), String(parts[0].object_hash))
    return parts.map(part => part.data).join("")
  }
  const workers: NonNullable<Legacy["workers"]> = [], jobs: NonNullable<Legacy["jobs"]> = []
  const events: NonNullable<Legacy["events"]> = [], pending: NonNullable<Legacy["pending"]> = []
  const kv: Record<string, unknown> = Object.create(null), synced: Data = Object.create(null)
  const partials: Record<string, Record<string, string>> = Object.create(null)
  for await (const row of ordered(store, "core_sync_workers", ["id"])) workers.push({ id: row.id, seen: row.seen || null, data: await payload(row) })
  for await (const row of ordered(store, "core_sync_jobs", ["id"])) jobs.push({ id: row.id, worker: row.worker_id || null, data: await payload(row) })
  for await (const row of ordered(store, "core_sync_events", ["id"])) events.push({ id: number(row.id), job: row.job_id, data: await payload(row, true) })
  for await (const row of ordered(store, "core_worker_commands", ["seq"])) pending.push({ id: row.id, worker: row.worker_id, kind: row.kind, data: await payload(row) })
  for await (const row of ordered(store, "core_node_live", ["node_id"])) {
    if (!row.node_id.startsWith("sync:")) throw refuse("has an unsupported live worker record")
    synced[row.node_id.slice(5)] = json(await payload(row))
  }
  for await (const row of ordered(store, "core_job_live", KEYS.core_job_live, currentLiveJob)) {
    const job = source.doc.queues?.[row.project_id]?.[row.task_id]
    if (!job || job.status !== "running" || job.lease_id !== row.lease_id || !text(job.node_id))
      throw refuse("has an unmatched live job record")
    const heard = partials[job.node_id] ??= Object.create(null)
    heard[row.lease_id] = row.partial
  }
  const [license] = await store.query("SELECT machine_hash,data FROM core_licenses WHERE tenant_id=?", [source.tenant])
  if (license) {
    kv["blasto-license"] = json(license.data)
    if (license.machine_hash !== null) kv["machine-hash"] = license.machine_hash
  }
  for await (const row of ordered(store, "core_objects", ["object_key"])) {
    if (row.backend !== "local") throw refuse("has an unsupported object record")
    const objectHash = await sha256("object:" + row.object_key)
    let next = 0
    for await (const part of ordered(store, "core_object_chunks", ["part"], "object_hash=?", [objectHash])) {
      if (number(part.part) !== next) throw refuse("contains incomplete local object parts")
      kv[`object:${row.object_key}:${String(next++).padStart(6, "0")}`] = part.data
    }
    if (!next) throw refuse("contains an object without its parts")
  }
  return { workers, jobs, events, pending, kv, live: { at: frozenAt, synced, partials } }
}

async function checkpointSidecar(store: Store, preserveHistory: boolean, legacyHistory: boolean,
    historicalTextObjects: Set<string>): Promise<ReverseSidecar> {
  const sidecar: ReverseSidecar = { legacyCheckpoints: [], unownedCheckpoints: [], unownedCheckpointParts: [],
    auxiliary: new Map(), auxiliaryParts: [] }
  if (!preserveHistory) return sidecar
  if (legacyHistory) for await (const row of ordered(store, "foreman_checkpoints", ["id"])) {
    if (!text(row.id) || typeof row.data !== "string") throw refuse("contains an unreadable legacy checkpoint")
    sidecar.legacyCheckpoints.push(row)
  }
  const unowned = "owner_user_id='' AND NOT EXISTS (SELECT 1 FROM core_checkpoint_heads h WHERE h.checkpoint_id=core_checkpoints.id)"
  const partsSeen = new Set<string>()
  for await (const row of ordered(store, "core_checkpoints", ["id"], unowned)) {
    if (!text(row.id) || typeof row.data !== "string") throw refuse("contains an unreadable unowned checkpoint")
    sidecar.unownedCheckpoints.push(row)
    const parts = row.data.startsWith(CHUNKS) ? await splitParts(store, row.data, "checkpoint") : []
    for (const part of parts) {
      const key = JSON.stringify([part.object_hash, part.part])
      if (partsSeen.has(key)) throw refuse("has shared unowned checkpoint parts")
      partsSeen.add(key)
      sidecar.unownedCheckpointParts.push(part)
    }
    if (row.object_key) {
      const checkpoint = json(parts.length ? parts.map(part => part.data).join("") : row.data) as Partial<LegacyCheckpoint> | null
      const key = localCheckpointObjectKey(checkpoint?.storage, checkpoint?.record?.object_key)
      if (key) historicalTextObjects.add(key)
    }
  }
  return sidecar
}

async function addAuxiliarySidecars(store: Store, sidecar: ReverseSidecar, tables: ReverseAuxiliaryTable[]) {
  for (const table of tables) {
    const saved: StoredRow[] = []
    for await (const row of ordered(store, table, [...auxiliaryKeys[table]])) {
      if (!allows("reverseAuxiliary", { table, status: row.status })) throw refuse("has unfinished work in " + table)
      saved.push(row)
      const value = table === "core_telemetry" ? row.payload : table === "core_remote_frames" ? row.data : undefined
      if (typeof value !== "string" || !value.startsWith(CHUNKS)) continue
      const pointer = table === "core_remote_frames"
        ? CHUNKS + await sha256("remote-frame:" + row.session_id) + ":" + value.slice(CHUNKS.length)
        : value
      sidecar.auxiliaryParts.push(...await splitParts(store, pointer, table))
    }
    sidecar.auxiliary.set(table, saved)
  }
}

// The Durable Object uses the order and content of these rows. The database also stores its own
// page cursors and timestamps, which are not inputs to the legacy state or its round-trip proof.
const directColumns: Record<string, string[]> = {
  core_jobs: ["created_at", "updated_at", "finished_at"], core_job_events: ["id", "event_key", "lease_id", "created_at"],
  core_worker_commands: ["seq"],
  core_objects: ["created_at"], core_job_live: ["updated_at"], core_audit: ["id"], core_recoveries: ["id"],
}

async function* tableRows(store: Store, table: string, order: string[], archive: boolean) {
  if (table === "core_jobs") yield* jobsInOrder(store, archive)
  else for await (const record of ordered(store, table, order, table === "core_job_live" ? currentLiveJob : "")) yield { record, archived: false }
}

const rowEvidence = (row: Data) => JSON.stringify(Object.keys(row).sort().map(name => [name, row[name]]))

async function compareProjection(store: Store, projection: Row[], tools: Tools, archive: boolean,
    sidecar: ReverseSidecar): Promise<TableCheck[]> {
  const groups = new Map<string, Row[]>()
  for (const row of projection) {
    const group = groups.get(row.table) ?? []
    group.push(row)
    groups.set(row.table, group)
  }
  const checks: TableCheck[] = []
  for (const [table, keys] of Object.entries(KEYS)) {
    const expected = groups.get(table) ?? [], lists = LISTS[table]
    const groupKeys = table === "core_worker_commands" ? [] : lists?.group ?? keys
    // The legacy queue enumerates integer keys first, even for jobs submitted in the opposite order.
    const queues = new Map<string, Record<string, boolean>>()
    const positions = new Map<string, number>()
    const key = (row: Data) => JSON.stringify(groupKeys.map(name => String(row[name])))
    const preserved = table === "core_checkpoints" ? sidecar.unownedCheckpoints
      : table === "core_object_chunks" ? [...sidecar.unownedCheckpointParts, ...sidecar.auxiliaryParts] : []
    const preservedByKey = new Map(preserved.map(row => [key(row), rowEvidence(row)]))
    if (preservedByKey.size !== preserved.length) throw refuse("has a duplicate sidecar row in " + table)
    const order = table === "core_worker_commands" ? ["seq"]
      : lists ? [...lists.group, lists.order] : keys
    const expectedGroups = new Map<string, { seen: number; rows: Row[] }>()
    for (const row of expected) {
      const id = key(row.row), grouped = expectedGroups.get(id) ?? { seen: 0, rows: [] }
      if (table === "core_jobs") {
        const project = String(row.row.project_id)
        const queue = queues.get(project) ?? Object.create(null)
        queues.set(project, queue)
        positions.set(id, positions.size)
      }
      grouped.rows.push(row)
      expectedGroups.set(id, grouped)
    }
    const fingerprints: [string, number, string][] = []
    for await (const { record: saved, archived } of tableRows(store, table, order, archive)) {
      if (table === "core_meta" && moveKeys.has(saved.k)) continue
      const id = key(saved), retained = preservedByKey.get(id)
      if (retained !== undefined) {
        if (retained !== rowEvidence(saved)) throw refuse("changed a sidecar record during the read")
        preservedByKey.delete(id)
        continue
      }
      const matched = expectedGroups.get(id), index = matched?.seen ?? 0
      const row = matched?.rows[index]
      if (!matched || !row) throw refuse("has an unmapped record in " + table)
      if (Object.keys(saved).some(name => !Object.hasOwn(row.row, name) && name !== "revision" &&
          !directColumns[table]?.includes(name) && !(archived && name === "archived_at")))
        throw refuse("has an unmapped column in " + (archived ? "core_job_archive" : table))
      matched.seen++
      const values: (string | null)[] = []
      for (const name of Object.keys(row.row).sort()) {
        if (directColumns[table]?.includes(name)) continue
        const wanted = row.row[name], actual = saved[name]
        const left = row.sealed && name === "value" ? JSON.stringify(await tools.open(json(wanted))) : wanted
        const right = row.sealed && name === "value" ? JSON.stringify(await tools.open(json(actual))) : actual
        if (left === null ? right !== null : right == null || String(left) !== String(right))
          throw refuse("does not round-trip " + table)
        values.push(left == null ? null : String(left))
      }
      if (table === "core_jobs") queues.get(String(saved.project_id))![saved.task_id] = true
      fingerprints.push([id, positions.get(id) ?? index, await sha256(JSON.stringify(values))])
    }
    if (fingerprints.length !== expected.length || preservedByKey.size) throw refuse("has a different count for " + table)
    for (const [project, queue] of queues) {
      let previous = -1
      for (const task of Object.keys(queue)) {
        const position = positions.get(JSON.stringify([project, task]))!
        if (position <= previous) throw refuse("does not round-trip core_jobs order")
        previous = position
      }
    }
    fingerprints.sort(([a, i], [b, j]) => a < b ? -1 : a > b ? 1 : i - j)
    checks.push({ table, count: fingerprints.length, sha256: await sha256(JSON.stringify(fingerprints)) })
  }
  return checks
}

async function verifyLegacyHistory(store: Store, rows: StoredRow[]) {
  let index = 0
  for await (const row of ordered(store, "foreman_checkpoints", ["id"])) {
    if (!rows[index] || rowEvidence(rows[index++]) !== rowEvidence(row)) throw refuse("changed legacy checkpoint history during the read")
  }
  if (index !== rows.length) throw refuse("changed legacy checkpoint history during the read")
}

/** Offline, read-only preparation. The caller must keep the source frozen until the future target verification. */
export async function readFrozenLegacySnapshot(store: Store, freeze: ReverseFreeze, tools: Tools,
    preserveHistory = false): Promise<ReverseSnapshot> {
  try {
    const before = await checkFrozenReverse(store, freeze)
    const { archive, legacyHistory, auxiliary } = await inspectSchema(store, preserveHistory)
    const source: Legacy = { tenant: tools.tenant, object_id: freeze.object_id, ...await credentialsAndFleet(store, tools) }
    if (archive) await mergeArchives(store, source.doc)
    const eventHashes = new Map<string, string>()
    Object.assign(source, await legacyExtras(store, source, freeze.frozen_at, eventHashes))
    const historicalTextObjects = new Set<string>()
    const sidecar = await checkpointSidecar(store, preserveHistory, legacyHistory, historicalTextObjects)
    await addAuxiliarySidecars(store, sidecar, auxiliary)
    const { rows } = await legacyRows(source, value => tools.seal(value), [], historicalTextObjects)
    // Reuse only the physical locator. Compare all regenerated bytes, part counts and indices below.
    for (const { table, row, parent } of rows) {
      if (table === "core_sync_events" && eventHashes.has(String(row.id)) && String(row.data).startsWith(CHUNKS))
        row.data = CHUNKS + eventHashes.get(String(row.id)) + ":" + String(row.data).split(":")[2]
      if (table === "core_object_chunks" && parent?.table === "core_sync_events")
        row.object_hash = eventHashes.get(String(parent.row.id)) ?? row.object_hash
    }
    const checks = await compareProjection(store, rows, tools, archive, sidecar)
    if (preserveHistory && legacyHistory) await verifyLegacyHistory(store, sidecar.legacyCheckpoints)
    if ((await checkFrozenReverse(store, freeze)).evidence !== before.evidence) throw refuse("changed freeze generation during the read")
    return { source, checks, sidecar, forwardFrozenAt: before.forwardFrozenAt }
  } catch (error) {
    if (error instanceof ReverseSnapshotRefusal) throw error
    // Drivers and parsers can include a stored value in their error text.
    throw refuse("could not be reconstructed")
  }
}
