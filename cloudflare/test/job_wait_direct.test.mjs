import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync(new URL("../generated/blasto/program.wasm", import.meta.url)))
const { text } = buildSync({ entryPoints: ["src/db/job_waits.ts"], bundle: true, write: false, format: "esm", alias }).outputFiles[0]
const { DirectJobWaits } = await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))
const schema = readFileSync(new URL("../../migrations/d1/001_direct.sql", import.meta.url), "utf8")
const revision = job => createHash("sha256").update(JSON.stringify({ ...job, lease_expires_at: undefined })).digest("hex").slice(0, 20)

function setup(t, during = () => {}) {
  const db = new DatabaseSync(":memory:")
  db.exec(schema)
  t.after(() => db.close())
  let time = 10_000, held = 0, polls = 0
  const pauses = []
  const open = async () => {
    assert.equal(held++, 0)
    return {
      async query(sql, params) {
        polls++
        return db.prepare(sql).all(...params)
      },
      async close() { assert.equal(held--, 1) },
    }
  }
  const waits = new DirectJobWaits(poll => poll === 0 ? 500 : 1000, () => time, async ms => {
    assert.equal(held, 0, "the poll Store is closed while the request sleeps")
    pauses.push(ms)
    time += ms
    during(db, pauses.length)
  })
  const answer = (params, read) => waits.answer(new URLSearchParams(params), "job", open, async () => {
    assert.equal(held, 0, "the authorized read gets its own Store")
    return { response: read(), user: "u1" }
  })
  return { db, answer, pauses, polls: () => polls, now: () => time }
}

const addJob = (db, project) => db.prepare(`INSERT INTO core_jobs
  (project_id, task_id, tenant_id, owner_user_id, status, lease_id, created_at, updated_at, data)
  VALUES (?, 'job', 'core', 'u1', 'running', 'lease', 1, 1, '{}')`).run(project)

test("a quiet job checks access at the deadline without full reads on each poll", async t => {
  const job = { status: "running", lease_expires_at: 20 }
  const after = revision(job)
  let reads = 0, allowed = true
  const { db, answer, pauses, polls } = setup(t, (db, step) => {
    if (step === 1) db.exec("UPDATE core_jobs SET revision=1 WHERE project_id='unrelated'")
    if (step === 2) allowed = false
  })
  addJob(db, "project")
  addJob(db, "unrelated")
  const response = await answer({ project: "project", after, wait: "2" }, () => {
    reads++
    return allowed ? Response.json(job) : Response.json({ error: "forbidden" }, { status: 403 })
  })
  assert.equal(response.status, 403)
  assert.deepEqual(pauses, [500, 1000, 500])
  assert.equal(polls(), 3)
  assert.equal(reads, 2)
})

test("a lease renewal keeps the public revision and new live text ends the wait", async t => {
  let job = { status: "running", lease_expires_at: 20 }, reads = 0
  const after = revision(job)
  const { db, answer, pauses } = setup(t, (db, step) => {
    if (step === 1) {
      db.exec("UPDATE core_jobs SET revision=1, lease_expires_at=30000 WHERE project_id='default'")
      job = { ...job, lease_expires_at: 30 }
    } else {
      db.exec("INSERT INTO core_job_live (project_id, task_id, lease_id, partial, updated_at) VALUES ('default', 'job', 'lease', 'working', 2)")
      job = { ...job, partial: "working" }
    }
  })
  addJob(db, "default")
  const initial = await answer({}, () => Response.json(job))
  assert.match(after, /^[0-9a-f]{20}$/)
  assert.equal((await initial.json()).revision, after)
  const response = await answer({ after, wait: "5" }, () => { reads++; return Response.json(job) })
  assert.deepEqual(await response.json(), { ...job, revision: revision(job) })
  assert.deepEqual(pauses, [500, 1000])
  assert.equal(reads, 3)
})

test("an expired lease wakes its reader before the recovery clock writes", async t => {
  const job = { status: "running", partial: "work in progress", lease_expires_at: 11 }
  const { db, answer, pauses, now } = setup(t)
  addJob(db, "default")
  db.exec("UPDATE core_jobs SET lease_expires_at=11000 WHERE project_id='default'")
  const waiting = { status: "waiting" }
  const response = await answer({ after: revision(job), wait: "25" },
    () => Response.json(now() >= 11_000 ? waiting : job))
  assert.deepEqual(await response.json(), { ...waiting, revision: revision(waiting) })
  assert.deepEqual(pauses, [500, 1000])
  assert.equal(db.prepare("SELECT status FROM core_jobs WHERE project_id='default'").get().status, "running")
})

test("a non-default synced job wakes when its history changes", async t => {
  let job = { status: "running", events: [] }
  const after = revision(job)
  const { db, answer, pauses } = setup(t, db => {
    db.exec("INSERT INTO core_sync_events (job_id, data) VALUES ('project/job', '{}')")
    job = { ...job, events: [{}] }
  })
  db.exec("INSERT INTO core_sync_jobs (id, project_id, worker_id, owner_user_id, data) VALUES ('project/job', 'project', 'worker', 'u1', '{}')")
  const response = await answer({ project: "project", after, wait: "5" }, () => Response.json(job))
  assert.deepEqual(await response.json(), { ...job, revision: revision(job) })
  assert.deepEqual(pauses, [500])
})

test("moving a job to the archive or a tombstone wakes its reader", async t => {
  for (const status of ["review", "deleted"]) await t.test(status, async t => {
    let job = { status: "running" }
    const after = revision(job)
    const { db, answer, pauses } = setup(t, db => {
      if (status === "review") db.exec(`INSERT INTO core_job_archive SELECT *, 10500 FROM core_jobs WHERE project_id='default'`)
      else db.exec("INSERT INTO core_job_tombstones VALUES ('default', 'job', 'u1', 60000, '{}')")
      db.exec("DELETE FROM core_jobs WHERE project_id='default'")
      job = { status }
    })
    addJob(db, "default")
    const response = await answer({ after, wait: "5" }, () => Response.json(job))
    assert.deepEqual(await response.json(), { ...job, revision: revision(job) })
    assert.deepEqual(pauses, [500])
  })
})
