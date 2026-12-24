import { invoke } from "./blasto-runtime"
import { facts } from "../../src/blasto-facts"

export { textKinds, urlFacts } from "../../src/blasto-facts"

/** Ask a Blasto policy about typed evidence. A runtime failure throws BlastoRuntimeError and fails closed. */
export const decide = (op: string, value: unknown) => invoke(op, facts(value))
export const allows = (op: string, value: unknown) => decide(op, value) === "true"
export const verdict = <T>(op: string, value: unknown): T => JSON.parse(decide(op, value))
