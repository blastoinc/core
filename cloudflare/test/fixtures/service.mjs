import { request as httpRequest } from "node:http"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { Miniflare, Response } from "miniflare"
import { migrate, options } from "../../../scripts/migrate-to-mysql.mjs"
import { bundle, schema, secret, url } from "./direct.mjs"
import { checkin, licenseEnv, modules } from "../licensed.mjs"

export const origin = "https://core.test"
export const unavailable = { error: "storage_unavailable" }
const httpTargets = ["object", "database", "late"]
const fixtureHost = name => name + ".core-fixture.test"

// Inspect or change Core while its outbound fixture holds the provider reply.
export function providerGate(t) {
  let next
  return {
    async arrive(call) {
      const checkpoint = next
      next = undefined
      if (!checkpoint) return
      checkpoint.arrived.resolve(call)
      await checkpoint.reply.promise
    },
    async during(start, check) {
      const arrived = Promise.withResolvers(), reply = Promise.withResolvers()
      t.signal.addEventListener("abort", reply.resolve, { once: true })
      next = { arrived, reply }
      const response = Promise.resolve().then(start)
      try {
        const call = await Promise.race([arrived.promise, response.then(() => {
          throw new Error("Core responded before reaching the provider fixture")
        })])
        await check(call)
      } finally {
        next = undefined
        reply.resolve()
        t.signal.removeEventListener("abort", reply.resolve)
        await response.catch(() => {})
      }
      return response
    },
  }
}

// Miniflare keeps one Hyperdrive proxy for each binding name, whichever Worker has it, and closes only the last
// one made. So on MySQL each Worker here gets a name of its own, and this entry hands it to Core as HYPERDRIVE.
const workerEntry = (mysql, host) => `
  import worker, { ForemanState as Base } from "./index.js"
  export * from "./index.js"
  ${mysql ? `
  const known = new WeakMap()
  const named = env => {
    if (!known.has(env)) known.set(env, { ...env, HYPERDRIVE: env[Object.keys(env).find(key => key.startsWith("HYPERDRIVE_"))] })
    return known.get(env)
  }
  export class ForemanState extends Base { constructor(ctx, env) { super(ctx, named(env)) } }
  ` : "const named = env => env"}
  export default {
    async fetch(request, env, ctx) {
      const trace = request.headers.get("X-Core-Fixture-Trace")
      if (trace) console.log("CORE_FIXTURE_TRACE " + trace + " worker")
      ${host ? `
      const url = new URL(request.url)
      if (url.hostname === ${JSON.stringify(host)}) request = new Request(${JSON.stringify(origin)} + url.pathname + url.search, request)
      ` : ""}
      const fixtureUrl = new URL(request.url)
      if (request.method === "GET" && fixtureUrl.pathname === "/__core-fixture/intake-object") {
        const key = fixtureUrl.searchParams.get("key")
        const object = key && await env.STORAGE_BUCKET.get(key)
        if (!object) return new Response(null, { status: 404 })
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await object.arrayBuffer()))
        const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("")
        return Response.json({ contentType: object.httpMetadata?.contentType, size: object.size, digest })
      }
      if (request.headers.has("X-Fixture-Disconnected")) {
        const signal = AbortSignal.abort(new Error("client disconnected"))
        try { return await worker.fetch(new Request(request, { signal }), named(env), ctx) }
        catch (error) {
          if (error.message !== "client disconnected") throw error
          return new Response(null, { status: 499 })
        }
      }
      if (request.headers.has("X-Fixture-Interrupted-Upload")) {
        const body = new ReadableStream({ pull(controller) { controller.error(new Error("interrupted upload")) } })
        const upload = new Request(request.url, { method: request.method, headers: request.headers, body })
        try { return await worker.fetch(upload, named(env), ctx) }
        catch (error) {
          if (error.message !== "interrupted upload") throw error
          return new Response(null, { status: 499 })
        }
      }
      const probe = request.headers.has("X-Fixture-Telemetry-Stream")
      let read = false
      if (probe) {
        const body = new ReadableStream({ pull(controller) {
          read = true
          controller.enqueue(new TextEncoder().encode("{}"))
          controller.close()
        } }, { highWaterMark: 0 })
        request = new Request(request.url, { method: request.method, headers: request.headers, body })
      }
      const response = await worker.fetch(request, named(env), ctx)
      if (trace) console.log("CORE_FIXTURE_TRACE " + trace + " worker-" + response.status)
      if (!probe) return response
      const headers = new Headers(response.headers)
      headers.set("X-Fixture-Body-Read", String(read))
      return new Response(response.body, { status: response.status, headers })
    },
    scheduled: (event, env, ctx) => worker.scheduled(event, named(env), ctx),
  }`

export function directWorker(name, backend, telemetryStream = false, trace = false, r2 = true, host) {
  const mysql = backend === "mysql"
  return {
    name, modules: [...(mysql || telemetryStream || trace || host ? [{ type: "ESModule", path: "entry.js", contents: workerEntry(mysql, host) }] : []),
      ...modules(bundle())],
    compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "core" }, ...(r2 ? { r2Buckets: { STORAGE_BUCKET: "core" } } : {}),
    ...(mysql ? { hyperdrives: { ["HYPERDRIVE_" + name]: url } } : {}),
  }
}

