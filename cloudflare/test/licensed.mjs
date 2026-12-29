import "./fixtures/program.mjs"
import { readFileSync } from "node:fs"
import { generateKeyPairSync, sign } from "node:crypto"
import { Miniflare as Runtime, Response } from "miniflare"
export { Response }

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
export const key = "issued-key"
const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64url")
export function signed(overrides = {}) {
  const payload = Buffer.from(JSON.stringify({
    plan: "team", access: "active", state: "active", tenant_id: "t1", license_id: "l1",
    entitlements: { products: ["core"] }, expires_at: null, offlineGraceHours: 72,
    issuedAt: "2020-01-01T00:00:00Z", nextCheckInAt: "2100-01-01T00:00:00Z",
    renewUrl: "https://admin.test/pay", ...overrides
  })).toString("base64url")
  return payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")
}
const active = { ok: true, signed: signed() }

/** The modules of a built Worker, with the Blasto programs beside it under every name the build imports them by. */
export const modules = script => [
  { type: "ESModule", path: "index.js", contents: 'import blastoProgramFile from "./program.wasm"; import blastoServicesFile from "./services.wasm"; ' +
    'globalThis.BLASTO_PROGRAM = blastoProgramFile; globalThis.BLASTO_SERVICES = blastoServicesFile;\n' + script },
  // Wrangler's --outdir bundle (database.test.mjs) imports each program under its content-hashed name.
  ...[...new Set(["program.wasm", "services.wasm",
    ...[...String(script).matchAll(/["']\.\/([^"'\/]+\.wasm)["']/g)].map(match => match[1])])]
    .map(name => ({ type: "CompiledWasm", path: name,
      contents: readFileSync("generated/blasto/" + (name.endsWith("services.wasm") ? "services/services.wasm" : "program.wasm")) })),
]
/** Blasto Admin's answer to a license check-in, for a Worker whose outbound requests a test answers itself. */
export const checkin = request => request.url === "https://license.test/api/v1/licenses/checkin" ? Response.json(active) : undefined

export class Miniflare extends Runtime {
  #built
  constructor({ license = active, ...options }) {
    const { script, ...config } = options
    const built = { ...config, modules: modules(script), bindings: {
      LICENSE_ED25519_PUBLIC_KEY: spki,
      BLASTO_LICENSE_KEY: key, ADMIN_PUBLIC_URL: "https://license.test", ...options.bindings
    }, outboundService: req => req.url === "https://license.test/api/v1/licenses/checkin"
      ? Response.json(license) : options.outboundService?.(req) ?? Response.error() }
    super(built)
    this.#built = built
  }

  /** Start the same Worker again. What it held in memory is gone and what it stored is kept. */
  restart() {
    return this.setOptions(this.#built)
  }
}

// Direct Durable Object harnesses need a valid signed license and a reachable Admin check-in.
export const licenseEnv = {
  LICENSE_ED25519_PUBLIC_KEY: spki,
  BLASTO_LICENSE_KEY: key, ADMIN_PUBLIC_URL: "https://license.test",
}
export function licenseStorage(storage = {}) {
  const values = new Map()
  return { get: async k => values.get(k), put: async (k, v) => { values.set(k, v) },
    delete: async k => values.delete(k), ...storage }
}
const nativeFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input)
  return url === "https://license.test/api/v1/licenses/checkin"
    ? Promise.resolve(Response.json(active)) : nativeFetch(input, init)
}

