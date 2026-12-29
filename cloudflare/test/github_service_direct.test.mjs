// The hosted database job runs these fixed-key GitHub fixtures in their own process.
import assert from "node:assert/strict"
import test from "node:test"
import { Response } from "miniflare"
import { backends } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { pair, providerGate } from "./fixtures/service.mjs"

for (const [backend, skip] of backends) test("GitHub repository responses reuse and invalidate the direct cache, on " + backend, { skip, timeout: 120_000 }, async t => {
  let listed = 0, created = 0, malformed = false
  const project = name => ({ full_name: "example/" + name, name, private: true,
    html_url: "https://github.com/example/" + name, owner: { login: "example" }, default_branch: "main" })
  const github = async request => {
    assert.equal(request.headers.get("Authorization"), "Bearer cache-fixture-token")
    if (request.method === "POST" && new URL(request.url).pathname === "/user/repos") {
      const payload = await request.json()
      created++
      return Response.json(project(payload.name), { status: 201 })
    }
    assert.equal(request.method, "GET")
    assert.equal(new URL(request.url).pathname, "/user/repos")
    listed++
    return Response.json([project("core"), project("vibe"), ...(created ? [project("new-repo")] : []),
      ...(malformed ? [project("x".repeat(248))] : [])])
  }
  const { object, database, late, run, sql } = await pair(t, backend, { github, httpDispatch: true })
  if (backend === "mysql") {
    for (const table of [...TABLES, "core_github_repos", "core_github_cache", "core_node_live", "core_job_live", "core_changes", "core_outbox"])
      await sql("DELETE FROM " + table)
  }
  const connection = await object("/api/connections", { method: "POST",
    body: { provider: "github", token: "cache-fixture-token" } })
  assert.equal(connection.status, 200)
  const moved = await run("--skip-backup")
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  // Check both Workers can read Core before racing on the shared, still-empty repository cache.
  for (const send of [database, late]) {
    const ready = await send("/api/storage/config")
    assert.equal(ready.status, 200)
    assert.equal(ready.body.config.database, backend === "mysql" ? "hyperdrive" : "d1")
  }
  assert.deepEqual(await sql("SELECT connection_key FROM core_github_cache"), [])
  const results = await Promise.all([database("/api/github/repos?q=CORE"), late("/api/github/repos?q=vibe")])
  assert.deepEqual(results.map(answer => [answer.status, answer.body.map(row => row.full_name)]),
    [[200, ["example/core"]], [200, ["example/vibe"]]])
  assert.equal(listed, 1)
  assert.equal((await database("/api/github/repos", { headers: { "X-Blasto-User-Id": "other-user" } })).status, 403)
  const newRepo = await database("/api/github/repos", { method: "POST", body: { name: "new-repo" } })
  assert.deepEqual([newRepo.status, newRepo.body.full_name, created], [201, "example/new-repo", 1])
  assert.equal((await database("/api/github/repos?q=new")).body[0].full_name, "example/new-repo")
  assert.equal(listed, 2)
  assert.equal((await database("/api/connections/" + connection.body.id, { method: "PATCH", body: { account_label: "New label" } })).status, 200)
  assert.deepEqual(await sql("SELECT full_name FROM core_github_repos WHERE owner_user_id='owner'"), [])
  malformed = true
  assert.equal((await database("/api/github/repos")).status, 400, "an oversized name refuses the snapshot")
  assert.deepEqual(await sql("SELECT full_name FROM core_github_repos WHERE owner_user_id='owner'"), [])
  malformed = false
  assert.equal((await database("/api/github/repos?q=core")).body[0].full_name, "example/core")
  assert.equal(listed, 4)
})

