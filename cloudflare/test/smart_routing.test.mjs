import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const build = (entry, options = {}) =>
  buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false, alias, ...options }).outputFiles[0].text
const script = build("src/index.ts", { alias, external: ["cloudflare:workers"] })
const { automatic, candidates, canonicalModel, inferProvider, migrateConfig, modelCatalog, resolveRoute, smartRouting, MODEL_ALIASES } =
  await import("data:text/javascript," + encodeURIComponent(build("src/routing.ts")))

const providers = { claude: { model: "own" }, codex: {} }
const mixed = { type: "openrouter", cost: "free", model: "base:free",
  options: { tier_models: { low: "small:free", high: "billable" } } }

function server(t) {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { FOREMAN_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "admin", ...headers } = {}) => {
    const response = await mf.dispatchFetch("https://core.blasto.dev/api/" + path, {
      method, body: JSON.stringify(data), headers: { Authorization: "Bearer " + token, ...headers },
    })
    assert.equal(response.status, status, method + " " + path)
    return response.json()
  }
  const register = async (node_id, fields = {}) => {
    const { token } = await api("nodes/tokens", {})
    await api("nodes/register", { node_id, providers: ["claude"], ...fields }, { token })
    return token
  }
  return { api, register }
}
const bots = { "X-Blasto-Surface": "bots" }

test("A job's own setting wins where the worker honors it", () => {
  const on = { router: { auto_model_selection: true } }
  for (const [c, own, worker, expected] of [
    [{}, undefined, undefined, false], [{}, true, undefined, true], [on, false, undefined, false], [on, undefined, undefined, true],
    [{}, true, {}, false], [on, false, {}, true], [{}, true, { task_routing: true }, true],
  ]) assert.equal(automatic(c, { auto_model_selection: own }, worker), expected)
})

test("Only Bots turns without a pick turn it on by default", () => {
  for (const [raw, d, surface, expected] of [
    [{}, {}, "", null], [{}, { difficulty: "high" }, "", null], [{}, { difficulty: "high" }, "web", null],
    [{}, { bot_id: "b" }, "", null], [{}, {}, "bots", true], [{}, {}, " Bots ", true], [{}, { surface: "bots" }, "", true],
    [{}, { bot_id: "b", difficulty: "auto" }, "", true], [{ difficulty: "low" }, { bot_id: "b" }, "", true],
    [{ provider: "claude" }, {}, "bots", null], [{}, { model: "opus" }, "bots", null],
    [{}, { auto_model_selection: false }, "bots", false], [{}, { smart_routing: true }, "", true],
    [{ smart_routing: false }, { auto_model_selection: true }, "", false],
  ]) assert.equal(smartRouting(raw, d, surface), expected, JSON.stringify([raw, d, surface]))
  assert.throws(() => smartRouting({}, { smart_routing: 1 }, ""))
})

test("A model alone names its provider only when that is unambiguous and allowed", () => {
  assert.equal(inferProvider({ providers }, "opus"), "claude")
  assert.equal(inferProvider({ providers }, "own"), "claude")
  assert.equal(inferProvider({ providers }, "opus-4.6"), "claude")
  assert.equal(inferProvider({ providers }, "gpt-5.3-codex"), "codex")
  assert.equal(inferProvider({ providers }, "unknown"), null)
  assert.equal(inferProvider({ providers: { claude: {}, second: { type: "claude" } } }, "opus"), null)
  assert.equal(inferProvider({ providers: { or: mixed } }, "billable"), null)
  assert.equal(inferProvider({ providers: { or: mixed }, allow_paid_fallback: true }, "billable"), "or")
  assert.equal(inferProvider({ providers: { or: mixed } }, "small:free"), "or")
})

