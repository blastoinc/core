import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const bundle = buildSync({ entryPoints: ["src/cleanup.ts"], alias, bundle: true, write: false, format: "esm" })
const { cleanState, cleanContext } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

test("cleanup removes retired settings once and tells workers to reload", () => {
  const config = () => ({
    providers: { codex: {} }, policy: "random", default_providers: ["codex"],
    coordinator: { auto_pr: false, auto_merge: false },
    voice_models: { conversation_mode: { enabled: true, realtime: true }, models: [{ id: "mine", realtime: true }] },
  })
  const cleaned = {
    providers: { codex: {} }, coordinator: { auto_pr: true, auto_merge: false },
    voice_models: { conversation_mode: { enabled: true }, models: [{ id: "mine" }] },
  }
  const state = {
    config: config(), config_version: 4, user_configs: { alice: config() },
    sso: { sso_broker_enabled: true, matching: "strict_link_only", sso_only: true, require_mfa: true },
    worker_updates: { policy: { mode: "manual", max_concurrent_updates: 2 }, overrides: { cpu: { channel: "beta" } } },
    intake: { "intake.alice": { settings: { mode: "alert_only", scoring_mode: "shortlist_ai", min_occurrences: 2 } } },
    schedules: { keep: { trigger: { kind: "daily" } }, every: { trigger: { kind: "interval" } }, event: { trigger: { kind: "event" } } },
    schedule_runs: { keep: [], event: [{ run_id: "1" }] },
    queues: { default: { job: { status: "waiting", intake_provider: "openai" } } },
  }
  assert.equal(cleanState(state), true)
  const expected = {
    config: cleaned, config_version: 5, user_configs: { alice: cleaned },
    sso: { sso_broker_enabled: true, matching: "verified_email" },
    worker_updates: { policy: { max_concurrent_updates: 2 }, overrides: { cpu: {} } },
    intake: { "intake.alice": { settings: { mode: "pr_only", min_occurrences: 2 } } },
    schedules: { keep: { trigger: { kind: "daily" } }, every: { trigger: { kind: "interval" } } }, schedule_runs: { keep: [] },
    queues: { default: { job: { status: "waiting" } } },
  }
  assert.deepEqual(state, expected)
  assert.equal(cleanState(state), false)
  assert.deepEqual(state, expected)
})

test("workers keep their configuration when only other records change", () => {
  const state = { config: { providers: {} }, config_version: 5, schedules: { old: { trigger: { kind: "event" } } } }
  assert.equal(cleanState(state), true)
  assert.equal(state.config_version, 5)
  for (const empty of [undefined, null, {}, { config: null, sso: null, schedules: null, queues: null }])
    assert.equal(cleanState(empty), false)
})

test("cleanup drops the old peer addresses", () => {
  const state = { revision: 1, peers: { core_url: "" } }
  assert.equal(cleanContext(state), true)
  assert.deepEqual(state, { revision: 1 })
  assert.equal(cleanContext(state), false)
})

test("both runtimes remove the same settings", () => {
  // Core for your own server is Python. Its lists must match the Blasto rules.
  const rules = readFileSync("blasto/fleet.blasto", "utf8")
  const python = readFileSync("../blasto_node/cleanup.py", "utf8")
  const pairs = { SSO_DROP: "sso", WORKER_DROP: "workerPolicy", INTAKE_DROP: "intake", VOICE_DROP: "conversation", ROUTING_DROP: "config" }
  for (const [name, section] of Object.entries(pairs)) {
    const values = python.match(new RegExp(name + " = \\(([^)]*)\\)"))[1].match(/"\w+"/g).map(JSON.parse)
    const rule = JSON.parse(rules.match(new RegExp('section === "' + section + '"[^`]*`([^`]*)`'))[1])
    assert.deepEqual(values.sort(), rule.drop.sort(), name)
  }
})
