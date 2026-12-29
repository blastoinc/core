import { hash } from "../auth"
import { allows, ask, decide, MAX_ENTRIES } from "../blasto-policy"
import { Conflict, insertIfAbsent, marks, StorageUnavailable, type SqlValue, type Statement, type Store } from "./store"

export interface GitHubRepo {
  full_name: string
  private?: boolean
  html_url?: string
  name?: string
  owner?: string
  default_branch?: string | null
}

export interface GitHubCacheScope { userId: string; connectionKey: string }
export interface GitHubRepoLease { scope: GitHubCacheScope; holder: string; expiresAt: number }
export interface GitHubRepoCache {
  state: "cold" | "fresh" | "stale"
  repos: GitHubRepo[]
  generation: string
  leaseUntil: number | null
  lastError: string | null
}

/** Use a stable identity of the selected connection. The database only sees its digest. */
export const githubRepoCacheKey = (connectionIdentity: string) => hash(connectionIdentity)

const keyWhere = "owner_user_id=? AND connection_key=?"
const leaseWhere = keyWhere + " AND lease_owner=? AND lease_until>?"
const stageRange = "owner_user_id=? AND connection_key>=? AND connection_key<?"
const repoValues = "INSERT INTO core_github_repos (owner_user_id,connection_key,full_name,data) VALUES "

function key({ userId, connectionKey }: GitHubCacheScope) {
  if (!/^[a-f0-9]{64}$/.test(connectionKey)) throw new TypeError("invalid GitHub cache connection key")
  return [userId, connectionKey]
}

function ensureScope(dialect: Store["dialect"], [owner_user_id, connection_key]: string[]) {
  return insertIfAbsent(dialect, "core_github_cache", ["owner_user_id", "connection_key"], { owner_user_id, connection_key })
}

function window(kind: "fresh" | "lease") {
  const milliseconds = Number(ask("githubCacheWindow", kind))
  if (!(milliseconds > 0)) throw new StorageUnavailable("missing GitHub cache window")
  return milliseconds
}

function repoView({ full_name, private: isPrivate, html_url, name, owner, default_branch }: GitHubRepo): GitHubRepo {
  return { full_name, private: isPrivate, html_url, name, owner, default_branch }
}

/** Read the visible snapshot and freshness from one database statement. Filtering is up to the route. */
export async function readGitHubRepoCache(store: Store, scope: GitHubCacheScope, now = Date.now()): Promise<GitHubRepoCache> {
  const rows = await store.query(`SELECT c.fetched_at,c.generation,c.lease_until,c.last_error,r.data
    FROM core_github_cache c LEFT JOIN core_github_repos r
      ON r.owner_user_id=c.owner_user_id AND r.connection_key=c.connection_key AND c.fetched_at IS NOT NULL
    WHERE c.owner_user_id=? AND c.connection_key=? ORDER BY r.full_name`, key(scope))
  const [head] = rows
  const fetched = head?.fetched_at == null ? null : Number(head.fetched_at)
  const repos: { position: number; repo: GitHubRepo }[] = []
  try {
    for (const row of rows) {
      if (row.data == null) continue
      const saved = JSON.parse(String(row.data))
      if (typeof saved?.full_name === "string") repos.push({ position: repos.length, repo: repoView(saved) })
      else if (Number.isSafeInteger(saved?.position) && typeof saved.repo?.full_name === "string")
        repos.push({ position: saved.position, repo: repoView(saved.repo) })
      else throw new TypeError("invalid cached repository")
    }
  } catch {
    throw new StorageUnavailable("unreadable GitHub repository cache")
  }
  return {
    state: decide("githubCacheState", { fetched_at: fetched, now }) as GitHubRepoCache["state"],
    repos: repos.sort((a, b) => a.position - b.position).map(({ repo }) => repo),
    generation: String(head?.generation ?? 0),
    leaseUntil: head?.lease_until == null ? null : Number(head.lease_until),
    lastError: head?.last_error ?? null,
  }
}

/** Only the caller that updated the scoped cache row may refresh it. */
export async function claimGitHubRepoRefresh(store: Store, scope: GitHubCacheScope, now = Date.now()): Promise<GitHubRepoLease | null> {
  const params = key(scope), holder = crypto.randomUUID(), expiresAt = now + window("lease")
  const [user, connection] = params
  const [, claimed] = await store.atomic([
    ensureScope(store.dialect, params),
    { sql: "UPDATE core_github_cache SET lease_owner=?,lease_until=? WHERE " + keyWhere +
        " AND (fetched_at IS NULL OR fetched_at<=?) AND (lease_until IS NULL OR lease_until<=?)",
      params: [holder, expiresAt, ...params, now - window("fresh"), now] },
    // A Worker might have stopped after staging some rows. The next lease removes those rows.
    { sql: "DELETE FROM core_github_repos WHERE " + stageRange +
        " AND EXISTS (SELECT 1 FROM core_github_cache WHERE " + keyWhere + " AND lease_owner=?)",
      params: [user, connection + ":", connection + ";", ...params, holder] },
  ])
  return claimed.changes === 1 ? { scope, holder, expiresAt } : null
}

