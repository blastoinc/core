import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "miniflare"
import { schema } from "./fixtures/direct.mjs"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

const [{ text: bundled }] = buildSync({ stdin: {
  contents: 'export { readJobDetail } from "./src/db/job_detail"; export { d1Store } from "./src/db/d1"',
  resolveDir: import.meta.dirname + "/..",
}, alias, bundle: true, format: "esm", write: false }).outputFiles
const { d1Store, readJobDetail } = await import("data:text/javascript;base64," + Buffer.from(bundled).toString("base64"))

const project = "team", task = "shared-id", key = [project, task]
const job = { task_id: task, status: "running", owner_user_id: "owner" }
const allowed = (row, scope) => row.owner_user_id === "owner" && scope === project

async function database(t) {
  const mf = new Miniflare({ modules: true, script: "export default {fetch() {return new Response(null)}}", d1Databases: ["DB"] })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database("DB")
  for (const statement of schema("d1").filter(sql => /core_(job|node|sync|object_chunks)/.test(sql))) await db.prepare(statement).run()
  return d1Store(db)
}

const running = (store, data) => store.run("INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,node_id,lease_id,created_at,updated_at,data) " +
  "VALUES (?,?,'owner','owner','running','node','new-lease',1,1,?)", [...key, data])

test("job detail restores ordered events, picks the matching lease, and follows the indexed fallbacks", async t => {
  const store = await database(t)
  const jobHash = "a".repeat(64), eventHash = "b".repeat(64)
  for (const [hash, value] of [[jobHash, job], [eventHash, { message: "first" }]]) {
    const text = JSON.stringify(value)
    for (const [part, data] of [text.slice(0, 8), text.slice(8)].entries())
      await store.run("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,?,?)", [hash, part, data])
  }
  await running(store, "chunks:" + jobHash + ":2")
  await store.run("INSERT INTO core_job_live (project_id,task_id,lease_id,partial,updated_at) VALUES (?,?,'old-lease','stale',1)", key)
  for (const [position, data] of [["002", '{"message":"later"}'], ["001", "chunks:" + eventHash + ":2"]]) {
    await store.run("INSERT INTO core_job_events (project_id,task_id,event_key,created_at,data) VALUES (?,?,?,1,?)", [...key, position, data])
  }
  await store.run("INSERT INTO core_job_archive (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,archived_at,data) " +
    "VALUES (?,?,'owner','owner','completed',1,1,1,?)", [...key, JSON.stringify({ ...job, status: "completed" })])

  const read = () => readJobDetail(store, ...key, allowed)
  const expectedEvents = [{ message: "first" }, { message: "later" }]
  assert.deepEqual(await read(), { source: "fleet", revision: "0", job: { ...job, events: expectedEvents } })
  await store.run("UPDATE core_job_live SET lease_id='new-lease',partial='new output' WHERE project_id=? AND task_id=?", key)
  assert.deepEqual((await read()).partial, { node_id: "node", lease_id: "new-lease", text: "new output" })
  assert.equal(await readJobDetail(store, ...key, () => false), null)

  const syncId = `${project}/${task}`
  for (const [id, scope] of [[syncId, project], [task, "default"]]) {
    await store.run("INSERT INTO core_sync_jobs (id,project_id,worker_id,owner_user_id,data) VALUES (?,?,'worker','owner',?)",
      [id, scope, JSON.stringify({ ...job, origin: scope })])
  }
  for (let start = 1; start <= 102; start += 34) {
    await store.atomic(Array.from({ length: 34 }, (_, index) => ({
      sql: "INSERT INTO core_sync_events (job_id,data) VALUES (?,?)", params: [syncId, JSON.stringify(start + index)],
    })))
  }
  const tombstone = { previous_status: "completed", owner_user_id: "owner", deleted: 2, expires: 1000 }
  await store.run("INSERT INTO core_job_tombstones (project_id,task_id,owner_user_id,expires_at,data) VALUES (?,?,'owner',1000,?)",
    [...key, JSON.stringify(tombstone)])
  await store.run("DELETE FROM core_jobs WHERE project_id=? AND task_id=?", key)
  assert.deepEqual(await read(), { source: "archive", revision: "0", job: { ...job, status: "completed", events: expectedEvents } })
  await store.run("DELETE FROM core_job_archive WHERE project_id=? AND task_id=?", key)
  assert.deepEqual(await read(), { source: "sync", id: syncId, revision: "0", job: { ...job, origin: project,
    events: Array.from({ length: 100 }, (_, index) => index + 3) } })
  await store.run("DELETE FROM core_sync_jobs WHERE id=?", [syncId])
  assert.deepEqual(await read(), { source: "tombstone", tombstone })
  assert.equal(await readJobDetail(store, project, "missing", allowed), null)
})

test("a replacement job cannot supply events under the former job's access check", async t => {
  const store = await database(t)
  await running(store, JSON.stringify(job))
  let raced = false
  const racing = {
    ...store,
    async query(sql, params) {
      if (sql.includes("FROM core_job_events") && !raced) {
        raced = true
        await store.atomic([
          { sql: "DELETE FROM core_jobs WHERE project_id=? AND task_id=?", params: key },
          { sql: "INSERT INTO core_jobs (project_id,task_id,tenant_id,owner_user_id,status,created_at,updated_at,data) " +
            "VALUES (?,?,'other','another-user','waiting',1,1,?)", params: [...key, JSON.stringify({ ...job, owner_user_id: "another-user" })] },
          { sql: "INSERT INTO core_job_events (project_id,task_id,event_key,created_at,data) VALUES (?,?,'001',1,'\"private\"')", params: key },
        ])
      }
      return store.query(sql, params)
    },
  }
  assert.equal(await readJobDetail(racing, ...key, allowed), null)
  assert.equal(raced, true)
})
