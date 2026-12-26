import "./fixtures/program.mjs"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, signed } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const script = buildSync({ entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias: { ...alias, "#blasto-program": "./test/fixtures/blasto.mjs" }, external: ["cloudflare:workers"] }).outputFiles[0].text
const origin = "https://core.test"

function server(t, license) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", license,
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const request = async (path, data, { status = 200, method = data ? "POST" : "GET", headers = { Authorization: "Bearer admin" } } = {}) => {
    const response = await mf.dispatchFetch(origin + path, { method, redirect: "manual",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: data && JSON.stringify(data) })
    const text = await response.text()
    assert.equal(response.status, status, path + " " + text)
    return text ? JSON.parse(text) : null
  }
  return request
}

test("paid licenses keep queueing past the free defaults", async t => {
  const api = server(t)
  for (const id of ["a", "b", "c"]) await api("/api/tasks/submit", { id, prompt: "work" })
})

test("Blasto Free concurrent cap returns FREE_PREMIUM_LIMIT", async t => {
  const api = server(t, { ok: true, signed: signed({ plan: "free", entitlements: { products: ["core"] } }) })
  await api("/api/tasks/submit", { id: "a", prompt: "work" })
  await api("/api/tasks/submit", { id: "b", prompt: "work" })
  const blocked = await api("/api/tasks/submit", { id: "c", prompt: "work" }, { status: 402 })
  assert.equal(blocked.code, "FREE_PREMIUM_LIMIT")
  assert.equal(blocked.error, "You reached today's free limit. It resets at midnight UTC. Upgrade to keep going.")
})

test("resume respects the Blasto Free concurrent cap", async t => {
  const api = server(t, { ok: true, signed: signed({ plan: "free", entitlements: { products: ["core"] } }) })
  await api("/api/tasks/submit", { id: "a", prompt: "work" })
  await api("/api/tasks/submit", { id: "b", prompt: "work" })
  await api("/api/jobs/a/pause", {})
  await api("/api/tasks/submit", { id: "c", prompt: "work" })
  const blocked = await api("/api/jobs/a/resume", {}, { status: 402 })
  assert.equal(blocked.code, "FREE_PREMIUM_LIMIT")
})

test("answer respects the Blasto Free concurrent cap", async t => {
  const api = server(t, { ok: true, signed: signed({ plan: "free", entitlements: { products: ["core"] } }) })
  const { token } = await api("/api/nodes/tokens", {})
  await api("/api/nodes/register", { node_id: "n1", providers: ["codex"] },
    { headers: { Authorization: "Bearer " + token } })
  await api("/api/tasks/submit", { id: "ask", prompt: "work" })
  const lease = await api("/api/nodes/n1/claim", {}, { headers: { Authorization: "Bearer " + token } })
  await api("/api/nodes/n1/complete", { lease_id: lease.lease_id, status: "needs_human", human_question: "Which?" },
    { headers: { Authorization: "Bearer " + token } })
  await api("/api/tasks/submit", { id: "b", prompt: "work" })
  await api("/api/tasks/submit", { id: "c", prompt: "work" })
  const blocked = await api("/api/jobs/ask/answer", { answer: "blue" }, { status: 402 })
  assert.equal(blocked.code, "FREE_PREMIUM_LIMIT")
  assert.equal((await api("/api/jobs/ask")).status, "needs_human")
})

test("node register stores a machine hash and rejects a bad one", async t => {
  const api = server(t)
  const { token } = await api("/api/nodes/tokens", {})
  const digest = "ab".repeat(32)
  await api("/api/nodes/register", { node_id: "n1", providers: ["codex"], machine_hash: digest },
    { headers: { Authorization: "Bearer " + token } })
  const workers = await api("/api/workers")
  assert.equal(workers.workers.find(w => w.node_id === "n1").machine_hash, digest)
  await api("/api/nodes/register", { node_id: "n1", providers: ["codex"], machine_hash: "nope" },
    { status: 400, headers: { Authorization: "Bearer " + token } })
})
