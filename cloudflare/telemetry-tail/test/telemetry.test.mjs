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
const { default: worker, invoke } = await import("data:text/javascript;base64," +
  Buffer.from(outputFiles[0].contents).toString("base64"))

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
const manual = () => worker.fetch(request("/poll", "POST", "Bearer " + env.POLL_AUTH_TOKEN), env)

let calls, warnings, respond
test.beforeEach(t => {
  calls = []
  warnings = []
  respond = () => Response.json({ ok: true, items: [] })
  t.mock.method(console, "warn", (...args) => warnings.push(args))
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const call = { ...options, url, body: JSON.parse(options.body) }
    calls.push(call)
    return respond(call)
  })
})

test("maps a fetch TraceItem to the Core envelope without headers, URL credentials or query", async () => {
  const url = "https://account:private@orders.example.test/items/12?key=private#private"
  await worker.tail([trace(503, {
    event: { request: { url, headers: { Authorization: "private" } }, response: { status: 503 } },
    exceptions: [{ name: "TypeError", message: "Failed 42", stack: "private" }],
    logs: [{ message: ["retry", 42] }, { message: "timeout" }],
  })], env)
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
    logs: '["retry",42]\ntimeout',
    attributes: { kind: "exception", source: "cf_tail", outcome: "ok", errors: 1, requests: 1,
      timestamp: new Date(now).toISOString(), fingerprint },
  }] })
  assert.deepEqual(calls[1].body, { bot_id: "orders", service: "orders", source: "pulse", signal: "error" })
})

test("suppresses secret and PII fields before fingerprinting or delivery", async () => {
  const unsafe = ["Basic fixture", "Bearer fixture", "ghp_fixture", "sk-fixture", "a.b.fixture",
    "cookie: fixture", "fixture@example.test", "111-22-3333", "192.0.2.1", "2001:db8::1",
    "0000 0000 0000 0000", "api key fixture", "https://user:fixture@host/path?query",
    "password=fixture", "private_key=fixture", "token=fixture"]
  await worker.tail(unsafe.map(message => trace(500, {
    event: { request: { url: "https://example.test/user/fixture%40example.test" } },
    exceptions: [{ name: "SSN", message }], logs: [{ message: [{ credential: "fixture" }] }],
  })), env)
  const events = calls.filter(c => c.url === intake).flatMap(c => c.body.events)
  assert.equal(events.length, unsafe.length)
  for (const event of events) {
    for (const key of ["route", "message", "exception_class", "logs"]) assert.equal(event[key], "[REDACTED]")
    assert.equal(event.attributes.fingerprint, events[0].attributes.fingerprint)
  }
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.body)), /fixture/)
})

test("groups changing numeric IDs and separates HTTP statuses", async () => {
  const event = (id, status) => ({ request: { url: "https://example.test/items/" + id }, response: { status } })
  await worker.tail([event(1, 500), event(321, 500), event(321, 502)].map(event => trace(0, { event })), env)
  const [a, b, c] = calls[0].body.events.map(e => e.attributes.fingerprint)
  assert.equal(a, b)
  assert.notEqual(b, c)
})

test("classifies exceptions, 5xx and slow wall or CPU time, including non-HTTP traces", async () => {
  await worker.tail([
    trace(200), trace(404), trace(499, { wallTime: 99.9, cpuTime: 9.9 }),
    trace(500, { wallTime: 100 }), trace(204, { wallTime: 100 }),
    trace(200, { cpuTime: 10 }), trace(0, { event: null, outcome: "exceededCpu" }),
    trace(0, { event: { cron: "*" }, outcome: "exception" }),
  ], { ...env, SLOW_WALL_MS: "100", SLOW_CPU_MS: "10" })
  assert.deepEqual(calls[0].body.events.map(e => [e.attributes.kind, e.severity_hint, e.status_code]), [
    ["http_5xx", "high", 500], ["slow_wall", "medium", 204], ["slow_cpu", "medium", 200],
    ["exception", "critical", 0], ["exception", "high", 0],
  ])
  assert.deepEqual(calls.slice(1).map(c => c.body.signal), ["error", "invariant", "error"])
})

test("drops healthy, unnamed, recursive and out-of-scan traces without making requests", async () => {
  const loop = url => trace(0, { event: { request: { url }, response: { status: 502 } } })
  await worker.tail([trace(200), trace(500, { scriptName: null }), trace(500, { scriptName: "blasto-cf-telemetry-tail" }),
    loop(intake + "?retry"), loop(breaker + "/")], env)
  await worker.tail([...Array(128).fill(trace(200)), trace(500)], env)
  assert.deepEqual(calls, [])
  assert.deepEqual(warnings, [])
})

