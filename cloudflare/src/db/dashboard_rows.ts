import type { SqlValue, Store } from "./store"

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
}

export interface DashboardSyncJobRow {
  id: string
  project_id: string
  worker_id: string
  owner_user_id: string
  data: string
}

export interface DashboardNodeRow {
  id: string
  data: string
  live_data: string | null
  live_last_heartbeat: number | null
}

export interface DashboardSyncWorkerRow extends DashboardNodeRow {
  seen: string
}

type Predicate = { sql: string, values: SqlValue[] }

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
    "SELECT project_id, task_id, owner_user_id, status, node_id, lease_id, lease_expires_at, created_at, data FROM core_jobs",
    "task_id", "task_id", filters, page)
}

export function syncedProjectJobs(store: QueryStore, scope: ProjectScope, page: DashboardPage) {
  return pageRows<"id", DashboardSyncJobRow>(store, "SELECT id, project_id, worker_id, owner_user_id, data FROM core_sync_jobs",
    "id", "id", projectFilters(scope), page)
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
    "SELECT n.id, n.data, l.data AS live_data, l.last_heartbeat AS live_last_heartbeat FROM core_nodes n LEFT JOIN core_node_live l ON l.node_id=n.id",
    "n.id", "id", nodeFilters(store, "n.id", scope.nodeIds), page)
}

/** Sync worker snapshots and live reports. The caller chooses the ownership prefix and node grant. */
export function dashboardSyncWorkers(store: QueryStore, { nodeIds, scope }: WorkerScope, page: DashboardPage) {
  const liveKey = store.dialect === "mysql" ? "CONCAT('sync:',w.id)" : "'sync:' || w.id"
  const filters = [prefixFilter("w.id", scope), ...nodeFilters(store, "w.id", nodeIds)]
  return pageRows<"id", DashboardSyncWorkerRow>(store,
    "SELECT w.id, w.seen, w.data, l.data AS live_data, l.last_heartbeat AS live_last_heartbeat " +
    "FROM core_sync_workers w LEFT JOIN core_node_live l ON l.node_id=" + liveKey,
    "w.id", "id", filters, page)
}
