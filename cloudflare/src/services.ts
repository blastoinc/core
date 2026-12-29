import program from "#blasto-services"
import { run, useConnect } from "../generated/blasto/services/host.mjs"
import { BlastoRuntimeError } from "./blasto-runtime"

export { useConnect }

/** The service did not do what Core asked. The message is safe to log: it never holds a key, an address or a message. */
export class ServiceError extends Error {}

/**
 * Let blasto/services make one call to another service. Pass passwords, keys and tokens in env, where only the
 * compiled host reads them. A refusal throws ServiceError. A program that stops, or prints anything but
 * {"ok":...} or {"error":"reason"}, throws BlastoRuntimeError and fails closed.
 */
export async function callService(op: string, value: Record<string, string>, env: Record<string, string>): Promise<unknown> {
  let answer: { ok?: unknown, error?: unknown }
  try {
    answer = JSON.parse(await run(program, [op, JSON.stringify(value).replaceAll("\0", "")], env))
    if (!answer || typeof answer !== "object" || Object.keys(answer).length !== 1 ||
        !("ok" in answer) && typeof answer.error !== "string") throw Error("unexpected answer")
  } catch (error) {
    throw new BlastoRuntimeError("Blasto runtime failure in services " + op, "", error)
  }
  if (!("ok" in answer)) throw new ServiceError(String(answer.error))
  return answer.ok
}
