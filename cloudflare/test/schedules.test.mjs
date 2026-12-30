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
          const { trigger, now, since } = await request.json()
          return Response.json(nextRun(trigger, Date.parse(now), since && Date.parse(since)))
        }
        if (path === "/alarm") {
          const storage = this.ctx.storage
          const before = await storage.getAlarm()
          if (request.method === "POST") {
            const { id, finish } = await request.json()
            const { s } = this.fleet.read()
            if (finish) for (const job of Object.values(s.queues.default)) job.status = "completed"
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
  trigger: { kind: "daily", time: "09:00" } }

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
  assert.deepEqual(schedule.trigger, { kind: "daily", time: "09:00", timezone: "UTC" })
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

test("manual runs retain history and obey the emergency stop", async t => {
  const api = server(t)
  const { schedule } = await api(base, body, { status: 201 })
  const path = base + "/" + schedule.id
  await api(path + "/pause", {})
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
    { kind: "interval", every_minutes: 4 }, { kind: "interval", every_seconds: 330 }, { kind: "interval" },
    { kind: "interval", every_minutes: 5, every_seconds: 300 },
    { kind: "weekly", time: "09:00", weekdays: [] }, { kind: "weekly", time: "09:00", weekdays: [1, 1] },
    { kind: "weekly", time: "09:00", weekdays: [7] }, { kind: "monthly", time: "09:00", day: 32 },
    { kind: "daily", time: "25:00" }, { kind: "daily", time: "09:00", timezone: "Bad/Zone" },
    { kind: "event", event_type: "test", filter: [] }])
    await api(base, { ...body, trigger }, { status: 400 })
})

test("intervals, several weekdays and months", async t => {
  const api = server(t)
  assert.equal((await api("/api/capabilities")).capabilities.flexible_schedules, true)
  const five = { kind: "interval", every_minutes: 5 }
  const workdays = { kind: "weekly", time: "09:00", timezone: "UTC", weekday: 1, weekdays: [1, 2, 3, 4, 5] }
  const last = { kind: "monthly", time: "09:00", timezone: "UTC", day: 31 }
  for (const [trigger, now, expected, since] of [
    [five, "2026-03-09T08:00Z", "2026-03-09T08:05:00.000Z"],
    // A late check keeps the rhythm and combines what it missed.
    [five, "2026-03-09T08:12:04Z", "2026-03-09T08:15:00.000Z", "2026-03-09T08:05Z"],
    [workdays, "2026-03-13T08:00Z", "2026-03-13T09:00:00.000Z"],
    [workdays, "2026-03-13T10:00Z", "2026-03-16T09:00:00.000Z"],
    [last, "2026-01-31T10:00Z", "2026-02-28T09:00:00.000Z"],
    [last, "2026-02-28T10:00Z", "2026-03-31T09:00:00.000Z"],
  ]) assert.equal(await api("/clock", { trigger, now, since }), expected)
  for (const [trigger, saved] of [
    [{ kind: "interval", every_seconds: 600 }, { kind: "interval", every_minutes: 10 }],
    [{ kind: "weekly", time: "09:00", weekdays: [5, 1] }, { kind: "weekly", time: "09:00", timezone: "UTC", weekday: 1, weekdays: [1, 5] }],
  ]) assert.deepEqual((await api(base, { ...body, trigger }, { status: 201 })).schedule.trigger, saved)
})

test("an interval ends after its runs and continues with a new limit", async t => {
  const api = server(t)
  const { schedule } = await api(base, { ...body, trigger: { kind: "interval", every_minutes: 5 }, max_runs: 2 }, { status: 201 })
  const path = base + "/" + schedule.id, id = schedule.id
  const read = async () => (await api(path)).schedule
  assert.deepEqual([schedule.max_runs, schedule.run_count, schedule.ends_at, schedule.ended_at], [2, 0, null, null])
  await api("/alarm", { id })
  // The first job still waits, so this deadline is skipped and does not count.
  await api("/alarm", { id })
  assert.equal((await read()).run_count, 1)
  assert.ok(Date.parse((await read()).next_run_at) > Date.now())
  // A failed manual run does not hide the job that still waits.
  await api(path, { task: { prompt: "Check", provider: "missing" } }, { method: "PATCH" })
  assert.equal((await api(path + "/run", {})).run.status, "failed")
  await api(path, { task: body.task }, { method: "PATCH" })
  await api("/alarm", { id })
  assert.equal((await read()).run_count, 1)
  await api("/alarm", { id, finish: true })
  const ended = await read()
  assert.deepEqual([ended.status, ended.next_run_at, ended.run_count], ["paused", null, 2])
  assert.ok(ended.ended_at)
  assert.equal((await api(path + "/runs")).runs.length, 3)
  await api(path + "/resume", {}, { status: 400 })
  await api(path, { max_runs: 2 }, { method: "PATCH", status: 400 })
  assert.equal((await api(path, { name: "Renamed" }, { method: "PATCH" })).schedule.ended_at, ended.ended_at)
  const { schedule: again } = await api(path, { max_runs: 3 }, { method: "PATCH" })
  assert.deepEqual([again.status, again.ended_at, again.name], ["active", null, "Renamed"])
  assert.ok(again.next_run_at)
})

test("end dates are checked, saved in UTC and removable", async t => {
  const api = server(t)
  const day = 86400000, soon = new Date(Date.now() + 40 * day).toISOString()
  for (const wrong of [{ ends_at: "2020-01-01T00:00:00Z" }, { ends_at: soon.slice(0, 10) }, { ends_at: 5 }, { ends_at: "soon" },
    { ends_at: "2099-02-30T09:00:00Z" }, { ends_at: "2099-13-01T09:00:00Z" }, { ends_at: "2099-01-01T24:00:00Z" },
    { max_runs: 0 }, { max_runs: true }, { max_runs: "3" }])
    await api(base, { ...body, ...wrong }, { status: 400 })
  const { schedule } = await api(base, { ...body, ends_at: soon.slice(0, 19) + "+00:00" }, { status: 201 })
  const path = base + "/" + schedule.id
  assert.equal(schedule.ends_at, soon.slice(0, 19) + ".000Z")
  // An end keeps the current deadline.
  const { schedule: open } = await api(path, { ends_at: null }, { method: "PATCH" })
  assert.deepEqual([open.ends_at, open.next_run_at], [null, schedule.next_run_at])
  await api(path + "/pause", {})
  assert.equal((await api(path, { max_runs: 50 }, { method: "PATCH" })).schedule.status, "paused")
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
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs", "cloudflare:sockets": "./test/fixtures/sockets.mjs" },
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
