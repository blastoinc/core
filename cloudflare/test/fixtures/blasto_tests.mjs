// The Blasto tests in blasto/main.blasto run on the compiler's own builds. Ask the committed
// program.wasm the same questions, so the shipped file cannot drift from the tested source.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

export function replay(root, invoke, { cases = {}, elsewhere = [] } = {}) {
  const source = readFileSync(new URL("blasto/main.blasto", root), "utf8")
  const dispatch = /if \(op === "(\w+)"\) \{\s*(?:console\.log\((\w+)\((?:value)?\)(?:\.toString\(\))?\))?/g
  const operations = [...source.matchAll(dispatch)].map(([, op, name]) => [op, name])
  const questions = new Map()
  for (const [, name, input, answer] of source.matchAll(/^test\((\w+)\(("(?:[^"\\]|\\.)*")?\) === (.+)\);$/gm)) {
    if (!questions.has(name)) questions.set(name, [])
    questions.get(name).push([input === undefined ? "" : JSON.parse(input), answer.startsWith('"') ? JSON.parse(answer) : answer])
  }
  let count = 0
  const untested = []
  for (const [op, name] of operations) {
    const asked = [...(questions.get(name) ?? []), ...(cases[op] ?? [])]
    if (!asked.length && !elsewhere.includes(op)) untested.push(op)
    for (const [input, answer] of asked) {
      assert.equal(invoke(op, typeof input === "string" ? input : JSON.stringify(input)), String(answer), op + " " + input)
      count++
    }
  }
  assert.deepEqual(untested, [], "Every shipped operation needs a test")
  return { operations: operations.map(([op]) => op), count }
}
