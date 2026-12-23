import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

function bundle(entry) {
  return buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false,
    alias, external: ["cloudflare:workers"] }).outputFiles[0].text
}

const { run, validatePolicy, inWindow, diff } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle("src/worker_updates.ts")).toString("base64")
)

test("policy, overnight UTC window, class targeting and version order", () => {
  const window = { days: [0], start_hour: 22, end_hour: 2 }
  for (const invalid of [{ mode: "bad" }, { max_concurrent_updates: 0 }, { rollback_on_failure: 0 },
    { maintenance_window: { ...window, days: [7] } }, { extra: true }])
    assert.throws(() => validatePolicy(invalid))
  assert.equal(inWindow(window, 5 * 86400 + 3600), true)
  assert.equal(inWindow(window, 5 * 86400 + 7200), false)
  const node = { installed_versions: { node: "1.10", codex_cli: "old" } }
  const releases = { stable: { codex_cli: "new", node: "1.9", python: "3", "ai:custom": "2" } }
  assert.deepEqual(diff(node, validatePolicy({}), releases).pending.map(c => c.name),
    ["python", "codex_cli", "ai:custom"])
  assert.equal(diff(node, validatePolicy({ channel: "pinned", pinned_versions: { node: "1.9" } }),
    releases).pending[0].to, "1.9")
})

test("deferred drain, verification timeout, rollback and next batch", () => {
  const s = { nodes: { a: { installed_versions: { node: "1" } }, b: { installed_versions: { node: "1" } } } }
  const busy = [{ node_id: "a" }]
  const beat = (now, data = {}) => run(s, busy, now, "heartbeat", data, "a")
  run(s, busy, 0, "policy", { manifest: { stable: { node: "2" } } })
  const before = structuredClone(s)
  assert.equal(run(s, busy, 0, "rollout", { dry_run: true }).plan.length, 2)
  assert.deepEqual(s, before)
  assert.deepEqual(run(s, busy, 1, "rollout").active_rollouts, ["a"])
  assert.deepEqual(beat(2), { draining: true })
  assert.equal(run(s, busy, 602).workers[0].deferred, true)
  busy.pop()
  const update = beat(603).pending_update
  assert.equal(update.action, "update")
  beat(604, { update_result: { id: update.id, status: "applied" } })
  beat(605, { healthy: false, installed_versions: { node: "2" } })
  assert.equal(run(s, busy, 606).workers[0].state, "verifying")
  const rollback = beat(905).pending_update
  assert.equal(rollback.action, "rollback")
  assert.equal(rollback.components[0].to, "1")
  beat(906, { update_result: { id: rollback.id, status: "applied", versions: { node: "1" } } })
  const status = run(s, busy, 907)
  assert.equal(status.workers[0].state, "rolled_back")
  assert.deepEqual(status.active_rollouts, ["b"])
})

test("Durable Object API persists auto rollout, verifies and handles explicit rollback", async t => {
  const mf = new Miniflare({
    script: bundle("src/index.ts"), modules: true, compatibilityDate: "2026-01-01",
    bindings: { CORE_API_TOKEN: "admin" },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
  })
  t.after(() => mf.dispose())
  async function api(path, data, token = "admin", method = data ? "POST" : "GET", status = 200) {
    const response = await mf.dispatchFetch("https://core.test/api/" + path, {
      method, headers: { Authorization: "Bearer " + token }, body: data && JSON.stringify(data),
    })
    assert.equal(response.status, status, path)
    return response.json()
  }
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "one", providers: ["codex"] }, token)
  const beat = data => api("nodes/one/heartbeat", data, token)
  assert.deepEqual(Object.keys(await beat({})).sort(), ["config_version", "lease_ids", "ok", "paused", "revoked", "ttl"])
  const inventory = { worker_classes: ["ai"], installed_versions: { codex_cli: "1" } }
  await beat(inventory)
  const status = await api("updates/check", { manifest: { stable: { codex_cli: "2" } } })
  assert.equal(status.api_version, "1")
  assert.ok(status.capabilities.includes("worker_updates.ai"))
  assert.equal(status.workers[0].state, "update_available")
  assert.equal((await api("updates/rollout", { scope: "ai", dry_run: true })).plan.length, 1)
  await api("updates/policy", { mode: "auto" }, "admin", "PUT")
  assert.equal((await api("updates/policy")).policy.mode, "auto")
  assert.equal((await api("updates/status")).workers[0].state, "updating")
  assert.equal((await api("nodes/one/claim", {}, token)).task, null)
  const { id } = (await beat(inventory)).pending_update
  await beat({ update_result: { id, status: "applied" } })
  await beat({ installed_versions: { codex_cli: "2" }, healthy: true })
  await api("updates/workers/one/rollback", {})
  assert.equal((await beat(inventory)).pending_update.action, "rollback")
  const error = await api("updates/policy", { mode: "bad" }, "admin", "PUT", 400)
  assert.equal(error.api_version, "1")
  assert.equal(error.error.code, "invalid_request")
  assert.equal((await api("updates/workers/missing/rollback", {}, "admin", "POST", 404)).ok, false)
})
