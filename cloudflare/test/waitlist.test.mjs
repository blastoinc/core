import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"
import { faultBlastoOps } from "./fixtures/blasto_fault.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const unit = buildSync({
  stdin: { contents: 'export * from "./src/waitlist"; export { outbox } from "./src/email"', resolveDir: process.cwd() },
  bundle: true, format: "esm", write: false, alias,
}).outputFiles[0].text
const api = await import("data:text/javascript;base64," + Buffer.from(unit).toString("base64"))

const script = buildSync({
  entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
  format: "esm", write: false,
}).outputFiles[0].text
const origin = "https://dashboard.test"
const credentials = { username: "owner", password: randomUUID() }

function memory() {
  const data = new Map()
  return { get: key => data.get(key), put: (key, value) => data.set(key, structuredClone(value)) }
}

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { BLASTO_INVITE_CODES: "TEST", ...bindings },
    outboundService, durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  return async (path, data, headers = {}, status = 200, method = data ? "POST" : "GET") => {
    const response = await mf.dispatchFetch(origin + path, {
      redirect: "manual", method,
      headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: data ? JSON.stringify(data) : undefined,
    })
    if (status) assert.equal(response.status, status, path + " returned " + response.status)
    return response
  }
}

test("waitlist listing paginates and stays compatible without page or limit", () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org", language: "es" }, "a")
  api.record(store, { name: "Bea", email: "bea@example.org" }, "b")
  api.record(store, { name: "Cy", email: "cy@example.org" }, "c")
  const rows = store.get("waitlist")
  rows[0].created_at = "2026-01-01T00:00:00.000Z"
  rows[1].created_at = "2026-01-02T00:00:00.000Z"
  rows[2].created_at = "2026-01-03T00:00:00.000Z"
  store.put("waitlist", rows)
  const listed = api.listing(store, new URL("https://core.example/api/waitlist"))
  assert.deepEqual(listed.requests.map(row => row.id), ["c", "b", "a"])
  assert.equal(listed.total, 3)
  assert.equal(listed.has_next, false)
  const page = api.listing(store, new URL("https://core.example/api/waitlist?page=2&limit=2"))
  assert.deepEqual(page.requests.map(row => row.id), ["a"])
  assert.equal(page.page, 2)
  assert.equal(page.page_size, 2)
  assert.equal(page.total_pages, 2)
  assert.equal(page.has_prev, true)
  assert.equal(page.has_next, false)
  assert.throws(() => api.listing(store, new URL("https://core.example/api/waitlist?page=nope")))
})

test("approval skips email when delivery is not configured", async () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org" }, "a")
  api.outbox.length = 0
  const result = await (await api.approve({}, store, "a", "https://core.example")).json()
  assert.equal(result.email, "skipped")
  assert.equal(result.request.status, "approved")
  assert.equal(api.outbox.some(item => item.kind === "waitlist_approved"), false)
  const again = await (await api.approve({}, store, "a", "https://core.example")).json()
  assert.equal(again.already_approved, true)
  assert.equal(again.email, "skipped")
})

test("approval sends a friendly email when Cloudflare Email is configured", async () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org", language: "es" }, "a")
  const sent = []
  const env = {
    EMAIL: { send: async message => { sent.push(message) } },
    EMAIL_FROM: "hello@blasto.dev", EMAIL_FROM_NAME: "Blasto Core", EMAIL_REPLY_TO: "hello@blasto.dev",
  }
  const result = await (await api.approve(env, store, "a", "https://core.example")).json()
  assert.equal(result.email, "sent")
  assert.equal(sent[0].to, "ana@example.org")
  assert.match(sent[0].subject, /You are approved/)
  assert.match(sent[0].text, /Ana/)
  assert.match(sent[0].text, /https:\/\/core.example\//)
})

test("approval reports email errors without undoing the approval", async () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org" }, "a")
  const env = { EMAIL: { send: async () => { throw Error("down") } }, EMAIL_FROM: "hello@blasto.dev" }
  const result = await (await api.approve(env, store, "a", "https://core.example")).json()
  assert.equal(result.email, "error")
  assert.equal(store.get("waitlist")[0].status, "approved")
})

test("bulk approve returns approved, skipped, failed and email counts", async () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org" }, "a")
  api.record(store, { name: "Bea", email: "bea@example.org" }, "b")
  api.record(store, { name: "Cy", email: "cy@example.org" }, "c")
  await api.approve({}, store, "c", "https://core.example")
  const env = { EMAIL: { send: async () => {} }, EMAIL_FROM: "hello@blasto.dev" }
  const result = await (await api.bulk(env, store, { ids: ["a", "c", "missing", "a"] }, "https://core.example")).json()
  assert.deepEqual(result.approved, ["a"])
  assert.deepEqual(result.already_approved, ["c"])
  assert.deepEqual(result.skipped, ["c"])
  assert.deepEqual(result.failed, ["missing"])
  assert.equal(result.emails_sent, 1)
  assert.equal(result.email_errors, 0)
  assert.equal((await api.bulk(env, store, { ids: [] }, "https://core.example")).status, 400)
})

