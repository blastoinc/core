import type { AppModelEffects } from "../ai_provider"
import type { Env } from "../index"
import { isRequestEffectPause, requestEffects } from "./request_effects"
import { workOn } from "./request"
import { StorageUnavailable, type Store } from "./store"

/** Keep the provider outside the admitting Unit and save observed usage before replying. */
export function databaseAppModels(store: Store, env: Env, requestSignal: AbortSignal) {
  const effects = requestEffects()
  let deadline: AbortSignal | undefined
  const app: AppModelEffects = {
    signal(timeoutMs) {
      return deadline ??= AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)])
    },
    async call(step, fingerprint, user, reserve, perform) {
      let reserved: ReturnType<typeof reserve> | undefined
      try {
        return await effects.run(step, fingerprint, async () => {
          if (!reserved) throw new StorageUnavailable("App model request has no committed reservation")
          const answer = await perform()
          const usage = reserved
          if (typeof answer !== "number")
            await workOn(store, env, "app-model:result", fleet => fleet.modelResult(user, {}, usage, answer))
          return answer
        })
      } catch (error) {
        // A memoized result already has a reservation. Only a new pause admits the call.
        if (isRequestEffectPause(error)) reserved = reserve()
        throw error
      }
    },
  }
  return { app, respond: effects.respond }
}
