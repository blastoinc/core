import test from "node:test"
import assert from "node:assert/strict"
import { buildSync } from "esbuild"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
const src = fileURLToPath(new URL("../src/index.ts", import.meta.url))
const script = buildSync({ entryPoints: [src], bundle: true, format: "esm", write: false }).outputFiles[0]
  .contents
const { default: broker } = await import(
  "data:text/javascript;base64," + Buffer.from(script).toString("base64")
)
const catalog = JSON.parse(readFileSync(new URL("../../../agent_foreman/catalog.json", import.meta.url)))
const env = { BROKER_STATE_SECRET: "test-state", GOOGLE_CLIENT_ID: "client" }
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
  const now = Date.now
  try {
    Date.now = () => now() + 601000
    assert.equal((await run(path)).status, 400)
  } finally {
    Date.now = now
  }
})
