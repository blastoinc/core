import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

// Use Wrangler's local runtime and bundler. Watch SQLite for writes even when a GET
// is the very first request or follows a buffered heartbeat.
const wrangler = createRequire(import.meta.resolve("wrangler"))
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"
import { faultBlastoOps, watchBlastoOps } from "./fixtures/blasto_fault.mjs"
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

test("GitHub signs in with a code, without a secret or a callback", async t => {
  const start = { device_code: "private-device-code", user_code: "WDJB-MJHT", expires_in: 899, interval: 5,
    verification_uri: "https://github.com/login/device" }
  const path = "/api/connections/device/github", poll = path + "/poll"
  let reply = { error: "device_flow_disabled" }, login = "casey"
  const calls = []
  const request = worker(t, { BLASTO_OAUTH_GITHUB_DEVICE_CLIENT_ID: "public-id" }, async req => {
    if (req.url === "https://api.github.com/user" && login === "slow") return new Promise(() => {})
    if (req.url === "https://api.github.com/user")
      return login ? Response.json({ login, id: 7 }) : new Response("", { status: 502 })
    calls.push([req.url, await req.json()])
    return reply ? Response.json(reply) : new Response("", { status: 502 })
  })
  const api = async (...args) => (await request(...args)).json()
  const wait = seconds => new Promise(done => setTimeout(done, seconds * 1000))
  await request(path, {}, { token: "invalid", status: 401 })
  await request(path, undefined, { status: 405 })
  assert.deepEqual(await api(poll, {}), { status: "expired" })
  assert.equal((await api(path, {}, { status: 409 })).code, "device_unavailable")
  reply = undefined
  assert.equal((await api(path, {}, { status: 503 })).code, "device_busy")
  reply = { ...start, verification_uri: "https://evil.example/login" }
  assert.equal((await api(path, {}, { status: 409 })).code, "device_unavailable")
  reply = start
  calls.length = 0
  const shown = await api(path, {})
  assert.equal(shown.user_code, "WDJB-MJHT")
  assert.equal(shown.verification_uri, "https://github.com/login/device")
  assert.ok(shown.expires_in > 890 && shown.expires_in <= 899)
  assert.ok(!JSON.stringify(shown).includes("private-device-code"))
  assert.deepEqual(calls, [["https://github.com/login/device/code", { client_id: "public-id", scope: "repo" }]])
  // A second window continues with the same code, and an early question does not reach GitHub.
  assert.equal((await api(path, {})).user_code, "WDJB-MJHT")
  assert.deepEqual(await api(poll, {}), { status: "pending", interval: 5 })
  assert.equal(calls.length, 1)
  reply = { access_token: "gho_private-token" }
  await wait(5.1)
  const done = await api(poll, {})
  assert.equal(calls[1][1].device_code, "private-device-code")
  assert.equal(calls[1][1].grant_type, "urn:ietf:params:oauth:grant-type:device_code")
  assert.equal(done.status, "connected")
  assert.equal(done.account.account_label, "casey")
  assert.equal(done.account.auth_mode, "oauth")
  assert.ok(!JSON.stringify(done).includes("gho_private-token"))
  // The answer can get lost on the way, so it stays until the code ends.
  assert.deepEqual(await api(poll, {}), done)
  assert.equal(calls.length, 2)
  // The same account signs in again: its token is replaced, not added.
  reply = { ...start, user_code: "NEXT-CODE" }
  assert.equal((await api(path, {})).user_code, "NEXT-CODE")
  reply = { access_token: "gho_second-token" }
  // A label that the user chose stays, and the login can change. The ID of the person does not.
  await api("/api/connections/" + done.account.id, { account_label: "Mine" }, { method: "PATCH" })
  login = "casey-new"
  await wait(5.1)
  const again = (await api(poll, {})).account
  assert.deepEqual([again.id, again.account_label, again.person], [done.account.id, "Mine", undefined])
  assert.equal((await api("/api/connections")).connections.length, 1)
  // A refused code is over.
  reply = start
  await api(path, {})
  reply = { error: "access_denied" }
  await wait(5.1)
  assert.deepEqual(await api(poll, {}), { status: "declined" })
  assert.deepEqual(await api(poll, {}), { status: "expired" })
  // GitHub gives the token once, so it is saved even when the name of the account cannot be read.
  reply = start
  login = ""
  await api(path, { account_label: "Team" })
  reply = { access_token: "gho_third-token" }
  await wait(5.1)
  assert.equal((await api(poll, {})).account.account_label, "Team")
  // A name that never comes does not hold up the sign-in, and nobody asks GitHub about the used code meanwhile.
  reply = start
  login = "slow"
  await api(path, { account_label: "Slow" })
  reply = { access_token: "gho_fourth-token" }
  await wait(5.1)
  const asked = calls.length, slow = api(poll, {})
  await wait(1)
  assert.deepEqual(await api(poll, {}), { status: "pending", interval: 5 })
  const late = await slow
  assert.equal(late.account.account_label, "Slow")
  assert.deepEqual(await api(poll, {}), late)
  assert.equal(calls.length, asked + 1)
})

