import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import "./harness.mjs"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const bundle = buildSync({ stdin: { resolveDir: process.cwd(), contents:
  ["storage", "storage_policy", "state_sync", "health", "contract", "core_do"]
    .map(name => 'export * from "./src/' + name + '"').join("\n") },
  alias: { ...alias, "cloudflare:workers": "./test/fixtures/durable.mjs" }, bundle: true, write: false, format: "esm" })
const { Storage, validateConfig, metadata, heartbeat, evaluateFleetHealth, recoverOfflineWorkers, saveCheckpoint,
  latestCheckpoint, checkWorkerStoragePolicy, classifyStorageTarget, WORKER_STORAGE_RULES, ForemanState } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

const azure = { objects: "azure_blob", account: "example", container: "backup" }
const gcs = { objects: "gcs", bucket: "backup", project_id: "example" }
const s3 = { objects: "s3", bucket: "backup", region: "auto", endpoint: "https://store.example" }

function local() {
  const values = new Map()
  return { get: k => values.get(k), put: (k, v) => values.set(k, v), delete: k => values.delete(k),
    list: ({ prefix }) => new Map([...values].filter(([k]) => k.startsWith(prefix))) }
}

test("configuration validation and discovery", () => {
  assert.deepEqual(metadata.capabilities.object_backends, ["local", "r2", "s3", "azure_blob", "gcs", "node"])
  assert.deepEqual(metadata.capabilities.db_backends, ["durable_object", "d1", "hyperdrive"])
  assert.equal(validateConfig(azure).endpoint, "https://example.blob.core.windows.net")
  assert.equal(validateConfig(gcs).endpoint, "https://storage.googleapis.com")
  for (const input of [{ database: "other" }, { objects: "other" }, { ...azure, container: "a--b" },
    { ...gcs, project_id: "" }, { ...gcs, hmac_secret_env: "KEY" }, { ...s3, endpoint: "http://bad" },
    { ...azure, credential_env: "a=b" }, { ...s3, prefix: "../" }, { secret: "inline" }])
    assert.throws(() => validateConfig(input))
  assert.equal(validateConfig({ ...s3, endpoint: "http://minio:9000/", allow_http_endpoint: "true" }).endpoint,
    "http://minio:9000/")
})

test("signed HTTP adapters probe, read and clean up", async t => {
  const env = { S3_ENDPOINT: s3.endpoint, S3_ACCESS_KEY_ID: "id", S3_SECRET_ACCESS_KEY: "secret",
    SAS: "?sig=abc", KEY: btoa("secret"), TOKEN: "abc" }
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options })
    return new Response("ok")
  })
  for (const [cfg, auth] of [[s3, "AWS4-HMAC-SHA256"], [{ ...azure, sas_token_env: "SAS" }, null],
    [{ ...azure, shared_key_env: "KEY" }, "SharedKey example:"], [{ ...gcs, credential_env: "TOKEN" }, "Bearer abc"],
    [{ ...gcs, hmac_secret_env: "KEY", hmac_access_key_env: "TOKEN" }, "AWS4-HMAC-SHA256"]]) {
    calls.length = 0
    await new Storage(env, local(), { ...cfg, prefix: "test/" }).test()
    assert.deepEqual(calls.map(c => c.method), ["PUT", "HEAD", "GET", "DELETE"])
    for (const c of calls) {
      assert.match(c.url.pathname, /^\/backup\/test\/probe-/)
      if (auth) assert.ok(c.headers.Authorization.startsWith(auth))
      else assert.equal(c.url.search, "?sig=abc")
    }
  }
  await assert.rejects(new Storage(env, local(), { ...gcs, endpoint: "https://other.example" }).test())
})