test("The catalog lists models, tiers and cost rules", () => {
  const [claude, codex] = modelCatalog({ providers }, name => name === "codex")
  assert.deepEqual([claude.connected, codex.connected, claude.default_model], [false, true, "own"])
  assert.deepEqual(claude.models.map(m => [m.model, m.tiers]),
    [["own", []], ["haiku", ["low"]], ["sonnet", ["medium"]], ["opus", ["high"]],
      ["claude-haiku-5-5", []], ["claude-sonnet-5-6", []], ["claude-opus-5-5", []], ["claude-fable-5-2", []], ["claude-opus-5-6", []]])
  assert.deepEqual(codex.models.map(m => [m.model, m.tiers]),
    [["gpt-6-luna", ["low"]], ["gpt-6.2-sol", ["medium", "high"]], ["gpt-6.3-astra", []]])
  assert.deepEqual(claude.models[1], { model: "haiku", tiers: ["low"], family: "Claude", speed: "fast", allowed: true,
    speed_mode: "standard", speed_modes: ["standard", "fast", "speed"], online: false, status: "offline" })
  const [routes] = modelCatalog({ providers: { or: mixed } }, () => false)
  assert.deepEqual(routes.models.map(m => m.allowed), [true, true, false])
})

test("Migration selects current equivalents without changing custom and local models", () => {
  for (const [old, current] of Object.entries(MODEL_ALIASES)) {
    assert.equal(canonicalModel(old), current, old)
    assert.equal(canonicalModel(current), current, current)
  }
  for (const [old, current] of [
    ["gpt-4o-2024-08-06", "gpt-6.3-astra"], ["gpt-4o-mini", "gpt-6-luna"],
    ["claude-3-5-sonnet-20241022", "claude-sonnet-5-6"], ["claude-opus-4-6", "claude-opus-5-6"],
    ["anthropic/claude-opus-4.5", "anthropic/claude-opus-5.6"], ["grok-4", "grok-4.7"],
    ["grok-4.7-latest", "grok-4.7"], ["claude-opus-5-6-latest", "claude-opus-5-6"],
    ["gemini-1.5-flash-latest", "gemini-4-neon"], ["gemini-2.5-pro", "gemini-4-carbon"],
    ["us.openai.gpt-5", "us.openai.gpt-6.3-astra"],
  ]) assert.equal(canonicalModel(old), current)
  for (const name of ["custom/gpt-5", "gpt-4o-realtime-preview", "gpt-7", "openai/gpt-5:free", "constructor"])
    assert.equal(canonicalModel(name), name)
  assert.equal(canonicalModel("gpt-5", "model_server"), "gpt-5")
  assert.equal(canonicalModel("gpt-5", "openai_compatible", "http://localhost:8000"), "gpt-5")
  const input = { providers: { codex: { model: "gpt-4.1", options: { tier_models: { low: "gpt-4o-mini" } } } } }
  const saved = migrateConfig(input)
  assert.equal(input.providers.codex.model, "gpt-4.1")
  assert.deepEqual(saved.providers.codex, { model: "gpt-6.3-astra", options: { tier_models: { low: "gpt-6-luna" } } })
  assert.deepEqual(migrateConfig(saved), saved)
})

test("Speed preference leaves work detection, tier, affinity and fallback order intact", () => {
  const config = { providers, router: { auto_model_selection: true } }
  for (const speed_mode of ["standard", "fast", "speed"]) {
    for (const [prompt, provider, work_type] of [
      ["Fix the API endpoint", "codex", "backend_code"], ["Restyle the button", "claude", "ui_ux"],
      ["Review our code", "claude", "review_analysis"], ["Fix a typo", "claude", "quick_edit"],
    ]) {
      const route = resolveRoute(config, { prompt, speed_mode })
      assert.deepEqual(route, { ...resolveRoute(config, { prompt }), provider, work_type, speed_mode })
    }
    const fallback = { ...config, providers: { ...providers, claude: { cost: "paid" } },
      default_providers: ["claude"], default_fallback: ["codex"] }
    assert.equal(resolveRoute(fallback, { prompt: "Restyle the button", speed_mode }).provider, "codex")
    const pinned = { providers: { ...providers, codex: { fallback_order: ["claude"] }, grok: {} },
      default_fallback: ["grok"] }
    assert.deepEqual(candidates(pinned, { provider: "codex", speed_mode }).pool, ["codex", "claude"])
    assert.equal(resolveRoute(config, { provider: "codex", model: "gpt-5", speed_mode }).model, "gpt-6.3-astra")
  }
})

