import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "miniflare"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

const [{ text: bundled }] = buildSync({ stdin: {
  contents: 'export { expireAuthRecords } from "./src/db/auth_maintenance"; export { d1Store } from "./src/db/d1"',
  resolveDir: import.meta.dirname + "/..",
}, alias, bundle: true, format: "esm", write: false }).outputFiles
const { d1Store, expireAuthRecords } = await import("data:text/javascript;base64," + Buffer.from(bundled).toString("base64"))

test("auth expiry is bounded and keeps records changed after selection", async t => {
  const mf = new Miniflare({ modules: true, script: "export default {fetch() {return new Response(null)}}", d1Databases: ["DB"] })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database("DB")
  const schema = readFileSync(new URL("../../migrations/d1/001_direct.sql", import.meta.url), "utf8")
  for (const statement of schema.split(";").map(sql => sql.trim())) {
    if (/^(CREATE TABLE IF NOT EXISTS core_(sessions|oidc_grants) \(|CREATE INDEX IF NOT EXISTS ix_(sessions|oidc_grants)_expires_at )/.test(statement))
      await db.prepare(statement).run()
  }
  const store = d1Store(db), writer = d1Store(db), now = 100_000
  const records = [["renewed", now - 1_000], ["live", now + 100],
    ...Array.from({ length: 40 }, (_, index) => ["old-" + index, now])]
  await store.atomic(records.flatMap(([id, expires]) => [
    { sql: "INSERT INTO core_sessions (sid,user_id,expires_at,data) VALUES (?,'owner',?,'{}')", params: [id, expires] },
    { sql: "INSERT INTO core_oidc_grants (kind,token_hash,sid,client_id,expires_at,data) VALUES ('code',?,?,'app',?,'{}')",
      params: [id, id, expires] },
  ]))
  const racing = {
    ...store,
    async query(sql, params) {
      const rows = await store.query(sql, params)
      if (sql.includes("FROM core_sessions")) {
        assert.ok(rows.some(row => row.sid === "renewed"))
        await writer.run("UPDATE core_sessions SET expires_at=?,revision=revision+1 WHERE sid='renewed'", [now + 1_000])
      } else {
        assert.ok(rows.some(row => row.token_hash === "renewed"))
        // The changed grant is still expired at this cutoff. It belongs to the next sweep.
        await writer.run("UPDATE core_oidc_grants SET expires_at=? WHERE kind='code' AND token_hash='renewed'", [now - 500])
      }
      return rows
    },
  }
  await expireAuthRecords(racing, now)
  const sessions = () => store.query("SELECT sid FROM core_sessions ORDER BY sid")
  const grants = () => store.query("SELECT token_hash FROM core_oidc_grants ORDER BY token_hash")
  assert.ok((await sessions()).length > 2)
  assert.ok((await grants()).length > 2)
  assert.ok((await sessions()).some(row => row.sid === "renewed"))
  assert.ok((await grants()).some(row => row.token_hash === "renewed"))

  await expireAuthRecords(store, now)
  assert.deepEqual(await sessions(), [{ sid: "live" }, { sid: "renewed" }])
  assert.deepEqual(await grants(), [{ token_hash: "live" }])
})