test("R2 binding aliases and multipart local deletion", async () => {
  for (const binding of ["STORAGE_BUCKET", "R2_BUCKET"]) {
    const map = new Map()
    const bucket = { get: k => ({ text: () => map.get(k) }), head: k => map.has(k),
      put: (k, v) => map.set(k, v), delete: k => map.delete(k) }
    await new Storage({ [binding]: bucket }, local(), { objects: "r2" }).test()
    assert.equal(map.size, 0)
  }
  const store = new Storage({}, local(), {})
  await store.object("test", "PUT", "x".repeat(100000))
  await store.object("test", "DELETE")
  assert.equal(await store.object("test", "HEAD"), false)
  assert.equal(await store.object("test", "GET"), "")
  await store.object("docs/readme.txt", "PUT", "kept")
  assert.deepEqual(await store.list("docs"), ["docs/readme.txt"])
  await assert.rejects(store.object("../secret", "PUT", "no"))
})

test("checkpoint hydration across DB settings and object threshold", async () => {
  for (const database of ["durable_object", "d1", "hyperdrive"]) {
    const values = new Map(), disk = local()
    const query = (sql, params) => {
      if (sql.startsWith("INSERT")) values.set(...params)
      if (sql.startsWith("SELECT")) return [{ data: values.get(params[0]) }]
      return []
    }
    const env = { HYPERDRIVE: {}, querySQL: (_, dialect, sql, params) => query(sql, params),
      DB: { prepare: sql => ({ all: () => ({ results: [] }),
        bind: (...params) => ({ all: () => ({ results: query(sql, params) }) }) }) } }
    const store = new Storage(env, disk, { database })
    await store.test()
    for (const data of [{ session: { id: 1 } }, { diff: "+line" }, { context_summary: "a".repeat(70000) }]) {
      const pointer = await saveCheckpoint(store, { scope_id: "default:t", ...data })
      const result = await latestCheckpoint(env, disk, pointer)
      assert.equal(!!result.object_key, !data.session)
      assert.deepEqual({ ...result, ...data }, result)
    }
    assert.equal(values.size, database === "durable_object" ? 0 : 3)
  }
})

test("health transitions and idempotent drain", () => {
  const nodes = { a: {}, b: {}, c: {}, d: {}, e: {} }
  for (const [id, report] of Object.entries({ a: {}, b: { disk_free_pct: 14 }, c: { ram_pressure_pct: 96 },
    d: { status: "recovering" }, e: { failure_streak: 3 } })) heartbeat(nodes[id], { health: report }, 1)
  assert.deepEqual(evaluateFleetHealth(nodes, 2), { a: "healthy", b: "degraded", c: "unhealthy", d: "recovering", e: "unhealthy" })
  // Older Blasto Node apps on macOS count reclaimable cache as used memory.
  const mac = { capabilities: { os: "darwin" }, drained: true }
  heartbeat(mac, { ram_pressure_pct: 98.7 }, 2)
  assert.equal(mac.drained, false)
  assert.equal(evaluateFleetHealth({ mac }, 2).mac, "degraded")
  const state = { nodes }, job = { status: "running", node_id: "a", task_id: "t" }
  for (let i = 0; i < 2; i++) recoverOfflineWorkers(state, [job], 121, 120, j => j.status = "waiting")
  assert.equal(job.status, "waiting")
  assert.equal(state.recoveries.length, 5)
  assert.deepEqual(state.recoveries[0].scopes, ["default:t"])
})

test("disk and TTL boundaries", () => {
  for (const kind of WORKER_STORAGE_RULES.durable) assert.equal(checkWorkerStoragePolicy(kind).allowed, false)
  for (const kind of WORKER_STORAGE_RULES.ephemeral) {
    assert.equal(classifyStorageTarget(kind, 65537), "durable")
    assert.equal(checkWorkerStoragePolicy(kind, 65536, 8).allowed, true)
    assert.equal(checkWorkerStoragePolicy(kind, 0, 7).cleanup, true)
    assert.equal(checkWorkerStoragePolicy(kind, 0, 14).warn, true)
    assert.equal(checkWorkerStoragePolicy(kind, 0, 15).warn, false)
    assert.equal(checkWorkerStoragePolicy(kind, 0, 100, 86400).evict, true)
  }
})

