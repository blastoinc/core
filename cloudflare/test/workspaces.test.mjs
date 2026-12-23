import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const bundle = contents => buildSync({
  stdin: { resolveDir: process.cwd(), contents }, bundle: true, format: "esm",
  alias, external: ["cloudflare:workers"], write: false,
}).outputFiles[0].text

const source = bundle('export * from "./src/workspaces"; export * from "./src/toolchains"')
const { WorkspaceManager, ToolchainRegistry, matches, sanitizeEnv } =
  await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))

test("workspace confinement, environment and lifecycle", () => {
  const manager = new WorkspaceManager()
  const w = manager.create({ backend: "container", toolchains: ["flutter"], ttl_seconds: 3 })
  assert.match(w.sandbox.image, /flutter/)
  for (const path of ["../escape", "/tmp", "a/../b", "a\\..\\b"]) {
    assert.throws(() => manager.create({ path }))
    assert.throws(() => manager.exec(w, { command: ["pwd"], cwd: path }))
    assert.throws(() => manager.exec(w, { command: ["cat", path] }))
    assert.throws(() => manager.exec(w, { command: ["pwd"], target: path }))
  }
  assert.deepEqual(sanitizeEnv({ PATH: "bin", AWS_REGION: "hidden", OK_TOKEN: "ok", A_API_KEY: "hidden" },
    ["OK_TOKEN"]), { PATH: "bin", OK_TOKEN: "ok" })
  manager.snapshot(w)
  manager.exec(w, { command: ["pwd"] })
  assert.equal(manager.get(w.workspace_id).commands.length, 1)
  manager.reset(w)
  assert.deepEqual(w.commands, [])
  manager.archive(w)
  assert.throws(() => manager.exec(w, { command: "pwd" }))
  assert.deepEqual(manager.sweep(w.last_used_at + 3), [w.workspace_id])
  assert.deepEqual(manager.list(), [])
})

test("profiles and worker matching", () => {
  const registry = new ToolchainRegistry()
  assert.deepEqual(registry.profiles.get("flutter").binaries, ["flutter", "dart"])
  registry.register({ ...registry.profiles.get("python"), id: "custom", default_image: "custom:1" })
  assert.equal(registry.fallbackImage(["custom"]), "custom:1")
  assert.equal(registry.fallbackImage(["node", "flutter"]), undefined)
  const worker = { toolchains: ["flutter"], workspace_slots: 1 }
  assert.ok(matches(worker, ["flutter"]))
  assert.ok(!matches(worker, ["flutter", "node"]))
  assert.ok(!matches({ ...worker, active_workspaces: 1 }, ["flutter"]))
})

function server(t, serviceBindings = {}) {
  const mf = new Miniflare({
    script: bundle('export { default, ForemanState } from "./src/index"'), modules: true,
    serviceBindings, compatibilityDate: "2026-01-01", bindings: { CORE_API_TOKEN: "admin" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  return async function api(path, data, token = "admin", status = 200, method = data ? "POST" : "GET") {
    const res = await mf.dispatchFetch("https://dashboard.test/api/" + path, {
      method, headers: { Authorization: "Bearer " + token }, body: data && JSON.stringify(data),
    })
    assert.equal(res.status, status, path)
    if (res.ok) return res.json()
  }
}

test("Blasto workspace routes and worker heartbeat", async t => {
  const api = server(t)
  await api("workspaces", {}, "invalid", 401)
  const w = await api("workspaces", { worker_id: "one", backend: "cloudflare_sandbox" })
  const path = "workspaces/" + w.workspace_id
  assert.deepEqual((await api("workspaces?worker_id=one")).workspaces, [w])
  await api(path + "/exec", { command: "pwd", cwd: ".." }, "admin", 400)
  const record = await api(path + "/exec", { command: "pwd", env: { API_TOKEN: "hidden" } })
  assert.equal(record.status, "queued")
  assert.deepEqual(record.env, {})
  assert.equal((await api(path)).commands[0].id, record.id)
  assert.deepEqual((await api(path + "/reset", {})).commands, [])
  await api(path, undefined, "admin", 200, "DELETE")
  await api(path, undefined, "admin", 404)
  assert.match((await api("toolchains?required=flutter")).fallback_image, /flutter/)
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "one", providers: ["codex"], toolchains: ["node"] }, token)
  await api("tasks/submit", { prompt: "build", required_toolchains: ["flutter"] })
  assert.equal((await api("nodes/one/claim", {}, token)).task, null)
  await api("nodes/one/heartbeat", { toolchains: ["flutter"], workspace_slots: 2, active_workspaces: 1 }, token)
  assert.equal((await api("toolchains?required=flutter")).matches[0].node_id, "one")
  assert.equal((await api("nodes/one/claim", {}, token)).task.prompt, "build")
})

test("executor receives sanitized input and persists command results", async t => {
  const api = server(t, {
    FOREMAN_WORKSPACE_EXECUTOR: async request => {
      const record = await request.json()
      assert.deepEqual(record.env, { LANG: "C" })
      assert.equal(record.sandbox.network_mode, "none")
      return Response.json({ stdout: "hello", stderr: "", exit_code: 0 })
    },
  })
  const w = await api("workspaces", { backend: "container" })
  const path = "workspaces/" + w.workspace_id
  const result = await api(path + "/exec", { command: ["echo", "hello"], env: { LANG: "C", AWS_KEY: "hidden" } })
  assert.equal(result.status, "completed")
  assert.equal(result.stdout, "hello")
  assert.deepEqual((await api(path)).commands[0], result)
})
