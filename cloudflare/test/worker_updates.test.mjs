import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

function bundle(entry) {
  return buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false,
    alias, external: ["cloudflare:workers"] }).outputFiles[0].text
}

const { run, validatePolicy, inWindow, diff, digest } = await import(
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

// These mirror StagedTests in tests/test_worker_updates.py.
const names = Array.from({ length: 10 }, (_, i) => "n" + i)

function fleet(policy = {}) {
  const s = { nodes: Object.fromEntries(names.map(n => [n, { installed_versions: { node: "1" } }])) }
  const at = (now, route, data) => run(s, [], now, route, data)
  const active = now => at(now).active_rollouts
  const beat = (name, now, data = {}) => run(s, [], now, "heartbeat", data, name)
  const fail = (name, now) => {
    const { id } = beat(name, now).pending_update
    beat(name, now, { update_result: { id, status: "failed" } })
  }
  at(0, "policy", { mode: "auto", max_concurrent_updates: 100, manifest: { stable: { node: "2" } }, ...policy })
  return { s, at, active, beat, fail }
}

function staged(policy = {}) {
  const f = fleet({ staged_rollout: true, rollout_waves: [10, 50, 100], wave_interval_seconds: 100,
    start_jitter_seconds: 0, ...policy })
  names.forEach((worker_id, i) => f.at(0, "policy", { worker_id, rollout_ring: i < 1 ? 1 : i < 5 ? 2 : 3 }))
  return f
}

test("rollout policy fields are validated and fleet settings reject worker overrides", () => {
  for (const invalid of [{ rollout_waves: [] }, { rollout_waves: [10, 50] }, { rollout_waves: [50, 10, 100] },
    { rollout_waves: [0, 100] }, { wave_interval_seconds: 0 }, { start_jitter_seconds: -1 }, { max_update_starts: 0 },
    { rollout_paused: 1 }, { circuit_breaker: "on" }, { breaker_min_samples: 101 }, { breaker_failure_percent: 0 },
    { rollout_ring: 21 }, { check_in_interval_seconds: 3601 }, { rollout_wave: 1 }])
    assert.throws(() => validatePolicy(invalid), JSON.stringify(invalid))
  const { at } = fleet()
  for (const fields of [{ rollout_paused: true }, { breaker_min_samples: 1 }, { rollout_waves: [100] }])
    assert.throws(() => at(0, "policy", { worker_id: "n0", ...fields }))
})

test("worker buckets are stable, match Python and always yield a canary", () => {
  assert.deepEqual(["a", "worker-1", "build.eu_2"].map(digest), [444641715, 1525519687, 1595247316])
  const { s, at } = fleet({ staged_rollout: true, rollout_waves: [10, 20, 100] })
  s.nodes = Object.fromEntries(["worker-1", "build.eu_2", "a"].map(n => [n, { installed_versions: { node: "1" } }]))
  for (const now of [0, 1]) assert.deepEqual(at(now).workers.map(w => w.wave), [3, 2, 1])
})

test("waves open one interval at a time, inside the window, and can be overridden", () => {
  let f = staged()
  assert.deepEqual(f.active(0), ["n0"])
  assert.deepEqual(f.at(99).rollout.channels.stable, { wave: 1, percent: 10, opened_at: 0, next_wave_at: 100 })
  assert.deepEqual(f.active(100), names.slice(0, 5))
  f.at(0, "policy", { manifest: { stable: { node: "3" } } })
  assert.equal(f.at(1000).rollout.wave, 1)
  assert.equal(f.at(9000).rollout.wave, 2)
  assert.deepEqual(f.active(9099), names.slice(0, 5))
  assert.deepEqual(f.active(9100), names)

  f = staged({ maintenance_window: { days: [3], start_hour: 0, end_hour: 1 } })
  assert.deepEqual([0, 7200, 7 * 86400].map(now => f.at(now).rollout.wave), [1, 1, 2])

  f = staged()
  f.s.nodes.n0.health = "offline"
  assert.deepEqual(f.active(0), [])
  f.s.nodes.n0.health = "healthy"
  assert.deepEqual(f.active(1), ["n0"])
  for (const invalid of [{ wave: 4 }, { wave: 0 }, { wave: 1, channel: "pinned" }, {}])
    assert.throws(() => f.at(1, "override", invalid))
  assert.equal(f.at(1, "override", { wave: 3 }).rollout.wave, 3)
  assert.deepEqual(f.active(2), names)
  assert.throws(() => fleet().at(0, "override", { wave: 1 }))
})

test("start jitter and the start cap spread updates", () => {
  let { active, at } = staged({ start_jitter_seconds: 1000 })
  const offset = digest("n0:start") % 101 // capped by the wave interval
  assert.equal(offset, 32)
  assert.deepEqual([0, offset - 1, offset].map(active), [[], [], ["n0"]])

  ;({ active, at } = fleet({ max_update_starts: 2, update_start_window_seconds: 100 }))
  assert.equal(at(0).rollout.recent_starts, 2)
  assert.deepEqual([99, 100].map(active), [names.slice(0, 2), names.slice(0, 4)])
})

test("pause recalls undelivered updates, stops the wave clock and keeps requests", () => {
  let f = staged()
  assert.deepEqual(f.active(0), ["n0"])
  const paused = f.at(10, "pause")
  assert.equal(paused.rollout.state, "paused")
  assert.deepEqual(paused.active_rollouts, [])
  assert.deepEqual(f.beat("n0", 20), {})
  assert.equal(f.at(499).rollout.wave, 1)
  assert.equal(f.at(500, "resume").rollout.channels.stable.next_wave_at, 590)
  assert.deepEqual([589, 590].map(f.active), [["n0"], names.slice(0, 5)])

  f = fleet({ mode: "manual", max_concurrent_updates: 2 })
  f.at(0, "rollout", { worker_ids: ["n0", "n1"] })
  const directive = f.beat("n0", 1).pending_update
  f.at(2, "policy", { rollout_paused: true })
  assert.deepEqual(f.beat("n0", 3).pending_update, directive)
  assert.deepEqual(f.active(4), ["n0"])
  assert.equal(f.at(5).workers[1].queued, true)
  assert.deepEqual(f.at(6, "resume").active_rollouts, ["n0", "n1"])
})

test("the breaker halts updates, lets rollbacks finish and waits for an operator", () => {
  let f = fleet({ breaker_min_samples: 4, breaker_check_in_seconds: 60 })
  assert.deepEqual(f.active(0), names)
  for (const name of names.slice(0, 3)) f.fail(name, 1)
  assert.equal(f.at(1).breaker.state, "closed")
  f.fail("n3", 2)
  const status = f.at(3)
  assert.equal(status.rollout.state, "halted")
  assert.deepEqual(status.breaker, { enabled: true, state: "open", reason: "failure_rate", opened_at: 2, signals: null,
    samples: 4, failures: 4, health_failures: 0, rollbacks: 4 })
  assert.deepEqual(status.active_rollouts, names.slice(0, 4))
  assert.equal(f.beat("n0", 3).pending_update.action, "rollback")
  assert.deepEqual(f.beat("n4", 3), { check_in: { interval_seconds: 60, jitter_seconds: 5 } })
  assert.deepEqual(f.active(100000), names.slice(0, 4))
  const { breaker } = f.at(100001, "resume")
  assert.deepEqual([breaker.state, breaker.samples], ["closed", 0])
  assert.deepEqual(f.active(100002), names)

  f = fleet({ breaker_min_samples: 1, max_concurrent_updates: 1 })
  const { id } = f.beat("n0", 0).pending_update
  f.beat("n0", 1, { update_result: { id, status: "applied" } })
  assert.equal(f.at(301).breaker.reason, "health_failure_rate")

  f = fleet()
  assert.equal(f.at(0, "signals", { server_error_percent: 9.5 }).breaker.state, "closed")
  assert.equal(f.at(2, "signals", { server_error_percent: 10 }).breaker.reason, "server_error")
  assert.deepEqual(f.active(3), [])
  f.at(4, "policy", { circuit_breaker: false })
  assert.deepEqual(f.active(5), names)
  for (const invalid of [{}, { server_load_percent: 101 }, { server_load_percent: true }, { load: 1 }])
    assert.throws(() => f.at(6, "signals", invalid))
})

test("a saved policy without the new fields keeps its behavior", () => {
  const { s, at, active, beat } = fleet()
  s.worker_updates = { overrides: {}, workers: {}, history: [], sequence: 0,
    manifest: { stable: { node: "2" }, beta: {} },
    policy: { mode: "auto", channel: "stable", worker_classes: ["regular", "ai"], max_concurrent_updates: 1,
      drain_timeout_seconds: 600, health_check_timeout_seconds: 300, rollback_on_failure: true,
      pinned_versions: {}, maintenance_window: null } }
  const status = at(0)
  assert.deepEqual(status.active_rollouts, ["n0"])
  assert.deepEqual([status.rollout.staged, status.breaker.state, status.workers[0].wave], [false, "closed", null])
  assert.deepEqual(beat("n1", 1), {})
  assert.equal(at(2, "policy", { max_concurrent_updates: 2 }).policy.mode, "auto")
  assert.deepEqual(active(3), ["n0", "n1"])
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
  await api("updates/policy", { check_in_interval_seconds: 20 }, "admin", "PUT")
  assert.equal((await api("updates/pause", {})).rollout.state, "paused")
  assert.equal((await api("updates/policy")).policy.rollout_paused, true)
  assert.equal((await api("updates/signals", { server_load_percent: 95 })).breaker.state, "open")
  assert.equal((await api("updates/resume", {})).breaker.state, "closed")
  assert.equal((await api("updates/override", {}, "admin", "POST", 400)).ok, false)
  const error = await api("updates/policy", { mode: "bad" }, "admin", "PUT", 400)
  assert.equal(error.api_version, "1")
  assert.equal(error.error.code, "invalid_request")
  assert.equal((await api("updates/workers/missing/rollback", {}, "admin", "POST", 404)).ok, false)
})
