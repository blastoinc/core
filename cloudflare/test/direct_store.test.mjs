// One contract for both databases: Cloudflare D1 and MySQL 8 through Hyperdrive.
// The MySQL half runs when MYSQL_TEST_URL names a test database.
import assert from "node:assert/strict"
import { createServer } from "node:net"
import test from "node:test"
import { backends, schema, start, unique } from "./fixtures/direct.mjs"

// What both schemas must agree on: tables, columns, nullability, defaults, keys and indexes.
function shape(dialect) {
  const tables = {}
  const columns = list => list.split(",").map(name => name.trim()).join(",")
  for (const statement of schema(dialect)) {
    const index = statement.match(/^CREATE INDEX IF NOT EXISTS (\w+) ON (\w+) \((.+)\)$/)
    if (index) {
      tables[index[2]].indexes.push(index[1] + "(" + columns(index[3]) + ")")
      continue
    }
    const [, name, body = ""] = statement.match(/^CREATE TABLE IF NOT EXISTS (\w+) \((?:\n([\s\S]+)\n\))?/)
    const table = tables[name] = { columns: {}, key: "", unique: [], indexes: [], checks: [] }
    if (!body) continue // the legacy one-line tables
    for (const line of body.split("\n").map(line => line.trim().replace(/,$/, ""))) {
      let match
      if ((match = line.match(/^PRIMARY KEY \((.+)\)$/))) table.key = columns(match[1])
      else if ((match = line.match(/^CONSTRAINT (\w+) UNIQUE \((.+)\)$/))) table.unique.push(match[1] + "(" + columns(match[2]) + ")")
      else if ((match = line.match(/^KEY (\w+) \((.+)\)$/))) table.indexes.push(match[1] + "(" + columns(match[2]) + ")")
      else {
        const [, column, type, rest] = line.match(/^(\w+) (\w+)(?:\(\d+\))?(.*)$/)
        if (/PRIMARY KEY/.test(rest)) table.key = column
        const check = rest.match(/CONSTRAINT (\w+) CHECK \((.+)\)/)
        if (check) table.checks.push(check[1] + ":" + check[2])
        table.columns[column] = [
          /CHAR|TEXT/.test(type) ? "text" : "integer",
          // SQLite treats INTEGER PRIMARY KEY as required without saying so.
          /NOT NULL/.test(rest) || /AUTOINCREMENT/.test(rest) ? "required" : "optional",
          /AUTO_?INCREMENT/.test(rest) ? "counter" : "",
          rest.match(/DEFAULT (\S+)/)?.[1] ?? "",
        ].join(" ").trim()
      }
    }
  }
  for (const table of Object.values(tables)) table.indexes.sort()
  return tables
}

test("both migration sets describe the same schema", () => {
  const d1 = shape("d1"), mysql = shape("mysql")
  const direct = Object.keys(d1).filter(name => name.startsWith("core_"))
  assert.equal(direct.length, 54)
  assert.deepEqual(Object.keys(mysql), direct)
  for (const name of direct) assert.deepEqual(mysql[name], d1[name], name)
  for (const [name, table] of Object.entries(mysql)) {
    assert.ok(table.key, name + " has a primary key")
    assert.ok(Object.keys(table.columns).length <= 100, name + " fits D1's column limit")
  }
  // MySQL compares these keys byte for byte, as SQLite does. utf8mb4_bin would ignore trailing spaces.
  const tables = schema("mysql")
  assert.equal(tables.length, 54)
  for (const statement of tables) assert.match(statement, /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin$/)
  // D1 keeps the legacy storage tables that the Worker's storage settings already use.
  assert.deepEqual(Object.keys(d1).filter(name => !name.startsWith("core_")), ["foreman_state", "foreman_checkpoints", "foreman_health"])
})

