type Outcome = { ok: true, value: unknown } | { ok: false, error: unknown }
type Effect = { fingerprint: string, pending: Promise<void>, outcome?: Outcome }

class RequestEffectPause extends Error {
  constructor(readonly owner: symbol, readonly step: string, readonly fingerprint: string,
    readonly perform: () => Promise<unknown>) {
    super("External request step suspended")
  }
}

/** Let broad handler catches propagate the suspension out of the database attempt. */
export function isRequestEffectPause(error: unknown): boolean {
  return error instanceof RequestEffectPause
}

export class RequestEffectChanged extends Error {
  constructor() { super("External request step inputs changed") }
}

/**
 * One runner per HTTP request. `respond` must wrap the whole database attempt, so a pause
 * discards its staged writes. Every attempt must reauthorize before calling `run`.
 * Use a stable step and a fingerprint of its authorized inputs. Return bounded, structured
 * data from `perform`. Cross-request claims and pre-dispatch writes commit separately.
 */
export function requestEffects() {
  const owner = Symbol(), effects = new Map<string, Effect>()
  const previous = (step: string, fingerprint: string) => {
    const effect = effects.get(step)
    if (effect && effect.fingerprint !== fingerprint) throw new RequestEffectChanged()
    return effect
  }

  return {
    async run<T>(step: string, fingerprint: string, perform: () => Promise<T>): Promise<T> {
      const outcome = previous(step, fingerprint)?.outcome
      if (!outcome) throw new RequestEffectPause(owner, step, fingerprint, perform)
      if (!outcome.ok) throw outcome.error
      return structuredClone(outcome.value) as T
    },

    async respond<T>(attempt: () => Promise<T>): Promise<T> {
      for (;;) {
        try { return await attempt() }
        catch (error) {
          if (!(error instanceof RequestEffectPause) || error.owner !== owner) throw error
          const effect = previous(error.step, error.fingerprint)
          if (effect) {
            await effect.pending
            continue
          }
          const slot: Effect = { fingerprint: error.fingerprint,
            pending: Promise.resolve().then(error.perform).then(value => {
              slot.outcome = { ok: true, value: structuredClone(value) }
            }).catch(error => {
              // A perform callback only does external work. It cannot suspend another attempt.
              slot.outcome = { ok: false, error: isRequestEffectPause(error) ?
                new Error("External request steps cannot suspend each other") : error }
            }),
          }
          effects.set(error.step, slot)
          await slot.pending
        }
      }
    },
  }
}
