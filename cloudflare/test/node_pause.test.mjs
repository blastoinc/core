import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { FOREMAN_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin" } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
    })
    assert.equal(response.status, status, method + " " + path)
    return response.json()
  }
  const register = async (node_id) => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { node_id, providers: ["codex"] }, { token })
    return token
  }
  return { api, register }
}

test("pausing one node leaves the other claiming and resume restores claims", async t => {
  const { api, register } = server(t)
  const a = await register("a"), b = await register("b")
  const listed = await api("nodes")
  assert.equal(listed.nodes.every(n => n.paused === false), true)
  await api("tasks/submit", { tasks: [{ id: "one", prompt: "one" }, { id: "two", prompt: "two" }] })
  const first = await api("nodes/a/claim", {}, { token: a })
  assert.equal(first.task.id, "one")
  await api("nodes/a/pause", {})
  const paused = Object.fromEntries((await api("nodes")).nodes.map(n => [n.node_id, n.paused]))
  assert.deepEqual(paused, { a: true, b: false })
  const state = await api("state")
  assert.equal(state.paused, false)
  assert.equal(state.nodes.find(n => n.node_id === "a").paused, true)
  assert.equal(state.nodes.find(n => n.node_id === "b").paused, false)
  assert.equal((await api("nodes/a/heartbeat", {}, { token: a })).paused, true)
  assert.equal((await api("nodes/b/heartbeat", {}, { token: b })).paused, false)
  assert.equal((await api("nodes/a/claim", {}, { token: a })).task, null)
  const second = await api("nodes/b/claim", {}, { token: b })
  assert.equal(second.task.id, "two")
  await api("nodes/a/complete", { lease_id: first.lease_id, status: "review" }, { token: a })
  assert.equal((await api("jobs/one")).status, "review")
  await api("nodes/a/resume", {})
  assert.equal((await api("nodes/a/heartbeat", {}, { token: a })).paused, false)
  assert.equal((await api("nodes")).nodes.find(n => n.node_id === "a").paused, false)
  await api("tasks/submit", { id: "three", prompt: "three" })
  assert.equal((await api("nodes/a/claim", {}, { token: a })).task.id, "three")
})

test("node pause and resume require auth and return 404 for unknown nodes", async t => {
  const { api, register } = server(t)
  const token = await register("one")
  await api("nodes/one/pause", {}, { token: "", status: 401 })
  await api("nodes/one/pause", {}, { token, status: 401 })
  await api("nodes/missing/pause", {}, { status: 404 })
  await api("nodes/missing/resume", {}, { status: 404 })
  await api("nodes/one/pause", {})
  await api("nodes/one/resume", {})
})

test("deleting a revoked node removes it and rejects active or missing nodes", async t => {
  const { api, register } = server(t)
  const gone = await register("gone")
  await register("keep")
  const active = await api("nodes/gone", undefined, { method: "DELETE", status: 409 })
  assert.equal(active.error, "Revoke the machine first.")
  await api("nodes/gone/delete", {}, { status: 409 })
  assert.ok((await api("nodes")).nodes.some(n => n.node_id === "gone"))
  await api("nodes/gone/revoke", {})
  await api("nodes/gone", undefined, { method: "DELETE" })
  assert.deepEqual((await api("nodes")).nodes.map(n => n.node_id), ["keep"])
  assert.deepEqual((await api("state")).nodes.map(n => n.node_id), ["keep"])
  await api("nodes/gone", undefined, { method: "DELETE", status: 404 })
  await api("nodes/missing/delete", {}, { status: 404 })
  await register("alias")
  await api("nodes/alias/revoke", {})
  await api("nodes/alias/delete", {})
  assert.equal((await api("nodes")).nodes.some(n => n.node_id === "alias"), false)
  await api("nodes/keep", undefined, { method: "DELETE", token: "", status: 401 })
  await api("nodes/keep/delete", {}, { token: gone, status: 401 })
})
