import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const { text } = buildSync({ entryPoints: ["src/context_helpers.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0]
const { redactContext, scrubMemory, buildContextPrompt } = await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))
const fixture = name => JSON.parse(readFileSync(new URL("../../tests/" + name + ".json", import.meta.url)))

test("context redaction matches the shared vectors", () => {
  for (const [kind, values] of Object.entries(fixture("context_redaction"))) {
    for (const value of values) {
      for (const company of [false, true]) {
        const status = kind === "secret" ? "dropped_secret" : company && kind === "personal" ? "secret_removed" : null
        const content = status ? "[REDACTED]" : value
        assert.equal(redactContext(value, company), content)
        assert.deepEqual(scrubMemory(value, company), { content, status })
        assert.deepEqual(scrubMemory("Keep this. " + value, company),
          { content: "Keep this. " + content, status: status && "secret_removed" })
      }
    }
  }
  assert.equal(redactContext("Keep this. OTP: 123456. Keep that."), "Keep this. [REDACTED]. Keep that.")
})

test("imports recognize secrets masked before line splitting", () => {
  const text = "Keep this\nMy credit card number is 4111 1111 1111 1111\n" +
    "private_key=-----BEGIN PRIVATE KEY-----\nEXAMPLE\n-----END PRIVATE KEY-----\n" +
    "SSN 123-45-6789, password=synthetic\nUse tabs. OTP: 123456"
  assert.deepEqual(redactContext(text).split("\n").map(line => scrubMemory(line)), [
    { content: "Keep this", status: null },
    { content: "My credit card number is [REDACTED]", status: "dropped_secret" },
    { content: "[REDACTED]", status: "dropped_secret" },
    { content: "SSN [REDACTED], [REDACTED]", status: "dropped_secret" },
    { content: "Use tabs. [REDACTED]", status: "secret_removed" },
  ])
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