test("owner waitlist routes require auth and support review after a public join", async t => {
  const success = { ok: true, api_version: "1", data: { request: { id: "a", status: "pending" } } }
  const request = server(t, { BLASTO_ADMIN_URL: "https://admin.test" }, async req => {
    if (req.url === "https://admin.test/api/v1/waitlist") return Response.json(success)
    return Response.error()
  })
  await request("/auth/setup", { invite_code: "TEST", ...credentials })
  const login = await request("/auth/login", credentials)
  const session = { Cookie: login.headers.get("Set-Cookie").split(";")[0] }
  await request("/api/waitlist", undefined, {}, 401)
  const join = await request("/api/waitlist", { name: "Ana", email: "ana@example.org", language: "en", source: "core" },
    { Origin: "https://blasto.dev" })
  assert.equal(join.headers.get("Access-Control-Allow-Origin"), "*")
  const listed = await (await request("/api/waitlist", undefined, session)).json()
  assert.equal(listed.total, 1)
  assert.equal(listed.requests[0].id, "a")
  const page = await (await request("/api/waitlist?page=1&limit=20", undefined, session)).json()
  assert.equal(page.page_size, 20)
  assert.equal(page.has_prev, false)
  const approved = await (await request("/api/waitlist/a/approve", {}, session)).json()
  assert.equal(approved.email, "skipped")
  assert.equal(approved.request.status, "approved")
  const bulk = await (await request("/api/waitlist/bulk-approve", { ids: ["a", "missing"] }, session)).json()
  assert.deepEqual(bulk.already_approved, ["a"])
  assert.deepEqual(bulk.failed, ["missing"])
  assert.equal(bulk.emails_sent, 0)
})

test("delete removes one entry in any status and refuses unknown ids", async () => {
  const store = memory()
  api.record(store, { name: "Ana", email: "ana@example.org" }, "a")
  api.record(store, { name: "Bea", email: "bea@example.org" }, "b")
  api.record(store, { name: "Cy", email: "cy@example.org" }, "c")
  await api.approve({}, store, "b", "https://core.example")
  const remove = id => api.route({}, store, "DELETE", new URL("https://core.example/api/waitlist/" + id), {})
  for (const id of ["a", "b"]) {
    const response = await remove(id)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, id })
  }
  assert.deepEqual(store.get("waitlist").map(row => row.id), ["c"])
  for (const id of ["a", "missing", "bulk-approve", "c/approve", ""]) assert.equal((await remove(id)).status, 404, id)
  assert.deepEqual(store.get("waitlist").map(row => row.id), ["c"])
  const restore = faultBlastoOps(["waitlistDeletion"])
  try {
    await assert.rejects(remove("c"), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
  assert.equal(store.get("waitlist").length, 1)
})

test("only an owner can delete a waitlist entry, and the deletion is audited", async t => {
  const success = { ok: true, api_version: "1", data: { request: { id: "a", status: "pending" } } }
  const request = server(t, { BLASTO_ADMIN_URL: "https://admin.test" }, async () => Response.json(success))
  await request("/auth/setup", { invite_code: "TEST", ...credentials })
  const login = await request("/auth/login", credentials)
  const session = { Cookie: login.headers.get("Set-Cookie").split(";")[0] }
  await request("/api/waitlist", { name: "Ana", email: "ana@example.org" })
  await request("/api/users", { id: "sam", username: "sam", core_role: "admin" }, session)
  const { token } = await (await request("/api/users/sam/token", {}, session)).json()
  const remove = (id, headers, status) => request("/api/waitlist/" + id, undefined, headers, status, "DELETE")
  await remove("a", {}, 401)
  await remove("a", { Authorization: "Bearer " + token }, 403)
  await remove("a", { ...session, Origin: "https://other.test" }, 403)
  const total = async () => (await (await request("/api/waitlist", undefined, session)).json()).total
  assert.equal(await total(), 1)
  await remove("missing", session, 404)
  assert.deepEqual(await (await remove("a", session, 200)).json(), { ok: true, id: "a" })
  assert.equal(await total(), 0)
  await remove("a", session, 404)
  const { entries } = await (await request("/api/trust/audit?action=data.delete", undefined, session)).json()
  assert.ok(entries.some(row => row.decision === "allow" && row.inputs?.path === "/api/waitlist/a"))
  assert.ok(!JSON.stringify(entries).includes("ana@example.org"))
})

test("policy runtime failures in waitlist pagination propagate instead of HTTP 400", async () => {
  const store = memory()
  api.record(store, { name: "Cy", email: "cy@example.org" }, "c")
  const restore = faultBlastoOps(["waitlistPage"])
  try {
    await assert.rejects(api.route({}, store, "GET", new URL("https://core.example/api/waitlist?page=1&limit=2"), {}),
      error => error.name === "BlastoRuntimeError")
  } finally { restore() }
  // Invalid pagination is still refused with 400.
  assert.equal((await api.route({}, store, "GET", new URL("https://core.example/api/waitlist?page=nope"), {})).status, 400)
  assert.equal((await api.route({}, store, "GET", new URL("https://core.example/api/waitlist?page=1&limit=2"), {})).status, 200)
})
