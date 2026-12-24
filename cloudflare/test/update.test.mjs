import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias,
  external: ["cloudflare:workers"], format: "esm", write: false,
}).outputFiles[0].text
const origin = "https://dashboard.test"
const latest = "https://api.github.com/repos/blastoinc/core/releases/latest"
const repo = "https://api.github.com/repos/blastoinc/core"
const missing = "Set CORE_RELEASES_TOKEN with read-only Contents access to blastoinc/core, or connect a GitHub token in Connections & Secrets."
const denied = "The GitHub releases token cannot read blastoinc/core. Grant CORE_RELEASES_TOKEN or the connected GitHub token read-only Contents access."

function worker(t, bindings = {}, github) {
  const calls = []
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", CORE_API_TOKEN: "admin", ...bindings },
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

test("release check falls back to the Connections GitHub token", async t => {
  const { request, calls } = worker(t, { CORE_RELEASES_TOKEN: "  " }, release("v0.2.4"))
  await request("/api/connections", { provider: "github", env: { GITHUB_TOKEN: "connected-token" } })
  const result = await request("/api/update/check")
  assert.equal(result.latest_version, "0.2.4")
  assert.equal(result.update_available, false)
  assert.deepEqual(calls.map(call => call.auth), ["Bearer connected-token"])
})

test("missing releases token returns a clear error and skips GitHub", async t => {
  const { request, calls } = worker(t, {}, () => {
    throw Error("GitHub should not be called without a token")
  })
  const result = await request("/api/update/check")
  assert.equal(result.error, missing)
  assert.equal(result.update_available, false)
  assert.equal(result.latest_version, null)
  assert.equal(calls.length, 0)
  const spanish = await request("/api/update/check", undefined, { "Accept-Language": "es" })
  assert.match(spanish.error, /CORE_RELEASES_TOKEN/)
  assert.match(spanish.error, /blastoinc\/core/)
  assert.doesNotMatch(spanish.error, /Set CORE_RELEASES_TOKEN/)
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