test("a sign-in with a code needs an app, and refusals carry a code for apps", async t => {
  const github = JSON.parse(readFileSync(new URL("../../blasto_node/catalog.json", import.meta.url)))
    .find(item => item.provider === "github")
  assert.equal(github.oauth.device_client_id, "Ov23liU8JxCDohK0e2vU")
  let answer
  const calls = []
  const request = worker(t, {}, async req => {
    if (req.url === "https://github.com/login/device/code") calls.push([req.url, await req.json()])
    return Response.json(answer[1], { status: answer[0] })
  })
  const code = async (status, ...args) => (await (await request(...args, { status })).json()).code
  // The shipped ID is used when nothing is configured. GitHub refusing that app is still unavailable.
  answer = [200, { error: "device_flow_disabled" }]
  assert.equal(await code(409, "/api/connections/device/github", {}), "device_unavailable")
  assert.deepEqual(calls, [["https://github.com/login/device/code", { client_id: "Ov23liU8JxCDohK0e2vU", scope: "repo" }]])
  assert.equal(await code(403, "/api/github/repos", { name: "shop" }), "github_not_connected")
  await request("/api/connections", { provider: "github", token: "github-private" })
  const taken = { message: "Repository creation failed.", errors: [{ field: "name", message: "name already exists on this account" }] }
  for (const [status, body, org, expected] of [[422, taken, "", "name_taken"], [422, { message: "No" }, "", undefined],
    [401, { message: "Bad credentials" }, "", "github_sign_in_ended"], [403, { message: "Blocked" }, "acme", "github_org_blocked"]]) {
    answer = [status, body]
    assert.equal(await code(status, "/api/github/repos", { name: "shop", org }), expected)
  }
  answer = [401, {}]
  assert.equal(await code(400, "/api/github/repos", undefined), "github_sign_in_ended")
})