for (const [backend, skip] of backends) test("GitHub pulls preserve job metadata and commit provider admission on " + backend, { skip, timeout: 120_000 }, async t => {
  const repo = "octo/source", pr = `https://github.com/${repo}/pull/42`, path = `/repos/${repo}/pulls`
  const requests = []
  const provider = providerGate(t)
  let merged = false
  const { object, database, late, run, sql } = await pair(t, backend, { ttl: "120", httpDispatch: true, github: async request => {
    const endpoint = new URL(request.url)
    const isMerge = request.method === "PUT" && endpoint.pathname === path + "/42/merge"
    if (isMerge) assert.deepEqual(await request.json(), { sha: "head" })
    requests.push([request.method, endpoint.pathname])
    await provider.arrive([request.method, endpoint.pathname])
    if (isMerge) {
      merged = true
      return Response.json({ merged: true, sha: "merge-commit" })
    }
    if (request.method === "POST" && endpoint.pathname === path) {
      return Response.json({ number: 43 })
    }
    if (endpoint.pathname === path) return Response.json([{ number: 42, title: "A pull request" }])
    assert.equal(endpoint.pathname, path + "/42")
    return Response.json({ number: 42, state: merged ? "closed" : "open", merged, title: "A pull request",
      head: { sha: "head", ref: "change" }, merge_commit_sha: merged ? "merge-commit" : null })
  } })
  for (const table of [...TABLES, "core_node_live", "core_job_live", "core_changes", "core_outbox"]) await sql("DELETE FROM " + table)
  const audit = async action => (await sql("SELECT data FROM core_audit WHERE user_id='owner' AND kind='trust' ORDER BY id"))
    .map(row => JSON.parse(row.data)).filter(row => row.action === action && row.decision === "allow")
  const checkMergeAdmission = async count => {
    const admitted = await audit("github.merge")
    assert.equal(admitted.length, count)
    assert.ok(admitted.every(entry => entry.outputs?.committed && entry.outputs.approval_id))
  }
  // Drive other Worker and database calls from the test while GitHub holds its reply.
  function whileProviderWaits(start, expectedCall, check) {
    return provider.during(start, async call => {
      assert.deepEqual(call, expectedCall)
      await check()
    })
  }
  const post = (body, token) => ({ method: "POST", body, token })
  const api = async (send, path, input, status = 200) => {
    const answer = await send(path, input)
    assert.equal(answer.status, status, JSON.stringify({ path, body: answer.body, providerCalls: requests.length }))
    return answer.body
  }
  await api(object, "/api/projects/default", { method: "PUT", body: { repos: [repo] } })
  const connection = await api(object, "/api/connections", post({ provider: "github", token: "pulls-fixture-token" }))
  const { token } = await api(object, "/api/nodes/tokens", post({}))
  await api(object, "/api/nodes/register", post({ node_id: "pr-worker", providers: ["codex"] }, token))
  await api(object, "/api/tasks/submit", post({ id: "linked-job", prompt: "A reviewed task", repo }))
  const { lease_id } = await api(object, "/api/nodes/pr-worker/claim", post({}, token))
  await api(object, "/api/nodes/pr-worker/complete", post({ lease_id, status: "review", pr_url: pr }, token))
  const move = await run("--skip-backup")
  assert.equal(move.code, 0, move.lines.join("\n"))

  const pulls = "/api/github/pulls", target = { repo, number: 42, task_id: "linked-job" }
  const job = () => api(late, "/api/jobs/linked-job")
  const unlink = () => api(late, pulls + "/link", post({ ...target, number: null }))
  assert.deepEqual(await api(database, `${pulls}?repo=${repo}&account_id=${connection.id}`), [{ number: 42, title: "A pull request" }])
  await api(database, `${pulls}?repo=octo/forbidden`, undefined, 400)
  await api(database, `${pulls}?repo=${repo}&account_id=missing`, undefined, 403)
  assert.deepEqual(await api(database, pulls + "/link", post(target)), { ok: true })
  const linked = await job()
  assert.deepEqual([linked.pr, linked.pr_head, linked.branch], [pr, "head", "change"])

  const merge = status => api(database, pulls + "/merge", post({ ...target, sha: "head" }), status)
  const mergeCall = ["PUT", path + "/42/merge"]
  assert.deepEqual(await whileProviderWaits(() => merge(), mergeCall, () => checkMergeAdmission(1)),
    { merged: true, sha: "merge-commit" })
  const completed = await job()
  assert.deepEqual([completed.status, completed.merge_status, completed.merge_commit, completed.pr_head],
    ["review", "merged", "merge-commit", "head"])
  assert.equal((await audit("github.merge")).length, 1)

  const beforeUnlink = requests.length
  await unlink()
  assert.equal(requests.length, beforeUnlink)
  assert.equal((await job()).pr_unlinked, true)
  await api(database, pulls + "/link", post(target))
  await whileProviderWaits(() => api(database, pulls + "/link", post(target), 409), ["GET", path + "/42"], unlink)
  const unlinked = await job()
  assert.deepEqual([unlinked.pr, unlinked.pr_unlinked, unlinked.merge_status], [undefined, true, undefined])

  await whileProviderWaits(() => merge(409), mergeCall, async () => {
    await api(late, "/api/connections/" + connection.id, { method: "PATCH", body: { token: "pulls-replacement-token" } })
    await checkMergeAdmission(2)
  })
  assert.equal(requests.filter(([method]) => method === "PUT").length, 2)
  assert.equal((await audit("github.merge")).length, 2)
  assert.equal((await job()).pr_unlinked, true)

  const [{ data: projectData }] = await sql("SELECT data FROM core_projects WHERE id='default'")
  const beforeProjectChange = requests.length
  await whileProviderWaits(() => api(database, `${pulls}?repo=${repo}`, undefined, 400), ["GET", path],
    () => sql("UPDATE core_projects SET data=?,revision=revision+1 WHERE id='default'",
      [JSON.stringify({ ...JSON.parse(projectData), repos: ["octo/other"] })]))
  assert.equal(requests.length, beforeProjectChange + 1)
  await sql("UPDATE core_projects SET data=?,revision=revision+1 WHERE id='default'", [projectData])

  const openPull = () => api(database, `/api/vcs/prs?repo=${repo}`, post({ title: "VCS pull", head: "change", base: "main" }))
  assert.deepEqual(await whileProviderWaits(openPull, ["POST", path], async () => {
    assert.equal((await audit("vcs.review")).length, 1)
  }), { number: 43 })
  assert.equal((await audit("vcs.review")).length, 1)
})
