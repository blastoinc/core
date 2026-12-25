import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"

// Use Wrangler's local runtime and bundler. Watch SQLite for writes even when a GET
// is the very first request or follows a buffered heartbeat.
const wrangler = createRequire(import.meta.resolve("wrangler"))
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"
const { buildSync } = wrangler("esbuild")
const script = buildSync({
  stdin: { resolveDir: import.meta.dirname + "/..", contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    const stats = ctx => JSON.stringify(ctx.storage.sql.exec(
      "SELECT total_changes() AS changes, count(*) AS tables FROM sqlite_master"
    ).toArray())
    export class CheckedState extends ForemanState {
      constructor(ctx, env) {
        const before = stats(ctx)
        super(ctx, env)
        if (before !== stats(ctx)) throw Error("Constructor wrote to SQLite")
      }
      async fetch(request) {
        const before = stats(this.ctx)
        const response = await super.fetch(request)
        if (request.method === "GET" && before !== stats(this.ctx)) throw Error("GET wrote to SQLite")
        return response
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function worker(t, bindings = {}, outboundService = () => Response.error()) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01", outboundService,
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin", ...bindings },
    durableObjects: { CORE_STATE: { className: "CheckedState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  return async (path, data, { token = "admin", status = 200, method = data ? "POST" : "GET", cookie = "" } = {}) => {
    const response = await mf.dispatchFetch("https://core.test" + path, {
      method, body: data && JSON.stringify(data), redirect: "manual",
      headers: { Authorization: "Bearer " + token, Cookie: cookie, Origin: "https://core.test" },
    })
    assert.equal(response.status, status, path)
    return response
  }
}

test("connections, scope, lease ownership and redaction", async t => {
  const request = worker(t)
  const api = async (...args) => (await request(...args)).json()
  const catalog = (await api("/api/connections/catalog")).catalog
  assert.equal(catalog.find(c => c.provider === "github").oauth_available, false)
  await api("/api/state")
  await api("/api/connections")
  await request("/api/connections", undefined, { token: "invalid", status: 401 })
  const key = "sk-fake-vault-12345", other = "sk-fake-123456", value = 'custom\n"secret"'
  const first = await api("/api/connections", { provider: "openai", token: key, projects: ["default"] })
  assert.equal(first.is_default, true)
  assert.equal(first.masked_preview.OPENAI_API_KEY, "****2345")
  const second = await api("/api/connections", { provider: "openai", values: { OPENAI_API_KEY: other },
    account_label: "Shared AI", projects: ["default"] })
  await api("/api/connections/" + second.id, { is_default: true }, { method: "PATCH" })
  const custom = await api("/api/secrets", { name: "CUSTOM", value, label: "Testing" })
  const privateKey = await api("/api/secrets", { name: "PRIVATE", value: "private-key", projects: ["other"] })
  await request("/api/secrets", { name: "OPENAI_API_KEY", value }, { status: 400 })
  const context = await api("/api/connections/context")
  assert.equal(context.connections.length, 2)
  assert.equal(context.custom_secrets.length, 1)
  assert.match(context.prompt_snippet, /Shared AI.*OPENAI_API_KEY/)
  assert.match(context.prompt_snippet, /Testing.*CUSTOM/)
  assert.doesNotMatch(context.prompt_snippet, /PRIVATE/)

  const node = async name => {
    const { token } = await api("/api/nodes/tokens", {})
    await api("/api/nodes/register", {
      node_id: name, providers: ["codex"], requires_env: { codex: "OPENAI_API_KEY" },
    }, { token })
    return token
  }
  const token = await node("one"), wrong = await node("two")
  await api("/api/tasks/submit", { id: "fix", prompt: "Fix tests" })
  const get = "/api/nodes/secrets", task = { task_id: "fix" }
  await request(get, task, { status: 401 })
  await request(get, task, { token, status: 403 })
  const { lease_id, task: claimed } = await api("/api/nodes/one/claim", {}, { token })
  assert.match(claimed.prompt_snippet, /Shared AI/)
  assert.equal(JSON.stringify(claimed).includes(other), false)
  await request(get, task, { token: wrong, status: 403 })
  await request(get, { ...task, lease_id: "invalid" }, { token, status: 403 })
  await request(get, { ...task, secret_ids: [privateKey.id] }, { token, status: 403 })
  assert.deepEqual(await api(get, { ...task, lease_id, project: "other" }, { token }),
    { env: { OPENAI_API_KEY: other, CUSTOM: value } })
  assert.deepEqual(await api(get, { lease_id, connection_ids: [first.id] }, { token }),
    { env: { OPENAI_API_KEY: key } })

  const streams = { [lease_id]: [{ data: { msg: value, token }, summary: key + JSON.stringify(value) }] }
  for (let i = 0; i < 2; i++)
    await api("/api/nodes/one/heartbeat", { lease_id, streams }, { token })
  for (const path of ["jobs/fix", "state", "config", "connections", "secrets", "connections/context"]) {
    const text = await (await request("/api/" + path)).text()
    for (const secret of [key, other, "private-key", JSON.stringify(value).slice(1, -1)])
      assert.equal(text.includes(secret), false, path)
  }
  const event = (await api("/api/jobs/fix")).events[0]
  assert.equal(event.data.msg, "[REDACTED]")
  assert.equal(event.data.token, "[REDACTED]")
  assert.equal(event.summary, '[REDACTED]"[REDACTED]"')
  await api("/api/nodes/one/complete", { lease_id, status: "blocked", error: other }, { token })
  await request(get, task, { token, status: 403 })
  await api("/api/sync/heartbeat", {
    project: "default", worker: "legacy", heartbeat: new Date().toISOString(), ack: [],
    events: [{ task_id: "synced", summary: key }],
    state: { providers: {}, jobs: [{ task_id: "synced", status: "blocked", error: other }] },
  })
  for (const { id } of [custom, first, second]) await api("/api/connections/" + id, {}, { method: "DELETE" })
  assert.equal((await api("/api/jobs/fix")).error, "[REDACTED]")
  const synced = await api("/api/jobs/synced")
  assert.equal(synced.error, "[REDACTED]")
  assert.equal(synced.events[0].summary, "[REDACTED]")
  await api("/api/tasks/submit", { id: "more", prompt: "Fix more tests" })
  assert.equal((await api("/api/nodes/one/claim", {}, { token })).task, null)
})

test("GitHub OAuth callback is read-only until POST and repository selection uses the named account", async t => {
  const calls = []
  const request = worker(t, {
    GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "client-secret", ALLOWED_GITHUB_USERS: "tester",
  }, req => {
    calls.push([req.url, req.headers.get("authorization")])
    if (req.url.endsWith("/access_token")) return Response.json({ access_token: "oauth-token" })
    if (req.url.endsWith("/user")) return Response.json({ login: "tester" })
    return Response.json([])
  })
  const start = await request("/api/connections/oauth/github/start", { account_label: "Team" })
  const state = new URL((await start.json()).url).searchParams.get("state")
  const cookie = start.headers.get("set-cookie").split(";")[0]
  const callback = "/api/connections/oauth/github/callback?code=fake&state=" + state
  await request(callback, undefined, { status: 403 })
  await request(callback + "x", {}, { cookie, status: 403 })
  assert.match(await (await request(callback, undefined, { cookie })).text(), /method="post"/)
  assert.equal(calls.length, 0)
  await request(callback, {}, { cookie, status: 302, token: "" })
  await request(callback, {}, { cookie, status: 403 })
  const cancelStart = await request("/api/connections/oauth/github/start", { account_label: "Cancel" })
  const cancelState = new URL((await cancelStart.json()).url).searchParams.get("state")
  const cancelCookie = cancelStart.headers.get("set-cookie").split(";")[0]
  const cancelled = await request("/api/connections/oauth/github/callback?error=access_denied&state=" + cancelState, undefined, { cookie: cancelCookie, status: 302, token: "" })
  assert.match(cancelled.headers.get("location"), /oauth=connect/)
  const added = await (await request("/api/connections", { provider: "github",
    account_label: "Personal", env: { GH_TOKEN: "personal-token" } })).json()
  await request("/api/github/repos")
  assert.equal(calls.at(-1)[1], "Bearer oauth-token")
  await request("/api/github/pulls?repo=demo/app&account_id=" + added.id)
  assert.equal(calls.at(-1)[1], "Bearer personal-token")
  await request("/api/github/pulls/merge", { repo: "demo/app", account_id: added.id, number: 1, sha: "abc" })
  assert.equal(calls.at(-1)[1], "Bearer personal-token")

  // Owner sign-in with GitHub is configured in the owner setup (legacy env sign-in is gone).
  await request("/auth/setup", { username: "owner", password: "owner-password", invite_code: "TEST", setup_token: "admin",
    github: { id: "client", secret: "client-secret", user: "tester" } })
  const login = await request("/auth/github/login", {}, { status: 302, token: "" })
  const loginState = new URL(login.headers.get("location")).searchParams.get("state")
  const loginCookie = login.headers.get("set-cookie").split(";")[0]
  const loginPath = "/auth/github/callback?code=abc&state=" + loginState
  await request(loginPath, undefined, { cookie: loginCookie })
  const done = await request(loginPath, {}, { cookie: loginCookie, token: "", status: 302 })
  assert.match(done.headers.get("set-cookie"), /blasto_core=/)
  const { connections } = await (await request("/api/connections")).json()
  assert.deepEqual(connections.map(c => c.auth_mode), ["oauth", "api_key"])
})

test("Owner GitHub sign-in callbacks preserve the vault and use a POST to consume state", async t => {
  const request = worker(t, {}, req => {
    if (req.url.endsWith("/access_token")) return Response.json({ access_token: "sign-in-token" })
    return Response.json({ id: 1, login: "tester" })
  })
  await request("/auth/setup", { username: "owner", password: "owner-password", invite_code: "TEST", setup_token: "admin",
    github: { id: "app", secret: "app-secret", user: "tester" } })
  const login = await request("/auth/github/login", {}, { status: 302, token: "" })
  const state = new URL(login.headers.get("location")).searchParams.get("state")
  const cookie = login.headers.get("set-cookie").split(";")[0]
  await request("/auth/github/callback?state=" + state + "&code=test", undefined, { cookie })
  const redirect = await request("/auth/github/callback?state=" + state + "&code=test", {}, { cookie, status: 302, token: "" })
  const session = { cookie: redirect.headers.get("set-cookie").split(";")[0], token: "" }
  const { catalog } = await (await request("/api/connections/catalog", undefined, session)).json()
  assert.equal(catalog.find(c => c.provider === "github").oauth_available, true)
  assert.deepEqual(await (await request("/api/connections", undefined, session)).json(), { connections: [] })
  await request("/api/connections", { provider: "github", env: { GITHUB_TOKEN: "repo-token" } })
  await request("/auth/github/login", {}, { ...session, status: 302 })
  assert.equal((await (await request("/api/connections")).json()).connections.length, 1)
})

test("an invalid callback origin leaves token setup available", async t => {
  const request = worker(t, {
    FOREMAN_PUBLIC_URL: "https://[invalid", GITHUB_CLIENT_ID: "app", GITHUB_CLIENT_SECRET: "client-secret",
  })
  const { catalog } = await (await request("/api/connections/catalog")).json()
  const github = catalog.find(c => c.provider === "github")
  assert.equal(github.oauth_available, false)
  assert.match(github.oauth_reason, /API Key/)
  await request("/api/connections", { provider: "github", env: { GITHUB_TOKEN: "manual-token" } })
})

test("published PRs keep their merge status and stay unlinked after reload", async t => {
  const request = worker(t, {}, req => Response.json(req.method === "PUT"
    ? { merged: true, sha: "commit" }
    : { number: 42, state: "open", merged: false, head: { sha: "head" } }))
  const api = async (...args) => (await request(...args)).json()
  await api("/api/connections", { provider: "github", token: "test-token" })
  const { token } = await api("/api/nodes/tokens", {})
  await api("/api/nodes/register", { node_id: "one", providers: ["codex"] }, { token })
  await api("/api/tasks/submit", { id: "fix", prompt: "Fix tests" })
  const { lease_id } = await api("/api/nodes/one/claim", {}, { token })
  const pr_url = "https://github.com/demo/app/pull/42"
  await api("/api/nodes/one/complete", { lease_id, status: "review", pr_url }, { token })
  const link = { task_id: "fix", repo: "demo/app", number: 42 }
  const job = () => api("/api/jobs/fix")
  assert.equal((await job()).pr, pr_url)
  assert.equal((await job()).merge_status, "open")
  await api("/api/github/pulls/merge", { ...link, sha: "head" })
  assert.equal((await job()).merge_status, "merged")
  assert.equal((await job()).merge_commit, "commit")
  await api("/api/github/pulls/link", { ...link, number: null })
  await api("/api/github/pulls/merge", { ...link, sha: "head" })
  assert.equal((await job()).pr, undefined)
  assert.equal((await job()).merge_status, undefined)
  await api("/api/github/pulls/link", link)
  assert.equal((await job()).pr_head, "head")
})

test("GitHub repository listing filters by name and creates a repository", async t => {
  const calls = []
  const request = worker(t, {}, async req => {
    calls.push([req.method, req.url, req.headers.get("authorization")])
    if (req.method === "POST" && req.url.endsWith("/user/repos")) {
      const body = await req.json()
      assert.equal(body.name, "fresh")
      assert.equal(body.private, true)
      assert.equal(body.auto_init, true)
      return Response.json({
        full_name: "tester/fresh", name: "fresh", private: true, default_branch: "main",
        html_url: "https://github.com/tester/fresh", owner: { login: "tester" },
      }, { status: 201 })
    }
    if (req.method === "POST" && req.url.endsWith("/orgs/blastoinc/repos")) {
      return Response.json({ message: "Repository creation failed.", errors: [{ message: "name already exists" }] }, { status: 422 })
    }
    return Response.json([
      { full_name: "blastoinc/core", name: "core", private: true, html_url: "https://github.com/blastoinc/core",
        default_branch: "main", owner: { login: "blastoinc" } },
      { full_name: "blastoinc/vibe", name: "vibe", private: false, html_url: "https://github.com/blastoinc/vibe",
        default_branch: "main", owner: { login: "blastoinc" } },
    ])
  })
  await request("/api/connections", { provider: "github", account_label: "Work", token: "gh-token" })
  const listed = await (await request("/api/github/repos?q=CORE")).json()
  assert.deepEqual(listed.map(item => item.full_name), ["blastoinc/core"])
  assert.equal(listed[0].default_branch, "main")
  assert.equal(listed[0].owner, "blastoinc")
  assert.equal(listed[0].name, "core")
  await request("/api/github/repos", { name: "bad name" }, { status: 400 })
  const created = await (await request("/api/github/repos", { name: "fresh" }, { status: 201 })).json()
  assert.equal(created.full_name, "tester/fresh")
  assert.equal(created.repo.owner, "tester")
  assert.equal(created.repo.default_branch, "main")
  assert.equal(created.private, true)
  const failed = await request("/api/github/repos", { name: "core", org: "blastoinc" }, { status: 422 })
  assert.match((await failed.json()).error, /Repository creation failed/)
  await request("/api/github/repos", { name: "fresh" }, { token: "", status: 401 })
})
