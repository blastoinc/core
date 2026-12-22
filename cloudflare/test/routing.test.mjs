import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const source = readFileSync(new URL("../src/routing.ts", import.meta.url), "utf8")
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } })
const { classify, detectWork, isPaid, resolveRoute } = await import("data:text/javascript," + encodeURIComponent(outputText))

const mixed = {
  type: "openrouter", cost: "free", model: "base:free",
  options: { tier_models: { low: "small:free", high: "billable" } },
}

test("An automatically selected OpenRouter model decides the cost", () => {
  const paid = (job, p = mixed) => isPaid("or", p, job, true)
  assert.equal(paid({ difficulty: "high" }), true)
  assert.equal(paid({ difficulty: "high", provider: "or" }), true)
  assert.equal(paid({ difficulty: "medium" }), true) // no medium tier, so the next stronger one
  assert.equal(paid({ difficulty: "low" }), false)
  assert.equal(paid({ difficulty: "low", kind: "plan" }), false)
  assert.equal(paid({ difficulty: "auto", kind: "plan" }), true)
  assert.equal(paid({ difficulty: "auto" }), true) // unrated, so it could get the paid tier
  const free = { ...mixed, options: { tier_models: { low: "a:free", high: "b:free" } } }
  assert.equal(paid({ difficulty: "auto" }, free), false)
})

test("Manual routing and explicit picks keep their cost", () => {
  assert.equal(isPaid("or", mixed, { difficulty: "high" }, false), false)
  assert.equal(isPaid("or", { ...mixed, cost: undefined }, {}, false), true)
  for (const auto of [false, true]) {
    assert.equal(isPaid("or", mixed, { provider: "or", model: "x:free", difficulty: "high" }, auto), false)
    assert.equal(isPaid("or", mixed, { provider: "or", model: "x", difficulty: "low" }, auto), true)
    assert.equal(isPaid("codex", {}, {}, auto), false)
    assert.equal(isPaid("api", { type: "openai_compatible" }, {}, auto), true)
    assert.equal(isPaid("api", { type: "openai_compatible", cost: "free" }, {}, auto), false)
  }
})

const auto = { providers: { claude: {}, codex: {} }, router: { auto_model_selection: true } }

test("Work types come from the prompt unless stated", () => {
  for (const [prompt, work, difficulty] of [
    ["Restyle the login button", "ui_ux", "medium"], ["Fix the login API endpoint", "backend_code", "medium"],
    ["Fix a typo", "quick_edit", "low"], ["Review the auth changes", "review_analysis", "medium"],
    ["What does this repository do?", "chat", "low"], ["Start a voice call", "voice", "low"], ["Continue", null, "medium"],
  ]) assert.deepEqual([detectWork({ prompt }), classify({ prompt })], [work, difficulty], prompt)
  assert.equal(detectWork({ prompt: "Fix a typo", work_type: "ui_ux" }), "ui_ux")
  assert.equal(detectWork({ prompt: "Fix a typo", work_type: "auto" }), "quick_edit")
  assert.equal(classify({ prompt: "Hi", work_type: "chat", difficulty: "high" }), "high")
})

test("Routes always name a provider, model, family and speed", () => {
  const route = (job, c = auto, voice) => {
    const r = resolveRoute(c, job, voice)
    return r && [r.provider, r.model, r.family, r.speed, r.work_type]
  }
  const openai = "Codex / OpenAI"
  assert.deepEqual(route({ prompt: "Restyle the login button" }), ["claude", "sonnet", "Claude", "standard", "ui_ux"])
  assert.deepEqual(route({ prompt: "Fix the login API endpoint" }), ["codex", "gpt-6.2-sol", openai, "standard", "backend_code"])
  assert.deepEqual(route({ prompt: "Fix a typo" }), ["claude", "haiku", "Claude", "fast", "quick_edit"])
  const voice = { default_model: "v", models: [{ id: "v", provider: "codex", model: "gpt-realtime" }] }
  assert.deepEqual(route({ prompt: "x", work_type: "voice" }, auto, voice), ["codex", "gpt-realtime", openai, "fast", "voice"])
  // Picks and spending rules win over strengths.
  assert.deepEqual(route({ prompt: "Restyle the button", provider: "codex", model: "gpt-6.3-astra" }),
    ["codex", "gpt-6.3-astra", openai, "deep", "ui_ux"])
  const paid = { ...auto, providers: { claude: { cost: "paid" }, codex: {} } }
  assert.equal(route({ prompt: "Restyle the button" }, paid)[0], "codex")
  assert.equal(route({ prompt: "x" }, { providers: { claude: { cost: "paid" } } }), null)
  // Manual routing keeps the configured model, and finished jobs show what ran.
  assert.deepEqual(route({ prompt: "Fix a typo" }, { providers: { claude: { model: "opus" } } }),
    ["claude", "opus", "Claude", "deep", "quick_edit"])
  assert.deepEqual(route({ prompt: "x" }, { providers: { claude: {} } }),
    ["claude", "default", "Claude", "standard", "backend_code"])
  assert.deepEqual(route({ prompt: "x", result_provider: "codex", result_model: "gpt-6-luna" }),
    ["codex", "gpt-6-luna", openai, "fast", "backend_code"])
})
