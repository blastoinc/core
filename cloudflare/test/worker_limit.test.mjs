import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, signed } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t, license) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { FOREMAN_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
    license,
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin" } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
    })
    assert.equal(response.status, status, method + " " + path + " -> " + response.status)
    return response.json()
  }
  const register = async (node_id) => {
    const { token } = await api("nodes/tokens", {})
    const registered = await api("nodes/register", { node_id, providers: ["codex"] }, { token })
    return { token, registered }
  }
  return { api, register }
}

const free = { ok: true, signed: signed({ plan: "free", entitlements: { products: ["core"] } }) }

test("free workspaces keep one enabled worker and return a mild limit notice", async t => {
  const { api, register } = server(t, free)
  const alpha = await register("alpha")
  assert.equal(alpha.registered.paused, undefined)
  const beta = await register("beta")
  assert.equal(beta.registered.paused, true)
  const blocked = await api("nodes/beta/resume", {}, { status: 409 })
  assert.equal(blocked.code, "WORKER_LIMIT")
  assert.equal(blocked.max_workers, 1)
  assert.equal(blocked.plan, "free")
  assert.match(blocked.notice, /1 enabled worker/)
  assert.doesNotMatch(blocked.notice, /\$\d/)
  await api("tasks/submit", { id: "keep", prompt: "keep" })
  const lease = await api("nodes/alpha/claim", {}, { token: alpha.token })
  assert.equal(lease.task.id, "keep")
  await api("nodes/alpha/pause", {})
  await api("nodes/beta/resume", {})
  assert.equal((await api("nodes")).nodes.find(n => n.node_id === "beta").paused, false)
  await api("nodes/alpha/complete", { lease_id: lease.lease_id, status: "review" }, { token: alpha.token })
  assert.equal((await api("jobs/keep")).status, "review")
})

test("legacy licenses without max_workers stay uncapped", async t => {
  const { api, register } = server(t)
  await register("a")
  await register("b")
  const listed = await api("nodes")
  assert.equal(listed.nodes.every(n => n.paused === false), true)
})
