import { CHUNKS } from "./legacy"
import { Conflict, StorageUnavailable, type SqlValue, type Store } from "./store"

type ProjectScope = { projectId: string, ownerId: string | null }
type NodeScope = { nodeIds: readonly string[] | null }
type WorkerScope = NodeScope & { scope: { prefix: string, include: boolean } }
type QueryStore = Pick<Store, "dialect" | "query">

export type DashboardPage = { after?: string, limit: number }
export type DashboardRows<Row> = { rows: Row[], next?: string }

export interface DashboardJobRow {
  project_id: string
  task_id: string
  owner_user_id: string
  status: string
  node_id: string | null
  lease_id: string | null
  lease_expires_at: number | null
  created_at: number
  data: string
  revision: number
}

export interface DashboardSyncJobRow {
  id: string
  project_id: string
  worker_id: string
  owner_user_id: string
  data: string
  revision: number
}

export interface DashboardNodeRow {
  id: string
  data: string
  live_data: string | null
  live_last_heartbeat: number | null
  live_revision: number | null
  revision: number
}

export interface DashboardSyncWorkerRow extends DashboardNodeRow {
  seen: string
}

type Predicate = { sql: string, values: SqlValue[] }
const jobColumns = "project_id, task_id, owner_user_id, status, node_id, lease_id, lease_expires_at, created_at, data, revision"

async function pageRows<Key extends string, Row extends Record<Key, string>>(store: QueryStore, select: string, column: string, key: Key,
    filters: Predicate[], page: DashboardPage): Promise<DashboardRows<Row>> {
  const { after, limit } = page
  if (!Number.isSafeInteger(limit) || limit < 1 || limit === Number.MAX_SAFE_INTEGER) throw new RangeError("invalid dashboard page size")
  if (after !== undefined) filters.push({ sql: column + ">?", values: [after] })
  const where = filters.length ? " WHERE " + filters.map(filter => filter.sql).join(" AND ") : ""
  const rows = await store.query(select + where + " ORDER BY " + column + " LIMIT ?", [...filters.flatMap(filter => filter.values), limit + 1]) as Row[]
  if (rows.length <= limit) return { rows }
  return { rows: rows.slice(0, limit), next: rows[limit - 1][key] }
}

function projectFilters({ projectId, ownerId }: ProjectScope): Predicate[] {
  const filters = [{ sql: "project_id=?", values: [projectId] }]
  if (ownerId !== null) filters.push({ sql: "owner_user_id=?", values: [ownerId] })
  return filters
}

/** Jobs in one project. The caller passes null for ownerId if it allowed all owners. */
export function projectJobs(store: QueryStore, scope: ProjectScope & { status?: string }, page: DashboardPage) {
  const filters = projectFilters(scope)
  if (scope.status !== undefined) filters.push({ sql: "status=?", values: [scope.status] })
  return pageRows<"task_id", DashboardJobRow>(store,
    "SELECT " + jobColumns + " FROM core_jobs",
    "task_id", "task_id", filters, page)
}

export function syncedProjectJobs(store: QueryStore, scope: ProjectScope, page: DashboardPage, preferFleet = false) {
  const filters = projectFilters(scope)
  if (preferFleet) {
    const id = scope.projectId === "default" ? "j.task_id"
      : store.dialect === "mysql" ? "CONCAT(j.project_id,'/',j.task_id)" : "j.project_id || '/' || j.task_id"
    filters.push({ sql: `NOT EXISTS (SELECT 1 FROM core_jobs j WHERE j.project_id=core_sync_jobs.project_id AND j.task_id=${
      scope.projectId === "default" ? "core_sync_jobs.id" : "SUBSTR(core_sync_jobs.id, ?)"} AND ${id}=core_sync_jobs.id)`,
      values: scope.projectId === "default" ? [] : [[...scope.projectId].length + 2] })
  }
  return pageRows<"id", DashboardSyncJobRow>(store, "SELECT id, project_id, worker_id, owner_user_id, data, revision FROM core_sync_jobs",
    "id", "id", filters, page)
}

/** A JSON array fits in one binding even when the caller supplies the full node allowlist. */
function nodeFilters(store: QueryStore, column: string, nodeIds: NodeScope["nodeIds"]): Predicate[] {
  if (nodeIds === null) return []
  const allowed = store.dialect === "mysql"
    ? "SELECT allowed.id COLLATE utf8mb4_0900_bin FROM JSON_TABLE(?, '$[*]' COLUMNS (id VARCHAR(383) PATH '$')) AS allowed"
    : "SELECT value FROM json_each(?)"
  return [{ sql: column + " IN (" + allowed + ")", values: [JSON.stringify(nodeIds)] }]
}

/** Exclusive upper bound for a prefix in the databases' binary key order. */
function prefixEnd(prefix: string) {
  const chars = Array.from(prefix)
  for (let last = chars.pop(); last !== undefined; last = chars.pop()) {
    const point = last.codePointAt(0)!
    if (point < 0x10ffff) return chars.join("") + String.fromCodePoint(point === 0xd7ff ? 0xe000 : point + 1)
  }
}

function prefixFilter(column: string, { prefix, include }: WorkerScope["scope"]): Predicate {
  if (!prefix) throw new RangeError("missing dashboard worker prefix")
  const end = prefixEnd(prefix)
  if (end === undefined) return { sql: column + (include ? ">=?" : "<?"), values: [prefix] }
  return { sql: include ? `(${column}>=? AND ${column}<?)` : `(${column}<? OR ${column}>=?)`, values: [prefix, end] }
}

