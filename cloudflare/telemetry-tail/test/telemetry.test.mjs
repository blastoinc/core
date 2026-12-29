import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { replay } from "../../test/fixtures/blasto_tests.mjs"

// The production bridge runs the same compiled Blasto program under Node.
const { outputFiles } = await build({
  stdin: { contents: 'export { default } from "./index"; export { invoke } from "./blasto-runtime"',
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)) },
  alias: { "#blasto-program": new URL("../src/blasto-node.mjs", import.meta.url).href },
  external: ["file:*"], bundle: true, format: "esm", write: false,
})
const bundle = "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")

const env = {
  CORE_API_URL: "https://core.example.test/",
  CORE_INTAKE_TOKEN: crypto.randomUUID(),
  CLOUDFLARE_ACCOUNT_ID: crypto.randomUUID(),
  CLOUDFLARE_ANALYTICS_TOKEN: crypto.randomUUID(),
  POLL_AUTH_TOKEN: crypto.randomUUID(),
  TELEMETRY_SCRIPTS: " orders, , blasto-cf-telemetry-tail, reports ",
}
const intake = env.CORE_API_URL + "api/intake/telemetry"
const breaker = env.CORE_API_URL + "api/trust/breakers/signals"
const analytics = "https://api.cloudflare.com/client/v4/graphql"
const now = Date.UTC(2026, 0, 2, 12)
const trace = (status, extra = {}) => ({
  eventTimestamp: now, scriptName: "orders", outcome: "ok", cpuTime: 3.9, wallTime: 24.5,
  event: { request: { url: "https://orders.example.test/items/12" }, response: { status } },
  logs: [], exceptions: [], ...extra,
})
const group = (extra = {}) => ({
  dimensions: { scriptName: "orders", status: "success", httpResponseStatus: 200 },
  sum: { requests: 32, errors: 0 },
  quantiles: { cpuTimeP99: 12345, wallTimeP99: 2000999 },
  ...extra,
})
const result = rows => ({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } })
const request = (path, method, auth) => new Request("https://tail.example.test" + path, {
  method, headers: auth ? { Authorization: auth } : {},
})
const manual = (settings = env) => finish(worker.fetch(request("/poll", "POST", "Bearer " + env.POLL_AUTH_TOKEN), settings))
const tail = (events, settings = env) => finish(worker.tail(events, settings))
const scheduled = (controller = { scheduledTime: now }, settings = env) => finish(worker.scheduled(controller, settings))
const failures = count => Array.from({ length: count }, (_, i) => trace(500 + i % 100, { scriptName: "w" + Math.floor(i / 100) }))
const sent = url => calls.filter(c => c.url === url)
const seconds = list => list.map(c => (c.at - now) / 1000)

let calls, warnings, respond, worker, invoke, clock, isolates = 0

/** Move the mocked clock on until the work ends. */
async function finish(work) {
  let done = false
  work = Promise.resolve(work).finally(() => { done = true })
  work.catch(() => {})
  while (!done) {
    await new Promise(setImmediate)
    if (!done) clock.tick(100)
  }
  return work
}

test.beforeEach(async t => {
  // A module instance has its own memory, like a new isolate.
  ({ default: worker, invoke } = await import(bundle + "#" + isolates++))
  clock = t.mock.timers
  clock.enable({ apis: ["setTimeout", "Date"], now })
  t.mock.method(Math, "random", () => 0)
  calls = []
  warnings = []
  respond = () => Response.json({ ok: true, items: [] })
  t.mock.method(console, "warn", (...args) => warnings.push(args))
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const call = { ...options, url, body: JSON.parse(options.body), at: Date.now() }
    calls.push(call)
    return respond(call)
  })
})

