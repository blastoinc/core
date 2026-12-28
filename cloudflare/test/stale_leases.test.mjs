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
        const path = new URL(request.url).pathname
        if (path === "/expire") {
          const { id } = await request.json()
          const { s } = this.fleet.read()
          s.queues.default[id].lease_expires_at = Date.now() / 1000 - 1
          this.fleet.write(JSON.stringify(s))
          this.fleet.expireStaleLeases()
          return Response.json({ status: s.queues.default[id].status })
        }
        if (path === "/away") {
          const { id, node } = await request.json()
          const { s } = this.fleet.read()
          s.nodes[node].last_heartbeat -= 1000
          this.fleet.write(JSON.stringify(s))
          this.fleet.expireStaleLeases()
          const after = this.fleet.read().s
          return Response.json({ drained: after.nodes[node].drained, lost: after.queues.default[id].lost_lease?.node_id })
        }
        if (path === "/lost") {
          const { id } = await request.json()
          return Response.json({ lost: this.fleet.read().s.queues.default[id].lost_lease?.node_id })
        }
        if (path === "/age") {
          const { id, key, value } = await request.json()
          const { s } = this.fleet.read()
          s.tombstones[id][key] = value
          this.fleet.write(JSON.stringify(s))
          return Response.json({ count: Object.keys(s.tombstones).length })
        }
        if (path === "/stuck-component") {
          const { id } = await request.json()
          const { s } = this.fleet.read()
          s.queues.default[id].lease_expires_at = Date.now() / 1000 - 1
          this.fleet.write(JSON.stringify(s))
          this.componentUpdates = () => ({ expire: async () => { throw Error("stuck") } })
          await this.alarm().catch(() => {})
          return Response.json({ status: this.fleet.read().s.queues.default[id].status })
        }
        if (path === "/finished") {
          const { id, count } = await request.json()
          const { s } = this.fleet.read(), jobs = s.queues.default
          for (let i = 0; i < count; i++) jobs["done-" + i] = { ...jobs[id], task_id: "done-" + i, status: "merged", lease_id: undefined, lease_expires_at: undefined }
          this.fleet.write(JSON.stringify(s))
          return Response.json({ jobs: Object.keys(jobs).length })
        }
        if (path === "/rules") {
          // How many rules one request asks, and how often it loads the stored state.
          const { path, method, token } = await request.json(), { Instance } = WebAssembly, { read } = this.fleet
          let asked = 0, loads = 0
          this.fleet.read = function () { loads++; return read.call(this) }
          WebAssembly.Instance = function (...args) { asked++; return new Instance(...args) }
          try {
            const response = await super.fetch(new Request("https://core.blasto.dev/api/" + path, { method, body: method === "POST" ? "{}" : undefined,
              headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } }))
            await response.text()
            return Response.json({ asked, loads, status: response.status })
          } finally { WebAssembly.Instance = Instance; delete this.fleet.read }
        }
        if (path === "/long") {
          // Characters of two units on every possible border between two stored parts.
          const { s } = this.fleet.read(), text = "\u{1f680}".repeat(250000)
          s.long = ["", "x"].map(first => first + text)
          this.fleet.write(JSON.stringify(s))
          const parts = this.fleet.sql.exec("SELECT data FROM fleet ORDER BY part").toArray()
          return Response.json({ same: this.fleet.read().s.long.every((value, i) => value === s.long[i]), parts: parts.length,
            whole: parts.every(({ data }) => data.isWellFormed()) })
        }
        if (path === "/deadline") return Response.json({ deadline: this.fleet.nextLeaseExpiry() })
        if (path === "/alarm-expire") {
          await this.alarm()
          const { s } = this.fleet.read()
          return Response.json({ jobs: s.queues.default })
        }
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin", empty = false } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
    })
    assert.equal(response.status, status, method + " " + path)
    return empty ? response.text() : response.json()
  }
  const fixture = async (path, data) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev" + path, {
      method: "POST", body: JSON.stringify(data ?? {}),
      headers: { "Content-Type": "application/json" },
    })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  return { api, fixture }
}

test("scheduler expires a running job whose completion never arrives", async t => {
  const { api, fixture } = server(t)
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "one", providers: ["codex"] }, { token })
  await api("tasks/submit", { id: "stale", prompt: "work" })
  const lease = await api("nodes/one/claim", {}, { token })
  assert.equal(lease.task.id, "stale")
  assert.equal((await api("jobs/stale")).status, "running")
  const expired = await fixture("/expire", { id: "stale" })
  assert.equal(expired.status, "running")
  const job = await api("jobs/stale")
  assert.equal(job.status, "waiting")
  assert.equal(job.lease_id, undefined)
})

