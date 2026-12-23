import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const build = (entry, options = {}) =>
  buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false, ...options }).outputFiles[0].text
const script = build("src/index.ts", { alias, external: ["cloudflare:workers"] })
const { automatic, inferProvider, modelCatalog, smartRouting } =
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
    [["own", []], ["haiku", ["low"]], ["sonnet", ["medium"]], ["opus", ["high"]]])
  assert.deepEqual(codex.models.map(m => [m.model, m.tiers]), [["gpt-6-luna", ["low"]], ["gpt-6.2-sol", ["medium", "high"]]])
  assert.deepEqual(claude.models[1], { model: "haiku", tiers: ["low"], family: "Claude", speed: "fast", allowed: true })
  const [routes] = modelCatalog({ providers: { or: mixed } }, () => false)
  assert.deepEqual(routes.models.map(m => m.allowed), [true, true, false])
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