/**
 * Stage a full provider result in bounded batches. One guarded commit replaces the visible list.
 * The stage is private to a single lease and remains invisible if the Worker stops mid-refresh.
 */
export async function publishGitHubRepoRefresh(store: Store, lease: GitHubRepoLease, repos: readonly GitHubRepo[], clock = Date.now) {
  const params = key(lease.scope), [user, connection] = params, stage = connection + ":" + crypto.randomUUID()
  const rows = new Map<string, SqlValue[]>()
  for (let start = 0; start < repos.length; start += MAX_ENTRIES) {
    const batch = repos.slice(start, start + MAX_ENTRIES)
    const lengths = batch.map(repo => typeof repo?.full_name === "string" ? repo.full_name.length : null)
    if (!allows("githubCacheRecords", lengths)) throw new TypeError("invalid GitHub repository name")
    batch.forEach((repo, index) => {
      const { full_name } = repo
      rows.set(full_name, [user, stage, full_name, JSON.stringify({ position: start + index, repo: repoView(repo) })])
    })
  }
  const most = Math.floor(Number(ask("storeValues", store.dialect)) / 4)
  const room = Number(ask("storeBatch", store.dialect)) - 2 // one check and its D1 guard
  if (!(most > 0 && room > 0)) throw new StorageUnavailable("no room to cache GitHub repositories")
  const all = [...rows.values()], inserts: Statement[] = []
  for (let start = 0; start < all.length; start += most) {
    const group = all.slice(start, start + most)
    inserts.push({ sql: repoValues + group.map(() => "(" + marks(4) + ")").join(","), params: group.flat() })
  }
  const discard = { sql: "DELETE FROM core_github_repos WHERE " + keyWhere, params: [user, stage] }
  try {
    for (let start = 0; start < inserts.length; start += room) {
      await store.atomic([
        // Taking the cache row's write lock serializes staging with invalidation and lease handoff.
        { sql: "UPDATE core_github_cache SET lease_until=lease_until WHERE " + leaseWhere,
          params: [...params, lease.holder, clock()], requireChanges: 1 },
        ...inserts.slice(start, start + room),
      ])
    }
    const now = clock()
    await store.atomic([
      { sql: "UPDATE core_github_cache SET fetched_at=?,generation=generation+1,lease_owner=NULL,lease_until=NULL,last_error=NULL WHERE " + leaseWhere,
        params: [now, ...params, lease.holder, now], requireChanges: 1 },
      { sql: "DELETE FROM core_github_repos WHERE " + keyWhere, params },
      { sql: "INSERT INTO core_github_repos (owner_user_id,connection_key,full_name,data) " +
          "SELECT owner_user_id,?,full_name,data FROM core_github_repos WHERE " + keyWhere, params: [connection, user, stage] },
      discard,
    ])
    return true
  } catch (error) {
    await store.run(discard.sql, discard.params).catch(() => {})
    if (error instanceof Conflict && error.fault === "revision") return false
    throw error
  }
}

/** A failed refresh leaves the prior snapshot readable and releases only its own live lease. */
export async function failGitHubRepoRefresh(store: Store, lease: GitHubRepoLease, status?: number, now = Date.now()) {
  const reason = decide("githubCacheFailure", { status })
  const result = await store.run("UPDATE core_github_cache SET lease_owner=NULL,lease_until=NULL,last_error=? WHERE " + leaseWhere,
    [reason, ...key(lease.scope), lease.holder, now])
  return result.changes === 1
}

/** Append these statements to a connection change when the invalidation must share its commit. */
export function githubRepoCacheInvalidation(dialect: Store["dialect"], scope: GitHubCacheScope): Statement[] {
  const params = key(scope), [user, connection] = params
  return [
    // Lock even a cold connection's cache row, so its first claim cannot overlap the purge.
    ensureScope(dialect, params),
    { sql: "UPDATE core_github_cache SET fetched_at=NULL,generation=generation+1,lease_owner=NULL,lease_until=NULL,last_error=NULL WHERE " + keyWhere,
      params },
    { sql: "DELETE FROM core_github_repos WHERE owner_user_id=? AND (connection_key=? OR (connection_key>=? AND connection_key<?))",
      params: [user, connection, connection + ":", connection + ";"] },
  ]
}

export async function invalidateGitHubRepoCache(store: Store, scope: GitHubCacheScope) {
  await store.atomic(githubRepoCacheInvalidation(store.dialect, scope))
}

/** A saved connection can change which GitHub account is selected anywhere for this user. */
export function githubRepoOwnerInvalidation(userId: string): Statement[] {
  return [
    { sql: "UPDATE core_github_cache SET fetched_at=NULL,generation=generation+1,lease_owner=NULL,lease_until=NULL,last_error=NULL " +
      "WHERE owner_user_id=?", params: [userId] },
    { sql: "DELETE FROM core_github_repos WHERE owner_user_id=?", params: [userId] },
  ]
}
