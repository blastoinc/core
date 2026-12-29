import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "miniflare"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

const [{ text: bundled }] = buildSync({ stdin: {
  contents: 'export { countAuthAttempt, expireAuthAttempts } from "./src/db/auth_rate"; export { d1Store } from "./src/db/d1"',
  resolveDir: import.meta.dirname + "/..",
}, alias, bundle: true, format: "esm", write: false }).outputFiles
const { countAuthAttempt, d1Store, expireAuthAttempts } = await import("data:text/javascript;base64," + Buffer.from(bundled).toString("base64"))

test("two D1 stores share a private rolling form rate limit", async t => {
  const mf = new Miniflare({ modules: true, script: "export default {fetch() {return new Response(null)}}", d1Databases: ["DB"] })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database("DB")
  const schema = readFileSync(new URL("../../migrations/d1/001_direct.sql", import.meta.url), "utf8")
  for (const table of ["core_auth_flows", "core_tx_guard"]) {
    const start = schema.indexOf("CREATE TABLE IF NOT EXISTS " + table + " (")
    await db.prepare(schema.slice(start, schema.indexOf(";", start))).run()
  }
  const first = d1Store(db), second = d1Store(db)
  const ip = "192.0.2.27", path = "/auth/login"
  let now = 1_000_000
  const count = (store, address = ip) => countAuthAttempt(store, "core", address, path, 2, () => now)
  const attempts = await Promise.all([count(first), count(second), count(first)])
  assert.equal(attempts.filter(Boolean).length, 2)
  const [bucket] = await first.query("SELECT id, data, expires_at FROM core_auth_flows")
  assert.match(bucket.id, /^[a-f0-9]{64}$/)
  assert.deepEqual(JSON.parse(bucket.data), [now, now])
  assert.equal(bucket.expires_at, now + 900_000)
  assert.equal(await count(second, "192.0.2.28"), true)

  now += 899_999
  assert.equal(await count(second), false)
  now++
  assert.equal(await count(second), true)
  await first.run("INSERT INTO core_auth_flows (kind,id,data,expires_at) VALUES (?,?,?,?)", ["sso_flows", "other", "{}", now])
  await expireAuthAttempts(first, now)
  const buckets = await first.query("SELECT kind, id FROM core_auth_flows ORDER BY kind")
  assert.deepEqual(buckets, [{ kind: "auth-attempts", id: bucket.id }, { kind: "sso_flows", id: "other" }])
})