async function running(t, id = "job") {
  const core = server(t)
  const { token } = await core.api("nodes/tokens", {})
  const { token: other } = await core.api("nodes/tokens", {})
  await core.api("nodes/register", { node_id: "one", providers: ["codex"] }, { token })
  await core.api("nodes/register", { node_id: "two", providers: ["codex"] }, { token: other })
  await core.api("tasks/submit", { id, prompt: "work" })
  const lease = await core.api("nodes/one/claim", {}, { token })
  const finish = (status, extra = {}, by = token, node = "one") =>
    core.api("nodes/" + node + "/complete", { lease_id: lease.lease_id, status: "review", report: "done", ...extra }, { token: by, status })
  return { ...core, token, other, lease, finish }
}

test("a finished result still counts after its lease expired", async t => {
  const { api, fixture, finish } = await running(t)
  await fixture("/expire", { id: "job" })
  const waiting = await api("jobs/job")
  assert.equal(waiting.status, "waiting")
  assert.equal(waiting.lost_lease, undefined)
  assert.equal((await api("state")).jobs[0].lost_lease, undefined)
  await finish(200)
  const job = await api("jobs/job")
  assert.deepEqual([job.status, job.report, job.lease_id], ["review", "done", undefined])
  await finish(409)
})

test("a late result is refused once the job moved on or when another worker sends it", async t => {
  const { api, fixture, token, other, finish } = await running(t)
  await fixture("/expire", { id: "job" })
  await finish(409, {}, other, "two")
  await finish(409, { lease_id: "guess" })
  const hb = await api("nodes/one/heartbeat", { lease_ids: ["lost"] }, { token })
  assert.deepEqual(hb.lease_ids, [])
  const next = await api("nodes/two/claim", {}, { token: other })
  assert.equal(next.task.id, "job")
  assert.equal(next.task.lost_lease, undefined)
  await finish(409)
  assert.equal((await api("jobs/job")).lease_id, next.lease_id)
})

test("resume adds instructions before a worker can take the job", async t => {
  const { api, token, finish } = await running(t)
  await api("jobs/job/stop", {})
  for (const text of [" ", "", 4]) await api("jobs/job/resume", { text }, { status: 400 })
  assert.equal((await api("jobs/job")).status, "stopped")
  assert.deepEqual(await api("jobs/job/resume", { text: " use blue " }), { ok: true, appended: true })
  const next = await api("nodes/one/claim", {}, { token })
  assert.deepEqual(next.task.additions.map(item => item.text), ["use blue"])
  assert.deepEqual((await api("jobs/job")).additions.map(item => item.text), ["use blue"])
  await finish(409)
  // The same message cannot restart the job a second time, and other controls ignore text.
  await api("jobs/job/resume", { text: "use blue" }, { status: 400 })
  assert.deepEqual(await api("jobs/job/stop", { text: "ignored" }), { ok: true })
  assert.deepEqual(await api("jobs/job/resume", {}), { ok: true })
  assert.equal((await api("jobs/job")).additions.length, 1)
})

for (const [name, change] of [
  ["a stop and resume", async api => { await api("jobs/job/stop", {}); await api("jobs/job/resume", {}) }],
  ["new instructions", api => api("jobs/job/append", { text: "also this" })],
]) test("a late result is refused after " + name, async t => {
  const { api, fixture, finish } = await running(t)
  await fixture("/expire", { id: "job" })
  await change(api)
  await finish(409)
  assert.equal((await api("jobs/job")).status, "waiting")
})

test("an automatic recovery of an offline worker still accepts its late result", async t => {
  const { api, fixture, finish } = await running(t)
  assert.equal((await fixture("/away", { id: "job", node: "one" })).lost, "one")
  const { events } = await api("health/fleet")
  assert.deepEqual(events.map(e => [e.node_id, e.reason, e.scopes]), [["one", "offline", ["default:job"]]])
  await finish(200)
  assert.equal((await api("jobs/job")).status, "review")
})

for (const [name, change] of [
  ["a manual recovery of the drained worker", api => api("workers/one/recover", {})],
  ["a manual recovery of the revoked worker", async (api, reenroll) => {
    await api("nodes/one/revoke", {})
    await api("workers/one/recover", {})
    return reenroll()
  }],
  ["the worker was revoked and enrolled again", async (api, reenroll) => {
    await api("nodes/one/revoke", {})
    return reenroll()
  }],
]) test("a late result is refused after " + name, async t => {
  const { api, fixture, token, finish } = await running(t)
  await fixture("/away", { id: "job", node: "one" })
  const fresh = await change(api, async () => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { node_id: "one", providers: ["codex"] }, { token })
    return token
  })
  assert.equal((await fixture("/lost", { id: "job" })).lost, undefined)
  await finish(409, {}, typeof fresh === "string" ? fresh : token)
  assert.equal((await api("jobs/job")).status, "waiting")
})

