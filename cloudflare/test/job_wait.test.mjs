import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url)
        if (pathname === "/readers") return Response.json([this.waits.readers.size, [...this.waits.held.values()]])
        if (pathname === "/stored") {
          this.fleet.flushed = 0 // the next heartbeat writes
          return new Response(JSON.stringify(this.ctx.storage.sql.exec("SELECT data FROM fleet ORDER BY part").toArray()))
        }
        if (pathname === "/expire") {
          const { s } = this.fleet.read()
          s.queues.default[searchParams.get("id")].lease_expires_at = 1
          this.fleet.liveJobs.clear()
          this.fleet.write(JSON.stringify(s))
          await this.alarm()
          return Response.json({})
        }
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

async function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin", user } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...user && { "X-Blasto-User-Id": user } },
    })
    assert.equal(response.status, status, method + " " + path)
    return status === 200 ? response.json() : response.text()
  }
  const fixture = async path => (await mf.dispatchFetch("https://core.blasto.dev" + path)).json()
  // Hold a read, make sure Core waits, apply a change and return the answer with the time from the change to it.
  const during = async (id, change, options) => {
    const { revision } = await api("jobs/" + id, undefined, options?.first)
    let done = 0
    const held = api("jobs/" + id + "?wait=20&after=" + revision, undefined, options).then(job => (done = performance.now(), job))
    await sleep(120)
    assert.equal(done, 0, "Core answered before the change")
    const start = performance.now()
    await change()
    const job = await held
    assert.ok(done - start < 5000, "answered with the change, not at the end of the wait")
    if (job.revision) assert.notEqual(job.revision, revision)
    return job
  }
  const worker = async name => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { node_id: name, providers: ["codex"], max_concurrency: 1 }, { token })
    return (action, data = {}) => api("nodes/" + name + "/" + action, data, { token })
  }
  return { api, fixture, during, worker }
}
const event = summary => ({ timestamp: "2026-12-26T00:00:00+00:00", provider: "codex", type: "message", summary, data: {} })

test("the revision follows what a reader sees and nothing else", async t => {
  const { api, worker } = await server(t)
  const one = await worker("one")
  await api("tasks/submit", { id: "job", prompt: "work" })
  const revisions = []
  const next = async () => {
    const [first, second] = [await api("jobs/job"), await api("jobs/job")]
    assert.match(first.revision, /^[0-9a-f]{20}$/)
    assert.equal(first.revision, second.revision)
    revisions.push(first.revision)
    return first
  }
  await next()
  const { lease_id } = await one("claim")
  const claimed = await next()
  const beat = events => one("heartbeat", { lease_ids: [lease_id], streams: { [lease_id]: events } })
  await beat([event("a")])
  await next()
  await sleep(20)
  await beat([event("a")])
  const renewed = await api("jobs/job")
  assert.ok(renewed.lease_expires_at > claimed.lease_expires_at)
  assert.equal(renewed.revision, revisions.at(-1), "a renewed lease is not a change")
  await beat([event("a"), event("b")])
  await next()
  await one("complete", { lease_id, status: "review", report: "done" })
  await next()
  assert.equal(new Set(revisions).size, 5)
  assert.equal((await api("state")).jobs[0].revision, undefined)
  assert.equal((await api("capabilities")).capabilities.job_wait, true)
})

