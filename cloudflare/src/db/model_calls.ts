import type { ModelEffects } from "../ai_provider"
import type { Env } from "../index"
import { isRequestEffectPause, requestEffects } from "./request_effects"
import { workOn } from "./request"
import { StorageUnavailable, type Store } from "./store"
import type { Unit } from "./unit"

/** Keep the provider outside the admitting Unit and save observed usage before replying. */
export function databaseModelCalls(store: Store, env: Env, requestSignal: AbortSignal) {
  const effects = requestEffects()
  const reported = new Set<string>()
  let deadline: AbortSignal | undefined
  return {
    on(unit: Unit): ModelEffects {
      return {
        signal(timeoutMs) {
          return timeoutMs === undefined ? requestSignal :
            (deadline ??= AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)]))
        },
        reportFailure(step) {
          if (reported.has(step)) return false
          reported.add(step)
          return true
        },
        async call(step, fingerprint, user, metering, perform) {
          const { job, worker, reserve } = metering
          let reserved: ReturnType<typeof reserve> | undefined
          try {
            return await effects.run(step, fingerprint, async () => {
              if (!reserved) throw new StorageUnavailable("Model request has no committed reservation")
              const answer = await perform()
              const usage = reserved
              if (typeof answer !== "number")
                await workOn(store, env, "model:result", fleet => fleet.modelResult(user, job, usage, answer))
              return answer
            })
          } catch (error) {
            // Only a fresh pause admits the call. Its worker evidence and usage commit together.
            if (isRequestEffectPause(error)) {
              if (worker) unit.holdModelWorker(worker)
              reserved = reserve()
            }
            throw error
          }
        },
      }
    },
    respond: effects.respond,
  }
}