for (const [backend, skip] of backends) test(backend, { skip }, async t => {
  const { call, ok, mf } = await start(t, backend)
  const guarded = async (name, revision = 0) =>
    ok("run", ["INSERT INTO core_locks (name, revision) VALUES (?, ?)", [name, revision]])
  const meta = async k => (await ok("query", ["SELECT v, revision FROM core_meta WHERE k=?", [k]]))[0]

  await t.test("the migrations apply to an empty database, and again", async () => {
    assert.equal(await ok("dialect"), backend)
    const count = backend === "d1"
      ? "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'core!_%' ESCAPE '!'"
      : "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'core!_%' ESCAPE '!'"
    assert.equal(Number((await ok("query", [count]))[0].n), 54)
    if (backend === "d1") {
      const db = await mf.getD1Database("DB")
      for (const statement of schema("d1")) await db.prepare(statement).run()
    } else await start(t, backend)
    assert.equal(Number((await ok("query", [count]))[0].n), 54)
  })

  await t.test("text, numbers and missing values come back as they went in", async () => {
    const k = unique("value"), text = "It's \"quoted\" \\ ñ 日本語 😀 % _ ? \n\ttab " + "x".repeat(100_000)
    await ok("run", ["INSERT INTO core_meta (k, v) VALUES (?, ?)", [k, text]])
    assert.deepEqual(await meta(k), { v: text, revision: 0 })
    const project_id = unique("project"), now = 1_800_000_000_123
    await ok("run", ["INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, node_id, created_at, updated_at, data) VALUES (?,?,?,?,?,?,?,?,?)",
      [project_id, "t1", "tenant", "owner", "queued", null, now, now, "{}"]])
    const [job] = await ok("query", ["SELECT node_id, lease_expires_at, created_at, revision FROM core_jobs WHERE project_id=?", [project_id]])
    assert.deepEqual(job, { node_id: null, lease_expires_at: null, created_at: now, revision: 0 })
  })

  await t.test("keys are compared exactly", async () => {
    const k = unique("Key")
    for (const variant of [k, k.toLowerCase(), k + " ", k + "é", k + "e\u0301"])
      await ok("run", ["INSERT INTO core_meta (k, v) VALUES (?, ?)", [variant, variant]])
    for (const variant of [k, k.toLowerCase(), k + " "]) assert.equal((await meta(variant)).v, variant)
    const rows = await ok("query", ["SELECT k FROM core_meta WHERE k IN (?, ?) ORDER BY k", [k.toLowerCase(), k]])
    assert.deepEqual(rows.map(row => row.k), [k, k.toLowerCase()])
  })

  await t.test("a second row with the same key is a conflict, not an outage", async () => {
    const k = unique("duplicate")
    await ok("run", ["INSERT INTO core_meta (k, v) VALUES (?, ?)", [k, "first"]])
    const again = await call("run", ["INSERT INTO core_meta (k, v) VALUES (?, ?)", [k, "second"]])
    assert.deepEqual([again.status, again.error, again.fault], [409, "conflict", "duplicate"])
    const batch = await call("atomic", [
      { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [k + "-other", "kept?"] },
      { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [k, "second"] }])
    assert.deepEqual([batch.status, batch.fault], [409, "duplicate"])
    assert.equal(await meta(k + "-other"), undefined)
    assert.equal((await meta(k)).v, "first")
    const unique_key = unique("dedupe")
    const outbox = id => ["INSERT INTO core_outbox (id, topic, dedupe_key, status, due_at, payload) VALUES (?,?,?,?,?,?)",
      [id, "jobs", unique_key, "pending", 1, "{}"]]
    await ok("run", outbox(unique_key + "-1"))
    assert.equal((await call("run", outbox(unique_key + "-2"))).fault, "duplicate")
  })

  await t.test("an atomic write applies every statement or none", async () => {
    const name = unique("atomic")
    await guarded(name)
    const results = await ok("atomic", [
      { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name, "one"] },
      { sql: "UPDATE core_meta SET v=? WHERE k=?", params: ["two", name], requireChanges: 1 },
      { lockGuard: [name, 0] }])
    assert.deepEqual(results.map(result => result.changes), [1, 1, 1])
    assert.deepEqual(await ok("atomic", []), [])

    // The lock moved to revision 1, so a writer that read revision 0 loses and leaves nothing behind.
    const stale = await call("atomic", [
      { sql: "UPDATE core_meta SET v=? WHERE k=?", params: ["three", name] },
      { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name + "-extra", "x"] },
      { lockGuard: [name, 0] }])
    assert.deepEqual([stale.status, stale.error, stale.fault, stale.retryAfter], [409, "conflict", "revision", null])
    assert.equal((await meta(name)).v, "two")
    assert.equal(await meta(name + "-extra"), undefined)

    // The check also fails when a statement changes more or fewer rows than it must.
    for (const requireChanges of [0, 2]) {
      const wrong = await call("atomic", [
        { sql: "UPDATE core_meta SET v=? WHERE k=?", params: ["four", name], requireChanges },
        { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name + "-extra", "x"] }])
      assert.equal(wrong.fault, "revision", String(requireChanges))
    }
    const none = await ok("atomic", [{ sql: "UPDATE core_meta SET v=? WHERE k=?", params: ["five", name + "-absent"], requireChanges: 0 }])
    assert.equal(none[0].changes, 0)
    assert.equal((await meta(name)).v, "two")
    assert.equal(await meta(name + "-extra"), undefined)
    // A failed write leaves the guard table empty.
    assert.equal(Number((await ok("query", ["SELECT COUNT(*) AS n FROM core_tx_guard"]))[0].n), 0)
  })

  await t.test("the portable statements behave the same", async () => {
    const k = unique("setting"), key = { scope: "user", owner_id: "u1", k }
    const read = async () => (await ok("query", ["SELECT value, revision FROM core_settings WHERE scope=? AND owner_id=? AND k=?", Object.values(key)]))[0]
    await ok("atomic", [{ upsert: ["core_settings", ["scope", "owner_id", "k"], { ...key, value: "1" }] }])
    await ok("atomic", [{ upsert: ["core_settings", ["scope", "owner_id", "k"], { ...key, value: "2" }] }])
    assert.deepEqual(await read(), { value: "2", revision: 0 })
    await ok("atomic", [{ insertIfAbsent: ["core_settings", ["scope", "owner_id", "k"], { ...key, value: "3" }] }])
    assert.equal((await read()).value, "2")
    // A row that is nothing but its key can be written twice.
    for (let i = 0; i < 2; i++) await ok("atomic", [{ upsert: ["core_changes", ["project_id"], { project_id: k, revision: i }] }])

    // A table whose primary key is a counter is keyed by its unique key. A repeat is absorbed, not doubled.
    const event = data => ({ project_id: k, task_id: "t1", event_key: "started", created_at: 1, data })
    const events = ["project_id", "task_id", "event_key"]
    await ok("atomic", [{ insertIfAbsent: ["core_job_events", events, event("first")] }])
    await ok("atomic", [{ insertIfAbsent: ["core_job_events", events, event("ignored")] }])
    assert.deepEqual(await ok("query", ["SELECT data FROM core_job_events WHERE project_id=?", [k]]), [{ data: "first" }])
    await ok("atomic", [{ upsert: ["core_job_events", events, event("second")] }])
    assert.deepEqual(await ok("query", ["SELECT data FROM core_job_events WHERE project_id=?", [k]]), [{ data: "second" }])

    // Tables with two unique keys are refused, because the databases would disagree on a clash of the second key.
    const tables = shape(backend)
    const two = Object.keys(tables).filter(name => tables[name].unique.length && !/counter/.test(tables[name].columns[tables[name].key] ?? ""))
    assert.deepEqual(two, ["core_trust_leases", "core_outbox"])
    assert.deepEqual(await ok("twoUniqueKeys", Object.keys(tables)), two)
    for (const table of two) for (const builder of ["upsert", "insertIfAbsent"])
      assert.equal((await call("atomic", [{ [builder]: [table, ["id"], { id: k }] }])).error, "range", builder + " " + table)

    await ok("atomic", [{ revise: ["core_settings", { value: "4" }, key, 0] }])
    assert.deepEqual(await read(), { value: "4", revision: 1 })
    // Writing the value that is already there still counts, because the revision moves.
    await ok("atomic", [{ revise: ["core_settings", { value: "4" }, key, 1] }])
    assert.equal((await call("atomic", [{ revise: ["core_settings", { value: "5" }, key, 1] }])).fault, "revision")
    assert.deepEqual(await read(), { value: "4", revision: 2 })
  })

  await t.test("limits are refused before anything is written", async t => {
    if (backend !== "d1") return t.skip("D1 limits")
    const k = unique("limit")
    const many = await call("query", ["SELECT " + Array(101).fill("?").join("+") + " AS n", Array(101).fill(1)])
    assert.deepEqual([many.status, many.error], [400, "range"])
    assert.equal((await ok("query", ["SELECT " + Array(100).fill("?").join("+") + " AS n", Array(100).fill(1)]))[0].n, 100)
    const insert = i => ({ sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [k + "-" + i, "x"] })
    const count = async () => Number((await ok("query", ["SELECT COUNT(*) AS n FROM core_meta WHERE k LIKE ?", [k + "-%"]]))[0].n)
    assert.equal((await call("atomic", Array.from({ length: 101 }, (_, i) => insert(i)))).error, "range")
    // A guard is a statement too: 51 checked writes need 102.
    assert.equal((await call("atomic", Array.from({ length: 51 }, (_, i) => ({ ...insert(i), requireChanges: 1 })))).error, "range")
    assert.equal(await count(), 0)
    await ok("atomic", Array.from({ length: 100 }, (_, i) => insert(i)))
    assert.equal(await count(), 100)
  })

  await t.test("a transaction reads, locks and writes on one connection", async t => {
    const name = unique("transaction")
    await guarded(name)
    if (backend === "d1") {
      assert.equal((await call("locked", { name })).error, "range")
      return t.skip("D1 has no interactive transactions")
    }
    assert.equal(await ok("locked", { name }), 1)
    assert.equal((await call("abandoned", { name })).fault, "revision")
    assert.equal(await meta(name), undefined)
    // Catching the failed write does not save the half that was applied.
    assert.equal((await call("caught", { name })).fault, "revision")
    assert.equal(await meta(name), undefined)
    assert.equal((await call("caught", { name, single: true })).fault, "duplicate")
    assert.equal(await meta(name), undefined)
    // A second write started before the first has finished is refused whole.
    const both = await ok("overlap", { name })
    assert.deepEqual(both, ["saved", "a MySQL transaction is already open on this connection"])
    assert.deepEqual([(await meta(name + ":a"))?.v, await meta(name + ":b")], ["1", undefined])
    // Nor does a single statement join a transaction that is open: it would report success and be undone with it.
    assert.deepEqual(await ok("beside", { name }), ["duplicate", ...Array(2).fill("a MySQL transaction is already open on this connection")])
    assert.equal(await meta(name + ":beside"), undefined)
    // The connection is usable again after the rollback.
    assert.equal(await ok("locked", { name }), 2)
  })
})

