// Fresh test-only database, two independent Durable Object lifetimes, real MySQL 8.
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Miniflare, Response, signed } from "./licensed.mjs"
import { bundle, url } from "./fixtures/direct.mjs"

test("managed Core restores owner sign-in from MySQL and honors a placement fence",
  { skip: !url && "Set MYSQL_TEST_URL to an empty disposable database" }, async t => {
  const mysql = await import("mysql2/promise")
  const db = await mysql.createConnection(url)
  let initialized = false
  t.after(async () => {
    try {
      if (initialized) await cleanup()
    } finally { await db.end() }
  })
  const schema = readFileSync(new URL("../../migrations/managed/001_core.sql", import.meta.url), "utf8")
  for (const sql of schema.replace(/^--.*$/gm, "").split(";")) if (sql.trim()) await db.query(sql)
  const tenant = randomUUID(), gateway = randomUUID(), token = randomUUID()
  const origin = "https://acme.core.blasto.dev"
  const rows = async (sql, params = []) => (await db.query(sql, params))[0]
  assert.deepEqual(await rows("SELECT slot FROM blasto_workspace"), [])
  assert.deepEqual(await rows("SELECT seq FROM blasto_core_rows LIMIT 1"), [])
  await db.query("INSERT INTO blasto_workspace(slot, workspace_id, cluster_name, serving) VALUES(1, ?, 'a', 1)", [tenant])
  initialized = true
  async function cleanup() {
    const found = await rows("SELECT slot FROM blasto_workspace WHERE workspace_id=?", [tenant])
    if (found.length) {
      await db.query("DELETE FROM blasto_core_rows")
      await db.query("DELETE FROM blasto_workspace WHERE workspace_id=?", [tenant])
    }
  }
  const env = { BLASTO_CLOUD_ID: tenant, BLASTO_CLOUD_CLUSTER: "a", BLASTO_SERVE_FROM: "managed",
    BLASTO_PUBLIC_URL: origin, LICENSE_TENANT_ID: tenant, CORE_API_TOKEN: token,
    BLASTO_DATABASE: "hyperdrive_mysql", BLASTO_GATEWAY_SECRET: gateway, CORE_SECRET_KEY: randomUUID() }
  const revision = async () => Number((await rows("SELECT revision FROM blasto_workspace WHERE slot=1"))[0].revision)
  const dispatched = []
  const run = async (bindings, check) => {
    const mf = new Miniflare({ script: bundle(), modules: true, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
      license: { ok: true, signed: signed({ tenant_id: tenant, entitlements: {
        products: ["core"], max_users: 2, instance_urls: { core: origin },
        cloud_owner_sha256: createHash("sha256").update(tenant + "\n" + owner.email).digest("hex"),
      } }) }, bindings: { ...env, ...bindings },
      outboundService: async req => {
        assert.equal(req.url, "https://api.openai.com/v1/chat/completions")
        dispatched.push(await revision())
        return Response.json({ choices: [{ message: { content: "not JSON" } }], usage: { total_tokens: 7 } })
      },
      r2Buckets: ["R2_BUCKET"], hyperdrives: { HYPERDRIVE: url },
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
    const request = async (path, data, expected = 200, extra = {}) => {
      const method = extra.method ?? (data ? "POST" : "GET")
      const response = await mf.dispatchFetch((extra.origin ?? origin) + path, { method,
        headers: { Origin: origin, "X-Blasto-Gateway": extra.bound ?? gateway, "Content-Type": "application/json",
          ...(path.startsWith("/api/") ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(data) })
      if (response.status !== expected) assert.fail(path + " responded " + response.status + " instead of " + expected)
      return response
    }
    try { await check(request) } finally { await mf.dispose() }
  }
  const owner = { username: "ana@example.org", email: "ana@example.org", password: randomUUID() }
  await run({}, async call => {
    await call("/api/state", undefined, 404, { origin: "https://wrong.core.blasto.dev" })
    await call("/api/state", undefined, 404, { bound: "" })
    await call("/api/storage/config", { database: "d1" }, 404, { method: "PUT" })
    await call("/api/migration/status", undefined, 404)
    const config = (await (await call("/api/storage/config")).json()).config
    assert.deepEqual([config.database, config.dialect, config.objects], ["hyperdrive", "mysql", "r2"])
    await call("/auth/setup", { ...owner, setup_token: randomUUID() }, 401)
    await call("/auth/setup", { ...owner, email: "other@example.org", username: "other@example.org", setup_token: token }, 403)
    const setup = await call("/auth/setup", { ...owner, setup_token: token })
    assert.ok(setup.headers.get("set-cookie"))
    await call("/api/license/activate", { license_key: randomUUID() }, 404)
    await call("/api/users", { id: "ben", username: "ben" })
    const denied = await call("/api/users", { id: "lee", username: "lee" }, 409)
    assert.equal((await denied.json()).code, "cloud_seat_limit")
    await call("/api/users/ben", { active: false }, 200, { method: "PATCH" })
    await db.query("UPDATE blasto_workspace SET seat_limit=1 WHERE workspace_id=?", [tenant])
    await call("/api/users/ben", { active: true }, 409, { method: "PATCH" })
    await call("/api/users", { id: "lee", username: "lee" }, 409)
    await db.query("UPDATE blasto_workspace SET seat_limit=2 WHERE workspace_id=?", [tenant])
    await call("/api/users", { id: "lee", username: "lee" })
    await call("/api/users/ben", { active: true }, 409, { method: "PATCH" })
    assert.ok((await rows("SELECT seq FROM blasto_core_rows WHERE collection='credentials' AND row_key='owner'")).length)
  })
  // No local SQLite data is carried over. The binding points to the same schema.
  await run({ OPENAI_API_KEY: "test-only-credential" }, async call => {
    const login = await call("/auth/login", owner)
    assert.ok(login.headers.get("set-cookie"))
    const members = (await (await call("/api/users")).json()).users
    assert.deepEqual(members.filter(u => u.active).map(u => u.id).sort(), ["lee", "owner"])
    await call("/auth/setup", { ...owner, setup_token: token }, 409)
    // The simulated provider must see the reserved usage in MySQL before
    // receiving the request. Its malformed answer still counts as an attempt.
    const before = await revision()
    await call("/api/v1/ai/route", { api_version: "1", task: "pulse.research", locale: "en", model: "auto",
      input: { industry: "Retail", persona: "Owner", workflow: "Returns", lenses: ["pain_mining"] },
      public_evidence: [{ source: "reddit", title: "Returns", url: "https://example.org" }] }, 502)
    assert.equal(dispatched.length, 1)
    assert.ok(dispatched[0] > before)
    assert.ok(await revision() > dispatched[0])
    await db.query("UPDATE blasto_workspace SET serving=0 WHERE workspace_id=?", [tenant])
    await call("/api/state", undefined, 503)
  })
  await run({ BLASTO_CLOUD_CLUSTER: "b" }, async call => {
    await db.query("UPDATE blasto_workspace SET serving=1 WHERE workspace_id=?", [tenant])
    await call("/api/state", undefined, 503)
    await db.query("UPDATE blasto_workspace SET cluster_name='b' WHERE workspace_id=?", [tenant])
    assert.ok((await call("/auth/login", owner)).headers.get("set-cookie"))
  })
  const other = randomUUID()
  await run({ BLASTO_CLOUD_ID: other, LICENSE_TENANT_ID: other, BLASTO_CLOUD_CLUSTER: "b" },
    call => call("/api/state", undefined, 503))
  await run({ BLASTO_CLOUD_ID: other }, call => call("/api/state", undefined, 503))
})