// This fixture is also imported by other suites. Register tests only when run directly.
if (process.argv[1] === import.meta.filename) {
  const { default: test } = await import("node:test")
  const { default: assert } = await import("node:assert/strict")
  const { buildSync } = await import("esbuild")
  const { alias } = await import("./fixtures/sql.mjs")
  await import("./fixtures/program.mjs")
  const bundle = buildSync({ entryPoints: ["src/licensing.ts"], alias, bundle: true, format: "esm", write: false })
  const { Licensing } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

  test("issued and cached times allow at most five minutes of skew", async t => {
    let now = Date.UTC(2026, 0, 1)
    t.mock.method(Date, "now", () => now)
    let token
    const ADMIN = { fetch: async () => Response.json({ signed: token }) }
    const licensing = new Licensing({ ...licenseEnv, ADMIN }, licenseStorage())
    const status = async () => (await licensing.handle("GET", "/api/license/status", {})).json()
    for (const offset of [1, 60_000, 300_000, 300_001]) {
      token = signed({ issuedAt: new Date(now + offset).toISOString() })
      assert.equal((await status()).valid, offset <= 300_000)
    }
    const deadline = new Date(now).toISOString()
    for (const claims of [{ expires_at: deadline }, { nextCheckInAt: deadline, offlineGraceHours: 0 }]) {
      token = signed(claims)
      assert.equal((await status()).valid, false)
    }
    token = signed()
    assert.equal((await status()).valid, true)
    ADMIN.fetch = async () => { throw new Error("timeout") }
    now -= 300_000
    assert.equal((await status()).mode, "grace")
    now--
    assert.equal((await status()).code, "LICENSE_UNAVAILABLE")
  })

  test("an outage cannot extend the local window or activate another key", async t => {
    let now = Date.UTC(2026, 0, 1)
    t.mock.method(Date, "now", () => now)
    const ADMIN = { fetch: async () => Response.json(active) }
    const storage = licenseStorage()
    const licensing = new Licensing({ ...licenseEnv, ADMIN, LICENSE_OFFLINE_GRACE_HOURS: "1" }, storage)
    assert.equal(await licensing.gate(), undefined)
    const saved = await storage.get("blasto-license")
    ADMIN.fetch = async () => Response.error()
    const activation = await licensing.handle("POST", "/api/license/activate", { key: "another" })
    assert.equal((await activation.json()).status, "unavailable")
    now += 3_599_999
    assert.equal((await licensing.periodicStatus()).mode, "grace")
    ADMIN.fetch = async () => {
      now++
      throw new Error("timeout")
    }
    assert.equal((await licensing.gate()).status, 503)
    assert.deepEqual(await storage.get("blasto-license"), saved)
  })

  test("requests during a check-in share it, also when Admin times out", async () => {
    let calls = 0, answer
    const ADMIN = { fetch: () => { calls++; return new Promise((done, fail) => { answer = { done, fail } }) } }
    const burst = async settle => {
      const licensing = new Licensing({ ...licenseEnv, ADMIN }, licenseStorage())
      const all = Promise.all(Array.from({ length: 100 }, () => licensing.gate()))
      while (!answer) await new Promise(setImmediate)
      settle(answer)
      answer = undefined
      return all
    }
    assert.ok((await burst(a => a.done(Response.json(active)))).every(result => result === undefined))
    assert.equal(calls, 1)
    assert.ok((await burst(a => a.fail(new Error("timeout")))).every(result => result.status === 503))
    assert.equal(calls, 2)
  })

  test("interrupted reads preserve the grant, malformed JSON clears it", async () => {
    const ADMIN = { fetch: async () => Response.json(active) }
    const storage = licenseStorage()
    const licensing = new Licensing({ ...licenseEnv, ADMIN }, storage)
    const status = async () => (await licensing.handle("GET", "/api/license/status", {})).json()
    assert.equal((await status()).valid, true)
    ADMIN.fetch = async () => new Response(new ReadableStream({ pull(reply) { reply.error(new TypeError("interrupted")) } }))
    assert.equal((await status()).mode, "grace")
    ADMIN.fetch = async () => new Response("{")
    assert.equal((await status()).code, "LICENSE_SUSPENDED")
    assert.equal((await storage.get("blasto-license")).signed, undefined)
  })

  test("Admin binding preserves signed approval during outages and clears it on 402", async t => {
    let now = Date.UTC(2026, 0, 1)
    t.mock.method(Date, "now", () => now)
    let status = 200
    const ADMIN = { fetch: t.mock.fn(async () => Response.json(active, { status })) }
    const storage = licenseStorage()
    const licensing = new Licensing({ ...licenseEnv, ADMIN }, storage)
    assert.equal(await licensing.gate(), undefined)
    const [url, init] = ADMIN.fetch.mock.calls[0].arguments
    assert.equal(url, "https://license.test/api/v1/licenses/checkin")
    assert.equal(init.redirect, "manual")
    assert.deepEqual(JSON.parse(init.body), { license_key: key })
    const saved = await storage.get("blasto-license")
    now += 60_000
    for (status of [302, 408, 429, 503]) {
      const result = await licensing.periodicStatus()
      assert.equal(result.valid, true)
      assert.equal(result.mode, "grace")
      assert.deepEqual(await storage.get("blasto-license"), saved)
    }
    status = 402
    const denied = await licensing.gate()
    assert.equal(denied.status, 402)
    assert.equal((await denied.json()).code, "LICENSE_SUSPENDED")
    assert.equal((await storage.get("blasto-license")).signed, undefined)
    status = 503
    const unavailable = await licensing.gate()
    assert.equal(unavailable.status, 503)
    assert.equal((await unavailable.json()).code, "LICENSE_UNAVAILABLE")
  })

  test("a check-in without a private link names the tenant and computer, and a redeemed key is checked too", async t => {
    const machine = "a".repeat(64), calls = []
    t.mock.method(globalThis, "fetch", async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json(String(url).endsWith("/redeem") ? { license_key: "redeemed" } : { signed: signed({ tenant_id: "team" }) })
    })
    const storage = licenseStorage()
    await storage.put("machine-hash", machine)
    const licensing = new Licensing({ ...licenseEnv, LICENSE_TENANT_ID: "team" }, storage)
    assert.equal(await licensing.gate(), undefined)
    assert.deepEqual(calls, [{ url: "https://license.test/api/v1/licenses/checkin",
      body: { license_key: key, tenant_id: "team", machine_hash: machine } }])
    const redeemed = await (await licensing.handle("POST", "/api/license/redeem", { code: " INVITE " })).json()
    assert.equal(redeemed.valid, true)
    assert.deepEqual(calls.slice(1).map(call => call.body), [{ code: "INVITE" },
      { license_key: "redeemed", tenant_id: "team", machine_hash: machine }])
  })

  test("machine-claim denial clears the cached grant", async t => {
    let now = Date.UTC(2026, 0, 1)
    t.mock.method(Date, "now", () => now)
    let body = active
    const ADMIN = { fetch: t.mock.fn(async () => Response.json(body)) }
    const storage = licenseStorage()
    const licensing = new Licensing({ ...licenseEnv, ADMIN }, storage)
    assert.equal(await licensing.gate(), undefined)
    body = { ok: false, code: "machine_already_claimed" }
    now += 60_000
    const denied = await licensing.gate()
    assert.equal(denied.status, 402)
    assert.equal((await denied.json()).code, "MACHINE_ALREADY_CLAIMED")
    assert.equal((await storage.get("blasto-license")).signed, undefined)
    ADMIN.fetch = async () => { throw Error("offline") }
    const unavailable = await licensing.gate()
    assert.equal(unavailable.status, 503)
    assert.equal((await unavailable.json()).code, "LICENSE_UNAVAILABLE")
  })
}