test("maps a fetch TraceItem to the Core envelope without headers, URL credentials or query", async () => {
  const url = "https://account:private@orders.example.test/items/12?key=private#private"
  await tail([trace(503, {
    event: { request: { url, headers: { Authorization: "private" } }, response: { status: 503 } },
    exceptions: [{ name: "TypeError", message: "Failed 42", stack: "private" }],
    logs: [{ message: ["retry", 42] }, { message: "timeout" }],
  })])
  assert.deepEqual(calls.map(c => c.url), [intake, breaker])
  for (const call of calls) {
    assert.equal(call.method, "POST")
    assert.equal(call.redirect, "error")
    assert.deepEqual(call.headers, {
      Authorization: "Bearer " + env.CORE_INTAKE_TOKEN, "Content-Type": "application/json",
    })
    assert.doesNotMatch(JSON.stringify(call.body), /private|account|example\.test/)
  }
  const { fingerprint } = calls[0].body.events[0].attributes
  assert.match(fingerprint, /^cf_\d+$/)
  assert.deepEqual(calls[0].body, { events: [{
    service: "orders", route: "/items/12", severity_hint: "high", status_code: 503,
    duration_ms: 24, cpu_time_ms: 3, exception_class: "TypeError", message: "Failed 42",
    logs: '["retry",42]\ntimeout', occurrences: 1,
    attributes: { kind: "exception", source: "cf_tail", outcome: "ok", errors: 1, requests: 1,
      timestamp: new Date(now).toISOString(), fingerprint },
  }] })
  assert.deepEqual(calls[1].body, { bot_id: "orders", service: "orders", source: "pulse", signal: "error", count: 1 })
})

test("suppresses secret and PII fields before fingerprinting or delivery", async () => {
  const unsafe = ["Basic fixture", "Bearer fixture", "ghp_fixture", "sk-fixture", "a.b.fixture",
    "cookie: fixture", "fixture@example.test", "111-22-3333", "192.0.2.1", "2001:db8::1",
    "0000 0000 0000 0000", "api key fixture", "https://user:fixture@host/path?query",
    "password=fixture", "private_key=fixture", "token=fixture"]
  await tail(unsafe.map(message => trace(500, {
    event: { request: { url: "https://example.test/user/fixture%40example.test" } },
    exceptions: [{ name: "SSN", message }], logs: [{ message: [{ credential: "fixture" }] }],
  })))
  const events = calls.filter(c => c.url === intake).flatMap(c => c.body.events)
  assert.deepEqual(events.map(e => e.occurrences), [unsafe.length])
  for (const key of ["route", "message", "exception_class", "logs"]) assert.equal(events[0][key], "[REDACTED]")
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.body)), /fixture/)
})

test("groups changing numeric IDs and separates HTTP statuses", async () => {
  const event = (id, status) => ({ request: { url: "https://example.test/items/" + id }, response: { status } })
  await tail([event(1, 500), event(321, 500), event(321, 502)].map(event => trace(0, { event })))
  assert.deepEqual(calls[0].body.events.map(e => [e.status_code, e.occurrences, e.route]),
    [[500, 2, "/items/1"], [502, 1, "/items/321"]])
})

test("classifies exceptions, 5xx and slow wall or CPU time, including non-HTTP traces", async () => {
  await tail([
    trace(200), trace(404), trace(499, { wallTime: 99.9, cpuTime: 9.9 }),
    trace(500, { wallTime: 100 }), trace(204, { wallTime: 100 }),
    trace(200, { cpuTime: 10 }), trace(0, { event: null, outcome: "exceededCpu" }),
    trace(0, { event: { cron: "*" }, outcome: "exception" }),
  ], { ...env, SLOW_WALL_MS: "100", SLOW_CPU_MS: "10" })
  assert.deepEqual(calls[0].body.events.map(e => [e.attributes.kind, e.severity_hint, e.status_code]), [
    ["http_5xx", "high", 500], ["slow_wall", "medium", 204], ["slow_cpu", "medium", 200],
    ["exception", "critical", 0], ["exception", "high", 0],
  ])
  assert.deepEqual(calls.slice(1).map(c => [c.body.signal, c.body.count]), [["error", 2], ["invariant", 1]])
})

test("drops healthy, unnamed, recursive and out-of-scan traces without making requests", async () => {
  const loop = url => trace(0, { event: { request: { url }, response: { status: 502 } } })
  await tail([trace(200), trace(500, { scriptName: null }), trace(500, { scriptName: "blasto-cf-telemetry-tail" }),
    loop(intake + "?retry"), loop(breaker + "/")])
  await tail([...Array(128).fill(trace(200)), trace(500)])
  assert.deepEqual(calls, [])
  assert.deepEqual(warnings, [])
})

