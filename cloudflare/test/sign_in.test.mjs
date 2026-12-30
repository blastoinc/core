import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"],
}).outputFiles[0].text
const [en, es] = ["en", "es"].map(l => JSON.parse(readFileSync(`../blasto_node/locales/${l}.json`, "utf8")))

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { FOREMAN_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const tokens = {}
  const api = async (path, data, token = "admin") => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method: data ? "POST" : "GET", body: data && JSON.stringify(data),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const worker = async name => {
    tokens[name] = (await api("nodes/tokens", {})).token
    await api("nodes/register", { node_id: name, providers: ["claude"], max_concurrency: 4 }, tokens[name])
  }
  const ask = id => api("tasks/submit", { id, prompt: "Hello", kind: "research", work_type: "chat" })
  const claim = name => api(`nodes/${name}/claim`, {}, tokens[name])
  // Let a worker claim the next job and end it with this error. Return the job.
  const fail = async (name, error, ...steps) => {
    const { lease_id, task } = await claim(name)
    const events = [{ type: "status", summary: "running" }, ...[...steps, "message", "result", "error"].map(type => ({ type, summary: type }))]
    await api(`nodes/${name}/complete`, { lease_id, status: "blocked", provider: "claude", error, events }, tokens[name])
    return api("jobs/" + task.id)
  }
  return { worker, ask, claim, fail }
}

test("a job moves on until no worker is signed in", async t => {
  const { worker, ask, claim, fail } = server(t)
  await worker("one")
  await worker("two")
  await ask("a")
  const moved = await fail("one", en.cli_not_signed_in)
  assert.deepEqual([moved.status, moved.error], ["waiting", null])
  assert.equal((await claim("one")).task, null) // yields to the other worker
  const ended = await fail("two", es.cli_session_expired)
  assert.deepEqual([ended.status, ended.error], ["blocked", es.cli_session_expired])
})

test("a signed-out worker yields new jobs", async t => {
  const { worker, ask, claim, fail } = server(t)
  await worker("one")
  await worker("two")
  await ask("a")
  await fail("one", en.cli_not_signed_in)
  assert.equal((await claim("two")).task.id, "a")
  await ask("b")
  assert.equal((await claim("one")).task, null)
})

test("other errors and a single worker end the job", async t => {
  const { worker, ask, fail } = server(t)
  await worker("one")
  await ask("a")
  assert.equal((await fail("one", en.cli_not_signed_in)).status, "blocked")
  await worker("two")
  await ask("b")
  assert.equal((await fail("two", en.cli_run_failed)).status, "blocked")
})

test("a job that used a tool never starts again", async t => {
  const { worker, ask, fail } = server(t)
  await worker("one")
  await worker("two")
  await ask("a")
  assert.equal((await fail("one", en.cli_session_expired, "tool_call")).status, "blocked")
})
