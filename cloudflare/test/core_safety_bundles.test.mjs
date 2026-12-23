import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        if (new URL(request.url).pathname === "/inspect") {
          const storage = this.ctx.storage
          const chunks = storage.sql.exec("SELECT chunk FROM safety_data WHERE kind='hash-index' ORDER BY offset_bytes").toArray()
          return Response.json({ alarm: await storage.getAlarm(),
            bundle: JSON.parse(chunks.map(row => new TextDecoder().decode(row.chunk)).join("")) })
        }
        return super.fetch(request)
      }
    }` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const jwk = publicKey.export({ format: "jwk" })
const index = { kind: "hash-index", version: "a", issued_at: "2025-01-01T00:00:00Z", provider: "custom",
  entries: [{ algorithm: "sha256", digest: "ab".repeat(32), match_id: "synthetic" }] }
const rules = { kind: "rulepack", version: "b", issued_at: index.issued_at, rules: [{ category: "S1", pattern: "test" }],
  helplines: { ES: "Prueba de atención" } }
const signed = payload => ({ payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString("base64url") })

function server(t, bindings = {}, outboundService) {
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", outboundService,
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", CORE_SAFETY_PUBLIC_KEY: jwk.x, ...bindings } })
  t.after(() => mf.dispose())
  return async (action, data, status = 200, token = "admin") => {
    const path = action.startsWith("/") ? action : "/api/v1/core-safety/bundles/" + action
    const res = await mf.dispatchFetch("https://core.test" + path, { method: data ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token }, body: JSON.stringify(data) })
    const result = await res.json()
    assert.equal(res.status, status, JSON.stringify(result))
    if (!action.startsWith("/")) {
      assert.equal(result.api_version, "v1")
      assert.equal(result.ok, status === 200)
    }
    return result
  }
}

test("authenticated offline imports verify signed content, schema, freshness and rollback", async t => {
  const api = server(t)
  await api("status", undefined, 401, "bad")
  await api("import", signed(index), 401, "bad")
  await api("sync", {}, 401, "bad")
  await api("/api/users", { id: "sam", username: "Sam", core_role: "member" })
  const { token } = await api("/api/users/sam/token", {})
  await api("status", undefined, 403, token)
  await api("import", signed(index), 403, token)
  assert.equal((await api("sync", {})).schedule.enabled, false)
  assert.equal((await api("import", signed(index))).offline_ready, false)
  const result = await api("import", signed(rules))
  assert.equal(result.offline_ready, true)
  assert.equal(result.rulepack.helpline_count, 1)
  assert.equal(result.rulepack.rule_count, 1)
  assert.equal(result.hash_index.hash_count, 1)
  assert.equal(result.hash_index.source, "airgap-import")
  for (const p of [index, rules]) {
    await api("import", { ...signed(p), payload: { ...p, version: "evil" } }, 400)
    await api("import", { ...signed(p), signature: Buffer.alloc(64).toString("base64url") }, 400)
    for (const changed of [{ issued_at: "2024-01-01T00:00:00Z" }, { expires_at: "2025-02-01T00:00:00Z" },
      { issued_at: "2999-01-01T00:00:00Z" }, { extra: true }])
      await api("import", signed({ ...p, ...changed }), 400)
  }
  await api("import", signed({ ...index, entries: [] }), 400)
  await api("import", signed({ ...rules, rules: [{ category: "S2", pattern: "(test)+" }] }), 400)
  assert.deepEqual((await api("/inspect")).bundle, signed(index))
  assert.deepEqual(await api("status"), result)
})

test("bundle keys accept JWK and SPKI independently of gateway keys", async t => {
  for (const key of [JSON.stringify(jwk), publicKey.export({ type: "spki", format: "pem" })]) {
    const api = server(t, { CORE_SAFETY_PUBLIC_KEY: "invalid", BLASTO_CORE_SAFETY_BUNDLE_PUBLIC_KEY: key })
    assert.equal((await api("import", signed(index))).hash_index.loaded, true)
  }
  await server(t, { CORE_SAFETY_PUBLIC_KEY: "" })("import", signed(index), 400)
})

test("alarm syncs both feeds, rearms and preserves verified data during failures", async t => {
  let mode = "online"
  const calls = []
  const api = server(t, { CORE_SAFETY_HASH_FEED_URL: "https://feed.test/index",
    BLASTO_CORE_SAFETY_RULEPACK_FEED_URL: "https://feed.test/rules", BLASTO_CORE_SAFETY_FEED_TOKEN: "private",
    BLASTO_CORE_SAFETY_SYNC_INTERVAL_SECONDS: "5", BLASTO_CORE_SAFETY_GATEWAY_URL: "https://gateway.test" },
  req => {
    const path = new URL(req.url).pathname
    calls.push([path, req.headers.get("Authorization")])
    if (mode === "offline") return new Response("", { status: 504 })
    if (path === "/v1/bundles/status") return Response.json({ offline_ready: true, unexpected: "private" })
    if (mode === "bad") return path === "/rules" ? new Response("", { status: 503 }) : Response.json(signed(rules))
    return Response.json(signed(path === "/index" ? { ...index, version: mode } : rules))
  })
  let result = await api("status")
  for (let i = 0; !result.offline_ready && i < 60; i++) {
    await delay(50)
    result = await api("status")
  }
  assert.equal(result.offline_ready, true, JSON.stringify(result))
  assert.deepEqual(result.gateway, { offline_ready: true })
  assert.equal(result.hash_index.source, "online-sync")
  assert.equal(result.schedule.interval_seconds, 60)
  assert.equal((await api("/inspect")).alarm, Date.parse(result.schedule.next_sync_at))
  assert.deepEqual(calls.filter(([path]) => path !== "/v1/bundles/status"), [["/index", "Bearer private"], ["/rules", "Bearer private"]])
  assert.ok(calls.filter(([path]) => path === "/v1/bundles/status").every(([, token]) => !token))
  mode = "updated"
  assert.equal((await api("sync", {})).hash_index.version, "updated")
  mode = "bad"
  result = await api("sync", {})
  assert.equal(result.hash_index.last_sync_error, "invalid_bundle")
  assert.equal(result.rulepack.last_sync_error, "feed_unavailable")
  mode = "offline"
  result = await api("sync", {})
  assert.equal(result.offline_ready, true)
  assert.equal(result.gateway, null)
  assert.equal(result.last_sync_error, "feed_unavailable")
  assert.deepEqual((await api("/inspect")).bundle, signed({ ...index, version: "updated" }))
  assert.doesNotMatch(JSON.stringify(result), /private|entries|signature/)
})