test("bounds batches, flushes the remainder and clamps large limits below Core's caps", async () => {
  const rows = failures(128).map(row => ({ ...row, event: { ...row.event, response: { status: 200 } }, wallTime: 2000,
    logs: [{ message: "a".repeat(512) }] })).map((row, i) => ({ ...row, scriptName: "slow" + i }))
  await tail(rows, { ...env, MAX_BATCH_SIZE: "2", MAX_EVENTS_PER_FLUSH: "5" })
  assert.deepEqual(calls.map(c => c.body.events.length), [2, 2, 1])
  calls = []
  await tail(rows, { ...env, MAX_EVENTS_PER_FLUSH: "52" })
  assert.deepEqual(calls.map(c => c.body.events.length), [25, 25, 2])
  calls = []
  await tail(rows, { ...env, MAX_BATCH_SIZE: "999", MAX_EVENTS_PER_FLUSH: "999" })
  assert.deepEqual(calls.map(c => c.body.events.length), [26, 26, 26, 22])
})

test("large escaped records leave room for Core's Blasto intake input and output", async () => {
  const logs = "\u0001".repeat(510) + "😀"
  const rows = Array.from({ length: 70 }, (_, i) => trace(200, { scriptName: "slow-" + i, wallTime: 2500,
    logs: [{ message: logs }] }))
  const settings = { ...env, MAX_BATCH_SIZE: "26", MAX_EVENTS_PER_FLUSH: "70" }
  await tail(rows, settings)
  const byBytes = sent(intake)
  assert.ok(byBytes[0].body.events.length > 1 && byBytes[0].body.events.length < 26)
  calls = []
  await tail(rows.map(row => ({ ...row, logs: [] })), settings)
  const byFields = sent(intake)
  assert.deepEqual(byFields.map(({ body }) => body.events.length), [26, 26, 18])

  // Read the other Worker's real Wasm program through its existing Node adapter.
  const fixture = name => fileURLToPath(new URL("../../test/fixtures/" + name, import.meta.url))
  const { outputFiles } = await build({
    stdin: { contents: 'export { intakePlan } from "./intake-bridge"',
      resolveDir: fileURLToPath(new URL("../../src/", import.meta.url)) },
    alias: { "#blasto-program": new URL("../../src/blasto-node.mjs", import.meta.url).href,
      // Reading intake never calls another service, so the shared stand-ins are enough.
      "#blasto-services": fixture("services.mjs"), "cloudflare:sockets": fixture("sockets.mjs") },
    external: ["file:*"], bundle: true, format: "esm", write: false,
  })
  const { intakePlan } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))
  for (const uploads of [byBytes, byFields]) {
    assert.deepEqual(uploads.flatMap(c => c.body.events.map(e => e.service)), rows.map(row => row.scriptName))
    assert.ok(uploads.every(({ body }) => Buffer.byteLength(JSON.stringify(body)) <= 64 * 1024))
    let store = { rows: [], tasks: [], triage: [], hits: [] }
    for (const { body } of uploads) {
      const plan = await intakePlan(new URL(intake), "POST", body, "owner", "owner", false, true, "en",
        { max_pending_queue_depth: 100 }, store, []).catch(error => assert.fail(error.message + " " + (error.stderr ?? "").slice(0, 400)))
      assert.equal(plan.status, 200)
      store = plan.store
    }
    assert.equal(store.rows.length, 70)
  }
})

test("a missing breaker rule is non-fatal and delivery continues", async () => {
  respond = ({ url }) => new Response(null, { status: url === breaker ? 404 : 200 })
  await tail([trace(500), trace(502)], { ...env, MAX_BATCH_SIZE: "1" })
  assert.deepEqual(calls.map(c => c.url), [intake, breaker, intake, breaker])
  assert.deepEqual(warnings, [])
})

