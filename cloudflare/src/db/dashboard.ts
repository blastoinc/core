import { allows, verdict } from "../blasto-policy"
import { syncedSnapshot, type Job } from "../core_service"
import type { Fleet } from "../fleet"
import { userKey } from "../tenants"
import { dashboardLeaseProjects, dashboardLeases, dashboardLive, dashboardNodeIssuers, dashboardNodes, dashboardSyncWorkers,
  dashboardText, projectExists, projectJobs, syncedProjectJobs,
  type DashboardNodeRow, type DashboardPage, type DashboardRows, type DashboardSyncWorkerRow } from "./dashboard_rows"
import type { Store } from "./store"

type Load<Row> = (page: DashboardPage) => Promise<DashboardRows<Row>>

/** Older clients get the whole response. Each SQL read still has a bounded result. */
async function all<Row>(load: Load<Row>, size: number) {
  const result: Row[] = []
  let after: string | undefined
  do {
    const { rows, next } = await load({ after, limit: size })
    result.push(...rows)
    after = next
  } while (after !== undefined)
  return result
}

async function readRows<Row, Result>(rows: readonly Row[], read: (row: Row) => Promise<Result>) {
  const result: Result[] = []
  for (const row of rows) result.push(await read(row))
  return result
}

async function twoPages<A, B>(first: Load<A>, second: Load<B>, size: number, limit: number, cursor: string | null) {
  if (!limit) return { first: await all(first, size), second: await all(second, size) }
  if (cursor !== null && (cursor.length < 2 || cursor.length > 385 || !/^[01]:/.test(cursor))) throw new TypeError()
  const after = cursor?.slice(2) || undefined
  const inSecond = cursor?.startsWith("1:")
  const a = inSecond ? { rows: [] } : await first({ limit, after })
  if (a.next !== undefined) return { first: a.rows, second: [], next: "0:" + a.next }
  // Peek one row when the first list exactly fills the page.
  const remaining = limit - a.rows.length
  const b = await second({ limit: Math.max(1, remaining), after: inSecond ? after : undefined })
  return { first: a.rows, second: remaining ? b.rows : [],
    next: remaining ? b.next === undefined ? undefined : "1:" + b.next : b.rows.length ? "1:" : undefined }
}

function nodeGrant(fleet: Fleet, current: string): readonly string[] | null {
  const user = fleet.get("users")?.[current]
  const grant = user?.node_access
  if (!allows("nodeAccess", { grant, active: user?.active })) return []
  if (grant === undefined || grant === "all") return null
  return Array.isArray(grant) ? grant : []
}

function appendCursor(response: Response, url: URL, next?: string) {
  if (next) {
    const query = new URLSearchParams(url.search)
    query.set("cursor", next)
    response.headers.set("Link", "<" + url.pathname + "?" + query.toString() + ">; rel=\"next\"")
  }
  return response
}

export async function dashboard(store: Store, fleet: Fleet, url: URL, project: string, current: string, language: string,
    readable: (id: string) => boolean, settings: boolean) {
  fleet.requireProject(project, await projectExists(store, project))
  const limitParam = url.searchParams.get("limit"), cursor = url.searchParams.get("cursor")
  const { size, limit } = verdict<{ size: number; limit: number }>("dashboardPage",
    { limit: limitParam, cursor: cursor !== null })
  if (limit < 0) throw new TypeError()
  const nodeIds = nodeGrant(fleet, current)
  const scope = current === "owner" ? { prefix: "user_sync:", include: false } :
    { prefix: userKey("user_sync", current) + "/", include: true }
  const isState = url.pathname === "/api/state"
  const nodes: Load<DashboardNodeRow> = page => dashboardNodes(store, { nodeIds }, page)
  const workers: Load<DashboardSyncWorkerRow> = page => dashboardSyncWorkers(store, { nodeIds, scope }, page, !isState)
  const workerPage = await twoPages(nodes, workers, size, isState ? 0 : limit, isState ? null : cursor)
  const live = Object.fromEntries(await readRows(workerPage.first, async row => [row.id, {
    ...JSON.parse(await dashboardText(store, "core_nodes", row)),
    ...await dashboardLive(store, row),
  }] as const))
  const visibleNodes = Object.keys(live)
  const projectIds = (await dashboardLeaseProjects(store, visibleNodes)).filter(readable)
  const shared = fleet.sharedJobs(current)
  const leaseRows = await dashboardLeases(store, visibleNodes, projectIds, projectIds.filter(shared), current, size)
  const leases = await readRows(leaseRows, async row => ({
    ...JSON.parse(await dashboardText(store, "core_jobs", row)), project: row.project_id,
  }))
  if (!isState) {
    const reports = await readRows(workerPage.second, row => dashboardLive(store, row, "sync:"))
    return appendCursor(fleet.indexedDashboard(url, project, current, readable, settings, live, [], leases, { workers: reports }), url, workerPage.next)
  }
  const jobScope = { projectId: project, ownerId: shared(project) ? null : current }
  const jobsPage = await twoPages(page => syncedProjectJobs(store, jobScope, page, true),
    page => projectJobs(store, jobScope, page), size, limit, cursor)
  const synced = await readRows(jobsPage.first, async row => ({ data: await dashboardText(store, "core_sync_jobs", row) }))
  const summaries = await readRows(workerPage.second, async row => ({
    id: row.id, seen: row.seen, data: await dashboardText(store, "core_sync_workers", row),
  }))
  const jobs: Job[] = await readRows(jobsPage.second, async row => JSON.parse(await dashboardText(store, "core_jobs", row)))
  const legacy = { ...syncedSnapshot(project === "default" ? "" : project + "/", summaries, synced), preferred_language: language }
  const issuers = settings ? await dashboardNodeIssuers(store, visibleNodes) : undefined
  return appendCursor(fleet.indexedDashboard(url, project, current, readable, settings, live, jobs, leases, legacy, issuers), url, jobsPage.next)
}
