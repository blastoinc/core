import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare, Response } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({ entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"] }).outputFiles[0].text
const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const jwk = publicKey.export({ format: "jwk" })
const path = "/api/capabilities?a=%2F&b=2"
const part = value => Buffer.from(JSON.stringify(value)).toString("base64url")
function token(changes = {}, body = "", header = {}) {
  const iat = Math.floor(Date.now() / 1000)
  const head = part({ alg: "EdDSA", typ: "JWT", kid: jwk.x, ...header })
  const claims = part({ decision_id: "test", decision: "allow", categories: [], method: "GET", path,
    body_hash: createHash("sha256").update(body).digest("base64url"), screened: false, path_type: "fast",
    iat, exp: iat + 60, nonce: randomUUID(), ...changes })
  const data = head + "." + claims
  return data + "." + sign(null, Buffer.from(data), privateKey).toString("base64url")
}

function worker(t, bindings, outboundService) {
  const mf = new Miniflare({ verifySafety: true, script, modules: true, compatibilityDate: "2026-01-01", bindings, outboundService,
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  return async (jwt, target = path, body) => {
    const headers = { "X-Core-Safety-Decision": "allow", "Accept-Language": "es", "Content-Type": "application/json" }
    if (jwt) headers["X-Core-Safety-Attestation"] = jwt
    const response = await mf.dispatchFetch("https://core.test" + target, { method: body ? "POST" : "GET", headers, body })
    return [response.status, await response.json()]
  }
}

test("Core verifies gateway attestations before public routes and consumes each nonce once", async t => {
  const submissions = []
  const request = worker(t, { BLASTO_CORE_SAFETY_PUBLIC_KEY: jwk.x, BLASTO_ADMIN_URL: "https://admin.test" }, async req => {
    submissions.push(await req.json())
    return Response.json({ ok: true, data: { request: { id: "1", status: "pending" } } })
  })
  const iat = Math.floor(Date.now() / 1000)
  const invalid = [undefined, "bad", token().split(".").slice(0, 2).join(".") + "." + Buffer.alloc(64).toString("base64url"),
    token({ path: path.slice(0, -1) }), token({ method: "POST" }), token({}, " "),
    token({ iat: iat - 60, exp: iat }), token({ iat: iat + 20, exp: iat + 80 }), token({ exp: iat + 90 }),
    token({ nonce: "" }), token({ screened: true }), token({ decision: "block" }), token({}, "", { kid: "bad" }),
    token({}, "", { alg: "none" }), token({}, "", { typ: "bad" })]
  for (const jwt of invalid) {
    const [status, result] = await request(jwt)
    assert.equal(status, 403)
    assert.match(result.error, /verificar/)
    assert.deepEqual(result, { ok: false, api_version: "v1", code: "safety_attestation_required", error: result.error })
  }
  const jwt = token()
  const responses = await Promise.all([request(jwt), request(jwt)])
  assert.deepEqual(responses.map(([status]) => status).sort(), [200, 403])
  assert.equal((await request(null, "/api/health"))[1].code, "safety_attestation_required")
  assert.notEqual((await request(token({ path: "/api/health" }), "/api/health"))[1].code, "safety_attestation_required")
  const providers = "/api/auth/sso/providers"
  assert.equal((await request(null, providers))[0], 403)
  const [status, result] = await request(token({ path: providers }), providers)
  assert.equal(status, 200)
  assert.deepEqual(result.providers, [])
  const body = ' { "email": "test@example.org", "name": "Test" }\n'
  const post = token({ method: "POST", path: "/api/waitlist", screened: true, path_type: "screened" }, body)
  assert.equal((await request(post, "/api/waitlist", body.trim()))[0], 403)
  assert.equal(submissions.length, 0)
  assert.equal((await request(post, "/api/waitlist", body))[0], 200)
  assert.deepEqual(submissions, [{ email: "test@example.org", name: "Test", language: "es" }])
})

test("Core supports public key formats, aliases and opt-out", async t => {
  for (const key of [JSON.stringify(jwk), publicKey.export({ type: "spki", format: "pem" })]) {
    const request = worker(t, { CORE_SAFETY_PUBLIC_KEY: key })
    assert.equal((await request())[0], 403)
    assert.equal((await request(token()))[0], 200)
  }
  const unconfigured = worker(t, {})
  for (const jwt of [undefined, token()]) {
    const [status, result] = await unconfigured(jwt)
    assert.equal(status, 403)
    assert.equal(result.code, "safety_attestation_required")
  }
  for (const bindings of [{ CORE_SAFETY_REQUIRED: "0" },
    { BLASTO_CORE_SAFETY_REQUIRED: "false", BLASTO_CORE_SAFETY_PUBLIC_KEY: jwk.x }])
    assert.equal((await worker(t, bindings)())[0], 200)
  assert.equal((await worker(t, { CORE_SAFETY_REQUIRED: "true" })(token()))[0], 403)
})