export async function fixtureSql(t, backend, mf, name) {
  if (backend === "mysql") {
    const { createConnection } = await import("mysql2/promise")
    const connection = await createConnection(url)
    t.after(() => connection.end())
    for (const statement of schema("mysql")) await connection.query(statement)
    return async (text, params = []) => (await connection.query(text, params))[0]
  }
  const db = await mf.getD1Database("DB", name)
  const migrations = schema("d1")
  for (let start = 0; start < migrations.length; start += 24)
    await db.batch(migrations.slice(start, start + 24).map(statement => db.prepare(statement)))
  return async (text, params = []) => (await db.prepare(text).bind(...params).all()).results
}

async function withinFixtureDeadline(work, milliseconds, message) {
  const timer = new AbortController(), request = new AbortController()
  const deadline = sleep(milliseconds, null, { signal: timer.signal }).then(() => {
    const error = new Error(message)
    error.name = "FixtureTimeout"
    request.abort(error)
    throw error
  })
  try { return await Promise.race([Promise.resolve().then(() => work(request.signal)), deadline]) }
  finally { timer.abort() }
}

// Keep each integration request on its own loopback socket until the response body has arrived.
export function loopback(endpoint, { method, body, headers, signal }, trace) {
  return new Promise((resolve, reject) => {
    const length = body != null ? Buffer.byteLength(body) : method === "DELETE" ? 0 : undefined
    const request = httpRequest(endpoint, { method, agent: false, signal,
      headers: { ...(length !== undefined && { "Content-Length": length }), ...headers } }, response => {
      trace?.push("client-" + response.statusCode)
      const chunks = []
      response.on("data", chunk => chunks.push(chunk))
      response.once("error", reject)
      response.once("end", () => {
        trace?.push("client-body")
        const headers = new Headers()
        for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1])
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode, headers }))
      })
    })
    request.once("error", reject)
    request.end(body)
  })
}

const containerFixture = `
  import { DurableObject } from "cloudflare:workers"
  export class ContainerTest extends DurableObject {
    async call(action, values) {
      const answer = await this.env.CONTAINER_TEST.fetch("https://test.invalid/" + action, { method: "POST",
        body: JSON.stringify({ id: this.ctx.id.toString(), values }) })
      if (!answer.ok) throw Error("Container fixture failed")
    }
    launch(env) { return this.call("launch", env) }
    stop() { return this.call("stop") }
  }
`