test("a GitHub account from Connectors works everywhere without writing on GET", async t => {
  const calls = []
  const request = worker(t, { BLASTO_CONNECTOR_KEY: "test-encryption" }, async req => {
    calls.push([req.method, new URL(req.url).pathname, req.headers.get("authorization")])
    if (req.method === "POST") return Response.json({ full_name: "tester/fresh", name: "fresh", private: true,
      html_url: "https://github.com/tester/fresh", owner: { login: "tester" }, description: "hub-token-one" }, { status: 201 })
    return Response.json([{ full_name: "tester/app", private: true, html_url: "https://github.com/tester/app", name: "hub-token-one" }])
  })
  const api = async (...args) => (await request(...args)).json()
  const add = async (label, credentials, provider = "github") =>
    (await api("/api/connectors/accounts", { provider, account_label: label, credentials })).account
  assert.equal((await api("/api/github/status")).connected, false)
  await request("/api/github/repos", undefined, { status: 403 })
  await add("Mail", { token: "gitlab-token" }, "gitlab")
  const one = await add("Work", { token: "hub-token-one" })
  const two = await add("Second", { GITHUB_TOKEN: "hub-token-two" })
  await add("Copy", { access_token: "hub-token-one" })

  const status = await api("/api/github/status")
  assert.deepEqual([status.connected, status.login, status.auth_mode, status.token_masked], [true, "Work", "api_key", "****"])
  const { connections } = await api("/api/connections")
  assert.deepEqual(connections.map(c => [c.id, c.provider, c.account_label, c.is_default, c.source]),
    [[one.id, "github", "Work", true, "connectors"], [two.id, "github", "Second", false, "connectors"]])
  assert.deepEqual(connections[0].projects, ["*"])
  assert.deepEqual(connections[0].masked_preview, { GITHUB_TOKEN: "****-one" })
  assert.ok(Date.parse(connections[0].created_at) && Date.parse(connections[0].updated_at))
  const listed = await api("/api/github/repos")
  assert.equal(listed[0].full_name, "tester/app")
  assert.equal(listed[0].name, "[REDACTED]")
  assert.equal(calls.at(-1)[2], "Bearer hub-token-one")
  await request("/api/github/pulls?repo=tester/app&account_id=" + two.id)
  assert.deepEqual(calls.at(-1), ["GET", "/repos/tester/app/pulls", "Bearer hub-token-two"])
  assert.equal((await (await request("/api/github/repos", { name: "fresh" }, { status: 201 })).json()).full_name, "tester/fresh")
  assert.deepEqual(calls.at(-1), ["POST", "/user/repos", "Bearer hub-token-one"])
  await request("/api/github/repos?account_id=unknown", undefined, { status: 403 })
  for (const path of ["github/status", "connections", "github/repos", "github/pulls?repo=tester/app"])
    assert.doesNotMatch(await (await request("/api/" + path)).text(), /(hub|gitlab)-token/, path)

  // The account stays private to its user, out of Saved Keys and out of jobs.
  assert.deepEqual((await api("/api/secrets")).secrets, [])
  assert.deepEqual((await api("/api/connections/context")).connections, [])
  await request("/api/connections/" + one.id, {}, { method: "DELETE", status: 404 })
  const { token } = await api("/api/nodes/tokens", {})
  await api("/api/nodes/register", { node_id: "one", providers: ["codex"] }, { token })
  await api("/api/tasks/submit", { id: "fix", prompt: "Fix tests" })
  const { lease_id } = await api("/api/nodes/one/claim", {}, { token })
  assert.deepEqual((await api("/api/nodes/secrets", { task_id: "fix", lease_id }, { token })).env, {})
  await request("/api/nodes/secrets", { task_id: "fix", lease_id, connection_ids: [one.id] }, { token, status: 403 })
  await api("/api/users", { id: "sam", username: "sam", core_role: "owner" })
  const personal = (await api("/api/users/sam/token", {})).token
  assert.deepEqual((await api("/api/connections", undefined, { token: personal })).connections, [])
  assert.equal((await api("/api/github/status", undefined, { token: personal })).connected, false)
  await request("/api/github/repos?account_id=" + one.id, undefined, { token: personal, status: 403 })
  await request("/api/github/repos", undefined, { token: "", status: 401 })

  // A saved account comes first. A hub account with the same token is the same account.
  const saved = await api("/api/connections", { provider: "github", account_label: "Saved", token: "hub-token-two" })
  assert.deepEqual((await api("/api/connections")).connections.map(c => [c.id, c.is_default]), [[saved.id, true], [one.id, false]])
  assert.equal((await api("/api/github/status")).login, "Saved")
  assert.equal((await api("/api/github/status?account_id=" + one.id)).login, "Work")
  await request("/api/connectors/accounts/" + one.id, undefined, { method: "DELETE" })
})

test("the Blasto policy picks the GitHub account without seeing a credential, and fails closed", async () => {
  const { Connections } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/connections.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const saved = (id, projects, is_default = false, provider = "github") => ({ id, provider, account_label: id, projects, is_default,
    auth_mode: "api_key", created_at: "", updated_at: "", env: { GITHUB_TOKEN: "secret-" + id } })
  const linked = (id, status = "connected") => ({ id, provider: "github", status, account_label: id, auth_mode: "api_key",
    credentials: { token: "secret-" + id } })
  const vault = new Connections([saved("s1", ["app"], true), saved("s2", ["app", "web"]), saved("other", ["*"], true, "gitlab")])
    .link([linked("off", "revoked"), linked("h1"), linked("h2")])
  const seen = []
  const stop = watchBlastoOps((op, evidence) => { if (op.startsWith("github")) seen.push(evidence) })
  try {
    for (const [project, id, chosen] of [["app", undefined, "s1"], ["web", undefined, "s2"], ["docs", undefined, "h1"], ["docs", "", "h1"],
      ["app", "s2", "s2"], ["app", "h2", "h2"], ["web", "s1", undefined], ["app", "other", undefined], ["app", "off", undefined],
      ["app", "none", undefined], ["app", "x".repeat(20001), undefined], ["app", 5, undefined]]) {
      const account = vault.github(project, id)
      assert.equal(account?.id, chosen, project + " " + String(id).slice(0, 9))
      assert.equal(account?.env.GITHUB_TOKEN, chosen && "secret-" + chosen)
    }
    vault.link([linked("h3")])
  } finally { stop() }
  assert.equal(seen.length, 13)
  assert.doesNotMatch(seen.join(), /secret-/)
  const restore = faultBlastoOps(["githubAccount"])
  try { assert.throws(() => vault.github("app"), error => error.name === "BlastoRuntimeError") } finally { restore() }
})