test("fails closed on missing credentials and unsafe Core origins", async () => {
  for (const bad of [{ CORE_INTAKE_TOKEN: "" }, { CORE_API_URL: "http://core.example.test" },
    { CORE_API_URL: "https://u:p@core.example.test" }, { CORE_API_URL: "" }])
    await tail([trace(500)], { ...env, ...bad })
  assert.deepEqual(calls, [])
})

test("a burst of 200 failing requests becomes a few grouped uploads, one at a time", async () => {
  let open = 0, most = 0
  respond = async () => {
    most = Math.max(most, ++open)
    await new Promise(done => setTimeout(done, 300))
    open--
    return Response.json({ ok: true })
  }
  await finish(Promise.all(Array.from({ length: 200 }, (_, i) => worker.tail([trace(i % 2 ? 500 : 503)], env))))
  assert.equal(most, 1)
  assert.equal(calls.length, 4)
  const total = (url, pick) => sent(url).reduce((sum, c) => sum + pick(c.body), 0)
  assert.equal(total(intake, body => body.events.reduce((sum, e) => sum + e.occurrences, 0)), 200)
  assert.equal(total(breaker, body => body.count), 200)
  assert.equal(sent(intake)[1].body.events.reduce((sum, e) => sum + e.attributes.requests, 0), 199)
  // The next upload starts a second after the answer to the last one.
  for (const [i, call] of calls.slice(1).entries()) assert.ok(call.at - calls[i].at >= 1300)
  assert.deepEqual(warnings, [])
})

test("merged failures keep the slowest times and the latest timestamp", async () => {
  await tail([trace(500, { wallTime: 90, cpuTime: 5, eventTimestamp: now + 5000 }), trace(500, { wallTime: 20, cpuTime: 50 })])
  const [event] = calls[0].body.events
  assert.deepEqual([event.occurrences, event.duration_ms, event.cpu_time_ms, event.attributes.timestamp],
    [2, 90, 50, new Date(now + 5000).toISOString()])
})

test("a 429 is repeated with the same events after Retry-After, given in seconds or as a date", async () => {
  const waits = ["7", new Date(now + 12_000).toUTCString()]
  respond = ({ url }) => url === intake && waits.length
    ? new Response("private", { status: 429, headers: { "Retry-After": waits.shift() } }) : Response.json({ ok: true })
  await tail([trace(500), trace(502)])
  assert.deepEqual(seconds(sent(intake)), [0, 7, 12])
  assert.deepEqual(sent(intake)[2].body, sent(intake)[0].body)
  assert.deepEqual(sent(breaker).map(c => c.body.count), [2])
  assert.deepEqual(warnings, [])
})

test("short or invalid retry hints leave exponential delay and jitter in place", async t => {
  t.mock.method(Math, "random", () => 0.5)
  const waits = ["1", "Infinity"]
  respond = ({ url }) => url === intake && waits.length
    ? new Response(null, { status: 429, headers: { "Retry-After": waits.shift() } }) : Response.json({ ok: true })
  await tail([trace(500)])
  assert.deepEqual(seconds(sent(intake)), [0, 2.5, 7])
  assert.deepEqual(sent(intake).map(c => c.body), Array(3).fill(sent(intake)[0].body))
  assert.deepEqual(warnings, [])
})

test("without Retry-After the pause doubles, and a refused batch is dropped after three attempts", async () => {
  respond = () => new Response("private", { status: 429 })
  await tail([trace(500), trace(501)], { ...env, MAX_BATCH_SIZE: "1" })
  assert.deepEqual(calls.map(c => [(c.at - now) / 1000, c.body.events[0].status_code]), [[0, 500], [2, 500], [6, 500], [14, 501]])
  assert.deepEqual(warnings, Array(2).fill(["TELEMETRY_TAIL_FAILED"]))
})

test("a long pause outlasts the run, and one later run delivers everything that waited", async () => {
  respond = () => new Response(null, { status: 429, headers: { "Retry-After": "60" } })
  await tail([trace(500)])
  assert.equal(Date.now(), now)
  for (let i = 0; i < 30; i++) await tail([trace(500)])
  assert.equal(calls.length, 1)
  clock.tick(60_000)
  respond = () => Response.json({ ok: true })
  await finish(Promise.all([worker.tail([trace(500)], env), worker.tail([trace(502)], env)]))
  assert.deepEqual(sent(intake).slice(1).map(c => c.body.events.map(e => [e.status_code, e.occurrences])), [[[500, 32]], [[502, 1]]])
  assert.deepEqual(warnings, [])
})

