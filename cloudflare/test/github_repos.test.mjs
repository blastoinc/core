import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

const { outputFiles: [bundle] } = buildSync({ entryPoints: ["src/github_repos.ts"], bundle: true, write: false, format: "esm", alias })
const { fetchGitHubRepositories, GitHubRepositoryError } = await import("data:text/javascript;base64," +
  Buffer.from(bundle.contents).toString("base64"))
const options = { pageSize: 2, maxPages: 10, parallel: 4 }
const repo = index => ({ full_name: "example/repo-" + index, owner: { login: "example" }, default_branch: "main" })

test("a known last page lets four requests run at once, with results kept in page order", async () => {
  let running = 0, most = 0
  const rows = await fetchGitHubRepositories("test-token", options, async (input, init) => {
    const url = new URL(input), page = Number(url.searchParams.get("page"))
    assert.equal(url.origin, "https://api.github.com")
    assert.equal(init.headers.Authorization, "Bearer test-token")
    assert.equal(init.redirect, "manual")
    most = Math.max(most, ++running)
    await new Promise(resolve => setTimeout(resolve, 7 - page))
    running--
    const link = '<https://api.github.com/user/repos?per_page=2&page=6>; rel="last"'
    return Response.json([repo(page)], { headers: page === 1 ? { Link: link } : {} })
  })
  assert.equal(most, 4)
  assert.deepEqual(rows.map(row => row.full_name), Array.from({ length: 6 }, (_, i) => "example/repo-" + (i + 1)))
})

for (const link of [
  "https://other.example/user/repos?per_page=2&page=8",
  "https://api.github.com/user/teams?per_page=2&page=8",
  "https://api.github.com/user/repos?per_page=02&page=8",
  "https://api.github.com/user/repos?per_page=2&page=2.5",
]) test("an invalid last-page hint leaves the list to stop at its first short page: " + link, async () => {
  const requested = []
  const rows = await fetchGitHubRepositories("test-token", options, async input => {
    const url = new URL(input), page = Number(url.searchParams.get("page"))
    assert.equal(url.origin, "https://api.github.com")
    requested.push(page)
    return page === 1 ? Response.json([repo(1), repo(2)], { headers: {
      Link: `<${link}>; rel="last"`,
    } }) : Response.json([repo(3)])
  })
  assert.deepEqual(requested, [1, 2])
  assert.deepEqual(rows.map(row => row.owner), ["example", "example", "example"])
})

test("an upstream refusal rejects the whole list", async () => {
  await assert.rejects(fetchGitHubRepositories("test-token", options, async () => new Response(null, { status: 429 })),
    error => error instanceof GitHubRepositoryError && error.status === 429)
})

test("only records with string names are kept and pagination counts every returned record", async () => {
  const requested = []
  const rows = await fetchGitHubRepositories("test-token", options, async input => {
    const page = Number(new URL(input).searchParams.get("page"))
    requested.push(page)
    return Response.json(page === 1 ? [{ full_name: 3 }, repo(1)] : [repo(2)])
  })
  assert.deepEqual(requested, [1, 2])
  assert.deepEqual(rows.map(row => row.full_name), ["example/repo-1", "example/repo-2"])
})

test("an object-shaped repository response is treated as an invalid upstream response", async () => {
  await assert.rejects(fetchGitHubRepositories("test-token", options, async () => Response.json({ items: [repo(1)] })),
    error => error instanceof GitHubRepositoryError && error.status === 502)
})
