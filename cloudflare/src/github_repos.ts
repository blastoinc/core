import { allows, MAX_ENTRIES, verdict } from "./blasto-policy"

const root = "https://api.github.com"
const path = "/user/repos"

export interface GitHubRepository {
  full_name: string
  private?: boolean
  html_url?: string
  name?: string
  owner?: string
  default_branch?: string | null
}

export type GitHubRepoPaging = { pageSize: number; maxPages: number; parallel: number; waitMs: number; pollMs: number }
export type GitHubRepoConnection = { id: string; source?: string; updatedAt: string; token: string }
export interface GitHubRepoHooks {
  list(connection: GitHubRepoConnection, load: () => Promise<GitHubRepository[]>, timing: GitHubRepoPaging): Promise<GitHubRepository[]>
  create<T>(connection: GitHubRepoConnection, create: () => Promise<T>): Promise<T>
}

export class GitHubRepositoryError extends Error {
  constructor(readonly status: number) {
    super("GitHub repository list failed")
  }
}

function lastPage(link: string | null, pageSize: number) {
  for (const item of link?.split(",") ?? []) {
    const match = /^\s*<([^>]+)>;\s*rel="last"\s*$/.exec(item)
    if (!match) continue
    let url: URL
    try { url = new URL(match[1]) } catch { continue }
    const page = Number(url.searchParams.get("page"))
    // Keep only decimal evidence from the query. An extra character preserves an overlong size.
    const perPage = url.searchParams.get("per_page")?.slice(0, 17).replace(/[^0-9]/g, "?")
    if (allows("githubRepoPageLink", { origin: url.origin, path: url.pathname, page, page_size: pageSize,
      per_page: perPage })) return page
  }
}

/** Ask GitHub with bounded parallelism when it identifies a last page. */
export async function fetchGitHubRepositories(token: string,
    { pageSize, maxPages, parallel }: Pick<GitHubRepoPaging, "pageSize" | "maxPages" | "parallel">, request = fetch) {
  async function read(page: number) {
    const url = root + path + "?" + new URLSearchParams({ per_page: String(pageSize), page: String(page) })
    const response = await request(url, { redirect: "manual", headers: {
      Authorization: "Bearer " + token, Accept: "application/json", "User-Agent": "blasto-node",
    } })
    if (!allows("providerHttpSuccess", response.status)) throw new GitHubRepositoryError(response.status)
    const data: unknown = await response.json()
    const rows = Array.isArray(data) ? data : null, length = rows?.length ?? 0
    const accepted: any[] = []
    // Use bounded facts and send only the length of each string name to the policy.
    for (let start = 0; start < Math.max(1, length); start += MAX_ENTRIES) {
      const batch = rows?.slice(start, start + MAX_ENTRIES) ?? []
      const names = rows && batch.map(row => typeof row?.full_name === "string" ? row.full_name.length : null)
      const kept = verdict<number[] | null>("githubRepoPageResult", names)
      if (kept === null) throw new GitHubRepositoryError(502)
      for (const index of kept) accepted.push(batch[index])
    }
    return { data: accepted, length, last: page === 1 ? lastPage(response.headers.get("Link"), pageSize) : undefined }
  }
  const repositories: GitHubRepository[] = []
  const append = (data: any[]) => {
    for (const row of data) {
      repositories.push({
        full_name: row.full_name, private: row.private, html_url: row.html_url, name: row.name,
        owner: typeof row.owner === "string" ? row.owner : row.owner?.login, default_branch: row.default_branch,
      })
    }
  }
  const first = await read(1)
  append(first.data)
  if (first.last !== undefined) {
    const end = Math.min(first.last, maxPages)
    for (let next = 2; next <= end; next += parallel) {
      const pages = await Promise.all(Array.from({ length: Math.min(parallel, end + 1 - next) }, (_, i) => read(next + i)))
      for (const page of pages) append(page.data)
    }
  } else if (first.length === pageSize) {
    for (let next = 2; next <= maxPages; next++) {
      const page = await read(next)
      append(page.data)
      if (page.length < pageSize) break
    }
  }
  return repositories
}
