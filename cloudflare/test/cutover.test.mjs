// The first step of the move out of the Durable Object, run against the real Worker: freeze, back
// up, copy, verify and thaw, driven by scripts/migrate-to-mysql.mjs. On MySQL this file writes rows
// with fixed keys, so it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import { createDecipheriv, createHash, hkdfSync } from "node:crypto"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { migrate, options } from "../../scripts/migrate-to-mysql.mjs"
import { backends, bundle as script, schema, secret, url } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"
import { Miniflare } from "./licensed.mjs"

async function core(t, backend, bindings = {}) {
  const mf = new Miniflare({
    script: script(), modules: true, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    // A binding set to null is left out.
    bindings: Object.fromEntries(Object.entries({ CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: backend === "mysql" ? "hyperdrive_mysql" : "d1",
      CORE_MIGRATION_SECRET: secret, ...bindings }).filter(([, value]) => value !== null)),
    d1Databases: ["DB"], r2Buckets: ["STORAGE_BUCKET"], ...(backend === "mysql" ? { hyperdrives: { HYPERDRIVE: url } } : {}),
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database("DB")
  let sql
  if (backend === "mysql") {
    const { createConnection } = await import("mysql2/promise")
    const connection = await createConnection(url)
    t.after(() => connection.end())
    for (const statement of schema("mysql")) await connection.query(statement)
    sql = async (text, params = []) => (await connection.query(text, params))[0]
  } else {
    for (const statement of schema("d1")) await db.prepare(statement).run()
    // Asked for each time: a restart of the Worker makes the earlier handle unusable.
    sql = async (text, params = []) => (await (await mf.getD1Database("DB")).prepare(text).bind(...params).all()).results
  }
  const send = async (path, { method = "GET", body, headers = {} } = {}) => {
    const response = await mf.dispatchFetch("https://core.test" + path, { method, body: body && JSON.stringify(body),
      headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json", ...headers } })
    return { status: response.status, retry: response.headers.get("Retry-After"), body: await response.json().catch(() => null) }
  }
  const call = (method, step, body, key = secret) =>
    send("/api/migration/" + step, { method, body: method === "POST" ? body ?? {} : undefined, headers: { "X-Blasto-Migration-Secret": key } })
  const run = async (...args) => {
    const lines = []
    return { code: await migrate(options(["--target", backend, ...args]), call, { log: line => lines.push(line), wait: () => sleep(20) }), lines }
  }
  return { mf, send, call, run, sql }
}

test("the migration routes do not exist without a secret", async t => {
  const { call, send } = await core(t, "d1", { CORE_MIGRATION_SECRET: null })
  assert.equal((await call("GET", "status")).status, 404)
  assert.equal((await call("POST", "freeze")).status, 404)
  assert.equal((await send("/api/capabilities")).status, 200)
  // A short secret is no secret.
  const short = await core(t, "d1", { CORE_MIGRATION_SECRET: "short" })
  assert.equal((await short.call("GET", "status", undefined, "short")).status, 404)
})

for (const [backend, skip] of backends) test("legacy checkpoint contents and history copy to " + backend, { skip }, async t => {
  const { mf, send, sql, run, call } = await core(t, backend)
  for (const table of [...TABLES, "core_node_live", "core_job_live"]) await sql("DELETE FROM " + table)
  const config = await send("/api/storage/config", { method: "PUT", body: { database: "d1", objects: "local" } })
  assert.equal(config.status, 200, JSON.stringify(config.body))
  const save = text => send("/api/state/checkpoints", { method: "POST", body: { scope_id: "portable", context_summary: text } })
  const older = await save("Older checkpoint"), newer = await save("Current checkpoint")
  assert.deepEqual([older.status, newer.status], [200, 200])
  const source = await mf.getD1Database("DB")
  const held = await source.prepare("SELECT data FROM foreman_checkpoints WHERE id=?").bind(newer.body.id).first()
  await source.prepare("DELETE FROM foreman_checkpoints WHERE id=?").bind(newer.body.id).run()
  assert.equal((await call("POST", "plan")).status, 409)
  await source.prepare("INSERT INTO foreman_checkpoints (id,data) VALUES (?,?)").bind(newer.body.id, held.data).run()
  const moved = await run()
  assert.equal(moved.code, 0, moved.lines.join("\n"))
  const rows = await sql("SELECT id,owner_user_id,scope_id,data FROM core_checkpoints ORDER BY owner_user_id")
  assert.deepEqual(rows.map(row => [row.id, row.owner_user_id, row.scope_id, JSON.parse(row.data).record.payload.context_summary]),
    [[older.body.id, "", "portable", "Older checkpoint"], [newer.body.id, "owner", "portable", "Current checkpoint"]])
  assert.deepEqual(await sql("SELECT owner_user_id,scope_id,checkpoint_id FROM core_checkpoint_heads"),
    [{ owner_user_id: "owner", scope_id: "portable", checkpoint_id: newer.body.id }])
  const bucket = await mf.getR2Bucket("STORAGE_BUCKET"), names = await bucket.list({ prefix: "cutover/" })
  const prefix = names.objects.find(object => object.key.endsWith("/manifest.json")).key
  const manifest = await (await bucket.get(prefix)).json()
  assert.equal(manifest.tables.foreman_checkpoints.rows, 2)
})

for (const [backend, skip] of backends) test("freeze, copy, verify and thaw on " + backend, { skip }, async t => {
  const { mf, send, call, run, sql } = await core(t, backend)
  // The move fills an empty database. The MySQL test database is shared, so it is emptied first.
  for (const table of [...TABLES, "core_node_live", "core_job_live"]) await sql("DELETE FROM " + table)
  // Something of every kind to move: a job with a dependency, a checkpoint, a setting, a stored file.
  assert.equal((await send("/api/tasks/submit", { method: "POST", body: { id: "cut-1", spec: "Write the report" } })).status, 200)
  assert.equal((await send("/api/tasks/submit?project=default", { method: "POST", body: { id: "cut-2", spec: "Check it ñ 😀", depends_on: ["cut-1"] } })).status, 200)
  assert.equal((await send("/api/state/checkpoints", { method: "POST", body: { scope_id: "cut-scope", context_summary: "so far" } })).status, 200)
  // Commands queued for a worker that reports in by itself. They are delivered in the order they were given.
  assert.equal((await send("/api/sync/heartbeat", { method: "POST", body: { project: "default", worker: "cut-sync", heartbeat: new Date().toISOString(),
    ack: [], events: [], state: { providers: {}, jobs: [] } } })).status, 200)
  const limits = [5, 3, 8, 1, 7, 2, 6, 4]
  for (const max_jobs of limits) assert.equal((await send("/api/control", { method: "POST", body: { action: "max_jobs", max_jobs } })).status, 200)
  const file = await mf.dispatchFetch("https://core.test/api/files/notes.bin", { method: "PUT", body: new Uint8Array([0xff, 0, 0x80, 0x41]),
    headers: { Authorization: "Bearer admin-token" } })
  assert.equal(file.status, 200, await file.text())

  await t.test("only the holder of the secret gets in", async () => {
    assert.equal((await call("GET", "status", undefined, "wrong".padEnd(40, "x"))).status, 403)
    assert.equal((await send("/api/migration/status")).status, 403)
    const { status, body } = await call("GET", "status")
    // The alarm that sets up the database may be at work, and counts as work in flight.
    assert.deepEqual([status, body.frozen, typeof body.in_flight, body.backup], [200, false, "number", true])
    assert.equal((await call("POST", "copy")).status, 409)
    assert.equal((await call("POST", "nothing")).status, 404)
  })

  await t.test("the script refuses the wrong database", async () => {
    const other = backend === "mysql" ? "d1" : "mysql"
    const lines = []
    await assert.rejects(migrate(options(["--target", other]), call, { log: line => lines.push(line) }), /Nothing was changed/)
    assert.equal((await call("GET", "status")).body.frozen, false)
    assert.deepEqual(await run("--reverse"), { code: 2, lines: (await run("--reverse")).lines })
    assert.throws(() => options(["--secret", "x"]), /Unknown option/)
  })

  await t.test("a dry run shows the move and changes nothing", async () => {
    const { code, lines } = await run("--dry-run")
    assert.equal(code, 0)
    assert.match(lines.join("\n"), /Rows to move: \d+\n(.*\n)*  core_jobs: 2\n/)
    assert.equal((await call("GET", "status")).body.frozen, false)
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_jobs WHERE task_id IN ('cut-1','cut-2')"))[0].n, 0)
    await assert.rejects(run("--resume"), /not frozen/)
  })

  await t.test("the move freezes Core, backs it up, copies and verifies", async () => {
    const { code, lines } = await run()
    assert.equal(code, 0, lines.join("\n"))
    assert.match(lines.join("\n"), /Core is frozen/)
    assert.match(lines.join("\n"), /Verified: \d+ rows match/)
    const jobs = await sql("SELECT task_id, status, data FROM core_jobs WHERE task_id IN ('cut-1','cut-2') ORDER BY task_id")
    assert.deepEqual(jobs.map(job => [job.task_id, JSON.parse(job.data).prompt]), [["cut-1", "Write the report"], ["cut-2", "Check it ñ 😀"]])
    assert.deepEqual(await sql("SELECT depends_on FROM core_job_dependencies WHERE task_id='cut-2'"), [{ depends_on: "cut-1" }])
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_checkpoint_heads WHERE scope_id='cut-scope'"))[0].n, 1)
    const [object] = await sql("SELECT size_bytes, sha256 FROM core_objects WHERE object_key LIKE '%/notes.bin'")
    assert.deepEqual([Number(object.size_bytes), object.sha256], [4, createHash("sha256").update(Buffer.from([0xff, 0, 0x80, 0x41])).digest("hex")])
    const queued = await sql("SELECT data FROM core_worker_commands WHERE worker_id='cut-sync' ORDER BY seq")
    assert.deepEqual(queued.map(row => JSON.parse(row.data).max_jobs), limits)
    // The database knows it was filled from a frozen Durable Object, and which one.
    const [state] = await sql("SELECT v FROM core_meta WHERE k='cutover'")
    assert.equal(JSON.parse(state.v).frozen, true)
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_meta WHERE k='legacy_object_id'"))[0].n, 1)
  })

  await t.test("a frozen Core refuses everything but the move", async () => {
    for (const [path, request] of [["/api/state", {}], ["/api/tasks/submit", { method: "POST", body: { spec: "late" } }],
      ["/api/nodes/heartbeat", { method: "POST", body: {} }], ["/api/jobs/cut-1", {}], ["/", {}]]) {
      const answer = await send(path, request)
      assert.deepEqual([answer.status, answer.retry, answer.body], [503, "30", { error: "frozen" }], path)
    }
    assert.equal((await call("GET", "status")).body.frozen, true)
  })

  await t.test("the backup can be read with the secret", async () => {
    const bucket = await mf.getR2Bucket("STORAGE_BUCKET"), { objects } = await bucket.list({ prefix: "cutover/" })
    const manifestKey = objects.map(object => object.key).find(key => key.endsWith("/manifest.json"))
    const manifest = await (await bucket.get(manifestKey)).json()
    assert.deepEqual([manifest.version, manifest.cipher, manifest.kdf], [1, "AES-256-GCM", "HKDF-SHA-256"])
    const names = ["fleet", "credentials", "workers", "jobs", "events", "pending", "cutover_live", "kv"]
    if (manifest.tables.foreman_checkpoints) names.push("foreman_checkpoints")
    assert.deepEqual(Object.keys(manifest.tables), names)
    const read = async manifest => {
      const key = Buffer.from(hkdfSync("sha256", secret, Buffer.from(manifest.salt, "base64"), manifest.info, 32))
      let lines = []
      for (const entry of manifest.files) {
        const sealed = Buffer.from(await (await bucket.get(entry.key)).arrayBuffer())
        const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12))
        decipher.setAuthTag(sealed.subarray(sealed.length - 16))
        const plain = Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()])
        assert.equal(createHash("sha256").update(plain).digest("hex"), entry.sha256)
        // The stored text holds no secret in the clear.
        assert.ok(!sealed.includes("Write the report"))
        lines = lines.concat(plain.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line)))
      }
      return lines
    }
    const lines = await read(manifest)
    for (const [table, described] of Object.entries(manifest.tables)) {
      const mine = lines.filter(line => line.table === table)
      assert.equal(mine.length, described.rows, table)
      assert.equal(createHash("sha256").update(mine.map(line => JSON.stringify(line) + "\n").join("")).digest("hex"), described.sha256, table)
    }
    assert.ok(lines.some(line => line.table === "fleet" && line.row.data.includes("Write the report")))
    assert.ok(lines.some(line => line.table === "kv" && line.row.key.endsWith("/notes.bin:000000")))

    // A second export has a key of its own. It writes beside the first and replaces only the list of files,
    // so the first can still be read with the list that named it, as it could if the second had failed midway.
    assert.equal((await call("POST", "export")).status, 200)
    const second = await (await bucket.get(manifestKey)).json()
    assert.notEqual(second.attempt, manifest.attempt)
    assert.notEqual(second.salt, manifest.salt)
    assert.ok(second.files.every(entry => !manifest.files.some(first => first.key === entry.key)))
    assert.deepEqual(await read(manifest), lines)
    assert.deepEqual(await read(second), lines)
  })

  // What is kept lives in the Durable Object's own storage, the same for both databases. Miniflare leaves the
  // Hyperdrive proxy of a restarted Worker open, and the test process could not end, so this runs on D1.
  await t.test("what was only in memory outlasts a restart of the Durable Object", { skip: backend === "mysql" && "restart is tested on D1" }, async () => {
    const before = (await call("POST", "plan")).body
    assert.equal(before.tables.core_node_live, 1)
    assert.deepEqual(await sql("SELECT node_id FROM core_node_live"), [{ node_id: "sync:cut-sync" }])
    // The same Worker, started again: the memory of the Durable Object is gone, and its storage is not.
    await mf.restart()
    const after = (await call("POST", "plan")).body
    assert.deepEqual([after.frozen, after.total, after.tables], [true, before.total, before.tables])
    assert.equal((await run("--verify")).code, 0)
  })

  await t.test("a row to start at is a whole number within the move", async () => {
    const { total } = (await call("POST", "plan")).body
    for (const from of [-1, 1.5, "3", null, total + 1]) for (const step of ["copy", "verify"])
      assert.deepEqual(await call("POST", step, { from }), { status: 400, retry: null, body: { error: "invalid_cursor" } })
    assert.deepEqual((await call("POST", "copy", { from: total })).body, { next: total, total, done: true })
  })

  await t.test("progress written down for another freeze is not trusted", async () => {
    // An earlier run saved that the backup was written and where the copy was. Core was thawed and frozen again since.
    const calls = [], now = (await call("GET", "status")).body.frozen_at
    const counted = (method, step, body) => (calls.push(step), call(method, step, body))
    const moved = saved => {
      let kept = saved
      return migrate(options(["--target", backend, "--resume"]), counted, { log: () => {}, wait: () => sleep(20),
        state: { read: () => kept, write: next => { kept = next }, clear: () => { kept = null } } })
    }
    assert.equal(await moved({ frozen_at: now - 1, total: 1, next: 1, backup: true }), 0)
    assert.ok(calls.includes("export"), calls.join(" "))
    calls.length = 0
    assert.equal(await moved({ frozen_at: now, total: 1, next: 1, backup: true }), 0)
    assert.ok(!calls.includes("export") && calls.includes("copy"), calls.join(" "))
  })

  await t.test("a stopped move continues, and a difference is found", async () => {
    assert.equal((await run("--resume", "--skip-backup")).code, 0)
    assert.equal((await run("--verify")).code, 0)
    await sql("UPDATE core_jobs SET status='tampered' WHERE task_id='cut-1'")
    const broken = await run("--verify")
    assert.equal(broken.code, 1)
    assert.match(broken.lines.join("\n"), /Differs: core_jobs \["default","cut-1"\]/)
    await sql("DELETE FROM core_jobs WHERE task_id='cut-2'")
    assert.match((await run("--verify")).lines.join("\n"), /Missing rows: core_jobs/)
    // Copying again repairs both.
    assert.equal((await run("--resume", "--skip-backup")).code, 0)
  })

  await t.test("a thaw puts Core back to work", async () => {
    assert.equal((await run("--unfreeze")).code, 0)
    assert.equal((await call("GET", "status")).body.frozen, false)
    assert.equal((await send("/api/tasks/submit", { method: "POST", body: { id: "cut-3", spec: "After the thaw" } })).status, 200)
    assert.equal((await send("/api/jobs/cut-3")).body.prompt, "After the thaw")
    // The next move takes the new job along.
    const again = await run("--skip-backup")
    assert.equal(again.code, 0, again.lines.join("\n"))
    assert.equal((await sql("SELECT COUNT(*) AS n FROM core_jobs WHERE task_id='cut-3'"))[0].n, 1)
    // The test ends frozen: the move waited for the alarm the thaw started, and no new one runs.
  })
})
