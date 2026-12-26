import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias,
  external: ["cloudflare:workers"], format: "esm", write: false,
}).outputFiles[0].text
const origin = "https://dashboard.test"

function worker(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "service" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    outboundService: () => Response.error(),
  })
  t.after(() => mf.dispose())
  return async (method, path, data, token = "service") => {
    const response = await mf.dispatchFetch(origin + "/api/update/stack" + path, {
      method, redirect: "manual", body: data && JSON.stringify(data),
      headers: { ...(token && { Authorization: "Bearer " + token }), Origin: origin, "Content-Type": "application/json" },
    })
    return { status: response.status, ...await response.json() }
  }
}
const installed = { installed: "1.0.0", target: "cloudflare", undo: "" }
const agent = { ...installed, agent: true, offered: "1.1.0", state: "idle", step: "", problem: "", handled: "" }

test("a Core without the installer has no stack to update", async t => {
  const call = worker(t)
  assert.deepEqual(await call("GET", ""), { status: 200, known: false })
  assert.deepEqual(await call("POST", "", { action: "update" }), { status: 200, known: false })
  assert.equal((await call("DELETE", "")).status, 404)
})

test("only the installation token may report, and only what the installer sends", async t => {
  const call = worker(t)
  assert.equal((await call("POST", "/report", installed, "someone")).status, 401)
  assert.equal((await call("POST", "/report", installed, "")).status, 401)
  for (const wrong of [{ installed: "latest" }, { target: "<b>" }, { offered: "v2" }, { state: "done" }, { step: "rm" }, { problem: "text" }, { handled: "<b>" }])
    assert.equal((await call("POST", "/report", { ...agent, ...wrong })).status, 400, JSON.stringify(wrong))
  assert.equal((await call("GET", "")).known, false)
})

test("an install without the background program shows its version and cannot be updated from here", async t => {
  const call = worker(t)
  assert.deepEqual(await call("POST", "/report", installed), { status: 200, request: null, automatic: false })
  const view = await call("GET", "")
  assert.deepEqual([view.known, view.installed, view.connected, view.available], [true, "1.0.0", false, false])
  const refused = await call("POST", "", { action: "check" })
  assert.equal(refused.status, 409)
  assert.match(refused.error, /computer/)
})

test("a request reaches the computer until it was handled, and one at a time", async t => {
  const call = worker(t)
  await call("POST", "/report", agent)
  const view = await call("POST", "", { action: "update" })
  assert.deepEqual([view.requested, view.available, view.connected, view.offered], ["update", true, true, "1.1.0"])
  assert.equal((await call("POST", "", { action: "update" })).status, 409)
  const { request } = await call("POST", "/report", agent)
  assert.equal(request.action, "update")
  assert.equal((await call("POST", "/report", agent)).request.id, request.id)
  const working = { ...agent, state: "updating", step: "core", handled: request.id }
  assert.equal((await call("POST", "/report", working)).request, null)
  assert.equal((await call("POST", "", { action: "undo" })).status, 409)
  assert.equal((await call("GET", "")).step, "core")
  await call("POST", "/report", { ...agent, installed: "1.1.0", undo: "1.0.0", handled: request.id })
  assert.equal((await call("POST", "", { action: "update" })).status, 409)
  assert.equal((await call("POST", "", { action: "undo" })).requested, "undo")
  assert.equal((await call("POST", "", { action: "remove" })).status, 400)
})

test("automatic updates are off until somebody turns them on", async t => {
  const call = worker(t)
  await call("POST", "/report", agent)
  assert.equal((await call("PUT", "/settings", { automatic: "yes" })).status, 400)
  assert.equal((await call("PUT", "/settings", { automatic: true })).automatic, true)
  assert.equal((await call("POST", "/report", agent)).automatic, true)
  // A report of the installer itself keeps the switch and what the program in the background knew.
  await call("POST", "/report", installed)
  const view = await call("GET", "")
  assert.deepEqual([view.automatic, view.offered, view.connected], [true, "1.1.0", true])
  await call("POST", "/report", { ...installed, agent: false })
  assert.equal((await call("GET", "")).connected, false)
})

test("an emergency stop refuses new requests, drops a waiting one and holds automatic updates back", async t => {
  const call = worker(t)
  await call("POST", "/report", agent)
  await call("PUT", "/settings", { automatic: true })
  await call("POST", "", { action: "update" })
  assert.equal((await call("POST", "/../../trust/kill-switch/pause", { scope: "tenant" })).status, 200)
  assert.equal((await call("POST", "", { action: "update" })).status, 409)
  assert.equal((await call("PUT", "/settings", { automatic: true })).status, 409)
  const held = await call("POST", "/report", agent)
  assert.deepEqual([held.request, held.automatic], [null, false])
  assert.equal((await call("POST", "/../../trust/kill-switch/resume", { scope: "tenant", reason: "checked" })).status, 200)
  const again = await call("POST", "/report", agent)
  assert.deepEqual([again.request, again.automatic], [null, true])
  // Also when the computer never asked during the stop.
  await call("POST", "", { action: "update" })
  await call("POST", "/../../trust/kill-switch/pause", { scope: "tenant" })
  await call("POST", "/../../trust/kill-switch/resume", { scope: "tenant", reason: "checked" })
  assert.equal((await call("GET", "")).requested, "")
  assert.equal((await call("POST", "/report", agent)).request, null)
  await call("POST", "", { action: "update" })
  assert.equal((await call("POST", "/report", agent)).request.action, "update")
})
