import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const { text } = buildSync({ entryPoints: ["src/context_helpers.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0]
const { redactContext, buildContextPrompt } = await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))
const fixture = name => JSON.parse(readFileSync(new URL("../../tests/" + name + ".json", import.meta.url)))

test("context redaction matches the shared vectors", () => {
  for (const [kind, values] of Object.entries(fixture("context_redaction"))) {
    for (const value of values) {
      for (const company of [false, true]) {
        const secret = kind === "secret" || company && kind === "personal"
        assert.equal(redactContext(value, company), secret ? "[REDACTED]" : value)
      }
    }
  }
  assert.equal(redactContext("Keep this. OTP: 123456. Keep that."), "Keep this. [REDACTED]. Keep that.")
})

test("required rules, personal overrides, complementary facts and ranking match Python", () => {
  const { entries, query, expected } = fixture("context_prompt")
  assert.equal(buildContextPrompt(entries.map(e => ({ active: true, ...e })), query), expected.join("\n"))
})

test("company and personal memory split the budget 40/60 and use spare capacity", () => {
  const tier = scope => Array.from({ length: 15 }, (_, i) => ({
    scope, active: true, category: "goal", content: scope[0] + String(i).padStart(2, "0") + "X".repeat(30),
  }))
  const company = tier("global"), user = tier("user")
  for (const [entries, g, u] of [[[...company, ...user], 4, 6], [company, 11, 0], [user, 0, 11]]) {
    const prompt = buildContextPrompt(entries, "", 155)
    assert.ok(Math.ceil(prompt.length * 11 / 40) <= 155)
    assert.equal(prompt.split("[goal] g").length - 1, g)
    assert.equal(prompt.split("[goal] u").length - 1, u)
    assert.equal(buildContextPrompt(entries, "", 10), "")
  }
})