/** Fleet nodes with their latest live report, filtered by the caller's node grant. */
export function dashboardNodes(store: QueryStore, scope: NodeScope, page: DashboardPage) {
  return pageRows<"id", DashboardNodeRow>(store,
    "SELECT n.id, n.data, n.revision, l.data AS live_data, l.last_heartbeat AS live_last_heartbeat, l.revision AS live_revision " +
    "FROM core_nodes n LEFT JOIN core_node_live l ON l.node_id=n.id",
    "n.id", "id", nodeFilters(store, "n.id", scope.nodeIds), page)
}

/** Sync worker snapshots and live reports. The caller chooses the ownership prefix and node grant. */
export function dashboardSyncWorkers(store: QueryStore, { nodeIds, scope }: WorkerScope, page: DashboardPage, liveOnly = false) {
  const liveKey = store.dialect === "mysql" ? "CONCAT('sync:',w.id)" : "'sync:' || w.id"
  const filters = [prefixFilter("w.id", scope), ...nodeFilters(store, "w.id", nodeIds)]
  if (liveOnly) filters.push({ sql: "l.node_id IS NOT NULL", values: [] })
  return pageRows<"id", DashboardSyncWorkerRow>(store,
    "SELECT w.id, w.seen, w.data, w.revision, l.data AS live_data, l.last_heartbeat AS live_last_heartbeat, l.revision AS live_revision " +
    "FROM core_sync_workers w LEFT JOIN core_node_live l ON l.node_id=" + liveKey,
    "w.id", "id", filters, page)
}

/** Current leases for visible nodes, restricted to readable projects and permitted owners. */
export async function dashboardLeases(store: QueryStore, nodeIds: readonly string[], projects: readonly string[],
    shared: readonly string[], owner: string, size: number) {
  if (!nodeIds.length || !projects.length) return []
  const node = nodeFilters(store, "node_id", nodeIds)[0], project = nodeFilters(store, "project_id", projects)[0]
  const access = nodeFilters(store, "project_id", shared)[0]
  const sql = "SELECT " + jobColumns + " FROM core_jobs WHERE status='running' AND " + node.sql +
    " AND " + project.sql + " AND (owner_user_id=? OR " + access.sql + ")"
  const values = [...node.values, ...project.values, owner, ...access.values]
  const result: DashboardJobRow[] = []
  for (;;) {
    const after = result.at(-1)
    const rows = await store.query(sql + (after ? " AND (project_id,task_id)>(?,?)" : "") +
      " ORDER BY project_id,task_id LIMIT ?", [...values, ...(after ? [after.project_id, after.task_id] : []), size]) as DashboardJobRow[]
    result.push(...rows)
    if (rows.length < size) return result
  }
}

export async function dashboardLeaseProjects(store: QueryStore, nodeIds: readonly string[]) {
  if (!nodeIds.length) return []
  const node = nodeFilters(store, "node_id", nodeIds)[0]
  const rows = await store.query("SELECT DISTINCT project_id FROM core_jobs WHERE status='running' AND " + node.sql, node.values)
  return rows.map(row => String(row.project_id))
}

export async function dashboardNodeIssuers(store: QueryStore, nodeIds: readonly string[]) {
  if (!nodeIds.length) return {}
  const node = nodeFilters(store, "node_id", nodeIds)[0]
  const rows = await store.query("SELECT id,node_id,owner_user_id FROM core_node_tokens WHERE " + node.sql + " ORDER BY id", node.values)
  return Object.fromEntries(rows.map(row => [row.id, row]))
}

export async function dashboardReservations(store: Store, nodeIds: readonly string[], now: number) {
  if (!nodeIds.length) return {}
  const server = nodeFilters(store, "server_id", nodeIds)[0]
  const rows = await store.query("SELECT id,data,revision FROM core_reservations WHERE " + server.sql + " AND expires_at>? ORDER BY id",
    [...server.values, now]) as { id: string, data: string, revision: number }[]
  const reservations: Record<string, unknown> = {}
  for (const row of rows) reservations[row.id] = JSON.parse(await dashboardText(store, "core_reservations", row))
  return reservations
}

export async function projectExists(store: QueryStore, project: string) {
  if (project === "default") return true
  return (await store.query("SELECT 1 FROM core_projects WHERE id=?", [project])).length === 1
}

type TextTable = "core_jobs" | "core_nodes" | "core_sync_jobs" | "core_sync_workers" | "core_node_live" | "core_reservations"
type TextRow = { data: string, revision: number } & ({ project_id: string, task_id: string } | { id: string })

/** Follow saved parts only if the row still points to this version after reading them. */
export async function dashboardText(store: Store, table: TextTable, row: TextRow) {
  if (!row.data.startsWith(CHUNKS)) return row.data
  const [hash, count] = row.data.slice(CHUNKS.length).split(":")
  const key = "task_id" in row ? { sql: "project_id=? AND task_id=?", values: [row.project_id, row.task_id] }
    : { sql: (table === "core_node_live" ? "node_id" : "id") + "=?", values: [row.id] }
  const [parts, saved] = await store.atomic([
    { sql: "SELECT part,data FROM core_object_chunks WHERE object_hash=? ORDER BY part", params: [hash] },
    { sql: "SELECT revision,data FROM " + table + " WHERE " + key.sql, params: key.values },
  ])
  if (!saved.rows[0] || String(saved.rows[0].revision) !== String(row.revision) || saved.rows[0].data !== row.data)
    throw new Conflict("revision")
  if (parts.rows.length !== Number(count) || parts.rows.some((part, index) => Number(part.part) !== index))
    throw new StorageUnavailable("invalid dashboard record")
  return parts.rows.map(part => part.data).join("")
}

export async function dashboardLive(store: Store, row: DashboardNodeRow, prefix = "") {
  if (row.live_data === null || row.live_revision === null) return {}
  return JSON.parse(await dashboardText(store, "core_node_live", {
    id: prefix + row.id, data: row.live_data, revision: row.live_revision,
  }))
}
