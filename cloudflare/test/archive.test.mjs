import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const { pathname } = new URL(request.url), { sql } = this.ctx.storage
        const rows = query => sql.exec(query).toArray()
        const text = () => rows("SELECT data FROM fleet ORDER BY part").map(row => row.data).join("")
        if (pathname === "/state") return new Response(text())
        if (pathname === "/save") {
          const saved = await request.text()
          this.fleet.write(saved)
          await this.alarmWrite
          const due = await this.ctx.storage.getAlarm() !== null
          await this.ctx.storage.deleteAlarm() // each test takes the steps itself
          return Response.json({ due })
        }
        if (pathname === "/archive") return Response.json({ more: this.fleet.archive() })
        if (pathname === "/alarms") {
          let steps = 0
          do { steps++; await this.ctx.storage.deleteAlarm(); await this.alarm() }
          while (steps < 50 && (await this.ctx.storage.getAlarm() ?? Infinity) < Date.now() + 2000)
          return Response.json({ steps })
        }
        if (pathname === "/crash") {
          // Everything has moved, but the document cannot be saved.
          const { replace } = this.fleet.state
          this.fleet.state.replace = () => { throw Error("crash") }
          const before = text()
          try { this.fleet.archive(); return Response.json({ crashed: false }) }
          catch { return Response.json({ crashed: true, same: before === text() }) }
          finally { this.fleet.state.replace = replace }
        }
        if (pathname === "/counts") return Response.json({
          jobs: rows("SELECT project,id FROM job_archive WHERE part=0").map(row => row.project + "/" + row.id),
          audit: rows("SELECT row FROM audit_archive WHERE part=0 ORDER BY row").map(row => row.row) })
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

const events = (name, count = 100) => Array.from({ length: count }, (_, i) =>
  ({ timestamp: 1000 + i, type: "tool_call", summary: name + " " + i, data: { text: "é".repeat(60) } }))
const finished = (id, status = "review", extra = {}) => ({ owner_user_id: "owner", id, task_id: id, prompt: "Build " + id, title: id,
  kind: "code", status, events: events(id), labels: [], provider: null, model: null, repo: null, depends_on: [], project: "default",
  // Surrogate pairs around the size of one stored part must survive.
  patch: "diff " + id + "\n" + "+line 😀\n".repeat(30000), report: "Done", ...extra })
const audit = (i, extra = {}) => ({ id: "a" + i, at: new Date(1700000000000 + i * 1000).toISOString(), actor: "owner", tenant: "owner",
  surface: i % 2 ? "worker" : "api", action: "tool.call", risk_tier: "high_risk", decision: "reported",
  inputs: { text: "row " + i + " " + "x".repeat(300) }, outputs: null, ...extra })

async function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const send = (path, body, method = body === undefined ? "GET" : "POST", token = "admin") => mf.dispatchFetch("https://core.blasto.dev" + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } })
  // The fixture routes need the bound object, so they go straight to it.
  const stub = async (path, body) => {
    const ns = await mf.getDurableObjectNamespace("CORE_STATE")
    const res = await ns.get(ns.idFromName("default")).fetch("https://core.blasto.dev" + path, { method: body === undefined ? "GET" : "POST", body })
    assert.equal(res.status, 200, path)
    return res.json()
  }
  const api = async (path, body, { status = 200, token, method } = {}) => {
    const res = await send("/api/" + path, body, method, token)
    const text = await res.text();
    assert.equal(res.status, status, path)
    return text.startsWith("{") ? JSON.parse(text) : text
  }
  await api("projects")
  await api("tasks/submit", { tasks: [{ id: "first", prompt: "Start" }] })
  await api("jobs/first/delete", {})
  /** Add jobs and audit rows the way an earlier Worker left them. */
  const seed = async (jobs, rows = [], user = "owner") => {
    const s = await stub("/state")
    for (const job of jobs) s.queues.default[job.task_id] = job
    if (rows.length) (s.trust ??= {})["u:" + user] = { ...s.trust?.["u:" + user], audit: rows }
    return stub("/save", JSON.stringify(s))
  }
  return { api, stub, seed, send }
}
const raw = async (send, path) => (await send("/api/" + path)).text()