test("a manual recovery discards a lease that expired while the worker stayed online", async t => {
  const { api, fixture, finish } = await running(t)
  await fixture("/expire", { id: "job" })
  assert.equal((await fixture("/lost", { id: "job" })).lost, "one")
  await api("workers/two/recover", {}) // another worker's recovery changes nothing
  assert.equal((await fixture("/lost", { id: "job" })).lost, "one")
  const { events } = await api("workers/one/recover", {})
  assert.deepEqual([events.at(-1).reason, events.at(-1).scopes], ["manual", ["default:job"]])
  await finish(409)
})

test("a failing component update does not delay lease recovery", async t => {
  const { fixture } = await running(t)
  assert.equal((await fixture("/stuck-component", { id: "job" })).status, "waiting")
})

test("deleting a running job cancels it and answers polls until the record expires", async t => {
  const { api, fixture, token, lease, finish } = await running(t)
  await api("jobs/job/delete", {})
  const gone = await api("jobs/job")
  assert.deepEqual([gone.task_id, gone.status, gone.deleted, gone.cancelled, gone.previous_status, gone.prompt],
    ["job", "deleted", true, true, "running", undefined])
  assert.equal(Date.parse(gone.expires_at) - Date.parse(gone.deleted_at), 600_000)
  assert.deepEqual((await api("nodes/one/heartbeat", { lease_ids: [lease.lease_id] }, { token })).lease_ids, [])
  await finish(409)
  assert.deepEqual((await api("state")).jobs, [])
  assert.deepEqual(await api("jobs/job/delete", {}), { ok: true })
  await fixture("/age", { id: "default/job", key: "expires", value: 1 })
  await api("jobs/job", undefined, { status: 404, empty: true })
})

test("deleting a finished job is not a cancellation, and the same ID can be used again", async t => {
  const { api, finish } = await running(t)
  await finish(200)
  await api("jobs/job/delete", {})
  assert.equal((await api("jobs/job")).cancelled, false)
  await api("tasks/submit", { id: "job", prompt: "again" })
  assert.equal((await api("jobs/job")).status, "waiting")
})

test("a synced job stays deleted while its worker still reports it", async t => {
  const { api } = server(t)
  const report = (jobs, ack = []) => api("sync/heartbeat", { project: "default", worker: "w", heartbeat: new Date().toISOString(),
    ack, events: [], state: { version: "1", providers: {}, counts: {}, max_jobs: 1, paused: false, jobs } })
  const job = { task_id: "synced", stream: "s", status: "running", prompt: "work", attempts: [] }
  await report([job])
  assert.equal((await api("jobs/synced")).status, "running")
  await api("jobs/synced/delete", {})
  assert.equal((await api("jobs/synced")).status, "deleted")
  const { tasks: [command] } = await report([job])
  assert.equal(command.action, "delete")
  assert.deepEqual([(await api("jobs/synced")).status, (await api("state")).jobs], ["deleted", []])
  await report([], [command.id])
  assert.equal((await api("jobs/synced")).deleted, true)
  await report([{ ...job, task_id: "gone", status: "review" }])
  await report([])
  assert.equal((await api("jobs/gone")).previous_status, "review")
})

test("finished jobs add no rule calls to a request and never hide a running lease", async t => {
  const { api, fixture, token, lease } = await running(t)
  await api("tasks/submit", { id: "open", prompt: "work", project: "default" })
  const requests = [["jobs/job", "GET", "admin"], ["state", "GET", "admin"], ["nodes/one/heartbeat", "POST", token], ["nodes/one/claim", "POST", token]]
  const ask = async () => {
    const asked = []
    for (const [path, method, token] of requests) {
      const answer = await fixture("/rules", { path, method, token })
      assert.ok([200, 204].includes(answer.status), path)
      asked.push(answer.asked)
    }
    return asked
  }
  await ask() // the first round also checks the license
  const few = await ask(), { deadline } = await fixture("/deadline")
  assert.ok(few.every(Boolean) && deadline > Date.now() / 1000)
  assert.equal((await fixture("/finished", { id: "job", count: 300 })).jobs, 302)
  assert.deepEqual(await ask(), few)
  assert.ok((await fixture("/deadline")).deadline >= deadline)
  assert.equal((await api("jobs/job")).lease_id, lease.lease_id)
})

test("a request loads the stored state only as often as it needs", async t => {
  const { api, fixture, token } = await running(t)
  await api("tasks/submit", { id: "open", prompt: "work" })
  const loads = async (path, method, token) => {
    const answer = await fixture("/rules", { path, method, token })
    assert.ok([200, 204].includes(answer.status), path)
    return answer.loads
  }
  await loads("state", "GET", "admin") // the first request also checks the license
  assert.deepEqual([await loads("jobs/job", "GET", "admin"), await loads("nodes/one/claim", "POST", token),
    await loads("nodes/one/heartbeat", "POST", token)], [1, 1, 2])
})

test("a stored state keeps every character across its parts", async t => {
  const { api, fixture } = server(t)
  await api("nodes/tokens", {}) // creates the storage
  const { same, parts, whole } = await fixture("/long", {})
  assert.deepEqual([same, whole, parts > 4], [true, true, true])
})
