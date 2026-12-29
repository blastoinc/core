// One request's view of Core's state on the direct store: loading only the sections a route needs,
// writing back only the rows that changed, and losing cleanly to a request that got there first.
// On MySQL this file reads whole tables, so it runs on its own, not beside the other database tests.
import assert from "node:assert/strict"
import test from "node:test"
import { backends, start } from "./fixtures/direct.mjs"
import { source, TABLES } from "./fixtures/legacy_source.mjs"

const TOGETHER = { jobs: "doc:queues", workspaceHomes: "doc:workspaces", tenant_users: "cred:users" }
/** Every section the sample state fills. */
const sections = input => [...new Set([
  ...Object.keys(input.doc).map(field => TOGETHER[field] ?? "doc:" + field),
  ...Object.entries(input.credentials).filter(([, value]) => value !== null).map(([key]) => "cred:" + key),
])]

for (const [backend, skip] of backends) test("request-scoped state on " + backend, { skip }, async t => {
  const { ok, call } = await start(t, backend), input = source(), all = sections(input)
  for (const table of [...TABLES, "core_locks"]) await ok("run", ["DELETE FROM " + table])
  await ok("legacyWrite", { source: input })
  const rows = (sql, params = []) => ok("query", [sql, params])
  const job = async (project, task) => (await rows("SELECT * FROM core_jobs WHERE project_id=? AND task_id=?", [project, task]))[0]
  const events = async task => (await rows("SELECT event_key, data FROM core_job_events WHERE project_id=? AND task_id=? ORDER BY event_key", ["default", task]))
    .map(row => [Number(row.event_key), JSON.parse(row.data).n ?? JSON.parse(row.data).type])
  const write = input => ok("unitWrite", input)
  const lost = async (input, fault = "revision") => {
    const answer = await call("unitWrite", input)
    assert.deepEqual([answer.status, answer.error, answer.fault], [409, "conflict", fault], JSON.stringify(answer))
  }

  await t.test("state read from the tables is the state that was written", async () => {
    const read = await ok("unitRead", { sections: all })
    // The fleet document comes back in the shape the fleet logic expects.
    assert.deepEqual(read.doc.queues.default.t1, input.doc.queues.default.t1)
    assert.deepEqual(Object.keys(read.doc.queues.default), ["t1", "t2", "t9"])
    assert.deepEqual(read.doc.queues.empty, {})
    assert.equal(read.doc.jobs, undefined)
    assert.deepEqual(read.doc.nodes, input.doc.nodes)
    assert.deepEqual(read.doc.trust, input.doc.trust)
    assert.deepEqual(read.doc.intake, input.doc.intake)
    assert.deepEqual(read.doc.schedule_runs, input.doc.schedule_runs)
    assert.deepEqual(read.doc.recoveries, input.doc.recoveries)
    assert.deepEqual(read.doc.project_shares, input.doc.project_shares)
    assert.deepEqual(read.doc.tenant_users, input.doc.tenant_users)
    assert.deepEqual(read.doc.file_secrets, input.doc.file_secrets)
    assert.deepEqual([read.doc.workspaces, read.doc.workspaceHomes], [{ w1: input.doc.workspaces.w1 }, { w1: "n1", lost: "n1", w2: "n2" }])
    for (const [key, value] of Object.entries(input.credentials)) assert.deepEqual(read.credentials[key] ?? null, value, key)

    // Mapping it again gives the rows that are stored, so a commit with no change writes nothing.
    const state = { tenant: input.tenant, doc: read.doc, credentials: read.credentials }
    const shown = async source => Object.fromEntries((await ok("legacyRows", { source })).rows
      .filter(item => !/^(base|table:|kv:)/.test(item.section))
      .map(item => [item.table + " " + JSON.stringify(Object.values(item.row).slice(0, 3)), item.sealed ? { ...item.row, value: "" } : item.row]))
    assert.deepEqual(await shown(state), await shown({ ...input, kv: {}, workers: [], jobs: [], events: [], pending: [] }))
    assert.deepEqual(await write({ sections: all, put: { owner: input.credentials.owner } }), { statements: 0 })
  })

  await t.test("a commit writes only the rows that changed", async () => {
    const before = await job("web", "t1")
    assert.deepEqual(await write({ sections: ["doc:queues"], set: [[["queues", "web", "t1", "status"], "running"]] }), { statements: 1 })
    const after = await job("web", "t1")
    assert.deepEqual([after.status, Number(after.revision), Number(after.created_at)], ["running", Number(before.revision) + 1, Number(before.created_at)])
    assert.ok(Number(after.updated_at) > 1_700_000_000_000)
    assert.equal(Number((await job("default", "t1")).revision), 0)

    // A new job takes its place behind the others. Its empty list of events stays a list.
    assert.deepEqual(await write({ sections: ["doc:queues"], set: [[["queues", "web", "t7"], { status: "waiting", depends_on: ["t1"], events: [] }]] }), { statements: 2 })
    const fresh = await job("web", "t7")
    assert.ok(Number(fresh.created_at) > Number(after.created_at) && fresh.finished_at === null)
    assert.deepEqual((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.web.t7, { status: "waiting", depends_on: ["t1"], events: [] })
    assert.deepEqual(await rows("SELECT depends_on FROM core_job_dependencies WHERE project_id=? AND task_id=?", ["web", "t7"]), [{ depends_on: "t1" }])
    assert.deepEqual(await write({ sections: ["doc:queues"], remove: [["queues", "web", "t7"]] }), { statements: 2 })
    assert.equal(await job("web", "t7"), undefined)
    assert.deepEqual(await rows("SELECT depends_on FROM core_job_dependencies WHERE task_id=?", ["t7"]), [])
  })

  await t.test("a list grows at the end and shrinks from the front", async () => {
    const list = (...items) => [[["queues", "default", "t1", "events"], items.map(n => ({ n }))]]
    await write({ sections: ["doc:queues"], set: list(0, 1) })
    const keys = (await events("t1")).map(([key]) => key)
    // Only the new event is written. The job's own columns stay, and its revision moves on, since it gained an event.
    const before = await job("default", "t1")
    assert.deepEqual(await write({ sections: ["doc:queues"], set: list(0, 1, 2) }), { statements: 2 })
    assert.deepEqual(await events("t1"), [[keys[0], 0], [keys[1], 1], [keys[1] + 1, 2]])
    // A window that slides keeps the rows it shares.
    assert.deepEqual(await write({ sections: ["doc:queues"], set: list(1, 2, 3, 4) }), { statements: 3 })
    assert.deepEqual(await events("t1"), [[keys[1], 1], [keys[1] + 1, 2], [keys[1] + 2, 3], [keys[1] + 3, 4]])
    const after = await job("default", "t1")
    assert.deepEqual([after.data, Number(after.revision)], [before.data, Number(before.revision) + 2])
    // Trimming alone asks nothing of the job.
    assert.deepEqual(await write({ sections: ["doc:queues"], set: list(3, 4) }), { statements: 1 })
    assert.equal(Number((await job("default", "t1")).revision), Number(after.revision))
    // 150 events arrive at once: more than one statement holds.
    await write({ sections: ["doc:queues"], set: list(...Array.from({ length: 150 }, (_, n) => n + 100)) })
    assert.deepEqual((await events("t1")).map(([, n]) => n), Array.from({ length: 150 }, (_, n) => n + 100))
    await write({ sections: ["doc:queues"], set: list() })
    assert.deepEqual(await events("t1"), [])
    assert.deepEqual((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.default.t1.events, [])

    // The audit trail of one user grows without touching anyone else's.
    const audit = () => rows("SELECT user_id, kind, data FROM core_audit ORDER BY id")
    const trail = input.doc.trust["u:u1"].audit
    assert.deepEqual(await write({ sections: ["doc:trust"], set: [[["trust", "u:u1", "audit"], [...trail, { id: "a3" }]]] }), { statements: 2 })
    assert.deepEqual((await audit()).map(row => [row.user_id, row.kind, JSON.parse(row.data).id ?? JSON.parse(row.data).event]),
      [["u1", "trust", "a1"], ["u1", "trust", "a2"], ["", "sso", "login"], ["u1", "trust", "a3"]])
    assert.deepEqual((await ok("unitRead", { sections: ["doc:trust"] })).doc.trust["u:u1"].audit, [...trail, { id: "a3" }])
  })

  await t.test("credentials are saved, changed and removed by key", async () => {
    const users = structuredClone(input.credentials.users)
    users.u1.active = true
    delete users.u1.token
    await write({ sections: ["cred:users", "cred:preferred_language", "cred:vcs:web"], put: { users, preferred_language: null, "vcs:web": { core: { provider: "gitlab" } } } })
    assert.deepEqual((await rows("SELECT active FROM core_users WHERE id=?", ["u1"])).map(row => Number(row.active)), [1])
    assert.deepEqual(await rows("SELECT token_hash FROM core_api_tokens WHERE user_id=?", ["u1"]), [])
    const read = await ok("unitRead", { sections: ["cred:users", "cred:preferred_language", "cred:vcs:web", "cred:owner"] })
    assert.deepEqual(read.credentials, { users, preferred_language: null, "vcs:web": { core: { provider: "gitlab" } }, owner: input.credentials.owner })
    // What the fleet document holds about the same people is still there.
    assert.deepEqual(read.doc.tenant_users, input.doc.tenant_users)
  })

  await t.test("a secret that did not change is not encrypted again", async () => {
    const secret = async () => (await rows("SELECT value, revision FROM core_secrets WHERE kind=?", ["file_secret"]))[0]
    const first = await secret()
    await write({ sections: ["doc:file_secrets", "doc:nodes"], set: [[["nodes", "n2", "health"], "ok"]] })
    assert.deepEqual(await secret(), first)
    await write({ sections: ["doc:file_secrets"], set: [[["file_secrets", "n3"], "new-token"]] })
    const second = await secret()
    assert.deepEqual([JSON.parse(second.value).sealed, Number(second.revision)], ["new-token", 1])
    assert.deepEqual((await ok("unitRead", { sections: ["doc:file_secrets"] })).doc.file_secrets, { n3: "new-token" })
  })

  await t.test("a value too large for one row is read and written whole", async () => {
    const big = "x".repeat(1_200_000), path = ["queues", "web", "t1", "patch"]
    const parts = async () => Number((await rows("SELECT COUNT(*) AS n FROM core_object_chunks"))[0].n), stored = await parts()
    await write({ sections: ["doc:queues"], set: [[path, big]] })
    assert.match((await job("web", "t1")).data, /^chunks:[0-9a-f]{64}:3$/)
    assert.equal(await parts(), stored + 3)
    assert.equal((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.web.t1.patch, big)
    // A change inside one part still moves the job's revision, so two writers cannot both win.
    const revision = Number((await job("web", "t1")).revision)
    await lost({ sections: ["doc:queues"], set: [[path, "y" + big.slice(1)]], between: { sections: ["doc:queues"], set: [[path, big.slice(1) + "z"]] } })
    assert.equal(Number((await job("web", "t1")).revision), revision + 1)
    assert.equal((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.web.t1.patch, big.slice(1) + "z")
    // A reader whose value changes between its two reads starts again, and gets one value whole.
    const read = async between => (await ok("unitRead", { sections: ["doc:queues"], between })).doc.queues.web.t1.patch
    assert.equal(await read({ sections: ["doc:queues"], set: [[path, "q" + big.slice(1)]] }), "q" + big.slice(1))
    assert.equal(await read({ sections: ["doc:queues"], set: [[path, "tiny"]] }), "tiny")
    await write({ sections: ["doc:queues"], set: [[path, big]] })
    // Parts that are simply gone are a conflict, not a crash.
    const hash = (await job("web", "t1")).data.split(":")[1]
    const [second] = await rows("SELECT data FROM core_object_chunks WHERE object_hash=? AND part=1", [hash])
    await ok("run", ["DELETE FROM core_object_chunks WHERE object_hash=? AND part=1", [hash]])
    const broken = await call("unitRead", { sections: ["doc:queues"] })
    assert.deepEqual([broken.status, broken.error, broken.fault], [409, "conflict", "revision"])
    await ok("run", ["INSERT INTO core_object_chunks (object_hash, part, data) VALUES (?,?,?)", [hash, 1, second.data]])
    await write({ sections: ["doc:queues"], remove: [path] })
    assert.equal(await parts(), stored)
  })

  await t.test("many split values in one section are read in batches the database takes", async () => {
    // More split values than one batch of reads holds: each takes a statement for its parts and one for its row.
    const count = 51, hash = n => String(n).padStart(64, "0")
    for (let n = 0; n < count; n++) {
      await ok("run", ["INSERT INTO core_jobs (project_id, task_id, tenant_id, owner_user_id, status, created_at, updated_at, revision, data) VALUES (?,?,?,?,?,?,?,?,?)",
        ["bulk", "b" + String(n).padStart(2, "0"), "acme", "owner", "waiting", n, 0, 1, "chunks:" + hash(n) + ":1"]])
      await ok("run", ["INSERT INTO core_object_chunks (object_hash, part, data) VALUES (?,?,?)", [hash(n), 0, JSON.stringify({ status: "waiting", n })]])
    }
    const { bulk } = (await ok("unitRead", { sections: ["doc:queues"] })).doc.queues
    assert.deepEqual(Object.values(bulk).map(job => job.n), Array.from({ length: count }, (_, n) => n))
    await ok("run", ["DELETE FROM core_jobs WHERE project_id=?", ["bulk"]])
    await ok("run", ["DELETE FROM core_object_chunks WHERE object_hash LIKE ?", ["0000000000%"]])
  })

  await t.test("large records of two audit lists keep apart, however they are loaded", async () => {
    // Both are split into parts. Their parts are named by list and content, not by a number that depends on
    // which lists were loaded together.
    const big = letter => ({ event: "login", time: 1700001300, detail: letter.repeat(600_000) })
    const before = await ok("unitRead", { sections: ["doc:trust", "cred:sso_audit"] }), [user] = Object.keys(before.doc.trust)
    const audit = [...before.doc.trust[user].audit ?? [], { ...big("t"), at: "2026-01-01T00:00:00.000Z" }]
    await write({ sections: ["doc:trust", "cred:sso_audit"], set: [[["trust", user, "audit"], audit]], put: { sso_audit: [...before.credentials.sso_audit, big("s")] } })
    const alone = await ok("unitRead", { sections: ["cred:sso_audit"] })
    assert.equal(alone.credentials.sso_audit.at(-1).detail.length, 600_000)
    // Saving the list as it is writes nothing, and adding to it leaves the other list's parts alone.
    assert.equal((await write({ sections: ["cred:sso_audit"], put: { sso_audit: alone.credentials.sso_audit } })).statements, 0)
    await write({ sections: ["cred:sso_audit"], put: { sso_audit: [...alone.credentials.sso_audit, big("s"), { event: "logout", time: 1700001400 }] } })
    const after = await ok("unitRead", { sections: ["doc:trust", "cred:sso_audit"] })
    assert.deepEqual(after.credentials.sso_audit.map(event => event.detail?.[0] ?? event.event), [...before.credentials.sso_audit.map(event => event.event), "s", "s", "logout"])
    assert.deepEqual(after.doc.trust[user].audit.at(-1).detail, "t".repeat(600_000))
    // Put both lists back as they were.
    await write({ sections: ["doc:trust", "cred:sso_audit"], set: [[["trust", user, "audit"], before.doc.trust[user].audit ?? []]], put: { sso_audit: before.credentials.sso_audit } })
    assert.deepEqual(await rows("SELECT object_hash FROM core_object_chunks c WHERE NOT EXISTS (SELECT 1 FROM core_audit a WHERE a.data LIKE 'chunks:%' AND substr(a.data, 8, 64)=c.object_hash) AND c.data LIKE ?", ["%ssss%"]), [])
  })

  await t.test("rows written beside the state are kept with it or not at all", async () => {
    const status = value => [[["queues", "default", "t2", "status"], value]]
    const license = tenant => ({ upsert: ["core_licenses", ["tenant_id"], { tenant_id: tenant, machine_hash: "m", data: "null" }] })
    const kept = async () => (await rows("SELECT tenant_id FROM core_licenses WHERE tenant_id LIKE 'beside-%' ORDER BY tenant_id")).map(row => row.tenant_id)
    await write({ sections: ["doc:queues"], set: status("beside"), beside: [license("beside-1")] })
    assert.deepEqual([(await job("default", "t2")).status, await kept()], ["beside", ["beside-1"]])
    // The state loses a race: the row beside it is not written either.
    await lost({ sections: ["doc:queues"], set: status("beside mine"), beside: [license("beside-2")], between: { sections: ["doc:queues"], set: status("beside theirs") } })
    assert.deepEqual(await kept(), ["beside-1"])
    // Nothing changed in the state: the row is written on its own.
    assert.deepEqual(await write({ sections: ["doc:queues"], beside: [license("beside-3")] }), { statements: 1 })
    assert.deepEqual(await kept(), ["beside-1", "beside-3"])
    await ok("run", ["DELETE FROM core_licenses WHERE tenant_id LIKE 'beside-%'"])
  })

  await t.test("of two requests that change the same thing, one loses", async () => {
    const status = value => [[["queues", "default", "t2", "status"], value]]
    await lost({ sections: ["doc:queues"], set: status("mine"), between: { sections: ["doc:queues"], set: status("theirs") } })
    assert.equal((await job("default", "t2")).status, "theirs")
    // Both add the same job.
    const add = [[["queues", "default", "t3"], { status: "waiting" }]]
    await lost({ sections: ["doc:queues"], set: add, between: { sections: ["doc:queues"], set: add } }, "duplicate")
    // Different jobs do not get in each other's way.
    await write({ sections: ["doc:queues"], set: status("again"), between: { sections: ["doc:queues"], set: [[["queues", "default", "t9", "status"], "running"]] } })
    assert.deepEqual([(await job("default", "t2")).status, (await job("default", "t9")).status], ["again", "running"])
    // One request deletes a job while another adds an event to it. The event has nowhere to go, so it loses.
    await write({ sections: ["doc:queues"], set: [[["queues", "default", "t4"], { status: "running", events: [{ n: 1 }] }]] })
    const more = [[["queues", "default", "t4", "events"], [{ n: 1 }, { n: 2 }]]], gone = [["queues", "default", "t4"]]
    await lost({ sections: ["doc:queues"], set: more, between: { sections: ["doc:queues"], remove: gone } })
    assert.deepEqual(await events("t4"), [])
    // An event left behind by a job that is gone does not break the queue for everyone.
    await ok("run", ["INSERT INTO core_job_events (project_id, task_id, event_key, created_at, data) VALUES (?,?,?,?,?)", ["default", "t4", "000000000007", 0, "{}"]])
    assert.equal((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.default.t4, undefined)
    await ok("run", ["DELETE FROM core_job_events WHERE task_id=?", ["t4"]])
    // Jobs queued together keep their order, and a job queued right after goes behind all of them.
    const queued = names => ({ sections: ["doc:queues"], set: names.map(name => [["queues", "empty", name], { status: "waiting" }]) })
    await write(queued(["z1", "z2", "z3"]))
    await write(queued(["a4"]))
    assert.deepEqual(Object.keys((await ok("unitRead", { sections: ["doc:queues"] })).doc.queues.empty), ["z1", "z2", "z3", "a4"])
    // A sign-in code is redeemed once.
    const redeem = { sections: ["cred:idp_codes"], put: { idp_codes: {} } }
    await lost({ ...redeem, between: redeem })
    assert.deepEqual(await rows("SELECT token_hash FROM core_oidc_grants WHERE kind=?", ["code"]), [])
    // A shared lock makes two requests take turns even when they change different rows.
    const node = { sections: ["doc:nodes"], locks: ["claims"], set: [[["nodes", "n1", "health"], "busy"]] }
    const token = label => ({ sections: ["doc:tokens"], locks: ["claims"], set: [[["tokens", "tok2", "label"], label]] })
    await lost({ ...node, between: token("x") })
    assert.equal(Number((await rows("SELECT revision FROM core_locks WHERE name=?", ["claims"]))[0].revision), 1)
    await lost({ ...node, between: token("y") })
    // A request that changes nothing does not hold anyone up.
    assert.deepEqual(await write(token("y")), { statements: 0 })
    assert.deepEqual((await ok("unitRead", { sections: ["doc:nodes"] })).doc.nodes.n1.health, "ok")
    assert.deepEqual(await write(node), { statements: 2 })
    assert.deepEqual(await rows("SELECT revision FROM core_locks WHERE name=?", ["claims"]).then(found => Number(found[0].revision)), 3)
  })

  await t.test("an expired redemption cannot commit its replacement grant", async () => {
    const sections = ["cred:idp_codes", "cred:idp_refresh"]
    const grant = { sid: "expiry-session", client_id: "core", surface: "web", expires: Math.floor(Date.now() / 1000) + 60 }
    const expired = { ...grant, expires: 1 }
    const read = () => rows("SELECT kind, token_hash FROM core_oidc_grants ORDER BY kind, token_hash")
    for (const [kind, credential] of [["code", "idp_codes"], ["refresh", "idp_refresh"]]) {
      const save = value => write({ sections, put: { idp_codes: {}, idp_refresh: {}, [credential]: value } })
      const grants = { original: grant, expired }
      const redeem = { sections, calls: [
        ["spendOidcGrant", kind, "original", { original: grant }],
        ["put", "idp_refresh", { replacement: grant }],
      ] }
      await save(grants)
      // The expiry is discovered at commit. Neither pruning nor replacement may survive the conflict.
      const rejected = await call("fleet", { ...redeem, between: { sections, calls: [["put", credential, { original: expired, expired }]] } })
      assert.deepEqual([rejected.status, rejected.error, rejected.fault], [409, "conflict", "revision"])
      assert.deepEqual(await read(), [{ kind, token_hash: "expired" }, { kind, token_hash: "original" }])
      await save(grants)
      await ok("fleet", redeem)
      assert.deepEqual(await read(), [{ kind: "refresh", token_hash: "replacement" }])
    }
    await write({ sections, put: { idp_refresh: {} } })
  })

  await t.test("ending many sessions removes their auth rows in one guarded write", async () => {
    const fields = ["idp_sessions", "idp_codes", "idp_refresh", "sso_sessions", "sso_links"]
    const sections = fields.map(field => "cred:" + field), lock = "sso-bulk"
    const read = async () => (await ok("unitRead", { sections })).credentials
    const original = await read(), now = Math.floor(Date.now() / 1000)
    const entries = make => Object.fromEntries(Array.from({ length: 72 }, (_, index) => {
      const sid = "bulk-auth-" + index
      return [sid, make(sid, now + (index % 2 ? 60 : -60))]
    }))
    const grants = () => entries((sid, expires) => ({ sid, expires, client_id: "core", surface: "web" }))
    const rowsToDelete = {
      idp_sessions: entries((sid, expires) => ({ sid, expires, user_id: "u1", auth_time: now, amr: ["pwd"] })),
      idp_codes: grants(), idp_refresh: grants(),
      sso_sessions: entries((sid, expires) => ({ sid, expires, user: "u1" })),
      sso_links: entries(sid => ({ sid, user: "u1" })),
    }
    const saved = Object.fromEntries(fields.map(field => [field, { ...original[field], ...rowsToDelete[field] }]))
    await write({ sections, locks: [lock], put: saved })
    const revoke = { sections, locks: [lock], put: original }
    const sid = "bulk-auth-71", revised = { ...saved.idp_sessions, [sid]: { ...saved.idp_sessions[sid], auth_time: now + 1 } }
    await lost({ ...revoke, between: { sections: ["cred:idp_sessions"], put: { idp_sessions: revised } } })
    assert.deepEqual(await read(), { ...saved, idp_sessions: revised })
    assert.equal(Number((await rows("SELECT revision FROM core_locks WHERE name=?", [lock]))[0].revision), 1)
    await write(revoke)
    assert.deepEqual(await read(), original)
    assert.equal(Number((await rows("SELECT revision FROM core_locks WHERE name=?", [lock]))[0].revision), 2)
  })

  await t.test("consumed sign-in flows must still be live when their session commits", async () => {
    const sections = ["cred:idp_sessions", "cred:qr_challenges", "cred:sso_handoffs"]
    const read = async () => (await ok("unitRead", { sections })).credentials
    const original = await read(), expires = Math.floor(Date.now() / 1000) + 60
    const sid = "from-flow", sessions = { ...original.idp_sessions, [sid]: { sid, expires, user_id: "u1", amr: ["pwd"] } }
    for (const kind of ["qr_challenges", "sso_handoffs"]) {
      const save = expires => write({ sections, put: { ...original, [kind]: {
        ...original[kind], chosen: { expires, user: "u1" }, pruned: { expires: 1, user: "u1" },
      } } })
      const redeem = { sections, calls: [
        ["guardAuthFlow", kind, "chosen"], ["put", kind, original[kind]], ["put", "idp_sessions", sessions],
      ] }
      await save(1)
      const before = await read(), rejected = await call("fleet", redeem)
      assert.deepEqual([rejected.status, rejected.error, rejected.fault], [409, "conflict", "revision"])
      assert.deepEqual(await read(), before)
      await save(expires)
      await ok("fleet", redeem)
      assert.deepEqual(await read(), { ...original, idp_sessions: sessions })
    }
    await write({ sections, put: original })
  })

  await t.test("state that was not loaded is refused, not read as empty", async () => {
    const use = async input => {
      const answer = await call("unitUse", input)
      return answer.status === 200 ? answer.result : [answer.error, answer.section ?? answer.message]
    }
    assert.deepEqual(await use({ sections: ["doc:nodes"], field: "queues" }), ["not_loaded", "doc:queues"])
    assert.deepEqual(await use({ sections: ["doc:nodes"], field: "jobs" }), ["not_loaded", "doc:queues"])
    assert.deepEqual(await use({ sections: ["doc:nodes"], field: "tenant_users" }), ["not_loaded", "cred:users"])
    assert.deepEqual(await use({ sections: ["doc:nodes"], credential: "owner" }), ["not_loaded", "cred:owner"])
    assert.deepEqual(Object.keys(await use({ sections: ["doc:nodes"], field: "nodes" })), ["n1", "n2"])
    assert.deepEqual(await use({ sections: ["cred:users"], field: "tenant_users" }), input.doc.tenant_users)
    // A name the fleet document never had is simply absent, and a loaded section with nothing in it is empty.
    assert.equal(await use({ sections: ["doc:nodes"], field: "toJSON" }), null)
    assert.equal(await use({ sections: ["cred:vcs:nothing"], credential: "vcs:nothing" }), null)
    assert.deepEqual(await use({ sections: ["doc:surprise"], field: "surprise" }), ["range", "no such state: doc:surprise"])
    assert.deepEqual(await use({ sections: ["cred:surprise"], credential: "surprise" }), ["range", "no such state: cred:surprise"])
    const answer = await call("unitWrite", { sections: ["doc:nodes"], set: [[["paused"], true]] })
    assert.deepEqual([answer.error, answer.section], ["not_loaded", "doc:paused"])
  })

  await t.test("more sections than one batch holds are read in several", async () => {
    // Each of these is one statement, and a D1 batch takes a hundred.
    const sections = ["doc:nodes", ...Array.from({ length: 150 }, (_, index) => "sync:web/none-" + index), "sync:t1", "doc:projects"]
    const read = await ok("unitRead", { sections })
    assert.deepEqual(Object.keys(read.doc).sort(), ["nodes", "projects"])
    assert.deepEqual(read.doc, (await ok("unitRead", { sections: ["doc:nodes", "doc:projects"] })).doc)
  })

  await t.test("an empty database reads as a new installation", async () => {
    for (const table of [...TABLES, "core_locks"]) await ok("run", ["DELETE FROM " + table])
    // The first project and its queue come from the starting document until something is stored.
    const first = { projects: { default: { id: "default" } }, queues: { default: {} } }
    const initial = { config: { max_jobs: 4 }, config_version: 1, paused: false, ...first }
    const read = await ok("unitRead", { sections: ["doc:nodes", "doc:tokens", "doc:queues", "doc:projects", "doc:config", "doc:paused", "cred:owner"], initial })
    assert.deepEqual(read, { doc: { nodes: {}, tokens: {}, ...first, config: { max_jobs: 4 }, paused: false }, credentials: { owner: null } })
    await write({ sections: ["doc:queues", "doc:projects", "cred:owner"], put: { owner: { username: "admin" } },
      set: [[["projects"], { default: { id: "default" } }], [["queues"], { default: { t1: { status: "waiting", events: [{ n: 1 }] } } }]] })
    const again = await ok("unitRead", { sections: ["doc:queues", "doc:projects", "cred:owner"] })
    assert.deepEqual(again, {
      doc: { projects: { default: { id: "default" } }, queues: { default: { t1: { status: "waiting", events: [{ n: 1 }] } } } },
      credentials: { owner: { username: "admin" } },
    })
  })
})