test("moved patches, activity and audit rows read exactly as before", async t => {
  const { api, stub, seed, send } = await server(t)
  const undo = { risk_tier: "write_reversible", action: "leases.issue", undo: { kind: "revoke_lease", id: "l1" } }
  const rows = Array.from({ length: 500 }, (_, i) => audit(i, i === 3 ? undo : {}))
  rows[7].outputs = { patch: "p".repeat(450000) } // more than one stored part
  const jobs = [finished("a"), finished("b", "completed"), finished("c", "blocked"), finished("d", "stopped"), finished("e", "waiting"),
    finished("late", "blocked", { lost_lease: { lease_id: "l", node_id: "n", at: 1 } }), finished("small", "review", { events: [], patch: "x" })]
  const { due } = await seed(jobs, rows)
  assert.equal(due, true, "a write that grew the state wakes the archive")
  const paths = [...jobs.map(j => "jobs/" + j.task_id), "state", "trust/audit?limit=1000", "trust/audit", "trust/audit?q=row%2012",
    "trust/audit?surface=worker&limit=300", "trust/audit?from=2023-11-14T22:14:00Z&to=2023-11-14T22:15:00Z",
    "trust/audit/export?limit=1000", "trust/audit/export?format=csv&limit=1000"]
  await raw(send, "jobs/a") // the first read may fill in the review record
  const before = await Promise.all(paths.map(path => raw(send, path)))
  const size = JSON.stringify(await stub("/state")).length
  await stub("/alarms")
  const after = await Promise.all(paths.map(path => raw(send, path)))
  const steady = text => text.replace(/"version":"[\w-]{36}"/g, "") // review versions of jobs without a saved record
  paths.forEach((path, i) => {
    if (path === "state") assert.deepEqual(JSON.parse(after[i]).jobs, JSON.parse(before[i]).jobs, path)
    else assert.equal(steady(after[i]) === steady(before[i]), true, path)
  })
  const s = await stub("/state"), counts = await stub("/counts")
  assert.deepEqual(counts.jobs.sort(), ["default/a", "default/b", "default/c", "default/d"])
  assert.ok(JSON.stringify(s).length < size / 2)
  assert.equal(s.queues.default.e.events.length, 100, "unfinished work stays")
  assert.equal(s.queues.default.late.events.length, 100, "a job that may get a late result stays")
  assert.deepEqual(counts.audit, Array.from({ length: s.trust["u:owner"].audit[0].outputs.rows }, (_, i) => i + 1))
  assert.equal(counts.audit.length + s.trust["u:owner"].audit.length - 1, 500)

  // An earlier Worker shows these notices in place of what moved.
  assert.match(s.queues.default.a.events[0].summary, /archive.*archivo/)
  assert.equal(s.queues.default.a.patch, "")
  assert.equal(s.queues.default.a.report, "")
  assert.match(s.trust["u:owner"].audit[0].inputs, /archive.*archivo/)
})

test("undo finds an archived row and stays idempotent", async t => {
  const { api, stub, seed } = await server(t)
  const { lease_token } = await api("trust/leases", { bot_id: "b", task_id: "t", scopes: ["tasks:read"] })
  const s = await stub("/state"), own = s.trust?.["u:owner"]?.audit ?? []
  const target = own.find(row => row.action === "leases.issue")
  assert.ok(lease_token && target, "the lease can be undone")
  await seed([], [...own, ...Array.from({ length: 400 }, (_, i) => audit(i))])
  await stub("/alarms")
  assert.ok((await stub("/state")).trust["u:owner"].audit.every(row => row.id !== target.id))
  const first = await api("trust/audit/" + target.id + "/undo", {})
  assert.equal(first.undone, true)
  await seed([], [...(await stub("/state")).trust["u:owner"].audit, ...Array.from({ length: 300 }, (_, i) => audit(1000 + i))])
  await stub("/alarms")
  assert.ok((await stub("/state")).trust["u:owner"].audit.every(row => row.id !== first.audit_id), "the undo moved too")
  assert.equal((await api("trust/audit/" + target.id + "/undo", {})).audit_id, first.audit_id)
  await api("trust/audit/unknown/undo", {}, { status: 404 })
  await api("trust/audit/archived/undo", {}, { status: 404 })
})

