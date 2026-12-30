import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { FOREMAN_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", token = "admin" } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    })
    assert.equal(response.status, 200, method + " " + path)
    return response.json()
  }
  const register = async (node_id, max_concurrency) => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { node_id, providers: ["claude"], max_concurrency }, { token })
    return async () => (await api("nodes/" + node_id + "/claim", {}, { token })).task?.id ?? null
  }
  return { api, register }
}

const code = (...ids) => ({ tasks: ids.map(id => ({ id, prompt: id })) })
const chat = id => ({ id, prompt: id, kind: "research", work_type: "chat" })

test("workers may fill every slot with one provider unless it has a limit", async t => {
  const { api } = server(t)
  const { token } = await api("nodes/tokens", {})
  const limits = async query => Object.fromEntries(Object.entries(
    (await api("config" + query, undefined, { token })).config.providers).map(([name, p]) => [name, p.max_concurrency]))
  assert.deepEqual(await limits("?speed_modes=1"), { codex: 4, claude: 4, grok: 4 })
  assert.deepEqual(await limits(""), { codex: 4, claude: 4, grok: 4 })
  const { config } = await api("config")
  assert.equal(config.providers.claude.max_concurrency, undefined) // the saved settings stay as they are
  config.max_jobs = 6
  config.providers.codex.max_concurrency = 2
  await api("config", config, { method: "PUT" })
  assert.deepEqual(await limits("?speed_modes=1"), { codex: 2, claude: 6, grok: 6 })
  assert.deepEqual((await api("config", undefined, { token })).unlimited_providers, ["claude", "grok"])
})

test("coding leaves the last slot of a worker to chats", async t => {
  const { api, register } = server(t)
  const claim = await register("one", 4)
  await api("tasks/submit", code("a", "b", "c", "d"))
  assert.deepEqual([await claim(), await claim(), await claim(), await claim()], ["a", "b", "c", null])
  await api("tasks/submit", chat("hello"))
  assert.equal(await claim(), "hello")
  assert.equal(await claim(), null)
  const other = await register("two", 4)
  assert.equal(await other(), "d")
})

test("a chat starts before coding that waited longer", async t => {
  const { api, register } = server(t)
  const claim = await register("one", 2)
  await api("tasks/submit", code("a", "b"))
  await api("tasks/submit", chat("hello"))
  assert.deepEqual([await claim(), await claim(), await claim()], ["hello", "a", null])
})

test("a small worker still fills every slot with coding", async t => {
  const { api, register } = server(t)
  const claim = await register("one", 2)
  await api("tasks/submit", code("a", "b"))
  assert.deepEqual([await claim(), await claim()], ["a", "b"])
})