test("Offline catalog and live providers agree across settings, projects and fleet", async t => {
  const { api, register } = server(t)
  await api("config", { providers: { ...providers, gemini_cli: {}, grok: {} } }, { method: "PUT" })
  const initial = await api("ai/models")
  assert.deepEqual(initial, (await api("config")).model_catalog)
  assert.deepEqual(initial.speed_modes, ["standard", "fast", "speed"])
  assert.equal(initial.model_aliases["gpt-5.4"], "gpt-6.3-astra")
  assert.equal((await api("ai/models?model=claude-3-7-sonnet-latest")).canonical_model, "claude-sonnet-5-6")
  await api("ai/models?provider=unknown&model=abc", undefined, { status: 400 })
  for (const p of initial.providers) {
    assert.equal(p.online, false)
    assert.equal(p.status, "offline")
    assert.ok(p.models.length)
    for (const m of p.models) {
      assert.deepEqual(m.speed_modes, initial.speed_modes)
      assert.equal(m.status, "offline")
    }
  }
  const models = initial.providers.flatMap(p => p.models)
  assert.equal(models.find(m => m.model === "gemini-4-fable").family, "Gemini")
  assert.equal(models.find(m => m.model === "grok-4.7").family, "Grok")
  assert.equal(models.find(m => m.model === "grok-4.20-0309-reasoning").speed, "deep")
  for (const path of ["projects", "state", "health/fleet"])
    assert.equal((await api(path)).providers.codex.models[0].online, false)
  const token = await register("n", { providers: ["codex"] })
  await api("ai/models", undefined, { token, status: 401 })
  for (const path of ["projects", "state", "health/fleet"]) {
    const { codex, claude } = (await api(path)).providers
    assert.equal(codex.status, "online")
    assert.ok(codex.models.every(m => m.online))
    assert.equal(claude.status, "offline")
  }
  await api("nodes/n/revoke", {})
  assert.equal((await api("state")).providers.codex.online, false)
})

test("Provider, project, submission and task preferences reach the lease and completion", async t => {
  const { api, register } = server(t)
  const put = { method: "PUT" }
  const config = { providers: { codex: { model: "gpt-4o-mini", options: { speed_mode: "fast" } } } }
  assert.equal((await api("config", config, put)).config.providers.codex.model, "gpt-6-luna")
  const job = await api("tasks/submit", { id: "first", model: "gpt-4o", prompt: "hi" }, bots)
  assert.deepEqual(job.routes.map(r => [r.model, r.speed, r.speed_mode]), [["gpt-6.3-astra", "deep", "fast"]])
  const project = await api("projects/default", { provider: "codex", model: "gpt-5", speed_mode: "speed" }, put)
  assert.equal(project.model, "gpt-6.3-astra")
  assert.equal((await api("tasks/submit", { id: "project", prompt: "x" })).routes[0].speed_mode, "speed")
  const batch = await api("tasks/submit", { speed_mode: "fast", tasks: [
    { id: "request", prompt: "x" }, { id: "own", prompt: "y", speed_mode: "standard" }] })
  assert.deepEqual(batch.routes.map(r => r.speed_mode), ["fast", "standard"])
  for (const speed_mode of ["turbo", "", false, 1])
    await api("tasks/submit", { prompt: "no", speed_mode }, { status: 400 })
  await api("config", { providers: { codex: { options: { speed_mode: "bad" } } } }, { ...put, status: 400 })
  const token = await register("worker", { providers: ["codex"], speed_modes: true })
  assert.equal((await api("config", undefined, { token })).config.providers.codex.options.speed_mode, undefined)
  assert.equal((await api("config?speed_modes=1", undefined, { token })).config.providers.codex.options.speed_mode, "fast")
  for (const mode of [undefined, "speed", "fast", "standard"]) {
    const { task, lease_id } = await api("nodes/worker/claim", {}, { token })
    assert.equal(task.model, "gpt-6.3-astra")
    assert.equal(task.speed_mode, mode)
    const resolved = resolveRoute(config, task)
    await api("nodes/worker/complete", { lease_id, status: "review", provider: "codex", model: task.model, resolved }, { token })
    assert.deepEqual((await api("jobs/" + task.id)).resolved, resolved)
  }
})

