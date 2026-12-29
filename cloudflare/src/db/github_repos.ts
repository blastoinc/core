import { GitHubRepositoryError } from "../github_repos"
import { claimGitHubRepoRefresh, failGitHubRepoRefresh, invalidateGitHubRepoCache, publishGitHubRepoRefresh, readGitHubRepoCache,
  type GitHubCacheScope, type GitHubRepo } from "./github_cache"
import { Conflict, StorageUnavailable, type Store } from "./store"

type OpenStore = () => Promise<Store>
type LoadRepos = () => Promise<GitHubRepo[]>

async function onStore<T>(open: OpenStore, request: (store: Store) => Promise<T>): Promise<T> {
  const store = await open()
  try {
    return await request(store)
  } finally {
    await store.close()
  }
}

export async function repositoryCreated<T>(open: OpenStore, scope: GitHubCacheScope, create: () => Promise<T>) {
  const reply = await create()
  await onStore(open, store => invalidateGitHubRepoCache(store, scope))
  return reply
}

/** Fetch outside the database connection and let the cache lease fence the publication. */
export async function refreshGitHubRepos(open: OpenStore, scope: GitHubCacheScope, load: LoadRepos) {
  const lease = await onStore(open, store => claimGitHubRepoRefresh(store, scope))
  if (!lease) return false
  try {
    const repos = await load()
    if (!await onStore(open, store => publishGitHubRepoRefresh(store, lease, repos))) throw new Conflict("revision")
    return true
  } catch (error) {
    const status = error instanceof GitHubRepositoryError ? error.status : undefined
    await onStore(open, store => failGitHubRepoRefresh(store, lease, status))
    throw error
  }
}

/** A cold request can wait briefly for a refresh already claimed by another request. */
export async function loadGitHubRepos(open: OpenStore, scope: GitHubCacheScope, load: LoadRepos,
    { waitMs, pollMs }: { waitMs: number; pollMs: number }, signal: AbortSignal) {
  const until = Date.now() + waitMs
  for (;;) {
    signal.throwIfAborted()
    const cache = await onStore(open, store => readGitHubRepoCache(store, scope))
    if (cache.state !== "cold") return cache.repos
    if (cache.leaseUntil === null || cache.leaseUntil <= Date.now()) {
      await refreshGitHubRepos(open, scope, load)
      const after = await onStore(open, store => readGitHubRepoCache(store, scope))
      if (after.state !== "cold") return after.repos
    }
    const remaining = until - Date.now()
    if (remaining <= 0) throw new StorageUnavailable("GitHub repository cache is refreshing")
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, pollMs)))
  }
}
