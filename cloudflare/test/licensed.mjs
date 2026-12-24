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

export class Miniflare extends Runtime {
  constructor({ verifySafety = false, license = active, ...options }) {
    const { script, ...config } = options
    super({ ...config, modules: [
      { type: "ESModule", path: "index.js", contents: 'import program from "./program.wasm"; globalThis.BLASTO_PROGRAM = program;\n' + script },
      { type: "CompiledWasm", path: "program.wasm", contents: readFileSync("generated/blasto/program.wasm") },
      // Wrangler's --outdir bundle (database.test.mjs) imports the program under its content-hashed name.
      ...[...new Set([...String(script).matchAll(/["']\.\/([^"'\/]+\.wasm)["']/g)].map(match => match[1]))]
        .filter(name => name !== "program.wasm")
        .map(name => ({ type: "CompiledWasm", path: name, contents: readFileSync("generated/blasto/program.wasm") })),
    ], bindings: {
      ...(verifySafety ? {} : { BLASTO_CORE_SAFETY_REQUIRED: "false" }),
      LICENSE_ED25519_PUBLIC_KEY: spki,
      BLASTO_LICENSE_KEY: key, ADMIN_PUBLIC_URL: "https://license.test", ...options.bindings
    }, outboundService: req => req.url === "https://license.test/api/v1/licenses/checkin"
      ? Response.json(license) : options.outboundService?.(req) ?? Response.error() })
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
