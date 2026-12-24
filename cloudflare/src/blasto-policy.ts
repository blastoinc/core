import { invoke } from "./blasto-runtime"
import { facts } from "./blasto-facts"

export * from "./blasto-facts"

/** Ask a Blasto policy about typed evidence. A runtime failure throws BlastoRuntimeError and fails closed. */
export const decide = (op: string, value: unknown) => invoke(op, facts(value))
export const allows = (op: string, value: unknown) => decide(op, value) === "true"
export const verdict = <T>(op: string, value: unknown): T => JSON.parse(decide(op, value))
/** Ask about plain text, such as "GET /path". NUL never appears in a valid value. */
export const ask = (op: string, value: string) => invoke(op, value.replaceAll("\0", "\uFFFD"))
export const holds = (op: string, value: string) => ask(op, value) === "true"