const unavailable = (answer, why) =>
  assert.deepEqual([answer.status, answer.error, answer.retryAfter], [503, "storage_unavailable", "5"], why)

test("BLASTO_DATABASE selects the database and nothing replaces it", async t => {
  // A MySQL address that drops every connection.
  const server = createServer(socket => socket.destroy()).listen(0, "127.0.0.1")
  t.after(() => server.close())
  await new Promise(resolve => server.once("listening", resolve))
  const dead = "mysql://blasto:unused@127.0.0.1:" + server.address().port + "/core"
  // D1 is bound and migrated in every case below.
  for (const BLASTO_DATABASE of [undefined, "", "sqlite", "D1", "mysql", "hyperdrive"])
    unavailable(await (await start(t, "d1", { bindings: { BLASTO_DATABASE } })).call("dialect"), "BLASTO_DATABASE=" + BLASTO_DATABASE)
  // The selected database has no binding. Core does not fall back to the one that has.
  unavailable(await (await start(t, "d1", { bindings: { BLASTO_DATABASE: "hyperdrive_mysql" }, hyperdrive: null })).call("dialect"), "no Hyperdrive binding")
  unavailable(await (await start(t, "d1", { d1: false, hyperdrive: dead })).call("dialect"), "no D1 binding")

  // MySQL is selected and unreachable. D1 must stay unused.
  const { call, mf } = await start(t, "d1", { bindings: { BLASTO_DATABASE: "hyperdrive_mysql" }, hyperdrive: dead })
  unavailable(await call("run", ["INSERT INTO core_meta (k, v) VALUES (?, ?)", ["fallback", "x"]]), "unreachable MySQL")
  const db = await mf.getD1Database("DB")
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM core_meta").first()).n, 0)
})

