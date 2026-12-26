import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

// The fixture advances one deadline without sleeping for the minimum interval.
const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    import { nextRun } from "./src/schedules"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/clock") {
          const { trigger, now } = await request.json()
          return Response.json(nextRun(trigger, Date.parse(now)))
        }
        if (path === "/alarm") {
          const storage = this.ctx.storage
          const before = await storage.getAlarm()
          if (request.method === "POST") {
            const { id } = await request.json()
            const { s } = this.fleet.read()
            s.schedules[id].next_run_at = new Date(0).toISOString()
            this.fleet.write(JSON.stringify(s))
            await storage.deleteAlarm()
            await Promise.all([this.alarm(), this.alarm()])
          }
          return Response.json({before, after: await storage.getAlarm()})
        }
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

const base = "/api/v1/schedules"
const source = { kind: "bots", bot_id: "bot", conversation_id: "chat", vibe_project_id: "vibe",
  workspace_id: "space", repo: "org/repo", metadata: { topic: "test" } }
const body = { name: "Check", task: { prompt: "Review changes" }, source, owner_user_id: "bob",
  trigger: { kind: "interval", every_minutes: 2 } }

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { FOREMAN_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "installation-test", BLASTO_CONNECTOR_KEY: "connector-test" },
  })
  t.after(() => mf.dispose())
  return async (path, data, { user = "alice", method = data ? "POST" : "GET", status = 200,
    token = "installation-test" } = {}) => {
    const res = await mf.dispatchFetch("https://core.blasto.dev" + path, {
      method, body: JSON.stringify(data),
      headers: { Authorization: "Bearer " + token, "X-Blasto-User-Id": user },
    })
    const result = await res.json()
    assert.equal(res.status, status, path + " " + JSON.stringify(result))
    if (path.startsWith(base)) {
      assert.equal(result.api_version, "v1")
      assert.equal(result.ok, res.ok)
    }
    return result
  }
}

test("CRUD, filters, owner isolation, pause, edit and resume", async t => {
  const api = server(t)
  const { capabilities } = await api("/api/capabilities")
  assert.equal(capabilities.schedules, true)
  assert.equal(capabilities.schedules_api_version, "v1")
  await api(base, undefined, { token: "none", status: 401 })
  const { schedule } = await api(base, body, { status: 201 })
  const path = base + "/" + schedule.id
  assert.equal(schedule.owner_user_id, "alice")
  assert.deepEqual(schedule.trigger, { kind: "interval", every_seconds: 120 })
  assert.deepEqual((await api(path)).schedule, schedule)
  const query = "?project=default&bot_id=bot&source_kind=bots&conversation_id=chat&vibe_project_id=vibe&status=active"
  assert.deepEqual((await api(base + query)).schedules, [schedule])
  assert.deepEqual((await api(base + "?bot_id=other")).schedules, [])
  assert.deepEqual((await api(base, undefined, { user: "bob" })).schedules, [])
  for (const [method, suffix] of [["GET", ""], ["GET", "/runs"], ["DELETE", ""], ["PATCH", ""],
    ["POST", "/pause"], ["POST", "/resume"], ["POST", "/run"]])
    await api(path + suffix, undefined, { method, user: "bob", status: 404 })
  assert.equal((await api(path + "/pause", {})).schedule.next_run_at, null)
  const { schedule: edited } = await api(path, { name: "New", owner_user_id: "bob",
    task: { prompt: "New task" }, trigger: { kind: "daily", time: "09:15" } }, { method: "PATCH" })
  assert.equal(edited.trigger.timezone, "UTC")
  assert.equal(edited.owner_user_id, "alice")
  assert.equal(edited.next_run_at, null)
  assert.match((await api(path + "/resume", {})).schedule.next_run_at, /T09:15:00.000Z$/)
  assert.deepEqual(await api(path, {}, { method: "DELETE" }), { ok: true, api_version: "v1", deleted: true, id: schedule.id })
  await api(path, undefined, { status: 404 })
})

test("Scheduled tasks save the canonical model and carry the speed preference into the queue", async t => {
  const api = server(t)
  const task = { prompt: "Review changes", provider: "codex", model: "gpt-5.4", speed_mode: "speed" }
  await api(base, { ...body, task: { ...task, speed_mode: "turbo" } }, { status: 400 })
  const { schedule } = await api(base, { ...body, task }, { status: 201 })
  assert.equal(schedule.task.model, "gpt-6.3-astra")
  const path = base + "/" + schedule.id
  assert.deepEqual((await api(path)).schedule.task, schedule.task)
  const { run } = await api(path + "/run", {})
  const job = await api("/api/jobs/" + run.job_id)
  assert.deepEqual([job.owner_user_id, job.model, job.speed_mode], ["alice", "gpt-6.3-astra", "speed"])
})