test("a large state moves in batches and a crash changes nothing", async t => {
  const { stub, seed, send } = await server(t)
  const jobs = Array.from({ length: 30 }, (_, i) => finished("j" + i))
  await seed(jobs, Array.from({ length: 300 }, (_, i) => audit(i)))
  const before = await raw(send, "trust/audit/export?limit=1000")
  assert.deepEqual(await stub("/crash"), { crashed: true, same: true })
  assert.deepEqual(await stub("/counts"), { jobs: [], audit: [] })
  assert.equal((await stub("/archive")).more, true)
  const partly = (await stub("/counts")).jobs.length
  assert.ok(partly > 0 && partly < 30, String(partly))
  assert.equal((await stub("/crash")).same, true)
  assert.equal((await stub("/counts")).jobs.length, partly)
  for (const job of jobs) assert.equal(JSON.parse(await raw(send, "jobs/" + job.task_id)).patch, job.patch)
  assert.ok((await stub("/alarms")).steps >= 1)
  assert.equal((await stub("/counts")).jobs.length, 30)
  for (const job of jobs) assert.equal(JSON.parse(await raw(send, "jobs/" + job.task_id)).patch, job.patch)
  assert.equal(await raw(send, "trust/audit/export?limit=1000"), before)
  const settled = JSON.stringify(await stub("/state"))
  assert.equal((await stub("/archive")).more, false)
  assert.equal(JSON.stringify(await stub("/state")), settled, "another look changes nothing")
})

test("deleting or reopening a job takes its archive along", async t => {
  const { api, stub, seed } = await server(t)
  const stopped = finished("again", "stopped")
  await seed([finished("gone"), stopped])
  await stub("/alarms")
  assert.equal((await stub("/counts")).jobs.length, 2)
  await api("tasks/submit", { tasks: [{ id: "gone", prompt: "Again" }] }, { status: 409 }) // its ID stays taken
  await api("jobs/gone/delete", {})
  assert.deepEqual((await stub("/counts")).jobs, ["default/again"])
  await api("tasks/submit", { tasks: [{ id: "gone", prompt: "Again" }] })
  assert.deepEqual((await api("jobs/gone")).events, [], "a new job with that ID starts empty")
  await api("jobs/again/resume", {})
  const job = (await stub("/state")).queues.default.again
  assert.equal(job.status, "waiting")
  assert.equal(job.patch, stopped.patch)
  assert.deepEqual(job.events, stopped.events)
  await stub("/alarms")
  assert.deepEqual((await stub("/counts")).jobs, [], "the reopened job holds its own data again")
})

test("work done by an earlier Worker after a rollback is kept", async t => {
  const { api, stub, seed, send } = await server(t)
  const rows = Array.from({ length: 400 }, (_, i) => audit(i))
  await seed([finished("a"), finished("b"), finished("c")], rows)
  const old = await stub("/state")
  await stub("/alarms")
  const s = await stub("/state"), log = s.trust["u:owner"].audit
  // The earlier Worker ran one job again, deleted another and appended to the audit log.
  s.queues.default.a = { ...s.queues.default.a, patch: "", events: events("rerun", 60) }
  delete s.queues.default.b
  log.push(...Array.from({ length: 200 }, (_, i) => audit(400 + i)))
  await stub("/save", JSON.stringify(s))
  const rerun = JSON.parse(await raw(send, "jobs/a"))
  assert.equal(rerun.patch, "")
  assert.equal(rerun.events[0].summary, "rerun 0")
  await stub("/alarms")
  assert.deepEqual((await stub("/counts")).jobs.sort(), ["default/a", "default/c"])
  assert.equal(JSON.parse(await raw(send, "jobs/a")).events[59].summary, "rerun 59")
  assert.deepEqual((await api("trust/audit?limit=1000")).entries.map(row => row.id), Array.from({ length: 600 }, (_, i) => "a" + (599 - i)))

  // A document from before the move comes back. Its rows are not doubled.
  await stub("/save", JSON.stringify(old))
  assert.equal((await api("trust/audit?limit=1000")).entries.length, 400)
  await stub("/alarms")
  assert.deepEqual((await api("trust/audit?limit=1000")).entries.map(row => row.id), Array.from({ length: 400 }, (_, i) => "a" + (399 - i)))
  assert.equal(JSON.parse(await raw(send, "jobs/b")).patch, old.queues.default.b.patch)
})