test("a held read answers with every kind of change", async t => {
  const { api, fixture, during, worker } = await server(t)
  const one = await worker("one")
  await api("tasks/submit", { id: "job", prompt: "work" })
  await api("tasks/submit", { id: "other", prompt: "wait" })
  assert.deepEqual((await during("job", () => api("jobs/job/append", { text: "more" }))).additions.map(a => a.text), ["more"])
  let lease
  assert.equal((await during("job", async () => { lease = await one("claim") })).status, "running")
  const beat = events => one("heartbeat", { lease_ids: [lease.lease_id], streams: { [lease.lease_id]: events } })
  assert.equal((await during("job", () => beat([event("hello")]))).events[0].summary, "hello")
  assert.equal((await during("job", async () => {
    // None of these changes the job, so only the last one may end the wait.
    await beat([event("hello")])
    await one("claim")
    await api("jobs/other/append", { text: "not this job" })
    await sleep(100)
    assert.deepEqual(await fixture("/readers"), [1, [1]])
    await beat([event("hello"), event("again")])
  })).events.length, 2)
  const asked = { question: "Which?", asked_at: "2026-12-26T00:00:00+00:00" }
  assert.equal((await during("job", () => one("complete", { lease_id: lease.lease_id, status: "needs_human", human_question: asked }))).status, "needs_human")
  assert.equal((await during("job", () => api("jobs/job/answer", { answer: "This" }))).status, "waiting")
  assert.equal((await during("job", () => api("jobs/job/pause", {}))).status, "paused")
  assert.equal((await during("job", () => api("jobs/job/resume", {}))).status, "waiting")
  lease = await one("claim")
  assert.equal((await during("job", () => fixture("/expire?id=job"))).status, "waiting")
  lease = await one("claim")
  assert.equal((await during("job", () => one("complete", { lease_id: lease.lease_id, status: "review", report: "done" }))).report, "done")
  assert.equal((await during("other", () => api("jobs/other/stop", {}))).status, "stopped")
  await api("tasks/submit", { id: "gone", prompt: "work" })
  assert.equal((await during("gone", () => api("jobs/gone/delete", {}))).status, "deleted")
  assert.deepEqual(await fixture("/readers"), [0, []])
})

test("a job of a synced worker ends the wait too", async t => {
  const { api, during } = await server(t)
  const report = (status, events = []) => api("sync/heartbeat", { project: "default", worker: "w", heartbeat: new Date().toISOString(),
    ack: [], events: events.map(summary => ({ ...event(summary), task_id: "synced" })),
    state: { providers: {}, max_jobs: 1, jobs: [{ task_id: "synced", status }] } })
  await report("running")
  assert.equal((await during("synced", () => report("running", ["hi"]))).events[0].summary, "hi")
  assert.equal((await during("synced", () => report("review"))).status, "review")
})

test("without a reason to wait Core answers at once", async t => {
  const { api, worker } = await server(t)
  const one = await worker("one")
  await api("tasks/submit", { id: "job", prompt: "work" })
  const { revision } = await api("jobs/job")
  const quick = async query => {
    const start = performance.now(), job = await api("jobs/job?" + query)
    assert.ok(performance.now() - start < 900, query)
    return job
  }
  for (const query of ["after=" + revision, "wait=20", "wait=20&after=old", "wait=0&after=" + revision, "wait=26&after=" + revision,
    "wait=1.5&after=" + revision, "wait=x&after=" + revision]) assert.equal((await quick(query)).revision, revision, query)
  const { lease_id } = await one("claim")
  await one("complete", { lease_id, status: "review", report: "done" })
  const finished = await api("jobs/job")
  await quick("wait=20&after=" + finished.revision)
  await api("jobs/none?wait=20&after=x", undefined, { status: 404 })
})

test("a quiet job is answered when the time is over", async t => {
  const { api } = await server(t)
  await api("tasks/submit", { id: "job", prompt: "work" })
  const { revision } = await api("jobs/job")
  const start = performance.now(), job = await api("jobs/job?wait=1&after=" + revision)
  assert.equal(job.revision, revision)
  assert.ok(performance.now() - start >= 990)
})

test("access counts before the wait and again for the answer", async t => {
  const { api, during } = await server(t)
  await api("users", { id: "sam", username: "sam", projects: { default: "contributor" } })
  const { token } = await api("users/sam/token", {})
  await api("tasks/submit", { id: "job", prompt: "sam only" }, { token })
  const { revision } = await api("jobs/job", undefined, { token })
  await api("jobs/job?wait=20&after=" + revision, undefined, { user: "eve", status: 404 })
  const answer = await during("job", async () => {
    await api("users/sam", { active: false }, { method: "PATCH" })
    await api("jobs/job/append", { text: "sam also" }, { user: "sam" })
  }, { token, status: 401, first: { token } })
  assert.doesNotMatch(answer, /sam (only|also)/)
})

