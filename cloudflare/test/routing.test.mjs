import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const source = readFileSync(new URL("../src/routing.ts", import.meta.url), "utf8")
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } })
const { isPaid } = await import("data:text/javascript," + encodeURIComponent(outputText))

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