test("a database serves only the backend it recorded at cutover", async t => {
  const fresh = await start(t, "d1")
  const db = await fresh.mf.getD1Database("DB")
  const record = value => db.prepare("INSERT INTO core_settings (scope, owner_id, k, value) VALUES ('global', '', 'storage_backend', ?) " +
    "ON CONFLICT(scope, owner_id, k) DO UPDATE SET value=excluded.value").bind(JSON.stringify(value)).run()
  await record("mysql")
  unavailable(await fresh.call("dialect"), "recorded mysql")
  unavailable(await fresh.call("query", ["SELECT 1 AS n"]), "recorded mysql, second request")
  await record("d1")
  assert.equal(await fresh.ok("dialect"), "d1")
})

test("MySQL serves when it recorded itself", { skip: backends[1][1] }, async t => {
  // The test database is shared with other suites, so only the matching record is written to it.
  const { ok } = await start(t, "mysql")
  await ok("atomic", [{ upsert: ["core_settings", ["scope", "owner_id", "k"],
    { scope: "global", owner_id: "", k: "storage_backend", value: JSON.stringify("mysql") }] }])
  assert.equal(await (await start(t, "mysql")).ok("dialect"), "mysql")
  // Both databases are bound here. The selection alone decides which one answers.
  assert.equal(await (await start(t, "d1")).ok("dialect"), "d1")
})
