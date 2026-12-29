import { invoke } from "./blasto-runtime"
import { facts } from "./blasto-facts"

export * from "./blasto-facts"

// These pure rules see only resource metrics, storage layout or deployment settings.
// Use the exact serialized evidence, never request bodies, identities, tokens or permissions.
// A change in any input goes through the compiled program again. A trap never populates the map.
const reusable = new Set(["storagePolicy", "ramHealth", "storeBatch", "storeValues", "storeBackend",
  "storeWiden", "storeSound", "storeServes", "storeAuthRuntime", "reverseFreezeStep"])
const answers = new Map<string, string>()
function evaluate(op: string, input: string) {
  if (!reusable.has(op) || input.length > 512) return invoke(op, input)
  const key = op + "\0" + input
  const saved = answers.get(key)
  if (saved !== undefined) return saved
  const answer = invoke(op, input)
  if (answers.size >= 512) answers.delete(answers.keys().next().value!)
  answers.set(key, answer)
  return answer
}

/** Ask a Blasto policy about typed evidence. A runtime failure throws BlastoRuntimeError and fails closed. */
export const decide = (op: string, value: unknown) => evaluate(op, facts(value))
export const allows = (op: string, value: unknown) => decide(op, value) === "true"
export const verdict = <T>(op: string, value: unknown): T => JSON.parse(decide(op, value))
/** Ask about plain text, such as "GET /path". NUL never appears in a valid value. */
export const ask = (op: string, value: string) => evaluate(op, value.replaceAll("\0", "\uFFFD"))
export const holds = (op: string, value: string) => ask(op, value) === "true"