test("bounds batches, flushes the remainder and clamps large limits below Core's caps", async () => {
  const rows = Array(128).fill(trace(200, { wallTime: 2000, logs: [{ message: "a".repeat(512) }] }))
  await worker.tail(rows, { ...env, MAX_BATCH_SIZE: "2", MAX_EVENTS_PER_FLUSH: "5" })
  assert.deepEqual(calls.map(c => c.body.events.length), [2, 2, 1])
  calls = []
  await worker.tail(rows, { ...env, MAX_BATCH_SIZE: "999", MAX_EVENTS_PER_FLUSH: "999" })
  assert.deepEqual(calls.map(c => c.body.events.length), [25, 25, 25, 25])
  for (const { body } of calls) assert.ok(Buffer.byteLength(JSON.stringify(body)) < 16_000_000)
})

test("a missing breaker rule is non-fatal and delivery continues", async () => {
  respond = ({ url }) => new Response(null, { status: url === breaker ? 404 : 200 })
  await worker.tail([trace(500), trace(502)], { ...env, MAX_BATCH_SIZE: "1" })
  assert.deepEqual(calls.map(c => c.url), [intake, breaker, intake, breaker])
  assert.deepEqual(warnings, [])
})

test("fails closed on missing credentials and unsafe Core origins", async () => {
  for (const bad of [{ CORE_INTAKE_TOKEN: "" }, { CORE_API_URL: "http://core.example.test" },
    { CORE_API_URL: "https://u:p@core.example.test" }, { CORE_API_URL: "" }])
    await worker.tail([trace(500)], { ...env, ...bad })
  assert.deepEqual(calls, [])
})

test("tail never retries or leaks failed responses, network errors or rejected intake to breakers", async () => {
  respond = () => new Response("private", { status: 429 })
  await worker.tail([trace(500), trace(501)], { ...env, MAX_BATCH_SIZE: "1" })
  respond = () => { throw new Error("private") }
  await worker.tail([trace(500)], env)
  respond = ({ url }) => new Response("private", { status: url === breaker ? 403 : 200 })
  await worker.tail([trace(500)], env)
  assert.deepEqual(calls.map(c => c.url), [intake, intake, intake, breaker])
  assert.deepEqual(warnings, Array(3).fill(["TELEMETRY_TAIL_FAILED"]))
})

test("malformed URLs, unserializable logs and oversized diagnostics do not spoil valid traces", async () => {
  const circular = {}
  circular.loop = circular
  await worker.tail([trace(0, {
    event: { request: { url: "invalid" } }, exceptions: [{ name: "Error", message: "a".repeat(256) + "@example.test" }],
    logs: [{ message: circular }, { message: "b".repeat(513) }],
  }), trace(503)], env)
  const [bad, good] = calls[0].body.events
  assert.equal(bad.route, "")
  assert.equal(bad.logs, "")
  assert.equal(bad.message, "exception 0")
  assert.equal(good.status_code, 503)
})

test("applies Core's UTF-8 and log line bounds before delivery", async () => {
  const lines = Array(60).fill("retry").join("\n")
  await worker.tail([trace(500, {
    exceptions: [{ name: "界".repeat(43), message: "界".repeat(171) }], logs: [{ message: lines }],
  }), trace(500, {
    exceptions: [{ name: "é".repeat(64), message: "é".repeat(256) }], logs: [{ message: lines + "\ntoken=fixture" }],
  })], env)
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
  await worker.scheduled({ scheduledTime: now }, env)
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
    await worker.scheduled(controller, env)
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
  const core = { protocol: "https:", credentials: false, token: true }, source = { account: true, token: true, scripts: 1 }
  const defaults = JSON.parse(invoke("policy", "{}"))
  assert.equal(defaults.scripts.length, 10)
  const { operations } = replay(new URL("../", import.meta.url), invoke, { cases: {
    core: [[core, true], [{ ...core, protocol: "http:" }, false], [{ ...core, credentials: true }, false], [{ ...core, token: false }, false]],
    source: [[source, true], [{ ...source, account: false }, false], [{ ...source, token: false }, false], [{ ...source, scripts: 0 }, false]],
    delivery: [["events", 200, true], ["events", 299, true], ["events", 300, false], ["events", 404, false], ["signal", 404, true], ["signal", 500, false]]
      .map(([kind, status, answer]) => [{ kind, status }, answer]),
    health: [["", '{"ok":true,"service":"blasto-cf-telemetry-tail"}']],
    policy: [[{ TELEMETRY_SCRIPTS: "a, b", MAX_BATCH_SIZE: "99" }, JSON.stringify({ ...defaults, scripts: ["a", "b"], max_batch: 25 })]],
    plan: [[{ policy: defaults, source: "cf_tail", samples: [] }, '{"batches":[],"accepted":0}']],
  } })
  assert.equal(operations.length, 8)
})
