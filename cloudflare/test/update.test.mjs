import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./harness.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias,
  external: ["cloudflare:workers"], format: "esm", write: false,
}).outputFiles[0].text
const origin = "https://dashboard.test"
const latest = "https://api.github.com/repos/blastoinc/core/releases/latest"
const repo = "https://api.github.com/repos/blastoinc/core"
const missing = "GitHub did not show the releases of blastoinc/core. Try again later, or set CORE_RELEASES_TOKEN with read-only Contents access to blastoinc/core."
const denied = "The GitHub releases token cannot read blastoinc/core. Grant CORE_RELEASES_TOKEN or the connected GitHub token read-only Contents access."

function worker(t, bindings = {}, github) {
  const calls = []
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { CORE_API_TOKEN: "admin", ...bindings },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    outboundService: async req => {
      if (!req.url.startsWith("https://api.github.com/")) return Response.error()
      calls.push({ url: req.url, auth: req.headers.get("Authorization") })
      return github ? github(req, calls) : Response.error()
    },
  })
  t.after(() => mf.dispose())
  const request = async (path, data, headers = {}) => {
    const response = await mf.dispatchFetch(origin + path, {
      method: data ? "POST" : "GET", redirect: "manual",
      headers: { Authorization: "Bearer admin", Origin: origin, "Content-Type": "application/json", ...headers },
      body: data && JSON.stringify(data),
    })
    assert.equal(response.status, 200, path + " returned " + response.status)
    return response.json()
  }
  return { request, calls }
}

function release(tag = "v9.9.9") {
  return req => {
    if (req.url === latest) return Response.json({ tag_name: tag })
    if (req.url === repo) return Response.json({ full_name: "blastoinc/core", private: true })
    return Response.error()
  }
}

test("release check uses CORE_RELEASES_TOKEN before a connected GitHub token", async t => {
  const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "releases-token" }, release())
  await request("/api/connections", { provider: "github", token: "connected-token" })
  const result = await request("/api/update/check")
  assert.equal(result.latest_version, "9.9.9")
  assert.equal(result.update_available, true)
  assert.equal(result.error, undefined)
  assert.deepEqual(calls.map(call => call.auth), ["Bearer releases-token"])
  assert.equal(calls[0].url, latest)
  assert.doesNotMatch(JSON.stringify(result), /releases-token|connected-token/)
})

test("the release check needs no token for a public repository and sends none", async t => {
  const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "  " }, release("v0.2.5"))
  await request("/api/connections", { provider: "github", env: { GITHUB_TOKEN: "connected-token" } })
  const result = await request("/api/update/check")
  assert.equal(result.latest_version, "0.2.5")
  assert.equal(result.update_available, false)
  assert.equal(result.error, undefined)
  assert.deepEqual(calls, [{ url: latest, auth: null }])
})

test("a refused anonymous check retries once with the Connections GitHub token", async t => {
  for (const status of [403, 404, 429]) {
    const { request, calls } = worker(t, {}, req =>
      req.headers.get("Authorization") ? release()(req) : new Response("nope", { status }))
    await request("/api/connections", { provider: "github", env: { GITHUB_TOKEN: "connected-token" } })
    const result = await request("/api/update/check")
    assert.equal(result.latest_version, "9.9.9")
    assert.deepEqual(calls.map(call => call.auth), [...status === 404 ? [null, null] : [null], "Bearer connected-token"])
  }
})

test("a refused check without any token explains what to do", async t => {
  for (const status of [403, 404, 429]) {
    const { request, calls } = worker(t, {}, () => new Response("nope", { status }))
    const result = await request("/api/update/check")
    assert.equal(result.error, missing)
    assert.equal(result.update_available, false)
    assert.equal(result.latest_version, null)
    assert.equal(calls.length, status === 404 ? 2 : 1)
    const spanish = await request("/api/update/check", undefined, { "Accept-Language": "es" })
    assert.match(spanish.error, /^GitHub no mostró .*CORE_RELEASES_TOKEN/)
  }
})

