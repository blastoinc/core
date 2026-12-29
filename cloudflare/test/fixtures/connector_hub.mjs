// A connector hub in memory, with the catalog messages and a recorded fetch.
import { readFileSync } from "node:fs"
import { buildSync } from "esbuild"
import "./program.mjs"

const { Hub } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
  entryPoints: [import.meta.dirname + "/../../src/connectors.ts"], bundle: true, format: "esm", write: false,
  alias: { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs", "cloudflare:sockets": "./test/fixtures/sockets.mjs" },
}).outputFiles[0].text).toString("base64"))
const read = lang => JSON.parse(readFileSync(new URL("../../../blasto_node/locales/" + lang + ".json", import.meta.url)))
export const messages = read("en"), spanish = read("es")

export function connectorHub(env = {}) {
  const data = {}
  const fleet = { get: k => data[k], put: (k, v) => { data[k] = v }, connections: () => ({ list: () => [] }),
    initialize() {}, githubApp() {} }
  const hub = new Hub(fleet, { BLASTO_CONNECTOR_KEY: Buffer.alloc(32, 7).toString("base64"), ...env })
  async function api(path, body, method = body ? "POST" : "GET", lang = "en") {
    const response = await hub.handle(new URL("https://core.test/api/connectors/" + path), method, body ?? {}, lang)
    return { status: response.status, ...await response.json() }
  }
  return { hub, api, data }
}

/** Answer each request with the next reply, or with what a function returns, and record what was sent. */
export function answer(t, ...replies) {
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, { method = "GET", headers, body } = {}) => {
    const call = { url: String(url), method, headers: Object.fromEntries(headers instanceof Headers ? headers : Object.entries(headers ?? {})),
      body: body && String(body) }
    calls.push(call)
    const next = replies.length > 1 ? replies.shift() : replies[0]
    const reply = typeof next === "function" ? next(call) : next
    if (reply instanceof Error) throw reply
    if (reply instanceof Response) return reply.clone()
    const [status, data = {}, extra] = Array.isArray(reply) ? reply : [200, reply]
    return new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...extra } })
  })
  return calls
}