test("one person can hold 20 reads and does not take them from others", async t => {
  const { api, fixture } = await server(t)
  await api("tasks/submit", { id: "job", prompt: "work" })
  await api("tasks/submit", { id: "sams", prompt: "work" }, { user: "sam" })
  const { revision } = await api("jobs/job"), theirs = await api("jobs/sams", undefined, { user: "sam" })
  const held = Array.from({ length: 20 }, () => api("jobs/job?wait=20&after=" + revision))
  while ((await fixture("/readers"))[1][0] !== 20) await sleep(20)
  const start = performance.now()
  assert.equal((await api("jobs/job?wait=20&after=" + revision)).revision, revision)
  assert.ok(performance.now() - start < 900)
  const sam = api("jobs/sams?wait=20&after=" + theirs.revision, undefined, { user: "sam" })
  while ((await fixture("/readers"))[1].length !== 2) await sleep(20)
  await api("jobs/job/stop", {})
  await api("jobs/sams/stop", {}, { user: "sam" })
  assert.deepEqual(new Set((await Promise.all([...held, sam])).map(job => job.status)), new Set(["stopped"]))
  assert.deepEqual(await fixture("/readers"), [0, []])
})

test("a reader sees the message while it is being written", async t => {
  const { api, fixture, during, worker } = await server(t)
  const one = await worker("one"), two = await worker("two")
  await api("tasks/submit", { id: "job", prompt: "work" })
  await api("tasks/submit", { id: "other", prompt: "work" })
  const { lease_id } = await one("claim"), other = await two("claim")
  const beat = (partial, events = [], lease = lease_id) => one("heartbeat", { lease_ids: [lease_id],
    streams: { [lease_id]: events }, ...partial !== undefined && { partials: { [lease]: partial } } })
  assert.equal((await beat()).partials, true)
  assert.equal("partial" in await api("jobs/job"), false)

  assert.equal((await during("job", () => beat("Reading the"))).partial, "Reading the")
  assert.equal((await during("job", () => beat("Reading the parser"))).partial, "Reading the parser")
  assert.equal((await api("state")).jobs.some(job => "partial" in job), false)
  await fixture("/stored")
  await beat("Reading the parser", [event("saved")])
  const stored = JSON.stringify(await fixture("/stored"))
  assert.match(stored, /saved/)
  assert.doesNotMatch(stored, /Reading the parser/, "only kept in memory")

  const whole = await during("job", () => beat(undefined, [event("Reading the parser now.")]))
  assert.deepEqual([whole.partial, whole.events.at(-1).summary], [undefined, "Reading the parser now."])

  await beat("x".repeat(20000) + "the end")
  const long = (await api("jobs/job")).partial
  assert.deepEqual([long.length, long.slice(-8)], [20000, "xthe end"])
  await beat("use token=abc123 and sk-live-12345678 here")
  assert.equal((await api("jobs/job")).partial, "use [REDACTED] and [REDACTED] here")
  for (const wrong of ["", 5, true, null, ["a"], { a: 1 }, { length: 5 }]) {
    await beat(wrong)
    assert.equal("partial" in await api("jobs/job"), false)
  }
  await beat("not mine", [], other.lease_id)
  assert.equal("partial" in await api("jobs/other"), false, "a worker only reports its own leases")

  await beat("Almost")
  await api("jobs/job", undefined, { user: "eve", status: 404 })
  const done = await during("job", () => one("complete", { lease_id, status: "review", report: "done" }))
  assert.deepEqual([done.status, done.partial], ["review", undefined])
})
