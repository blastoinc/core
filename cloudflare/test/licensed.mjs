import { generateKeyPairSync, sign } from "node:crypto"
import { Miniflare as Runtime, Response } from "miniflare"
export { Response }

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const payload = Buffer.from(JSON.stringify({
  plan: "team", status: "active", exp: Math.floor(Date.now() / 1000) + 3600
})).toString("base64url")
export const key = "BLASTO-" + payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")

export class Miniflare extends Runtime {
  constructor(options) {
    super({ ...options, bindings: {
      LICENSE_ED25519_PUBLIC_KEY: publicKey.export({ format: "jwk" }).x,
      BLASTO_LICENSE_KEY: key, ADMIN_PUBLIC_URL: "https://license.test", ...options.bindings
    }, outboundService: req => req.url === "https://license.test/api/licenses/verify"
      ? Response.json({ valid: true }) : options.outboundService?.(req) ?? Response.error() })
  }
}

// Direct Durable Object harnesses need a valid signed license and a reachable Admin check-in.
export const licenseEnv = {
  LICENSE_ED25519_PUBLIC_KEY: publicKey.export({ format: "jwk" }).x,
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
  return url === "https://license.test/api/licenses/verify"
    ? Promise.resolve(Response.json({ valid: true })) : nativeFetch(input, init)
}
