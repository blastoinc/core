import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/expire") {
          const { id } = await request.json()
          const { s } = this.fleet.read()
          s.queues.default[id].lease_expires_at = 1
          this.fleet.write(JSON.stringify(s))
          this.fleet.expireStaleLeases()
          return Response.json({ status: s.queues.default[id].status })
        }
        if (path === "/alarm-expire") {
          await this.alarm()
          const { s } = this.fleet.read()
          return Response.json({ jobs: s.queues.default })
        }
        return super.fetch(request)
      }
    }
  ` },
  bundle: true, format: "esm", write: false, alias, external: ["cloudflare:workers"],
}).outputFiles[0].text

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin" } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
    })
    assert.equal(response.status, status, method + " " + path)
    return response.json()
  }
  const fixture = async (path, data) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev" + path, {
      method: "POST", body: JSON.stringify(data ?? {}),
      headers: { "Content-Type": "application/json" },
    })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  return { api, fixture }
}

test("scheduler expires a running job whose completion never arrives", async t => {
  const { api, fixture } = server(t)
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "one", providers: ["codex"] }, { token })
  await api("tasks/submit", { id: "stale", prompt: "work" })
  const lease = await api("nodes/one/claim", {}, { token })
  assert.equal(lease.task.id, "stale")
  assert.equal((await api("jobs/stale")).status, "running")
  const expired = await fixture("/expire", { id: "stale" })
  assert.equal(expired.status, "running")
  const job = await api("jobs/stale")
  assert.equal(job.status, "waiting")
  assert.equal(job.lease_id, undefined)
})