test("the cron run finishes what a tail run had to leave", async () => {
  respond = () => new Response(null, { status: 429, headers: { "Retry-After": "60" } })
  await tail([trace(500)])
  clock.tick(60_000)
  respond = ({ url }) => Response.json(url === analytics ? result([]) : { ok: true })
  await scheduled()
  assert.deepEqual(calls.map(c => c.url), [intake, analytics, intake, breaker])
})

test("a run that was cut off does not block delivery for longer than its reservation", async () => {
  respond = () => new Promise(() => {})
  worker.tail([trace(500)], env)
  while (!calls.length) await new Promise(setImmediate)
  respond = () => Response.json({ ok: true })
  await tail([trace(502)])
  assert.equal(calls.length, 1)
  clock.tick(12_000)
  await tail([trace(502)])
  assert.deepEqual(calls[1].body.events.map(e => [e.status_code, e.occurrences]), [[502, 2]])
})

test("the outbox stays bounded while Core is away", async () => {
  respond = () => new Response(null, { status: 503, headers: { "Retry-After": "600" } })
  await tail([trace(500)])
  const rows = failures(128)
  for (let i = 0; i < 3; i++) await tail(rows.map(row => ({ ...row, scriptName: "s" + i + row.scriptName })), { ...env, MAX_EVENTS_PER_FLUSH: "100" })
  assert.equal(calls.length, 1)
  assert.deepEqual(warnings, Array(3).fill(["TELEMETRY_TAIL_FULL"]))
  clock.tick(600_000)
  respond = () => Response.json({ ok: true })
  await tail([trace(500)], { ...env, MAX_BATCH_SIZE: "25" })
  assert.equal(sent(intake).slice(1).flatMap(c => c.body.events).length, 100)
})

test("unclear failures are never repeated, and rejected intake never reaches a breaker", async () => {
  respond = () => { throw new Error("private") }
  await tail([trace(500)])
  clock.tick(60_000)
  respond = () => new Response("private", { status: 500 })
  await tail([trace(500)])
  clock.tick(60_000)
  respond = ({ url }) => new Response("private", { status: url === breaker ? 403 : 200 })
  await tail([trace(500)])
  assert.deepEqual(calls.map(c => c.url), [intake, intake, intake, breaker])
  assert.deepEqual(warnings, Array(3).fill(["TELEMETRY_TAIL_FAILED"]))
})

test("malformed URLs, unserializable logs and oversized diagnostics do not spoil valid traces", async () => {
  const circular = {}
  circular.loop = circular
  await tail([trace(0, {
    event: { request: { url: "invalid" } }, exceptions: [{ name: "Error", message: "a".repeat(256) + "@example.test" }],
    logs: [{ message: circular }, { message: "b".repeat(513) }],
  }), trace(503)])
  const [bad, good] = calls[0].body.events
  assert.equal(bad.route, "")
  assert.equal(bad.logs, "")
  assert.equal(bad.message, "exception 0")
  assert.equal(good.status_code, 503)
})

test("applies Core's UTF-8 and log line bounds before delivery", async () => {
  const lines = Array(60).fill("retry").join("\n")
  await tail([trace(500, {
    exceptions: [{ name: "界".repeat(43), message: "界".repeat(171) }], logs: [{ message: lines }],
  }), trace(500, {
    exceptions: [{ name: "é".repeat(64), message: "é".repeat(256) }], logs: [{ message: lines + "\ntoken=fixture" }],
  })])
  const [oversize, exact] = calls[0].body.events
  assert.equal(oversize.exception_class, "")
  assert.equal(oversize.message, "exception 500")
  assert.equal(oversize.logs.split("\n").length, 50)
  assert.equal(Buffer.byteLength(exact.exception_class), 128)
  assert.equal(Buffer.byteLength(exact.message), 512)
  assert.equal(exact.logs, "[REDACTED]")
})