function fleetApi(env = {}) {
  const rows = new Map(), parts = []
  const sql = { exec(query, id, data) {
    if (query.startsWith("INSERT OR REPLACE INTO credentials")) rows.set(id, data)
    if (query.startsWith("DELETE FROM fleet")) parts.length = 0
    if (query.startsWith("INSERT INTO fleet")) parts[id] = { data }
    if (query.startsWith("SELECT data FROM fleet")) return { toArray: () => parts }
    return { toArray: () => query.startsWith("SELECT data FROM credentials") && rows.has(id) ? [{ data: rows.get(id) }] : [] }
  } }
  const handler = new ForemanState({ storage: { ...local(), sql, transactionSync: fn => fn() } }, { CORE_API_TOKEN: "admin-token", ...env })
  async function api(path, body, status = 200, method = body ? "POST" : "GET", token = "admin-token", user) {
    const res = await handler.fetch(new Request("https://example.test/api/" + path, { method,
      body: JSON.stringify(body), headers: { Authorization: "Bearer " + token, ...(user && { "X-Blasto-User-Id": user }) } }))
    assert.equal(res.status, status, path)
    const result = await res.json()
    if (["config", "control"].includes(path) || /^(nodes|projects|tasks|trust|updates)\//.test(path)) return result
    assert.equal(result.ok, status === 200)
    assert.equal(result.api_version, metadata.api_version)
    // Only discovery reports setup_code_required, because it depends on the address people use.
    assert.deepEqual(result.capabilities, { ...metadata.capabilities, ...(path === "capabilities" && { setup_code_required: true }) })
    return result
  }
  return { api, handler, state: () => JSON.parse(parts.map(p => p.data).join("")) }
}

test("model reservations cover the worker inference timeout and release capacity", async () => {
  const { api, state } = fleetApi()
  await api("config", { providers: { model_server: { model: "coder", options: { timeout: 600 } } } }, 200, "PUT")
  const { token, join_command } = await api("nodes/tokens", { role: "worker" })
  assert.ok(join_command.startsWith("blasto-node worker "))
  await api("nodes/register", { node_id: "cpu", providers: ["model_server"] }, 200, "POST", token)
  await api("nodes/model-server", { node_id: "gpu", endpoint_url: "https://gpu.test", backend: "ollama", models: ["coder"] })
  const reserve = () => api("nodes/model-route", { model: "coder", timeout: 600 }, 200, "POST", token)
  const { reservation_id } = await reserve()
  const { started, expires } = state().reservations[reservation_id]
  assert.ok(expires - started >= 600)
  assert.equal((await reserve()).server, null)
  await api("nodes/model-release", { reservation_id }, 200, "POST", token)
  assert.equal((await reserve()).server.node_id, "gpu")
})

test("Worker endpoint envelopes and authorization", async () => {
  const { api } = fleetApi()
  assert.equal((await api("capabilities", undefined, 200, "GET", "")).service, "core")
  await api("storage/config", undefined, 401, "GET", "wrong")
  await api("storage/config", { objects: "invalid" }, 400, "PUT")
  await api("storage/config", { prefix: "test" }, 200, "PUT")
  assert.equal((await api("storage/config")).config.prefix, "test")
  await api("storage/test", {})
  await api("storage/policy")
  await api("health/fleet")
  async function register(node_id, labels) {
    const { token } = await api("nodes/tokens", {})
    const post = (path, data = {}, status = 200, method = "POST") => api(path, method === "GET" ? undefined : data, status, method, token)
    await post("nodes/register", { node_id, labels, providers: ["codex"] })
    return post
  }
  const a = await register("a", ["gpu"]), b = await register("b", []), c = await register("c", ["gpu"])
  await api("tasks/submit", { id: "test", prompt: "work", labels: ["gpu"] })
  const { lease_id } = await a("nodes/a/claim")
  const data = { scope_id: "default:test", lease_id, session: { id: 7 } }
  await a("state/checkpoints", data)
  const result = await api("workers/a/recover", {})
  assert.deepEqual(result.events[0].scopes, ["default:test"])
  assert.equal((await b("nodes/b/claim")).task, null)
  assert.equal((await c("nodes/c/claim")).task.checkpoint_scope, "default:test")
  assert.equal((await api("state/checkpoints/default:test/latest")).session.id, 7)
  await api("state/checkpoints/t/latest", undefined, 404)
  await api("state/checkpoints", { scope_id: "t", diff: "edit" })
  assert.equal((await api("state/checkpoints/t/latest")).diff, "edit")
  // A follow-up gets the work of a failed task, and nothing from one that finished.
  const run = async (id, status, fields = {}) => {
    await api("tasks/submit", { id, prompt: "work", ...fields })
    const { lease_id, task } = await b("nodes/b/claim")
    assert.equal(task.task_id, id)
    return { task, lease_id, end: async () => {
      await b("state/checkpoints", { scope_id: "default:" + id, lease_id, diff: "+" + id })
      await b("nodes/b/complete", { lease_id, status })
    } }
  }
  const first = await run("first", "blocked")
  assert.equal(first.task.checkpoint_scope, undefined)
  await first.end()
  const second = await run("second", "review", { continue_from: "first" })
  assert.equal(second.task.checkpoint_scope, "default:first")
  // It may read that work, but writes only its own, and only with its own lease.
  assert.equal((await b("state/checkpoints/default:first/latest", undefined, 200, "GET")).diff, "+first")
  await b("state/checkpoints/default:other/latest", undefined, 401, "GET")
  await c("state/checkpoints/default:first/latest", undefined, 401, "GET")
  for (const [scope_id, lease_id] of [["first", undefined], ["first", second.lease_id], ["second", undefined], ["second", "wrong"]])
    await b("state/checkpoints", { scope_id: "default:" + scope_id, lease_id, diff: "overwritten" }, 401)
  assert.equal((await api("state/checkpoints/default:first/latest")).diff, "+first")
  await second.end()
  for (const [id, fields] of [["third", { continue_from: "second" }], ["fourth", { continue_from: "absent" }]]) {
    const later = await run(id, "review", fields)
    assert.equal(later.task.checkpoint_scope, undefined, id)
    await later.end()
  }
  for (const continue_from of ["a/b", 7, ""]) await api("tasks/submit", { prompt: "x", continue_from }, 400)
})

test("a selected database receives checkpoints and no copy of the fleet", async () => {
  const saved = [], rows = new Map()
  const querySQL = async (_, dialect, sql, params) => {
    saved.push(sql)
    if (sql.startsWith("INSERT")) rows.set(...params)
    return sql.startsWith("SELECT") ? [{ data: rows.get(params[0]) }] : []
  }
  const { api, handler, state } = fleetApi({ BLASTO_DATABASE: "hyperdrive_mysql", HYPERDRIVE: {}, querySQL })
  await handler.alarm()
  assert.equal((await api("storage/config")).config.database, "hyperdrive")
  await api("tasks/submit", { id: "kept", prompt: "work" })
  await handler.alarm()
  assert.ok(JSON.stringify(state()).includes("kept"))
  assert.equal(rows.size, 0)
  await api("state/checkpoints", { scope_id: "t", context_summary: "saved" })
  assert.equal((await api("state/checkpoints/t/latest")).context_summary, "saved")
  assert.equal(rows.size, 1)
  assert.deepEqual(new Set(saved.flatMap(sql => sql.match(/foreman_\w+/g) ?? [])), new Set(["foreman_checkpoints"]))
})

// These mirror the dispatch tests in tests/test_resilience.py.
const degraded = { ram_pressure_pct: 90 }

function dispatcher() {
  const { api, state } = fleetApi()
  /** Register a worker, report its health and return its claim, which gives a task ID or undefined. */
  const worker = async (node_id, health = {}, { user, versions, ...fields } = {}) => {
    const { token } = await api("nodes/tokens", {}, 200, "POST", "admin-token", user)
    const post = (path, data) => api(path, data, 200, "POST", token)
    await post("nodes/register", { node_id, providers: ["codex"], ...fields })
    await post("nodes/" + node_id + "/heartbeat", { health, installed_versions: versions })
    return async () => (await post("nodes/" + node_id + "/claim", {})).task?.id
  }
  const submit = (id, fields) => api("tasks/submit", { id, prompt: "work", ...fields })
  /** Submit a job as a bot, which needs a lease for that job. */
  const submitBot = async (id, fields) => {
    const bot = { bot_id: "b", task_id: id, store_id: "s", org_id: "o" }
    const { lease_token } = await api("trust/leases", { ...bot, scopes: ["jobs:submit"] })
    await submit(id, { ...bot, lease_token, ...fields })
  }
  /** Start updating the workers that reported version 1. */
  const update = async () => {
    await api("updates/policy", { manifest: { stable: { node: "2" } } }, 200, "PUT")
    await api("updates/rollout", { worker_ids: ["updating"] })
    assert.deepEqual((await api("updates/status")).active_rollouts, ["updating"])
  }
  return { api, state, worker, submit, submitBot, update }
}

test("a lone degraded worker claims within its concurrency limit", async () => {
  for (const health of [degraded, { disk_free_pct: 9 }, { failure_streak: 1 }, "degraded"]) {
    const { api, worker, submit } = dispatcher(), claim = await worker("a", health)
    await submit("t")
    await submit("more")
    assert.equal((await api("health/fleet")).workers[0].health, "degraded")
    assert.equal(await claim(), "t")
    assert.equal(await claim(), undefined)
  }
})

test("healthy workers come before degraded ones until they are full", async () => {
  const { worker, submit } = dispatcher(), weak = await worker("a", degraded), strong = await worker("b")
  await submit("one")
  await submit("two")
  assert.equal(await weak(), undefined)
  assert.equal(await strong(), "one")
  assert.equal(await weak(), "two")
})

test("a degraded worker takes over after the deferral window", async t => {
  const { state, worker, submit } = dispatcher(), weak = await worker("a", degraded)
  await worker("b")
  await submit("t")
  const start = Date.now()
  let wait = 0
  t.mock.method(Date, "now", () => start + wait * 1000)
  for (const [seconds, expected] of [[0], [29], [31, "t"]]) {
    wait = seconds
    assert.equal(await weak(), expected, "after " + seconds + " seconds")
  }
  assert.equal("deferred_at" in state().queues.default.t, false)
})

test("a degraded worker skips healthy ones that cannot take the job", async () => {
  const { api, worker, submit, update } = dispatcher(), labels = ["gpu"], weak = await worker("a", degraded, { labels })
  await worker("label")
  await worker("tenant", {}, { labels, user: "alice" })
  await worker("recovering", "recovering", { labels })
  await worker("updating", {}, { labels, versions: { node: "1" } })
  await update()
  await api("nodes/model-server", { node_id: "models", endpoint_url: "https://gpu.test", backend: "ollama", models: ["coder"] })
  await submit("t", { labels })
  assert.equal(await weak(), "t")
})

test("a degraded preferred worker does not hold up a healthy one", async () => {
  const { worker, submit } = dispatcher(), weak = await worker("a", degraded), strong = await worker("b")
  await submit("t", { preferred_worker_id: "a" })
  assert.equal(await weak(), undefined)
  assert.equal(await strong(), "t")
  await submit("next", { preferred_worker_id: "a" })
  assert.equal(await weak(), "next")
})

const useRepos = (api) => api("projects/default",
  { name: "Default", repos: ["org/api", "org/web"], primary_repo: "org/api" }, 200, "PUT")

test("only jobs that need the code get the primary repo", async () => {
  const { api, state, submit, submitBot } = dispatcher()
  await useRepos(api)
  const repo = id => state().queues.default[id].repo
  const code = { code: {}, asks: { prompt: "Why does the parser crash? Fix it" }, ui: { work_type: "ui_ux" },
    review: { work_type: "review_analysis" } }
  const other = { research: { kind: "research" }, plan: { kind: "plan" }, chat: { work_type: "chat" }, voice: { work_type: "voice" } }
  await api("tasks/submit", { tasks: Object.entries({ ...code, ...other }).map(([id, fields]) => ({ id, prompt: "work", ...fields })) })
  for (const id in code) assert.equal(repo(id), "org/api", id)
  for (const id in other) assert.equal(repo(id), null, id)
  // A repo beside the tasks is their default. A repo on a task is a choice.
  await api("tasks/submit", { repo: "org/web", tasks: [{ id: "b-code", prompt: "work" },
    { id: "b-chat", prompt: "work", work_type: "chat" }, { id: "b-own", prompt: "work", work_type: "chat", repo: "org/web" }] })
  assert.deepEqual(["b-code", "b-chat", "b-own"].map(repo), ["org/web", null, "org/web"])
  // The single form has no batch, so its repo is a choice too.
  await submit("s-code")
  await submit("s-own", { work_type: "chat", repo: "org/web" })
  await submitBot("bot")
  await submitBot("bot-own", { repo: "org/web" })
  assert.deepEqual(["s-code", "s-own", "bot", "bot-own"].map(repo), ["org/api", "org/web", null, "org/web"])
  await api("tasks/submit", { id: "outside", prompt: "work", work_type: "chat", repo: "other/repo" }, 400)
})

test("a bot job runs on any worker in a project with a repo", async () => {
  const { api, worker, submitBot } = dispatcher()
  await useRepos(api)
  await submitBot("one")
  await submitBot("two")
  assert.equal(await (await worker("free", {}, { repo: null }))(), "one")
  assert.equal(await (await worker("bound", {}, { repo: "org/web" }))(), "two")
})

test("a worker without a repo claims repo jobs", async () => {
  const { worker, submit } = dispatcher()
  const free = await worker("free", {}, { repo: null }), other = await worker("other", {}, { repo: "org/web" })
  await submit("t", { repo: "org/api" })
  assert.equal(await other(), undefined)
  assert.equal(await free(), "t")
})

test("a worker in the repo comes before one without", async () => {
  const { worker, submit } = dispatcher()
  const free = await worker("a", {}, { repo: null }), exact = await worker("b", {}, { repo: "org/api" })
  await submit("one", { repo: "org/api" })
  await submit("two", { repo: "org/api" })
  await submit("any")
  assert.equal(await free(), "any") // nothing to wait for
  assert.equal(await exact(), "one")
  assert.equal(await (await worker("c", {}, { repo: null }))(), "two") // the exact match is full
})

test("a worker without a repo takes over after the deferral window", async t => {
  const { worker, submit } = dispatcher(), free = await worker("a", {}, { repo: null })
  await worker("b", {}, { repo: "org/api" })
  await submit("t", { repo: "org/api" })
  const start = Date.now()
  let wait = 0
  t.mock.method(Date, "now", () => start + wait * 1000)
  for (const [seconds, expected] of [[0], [29], [31, "t"]]) {
    wait = seconds
    assert.equal(await free(), expected, "after " + seconds + " seconds")
  }
})

test("health comes before the repo", async () => {
  const { worker, submit } = dispatcher()
  const weak = await worker("a", degraded, { repo: "org/api" }), free = await worker("b", {}, { repo: null })
  await submit("one", { repo: "org/api" })
  await submit("two", { repo: "org/api" })
  assert.equal(await weak(), undefined)
  assert.equal(await free(), "one")
  assert.equal(await (await worker("c", degraded, { repo: null }))(), undefined) // the exact match is first
  assert.equal(await weak(), "two")
})

test("the repo comes before a preferred worker", async () => {
  const { worker, submit } = dispatcher()
  const free = await worker("a", {}, { repo: null }), exact = await worker("b", {}, { repo: "org/api" })
  await submit("t", { repo: "org/api", preferred_worker_id: "a" })
  assert.equal(await free(), undefined)
  assert.equal(await exact(), "t")
})

test("unhealthy, offline, recovering, draining and paused workers get nothing", async () => {
  const { api, worker, submit, update } = dispatcher()
  await submit("t")
  for (const [i, health] of [{ ram_pressure_pct: 95 }, "unhealthy", "offline", "recovering",
    { ...degraded, status: "recovering" }].entries())
    assert.equal(await (await worker("n" + i, health))(), undefined, JSON.stringify(health))
  const draining = await worker("updating", degraded, { versions: { node: "1" } })
  await update()
  assert.equal(await draining(), undefined)
  const weak = await worker("weak", degraded)
  await api("control", { action: "pause" })
  assert.equal(await weak(), undefined)
  await api("control", { action: "resume" })
  assert.equal(await weak(), "t")
})
