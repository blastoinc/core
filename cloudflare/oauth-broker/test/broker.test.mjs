import test from "node:test"
import assert from "node:assert/strict"
import { buildSync } from "esbuild"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { replay } from "../../test/fixtures/blasto_tests.mjs"
const src = fileURLToPath(new URL("../src/", import.meta.url))
const script = buildSync({
  alias: { "#blasto-program": new URL("../src/blasto-node.mjs", import.meta.url).href },
  external: ["file:*"], stdin: { contents: 'export { default } from "./index"; export { invoke } from "./blasto-runtime"', resolveDir: src }, bundle: true, format: "esm", write: false }).outputFiles[0]
  .contents
const { default: broker, invoke } = await import(
  "data:text/javascript;base64," + Buffer.from(script).toString("base64")
)
const catalog = JSON.parse(readFileSync(new URL("../../../blasto_node/catalog.json", import.meta.url)))
const env = { BROKER_STATE_SECRET: "test-state", GOOGLE_CLIENT_ID: "client" }
for (const item of catalog.filter((p) => p.oauth)) {
  env[item.provider.toUpperCase() + "_CLIENT_ID"] = "client"
  env["BLASTO_OAUTH_" + item.provider.toUpperCase() + "_TENANT"] = "acme"
}
const run = (path, config = env) => broker.fetch(new Request("https://oauth.blasto.dev/" + path), config)
const start = (return_url) =>
  run(
    "start/google?" +
      new URLSearchParams({
        return_url,
        client_state: "original",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
      }),
  )
test("catalog drives discovery and broker redirects", async () => {
  const n = catalog.filter((p) => p.oauth).length
  assert.equal((await (await run("health")).json()).providers_count, n)
  assert.equal((await (await run("providers")).json()).providers.length, n)
  for (const u of [
    "https://evil.test",
    "https://fake.blasto.dev.evil.test",
    "http://localhost@evil.test",
    "javascript:alert(1)",
  ])
    assert.equal((await start(u)).status, 400)
  const r = await start("http://localhost:8080/return")
  const dest = new URL(r.headers.get("location"))
  assert.equal(dest.host, "accounts.google.com")
  assert.equal(dest.searchParams.get("redirect_uri"), "https://oauth.blasto.dev/callback/google")
  const state = dest.searchParams.get("state")
  const path = "callback/google?code=returned&state=" + state
  assert.equal((await run(path + "x")).status, 400)
  assert.equal((await run(path.replace("google", "github"))).status, 400)
  const result = new URL((await run(path)).headers.get("location"))
  assert.equal(result.searchParams.get("state"), "original")
  assert.equal(result.searchParams.get("code"), "returned")
  const cancelled = new URL((await run("callback/google?error=access_denied&state=" + state)).headers.get("location"))
  assert.equal(cancelled.searchParams.get("state"), "original")
  assert.equal(cancelled.searchParams.get("error"), "access_denied")
  assert.equal(cancelled.searchParams.get("code"), null)
  const now = Date.now
  try {
    Date.now = () => now() + 601000
    assert.equal((await run(path)).status, 400)
  } finally {
    Date.now = now
  }
})
test("every catalog provider returns cancel to the signed Core callback", async () => {
  for (const item of catalog.filter((p) => p.oauth)) {
    const started = await run(
      "start/" + item.provider + "?" + new URLSearchParams({
        return_url: "https://core.blasto.dev/api/connections/oauth/" + item.provider + "/callback",
        client_state: "original",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
      }),
    )
    assert.equal(started.status, 302, item.provider)
    const asked = new URL(started.headers.get("location")).searchParams, state = asked.get("state")
    // TikTok calls the client ID a client key.
    assert.deepEqual([asked.get("client_id"), asked.get("client_key")], item.provider === "tiktok" ? [null, "client"] : ["client", null])
    const cancelled = await run("callback/" + item.provider + "?error=access_denied&state=" + state)
    assert.equal(cancelled.status, 302, item.provider)
    const dest = new URL(cancelled.headers.get("location"))
    assert.equal(dest.searchParams.get("error"), "access_denied")
    assert.equal(dest.searchParams.get("state"), "original")
    const ok = await run("callback/" + item.provider + "?code=returned&realmId=9130357&state=" + state)
    const returned = new URL(ok.headers.get("location")).searchParams
    assert.equal(returned.get("code"), "returned")
    // Core needs the company of a QuickBooks sign-in. Nothing else passes through.
    assert.equal(returned.get("realmId"), item.provider === "quickbooks" ? "9130357" : null)
  }
})

test("a Blasto runtime failure returns 503 instead of a client error", async (t) => {
  t.mock.method(console, "error", () => {})
  const Original = WebAssembly.Instance
  WebAssembly.Instance = class extends Original { constructor() { super(...arguments); throw new WebAssembly.RuntimeError("boom") } }
  try {
    assert.equal((await run("health")).status, 503)
    assert.equal((await start("https://core.blasto.dev/callback")).status, 503)
  } finally { WebAssembly.Instance = Original }
  assert.equal((await run("health")).status, 200)
  assert.equal((await run("missing")).status, 400)
})

test("the shipped program answers every policy operation", () => {
  const url = { protocol: "https:", origin: "https://core.blasto.dev", credentials: false, fragment: false, allowed: [""] }
  const start = { configured: true, client_state: true, challenge: "a".repeat(43), method: "S256", tenanted: false, tenant: "" }
  const claims = { expires: 101, now: 100, provider: "google", expected: "google" }
  const { operations } = replay(new URL("../", import.meta.url), invoke, { cases: {
    health: [["", '{"ok":true,"service":"blasto-oauth-broker"}']],
    return: [[url, true], [{ ...url, credentials: true }, false], [{ ...url, fragment: true }, false], [{ ...url, protocol: "http:" }, true],
      [{ ...url, origin: "https://core.test" }, false], [{ ...url, origin: "https://core.test", allowed: ["https://core.test"] }, true],
      [{ ...url, protocol: "http:", origin: "http://core.test", allowed: ["http://core.test"] }, false]],
    start: [[start, true], ...[{ configured: false }, { client_state: false }, { challenge: "a".repeat(42) }, { method: "plain" },
      { tenanted: true }, { tenanted: true, tenant: "a/b" }].map((change) => [{ ...start, ...change }, false])],
    claims: [[claims, true], [{ ...claims, expires: 100 }, false], [{ ...claims, provider: "github" }, false]],
  } })
  assert.equal(operations.length, 8)
})