test("scheduled GraphQL poll uses a half-open window and converts P99 microseconds before classification", async () => {
  const rows = [
    group(),
    group({ quantiles: { wallTimeP99: 1999999, cpuTimeP99: 999999 } }),
    group({ quantiles: { wallTimeP99: 3210, cpuTimeP99: 1000999 } }),
    group({ quantiles: null, sum: { errors: 3, requests: 7 } }),
    group({ dimensions: { scriptName: "reports", status: "success", httpResponseStatus: 503 } }),
    group({ dimensions: { scriptName: "unlisted", status: "exception", httpResponseStatus: 500 } }),
  ]
  respond = ({ url }) => Response.json(url === analytics ? result(rows) : { ok: true })
  await scheduled()
  assert.deepEqual(calls.map(c => c.url), [analytics, intake, breaker, breaker])
  const [query, delivery] = calls
  assert.equal(query.method, "POST")
  assert.equal(query.redirect, "error")
  assert.equal(query.headers.Authorization, "Bearer " + env.CLOUDFLARE_ANALYTICS_TOKEN)
  assert.equal(query.headers["Content-Type"], "application/json")
  assert.match(query.body.query, /workersInvocationsAdaptive\(limit: 128, filter: \$filter\)/)
  assert.match(query.body.query, /scriptName status httpResponseStatus/)
  assert.match(query.body.query, /cpuTimeP99 wallTimeP99/)
  assert.deepEqual(query.body.variables, {
    accountTag: env.CLOUDFLARE_ACCOUNT_ID,
    filter: { scriptName_in: ["orders", "reports"],
      datetime_geq: "2026-01-02T11:55:00.000Z", datetime_lt: "2026-01-02T12:00:00.000Z" },
  })
  assert.equal(delivery.headers.Authorization, "Bearer " + env.CORE_INTAKE_TOKEN)
  assert.deepEqual(delivery.body.events.map(e => [
    e.service, e.attributes.kind, e.status_code, e.duration_ms, e.cpu_time_ms, e.attributes.errors, e.attributes.requests,
  ]), [
    ["orders", "slow_wall", 200, 2000, 12, 0, 32],
    ["orders", "slow_cpu", 200, 3, 1000, 0, 32],
    ["orders", "exception", 200, 0, 0, 3, 7],
    ["reports", "http_5xx", 503, 2000, 12, 0, 32],
  ])
  for (const event of delivery.body.events) {
    assert.equal(event.attributes.source, "cf_analytics")
    assert.equal(event.attributes.timestamp, new Date(now).toISOString())
    assert.equal(event.route, "")
  }
})

test("scheduled failures discard partial GraphQL data and suppress retries without logging upstream details", async () => {
  let suppressed = 0
  const controller = { scheduledTime: now, noRetry() { suppressed++ } }
  for (const failure of [
    () => Response.json({ ...result([group()]), errors: [{ message: "private" }] }),
    () => Response.json({ data: { viewer: { accounts: [] } } }),
    () => new Response("private", { status: 503 }),
    () => new Response("invalid JSON"),
    () => { throw new Error("private") },
  ]) {
    respond = failure
    await scheduled(controller)
  }
  assert.deepEqual(calls.map(c => c.url), Array(5).fill(analytics))
  assert.equal(suppressed, 5)
  assert.deepEqual(warnings, Array(5).fill(["TELEMETRY_POLL_FAILED"]))
})

test("manual polling requires a dedicated configured bearer before any fetch", async () => {
  for (const auth of [undefined, "Basic " + env.POLL_AUTH_TOKEN, "Bearer " + env.CORE_INTAKE_TOKEN,
    "Bearer " + env.CLOUDFLARE_ANALYTICS_TOKEN]) {
    const response = await worker.fetch(request("/poll", "POST", auth), env)
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { ok: false, code: "UNAUTHORIZED" })
  }
  const disabled = await worker.fetch(request("/poll", "POST", "Bearer undefined"), { ...env, POLL_AUTH_TOKEN: undefined })
  assert.equal(disabled.status, 401)
  assert.deepEqual(calls, [])
})

