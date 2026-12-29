/** A service did not do what was asked. The message is safe to log: it never holds a key, an address or a message. */
export class ServiceError extends Error {}

type Run = (program: WebAssembly.Module, args: string[], env: Record<string, unknown>) => Promise<string>
type Failure = new (message: string, stderr: string, cause: unknown) => Error

/**
 * Let a Blasto services program make one call to another service. Pass passwords, keys and tokens in env, where only
 * the compiled host reads them. A private link to another Worker goes there too. A refusal throws ServiceError. A program that stops, or prints anything but
 * {"ok":...} or {"error":"reason"}, throws the Worker's own runtime error and fails closed.
 */
export const serviceCaller = (run: Run, program: WebAssembly.Module, RuntimeError: Failure) =>
  async (op: string, value: Record<string, string | boolean>, env: Record<string, unknown> = {}): Promise<unknown> => {
    let answer: { ok?: unknown, error?: unknown }
    try {
      answer = JSON.parse(await run(program, [op, JSON.stringify(value).replaceAll("\0", "")], env))
      if (!answer || typeof answer !== "object" || Object.keys(answer).length !== 1 ||
          !("ok" in answer) && typeof answer.error !== "string") throw Error("unexpected answer")
    } catch (error) {
      throw new RuntimeError("Blasto runtime failure in services " + op, "", error)
    }
    if (!("ok" in answer)) throw new ServiceError(String(answer.error))
    return answer.ok
  }