test("401 and 403 do not retry GitHub anonymously", async t => {
  for (const status of [401, 403]) {
    const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "releases-token" }, () =>
      new Response("nope", { status }))
    const result = await request("/api/update/check?refresh=1")
    assert.equal(result.error, denied)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].auth, "Bearer releases-token")
    assert.equal(calls[0].url, latest)
    assert.doesNotMatch(result.error, /HTTP 40[13]/)
  }
})

test("private repo 404 with a token is reported as missing access", async t => {
  const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "releases-token" }, req =>
    new Response("missing", { status: 404 }))
  const result = await request("/api/update/check")
  assert.equal(result.error, denied)
  assert.equal(result.message, undefined)
  assert.deepEqual(calls.map(call => call.url), [latest, repo])
  assert.ok(calls.every(call => call.auth === "Bearer releases-token"))
})

test("visible repository with no releases keeps the empty release message", async t => {
  const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "releases-token" }, req => {
    if (req.url === latest) return new Response("missing", { status: 404 })
    if (req.url === repo) return Response.json({ full_name: "blastoinc/core" })
    return Response.error()
  })
  const result = await request("/api/update/check")
  assert.equal(result.message, "No releases published yet")
  assert.equal(result.error, undefined)
  assert.deepEqual(calls.map(call => call.url), [latest, repo])
})

test("policy runtime failures in the updater propagate instead of a cached error or failed job", async () => {
  const update = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/update.ts"], bundle: true, format: "esm", write: false,
    alias,
  }).outputFiles[0].text).toString("base64"))
  const { readFileSync } = await import("node:fs")
  globalThis.BLASTO_PROGRAM ??= new WebAssembly.Module(readFileSync(import.meta.dirname + "/../generated/blasto/program.wasm"))
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const store = {}
  const fleet = { get: k => store[k], put: (k, v) => { store[k] = v },
    connections: () => ({ github: () => ({ env: { GITHUB_TOKEN: "t" } }) }) }
  const updater = new update.Updater({ CORE_RELEASES_TOKEN: "t", CORE_UPDATE_REPO: "blastoinc/core" }, fleet)
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    url = String(url)
    if (url.endsWith("/releases/latest")) return Response.json({ tag_name: "v9.9.9" })
    if (url.includes("/runs?")) return Response.json({ workflow_runs: [] })
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 })
    return Response.json({})
  }
  const call = (path, method = "GET") => updater.handle(new URL("https://dashboard.test" + path), method, true)
  const faulted = async (ops, fn) => {
    const restore = faultBlastoOps(ops)
    try { await assert.rejects(fn, error => error.name === "BlastoRuntimeError") } finally { restore() }
  }
  try {
    assert.equal((await call("/api/update/check")).status, 200)
    await faulted(["releaseReply"], () => call("/api/update/check?refresh=1"))
    await faulted(["releaseNewer"], () => call("/api/update/check?refresh=1"))
    // An ordinary GitHub failure is still reported as a release error.
    globalThis.fetch = async () => { throw new Error("offline") }
    const failed = await call("/api/update/check?refresh=1")
    assert.equal(failed.status, 200)
    assert.ok((await failed.json()).error)
    globalThis.fetch = async url => String(url).includes("/runs?") ? Response.json({ workflow_runs: [] })
      : String(url).endsWith("/dispatches") ? new Response(null, { status: 204 }) : Response.json({ tag_name: "v9.9.9" })
    await faulted(["updateWorkflow"], () => call("/api/update", "POST"))
    store.update = { state: "running", message: "", method: "workflow", from: "0.2.5", started: Date.now(), after: 0 }
    await faulted(["updateWorkflow"], () => call("/api/update/status"))
    assert.equal((await call("/api/update/status")).status, 200)
  } finally { globalThis.fetch = original }
})