test("authorized manual polls use the same path and report the number forwarded", async () => {
  respond = ({ url }) => Response.json(url === analytics ? result([group()]) : { ok: true })
  const response = await manual()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, accepted: 1 })
  assert.deepEqual(calls.map(c => c.url), [analytics, intake])
  respond = () => Response.json(result([]))
  assert.deepEqual(await (await manual()).json(), { ok: true, accepted: 0 })
  assert.deepEqual(calls.map(c => c.url), [analytics, intake, analytics])
})

test("manual polls fail safely on invalid configuration, GraphQL errors and intake failures", async () => {
  for (const bad of [{ CLOUDFLARE_ACCOUNT_ID: "" }, { CLOUDFLARE_ANALYTICS_TOKEN: "" },
    { TELEMETRY_SCRIPTS: "blasto-cf-telemetry-tail" }]) {
    const response = await worker.fetch(request("/poll", "POST", "Bearer " + env.POLL_AUTH_TOKEN), { ...env, ...bad })
    assert.equal(response.status, 502)
  }
  assert.deepEqual(calls, [])
  for (const failAt of [analytics, intake]) {
    respond = ({ url }) => url !== failAt ? Response.json(result([group()])) :
      Response.json({ errors: [{ message: "private" }] }, { status: failAt === analytics ? 200 : 401 })
    const response = await manual()
    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), { ok: false, code: "TELEMETRY_UNAVAILABLE" })
  }
  assert.deepEqual(calls.map(c => c.url), [analytics, analytics, intake])
})

test("a poll repeats a refused upload and fails when Core stays busy", async () => {
  let refusals = 1
  respond = ({ url }) => url === analytics ? Response.json(result([group()]))
    : refusals-- > 0 ? new Response(null, { status: 429, headers: { "Retry-After": "3" } }) : Response.json({ ok: true })
  assert.equal((await manual()).status, 200)
  assert.deepEqual(seconds(sent(intake)), [0, 3])
  refusals = Infinity
  assert.equal((await manual()).status, 502)
  const last = calls.length
  await scheduled()
  assert.deepEqual(warnings, [["TELEMETRY_POLL_FAILED"]])
  assert.ok(sent(intake).length <= 20 && calls.length > last)
})

for (const [name, run] of [
  ["scheduled", settings => scheduled(undefined, settings)],
  ["manual", async settings => assert.deepEqual(await (await manual(settings)).json(), { ok: true, accepted: 14 })],
]) test("a " + name + " poll that takes longer than 25 seconds still sends every event", async () => {
  const rows = Array.from({ length: 14 }, (_, i) => group({ dimensions: { scriptName: "orders", status: "success", httpResponseStatus: 500 + i } }))
  const uploads = rows.map(row => row.dimensions.httpResponseStatus)
  let refusals = 1
  respond = ({ url }) => url === analytics ? Response.json(result(rows))
    : url === breaker && refusals-- > 0 ? new Response(null, { status: 429, headers: { "Retry-After": "5" } }) : Response.json({ ok: true })
  await run({ ...env, MAX_BATCH_SIZE: "1" })
  assert.deepEqual(sent(intake).map(c => c.body.events.map(e => e.status_code)), uploads.map(status => [status]))
  assert.equal(sent(breaker).length, 15) // one was refused once
  // Still one request at a time, a second apart, and nothing before Retry-After.
  for (const [i, call] of calls.slice(2).entries()) assert.ok(call.at - calls[i + 1].at >= (i === 1 ? 5000 : 1000))
  assert.ok(calls.at(-1).at - calls[1].at > 25_000)
  assert.deepEqual(warnings, [])
})

test("a tail run stops after 25 seconds and a later run sends the rest", async () => {
  const rows = Array.from({ length: 14 }, (_, i) => trace(500 + i))
  await tail(rows, { ...env, MAX_BATCH_SIZE: "1" })
  assert.ok(sent(intake).length < 14)
  assert.ok(Date.now() - now <= 25_000)
  await tail([trace(200)], env)
  await scheduled({ scheduledTime: now }, { ...env, MAX_BATCH_SIZE: "1" })
  assert.deepEqual(sent(intake).map(c => c.body.events[0].status_code), rows.map((_, i) => 500 + i))
  assert.equal(sent(breaker).length, 14)
})