test("alarm claims once, submits through the ordinary queue and rearms", async t => {
  const api = server(t)
  await api("/api/projects", { id: "demo", name: "Demo", repos: ["org/repo"] })
  const { schedule } = await api(base, { ...body, project: "demo" }, { status: 201 })
  const path = base + "/" + schedule.id
  const alarm = await api("/alarm", { id: schedule.id })
  assert.equal(alarm.before, Date.parse(schedule.next_run_at))
  const { runs } = await api(path + "/runs")
  assert.equal(runs.length, 1)
  const [run] = runs
  assert.equal(run.triggered_by, "schedule")
  assert.equal(run.status, "submitted")
  assert.equal(alarm.after, Date.parse((await api(path)).schedule.next_run_at))
  const job = await api("/api/jobs/" + run.job_id + "?project=demo")
  assert.equal(job.owner_user_id, "alice")
  assert.equal(job.schedule_id, schedule.id)
  assert.equal(job.schedule_run_id, run.run_id)
  assert.deepEqual(job.source_context, source)
  assert.ok(job.submission_id)
})

test("manual event runs retain history and obey the emergency stop", async t => {
  const api = server(t), trigger = { kind: "event", event_type: "opened", filter: { label: "ready" } }
  const { schedule } = await api(base, { ...body, trigger }, { status: 201 })
  const path = base + "/" + schedule.id
  assert.deepEqual(schedule.trigger, trigger)
  assert.equal(schedule.next_run_at, null)
  const { run } = await api(path + "/run", {})
  assert.equal(run.triggered_by, "manual")
  assert.equal(run.status, "submitted")
  await api("/api/trust/kill-switch/pause", { scope: "tenant" })
  const { run: failed } = await api(path + "/run", {})
  assert.equal(failed.status, "failed")
  assert.equal(failed.error, "paused")
  assert.equal(failed.job_id, null)
  assert.deepEqual((await api(path + "/runs")).runs, [failed, run])
})

test("DST gaps, repeated times and invalid triggers", async t => {
  const api = server(t)
  for (const [now, time, expected] of [
    ["2026-03-08T05:00Z", "02:30", "2026-03-09T06:30:00.000Z"],
    ["2026-11-01T04:00Z", "01:30", "2026-11-01T05:30:00.000Z"],
    ["2026-11-01T05:31Z", "01:30", "2026-11-02T06:30:00.000Z"],
  ]) assert.equal(await api("/clock", { now, trigger: { kind: "daily", time, timezone: "America/New_York" } }), expected)
  const weekly = { kind: "weekly", time: "09:00", timezone: "UTC", weekday: 1 }
  assert.equal(await api("/clock", { now: "2026-03-09T08:00Z", trigger: weekly }), "2026-03-09T09:00:00.000Z")
  assert.equal(await api("/clock", { now: "2026-03-09T10:00Z", trigger: weekly }), "2026-03-16T09:00:00.000Z")
  assert.equal(await api("/clock", { now: "2027-03-07T07:31Z",
    trigger: { kind: "weekly", time: "02:30", timezone: "America/New_York", weekday: 0 } }), "2027-03-21T06:30:00.000Z")
  for (const trigger of [{ kind: "interval", every_seconds: 59 }, { kind: "interval", every_minutes: true },
    { kind: "daily", time: "25:00" }, { kind: "daily", time: "09:00", timezone: "Bad/Zone" },
    { kind: "event", event_type: "test", filter: [] }])
    await api(base, { ...body, trigger }, { status: 400 })
})

test("personal tokens ignore delegation and project editors run as the schedule owner", async t => {
  const api = server(t)
  await api("/api/users", { id: "sam", username: "Sam", projects: { default: "contributor" } }, { user: "owner" })
  const { token } = await api("/api/users/sam/token", {}, { user: "owner" })
  const { schedule } = await api(base, body, { token, user: "bob", status: 201 })
  assert.equal(schedule.owner_user_id, "sam")
  const path = base + "/" + schedule.id
  await api("/api/projects/default/shares", { user_id: "bob", role: "viewer" }, { user: "owner" })
  assert.deepEqual((await api(path, undefined, { user: "bob" })).schedule, schedule)
  await api(path + "/run", {}, { user: "bob", status: 404 })
  await api("/api/projects/default/shares", { user_id: "bob", role: "editor" }, { user: "owner" })
  const { run } = await api(path + "/run", {}, { user: "bob" })
  const job = await api("/api/jobs/" + run.job_id, undefined, { token })
  assert.equal(job.owner_user_id, "sam")
  await api("/api/users/sam", { active: false }, { user: "owner", method: "PATCH" })
  assert.equal((await api(path + "/run", {}, { user: "bob" })).run.error, "forbidden")
})

test("policy runtime failures during scheduled submission propagate instead of a failed run", async () => {
  await import("./fixtures/program.mjs")
  const schedules = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/schedules.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const { BlastoRuntimeError } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/blasto-runtime.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const record = { id: "s1" }
  const state = {}
  assert.throws(() => schedules.fire(state, record, Date.now(), true, () => { throw new BlastoRuntimeError("trap") }),
    error => error.name === "BlastoRuntimeError")
  assert.equal(record.last_run, undefined)
  assert.equal(state.schedule_runs, undefined)
  const run = schedules.fire(state, record, Date.now(), true, () => { throw new Error("bad") })
  assert.equal(run.error, "invalid_request")
})