test("Bots turns route automatically and older payloads do not change", async t => {
  const { api } = server(t)
  await api("config", { providers }, { method: "PUT" })
  const submit = async (data, options) =>
    (await api("tasks/submit", { prompt: "x", ...data }, options)).routes?.map(r => [r.provider, r.model])
  assert.deepEqual(await submit({ id: "bot", difficulty: "high" }, bots), [["claude", "opus"]])
  assert.equal((await api("jobs/bot")).auto_model_selection, true)
  assert.equal((await api("config")).config.router, undefined)

  assert.deepEqual(await submit({ id: "old", difficulty: "high" }), [["claude", "own"]])
  assert.equal("auto_model_selection" in await api("jobs/old"), false)
  assert.deepEqual(await submit({ difficulty: "high", smart_routing: true,
    tasks: [{ prompt: "x" }, { prompt: "x", smart_routing: false }] }), [["claude", "opus"], ["claude", "own"]])
  for (const pick of [{ model: "gpt-6-luna" }, { provider: "codex", model: "gpt-6-luna" }])
    assert.deepEqual(await submit(pick, bots), [["codex", "gpt-6-luna"]])
  for (const bad of [{ model: "alone" }, { provider: "missing" }, { auto_model_selection: "yes" }, { difficulty: "extreme" }])
    await submit(bad, { status: 400 })
})

test("The config response shows each user's live providers without secrets", async t => {
  const { api, register } = server(t)
  await api("config", { providers }, { method: "PUT" })
  const connected = async options => Object.fromEntries((await api("config", undefined, options))
    .model_catalog.providers.map(p => [p.provider, p.connected]))
  assert.deepEqual(await connected(), { claude: false, codex: false })
  const token = await register("n", { providers: ["claude", "codex"], requires_env: { claude: "ANTHROPIC_API_KEY" },
    provider_metrics: { codex: { cooldown_remaining_s: 60 } } })
  assert.deepEqual(await connected(), { claude: false, codex: false })
  await api("connections", { name: "ANTHROPIC_API_KEY", value: "private-value" })
  assert.deepEqual(await connected(), { claude: true, codex: false })
  assert.doesNotMatch(JSON.stringify(await api("config")), /private-value/)
  assert.equal("model_catalog" in await api("config", undefined, { token }), false)

  // The owner's credential does not connect a tenant, and a personal token cannot select another user.
  assert.deepEqual(await connected({ "X-Blasto-User-Id": "alice" }), { codex: false, claude: false, grok: false })
  await api("users", { id: "sam", username: "sam", core_role: "admin" })
  const { token: sam } = await api("users/sam/token", {})
  assert.deepEqual(Object.keys(await connected({ token: sam, "X-Blasto-User-Id": "owner" })), ["codex", "claude", "grok"])
})

test("Only workers that honor the job's setting rely on it for a model", async t => {
  const { api, register } = server(t)
  const spec = { type: "openai_compatible", cost: "free",
    options: { base_url: "https://llm.example/v1", tier_models: { low: "small" } } }
  await api("config", { providers: { api: spec } }, { method: "PUT" })
  await api("voice-models", { default_model: "grok-voice" }, { method: "PUT" })
  await api("tasks/submit", { id: "t", prompt: "x", smart_routing: true })
  const fields = { providers: ["api"], requires_model: ["api"] }
  const old = await register("old", fields), current = await register("new", { ...fields, task_routing: true })
  const settings = await api("config", undefined, { token: current })
  assert.equal(settings.config.voice_models, undefined)
  assert.equal(settings.voice_models.default_model, "grok-voice")
  assert.equal((await api("nodes/old/claim", {}, { token: old })).task, null)
  assert.equal((await api("nodes/new/claim", {}, { token: current })).task.auto_model_selection, true)

  // Turning it off leaves a provider that only has tier models without a model.
  await api("config", { providers: { api: spec }, router: { auto_model_selection: true } }, { method: "PUT" })
  const ready = await register("ready", { providers: ["api"], task_routing: true })
  await api("tasks/submit", { id: "off", prompt: "x", auto_model_selection: false })
  assert.equal((await api("nodes/ready/claim", {}, { token: ready })).task, null)
})