test("a combined count above 1,000 becomes several signals", async () => {
  respond = () => new Response(null, { status: 429, headers: { "Retry-After": "60" } })
  const rows = [...Array(60).fill(trace(500)), ...Array(60).fill(trace(503))]
  for (let i = 0; i < 10; i++) await tail(rows)
  assert.equal(calls.length, 1)
  clock.tick(60_000)
  let refusals = 1
  respond = ({ url }) => url === breaker && refusals-- > 0
    ? new Response(null, { status: 429, headers: { "Retry-After": "2" } }) : Response.json({ ok: true })
  await tail([trace(500, { event: null, outcome: "exceededCpu" })])
  assert.deepEqual(sent(intake)[1].body.events.map(e => e.occurrences), [600, 600, 1])
  // The refused signal is repeated once, and every other signal is sent once.
  assert.deepEqual(sent(breaker).map(c => [c.body.signal, c.body.count]),
    [["error", 1000], ["error", 1000], ["error", 200], ["invariant", 1]])
  assert.deepEqual(warnings, [])
})

test("health requires no configuration, and other paths and methods are closed", async () => {
  const health = await worker.fetch(request("/health", "GET"), {})
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: "blasto-cf-telemetry-tail" })
  for (const [path, method] of [["/poll", "GET"], ["/health", "POST"], ["/other", "GET"]]) {
    const response = await worker.fetch(request(path, method), env)
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { ok: false, code: "NOT_FOUND" })
  }
  assert.deepEqual(calls, [])
})

test("the shipped program answers every policy operation", () => {
  const event = { service: "orders", severity_hint: "high", route: "", status_code: 500, duration_ms: 5, cpu_time_ms: 1,
    message: "Failed", exception_class: "", logs: "", occurrences: 600,
    attributes: { outcome: "ok", errors: 0, requests: 1, source: "cf_tail", kind: "http_5xx", fingerprint: "cf_1", timestamp: "2026-01-02" } }
  const signal = { bot_id: "orders", service: "orders", source: "pulse", signal: "error", count: 1000 }
  const other = { ...event, attributes: { ...event.attributes, fingerprint: "cf_2" } }
  const core = { protocol: "https:", credentials: false, token: true }, source = { account: true, token: true, scripts: 1 }
  const defaults = JSON.parse(invoke("policy", "{}"))
  assert.equal(defaults.scripts.length, 9)
  assert.equal(defaults.max_batch, 25)
  const { operations } = replay(new URL("../", import.meta.url), invoke, { cases: {
    core: [[core, true], [{ ...core, protocol: "http:" }, false], [{ ...core, credentials: true }, false], [{ ...core, token: false }, false]],
    source: [[source, true], [{ ...source, account: false }, false], [{ ...source, token: false }, false], [{ ...source, scripts: 0 }, false]],
    merge: [[{ pending: [event], events: [event, other] }, JSON.stringify({ events: [
      { ...event, occurrences: 1000, attributes: { ...event.attributes, requests: 2 } }, other], dropped: 0 })]],
    take: [[{ policy: { ...defaults, max_batch: 2 }, events: [event, other, event] },
      JSON.stringify({ events: [event, other], signals: [signal, { ...signal, count: 200 }], rest: [event] })]],
    turn: [[{ now: 5, started: 5, progress: 5, next_at: 0, lease: 0, own: false, poll: false }, '{"action":"send","wait_ms":0,"next_at":11005,"lease":12005}']],
    pace: [[{ kind: "events", status: 429, retry_after: 2, failures: 0, jitter: 5 }, '{"action":"retry","wait_ms":2005,"failures":1}']],
    health: [["", '{"ok":true,"service":"blasto-cf-telemetry-tail"}']],
    policy: [[{ TELEMETRY_SCRIPTS: "a, b", MAX_BATCH_SIZE: "99" }, JSON.stringify({ ...defaults, scripts: ["a", "b"], max_batch: 26 })]],
    plan: [[{ policy: defaults, source: "cf_tail", samples: [] }, '{"events":[],"accepted":0}']],
  } })
  assert.equal(operations.length, 11)
})