export async function pair(t, backend, { ttl = "5", admin, mail, github, workspaceExecutor, container, extraBindings, outbound,
    httpDispatch = false, requestTimeout = 30_000, telemetryStream = false, r2 = true } = {}) {
  const trace = httpDispatch && process.env.CI === "true"
  const traces = new Map()
  let traceId = 0
  const watch = (stream, output) => createInterface({ input: stream }).on("line", line => {
    const event = /CORE_FIXTURE_TRACE (\d+) ([\w-]+)/.exec(line)
    if (event) traces.get(Number(event[1]))?.push(event[2])
    else output.write(line + "\n")
  })
  const shared = name => {
    const host = httpDispatch && httpTargets.includes(name) ? fixtureHost(name) : undefined
    const routes = [...(name === "object" ? ["core.test/*"] : []), ...(host ? [host + "/*"] : [])]
    return {
      ...directWorker(name, backend, telemetryStream, trace, r2, host),
      ...(routes.length ? { routes } : {}),
      ...(workspaceExecutor ? { serviceBindings: { FOREMAN_WORKSPACE_EXECUTOR: workspaceExecutor } } : {}),
      outboundService: async request => {
        const reply = await outbound?.(request)
        if (reply) return reply
        if (github && new URL(request.url).origin === "https://api.github.com") return github(request)
        // The mail provider keeps what it was asked to send.
        if (mail && request.url === "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send")
          return (mail.push(await request.json()), Response.json({ success: true }))
        // Blasto Admin is down when a test says so, and counts who asked.
        if (admin?.down && request.url === "https://license.test/api/v1/licenses/checkin") return (admin.calls++, new Response("down", { status: 503 }))
        return checkin(request) ?? Response.error()
      },
    }
  }
  // A lease of five seconds: long enough for a slow machine to freeze Core first, and short enough to wait for.
  const bindings = { ...licenseEnv, ...extraBindings, CORE_API_TOKEN: "admin-token", BLASTO_DATABASE: backend === "mysql" ? "hyperdrive_mysql" : "d1",
    CORE_MIGRATION_SECRET: secret, LEASE_TTL: ttl, ...(mail ? { EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_EMAIL_API_TOKEN: "mail-token", EMAIL_FROM: "core@example.test" } : {}) }
  const mf = new Miniflare({ ...(trace && { handleRuntimeStdio(stdout, stderr) {
    watch(stdout, process.stdout)
    watch(stderr, process.stderr)
  } }), workers: [
    ...(container ? [{ name: "containers", modules: true, script: containerFixture, compatibilityDate: "2026-01-01",
      serviceBindings: { CONTAINER_TEST: container }, durableObjects: { ContainerTest: { className: "ContainerTest", useSQLite: true } } }] : []),
    { ...shared("object"), bindings, durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } },
    { ...shared("database"), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true },
        ...(container ? { CORE_CONTAINER: { className: "ContainerTest", scriptName: "containers", useSQLite: true } } : {}) } },
    // Two more deployments like it, which get their first request late and so look at the database late.
    ...["late", "stale"].map(name => ({ ...shared(name), bindings: { ...bindings, BLASTO_SERVE_FROM: "database" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } })),
    // A deployment that names a store Core does not know.
    { ...shared("unknown"), bindings: { ...bindings, BLASTO_SERVE_FROM: "d1" },
      durableObjects: { CORE_STATE: { className: "ForemanState", scriptName: "object", useSQLite: true } } },
  ] })
  t.after(() => httpDispatch ? withinFixtureDeadline(() => mf.dispose(), 15_000, "Fixture Worker shutdown timed out") : mf.dispose())
  const fixtureQuery = await fixtureSql(t, backend, mf, "object")
  const sql = httpDispatch ? (statement, params) =>
    withinFixtureDeadline(() => fixtureQuery(statement, params), 30_000, "Fixture database query timed out") : fixtureQuery
  const request = async name => {
    if (httpDispatch && httpTargets.includes(name)) {
      const endpoint = await mf.ready
      return async (path, init = {}) => {
        const id = trace ? ++traceId : undefined, stages = id ? [] : undefined
        if (id) traces.set(id, stages)
        const label = (init.method ?? "GET") + " " + path.split("?")[0]
        const headers = Object.fromEntries(new Headers(init.headers))
        // Select the Worker at the local HTTP entry point and let its fixture entry restore the canonical origin.
        headers.host = fixtureHost(name)
        if (id) headers["X-Core-Fixture-Trace"] = String(id)
        try {
          return await withinFixtureDeadline(signal => loopback(new URL(path, endpoint),
            { ...init, headers, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal }, stages),
          requestTimeout, label + " timed out")
        } catch (error) {
          if (id && (error?.name === "FixtureTimeout" || init.signal?.reason?.name === "TimeoutError")) {
            const stage = stages.join(" -> ") || "none"
            if (backend === "d1") throw new Error(`${label} timed out (${stage})`, { cause: error })
            const store = await withinFixtureDeadline(async () => {
              await fixtureQuery("SELECT 1 AS ready")
              const status = await fixtureQuery("SHOW GLOBAL STATUS WHERE Variable_name IN (" +
                "'Threads_connected','Max_used_connections','Connection_errors_max_connections')").catch(() => [])
              return ["ready", ...status.map(row => row.Variable_name + "=" + Number(row.Value))].join(", ")
            }, 2000, "Database probe timed out").catch(failure => failure.name === "FixtureTimeout" ? "timed out" : "failed")
            throw new Error(`${label} timed out (${stage}, database ${store})`, { cause: error })
          }
          throw error
        } finally {
          if (id) traces.delete(id)
        }
      }
    }
    const worker = await mf.getWorker(name)
    return (path, init) => worker.fetch(origin + path, init)
  }
  const sender = async name => {
    const send = await request(name)
    return async (path, { method = "GET", body, token = "admin-token", headers = {} } = {}) => {
      const response = await send(path, { method, body: body && JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers } })
      const data = await response.json().catch(() => null)
      return { status: response.status, retry: response.headers.get("Retry-After"), body: data }
    }
  }
  const object = await sender("object"), database = await sender("database"), unknown = await sender("unknown")
  const late = await sender("late"), stale = await sender("stale")
  const raw = async (name, path, init) => (await mf.getWorker(name)).fetch("https://core.test" + path, init)
  const call = (method, step, body, send = object) =>
    send("/api/migration/" + step, { method, body: method === "POST" ? body ?? {} : undefined, headers: { "X-Blasto-Migration-Secret": secret } })
  const run = async (...args) => {
    const lines = []
    return { code: await migrate(options(["--target", backend, ...args]), call, { log: line => lines.push(line), wait: () => sleep(20) }), lines }
  }
  const tick = async (name = "database", cron = "* * * * *") => (await mf.getWorker(name)).scheduled({ cron, scheduledTime: Date.now() })
  const mark = async () => (await sql("SELECT v FROM core_meta WHERE k='moved'")).map(row => JSON.parse(row.v))
  const browser = (path, init) => mf.dispatchFetch("https://core.test" + path, init)
  const getObject = async key => (await mf.getR2Bucket("STORAGE_BUCKET", "object")).get(key)
  const bucket = () => mf.getR2Bucket("STORAGE_BUCKET", "object")
  return { object, database, unknown, late, stale, call, run, sql, tick, mark, browser, request, raw, getObject, bucket }
}
