// Check a challenge or redeem an invite outside a retryable database run.
import { ask } from "../blasto-policy"
import { accessLogin } from "../auth"
import { redeem } from "../signup"
import { claimAuthFlow } from "./auth_claim"
import { databaseGuard } from "./auth_rate"
import { Conflict, StorageUnavailable, type Store } from "./store"
import type { Unit } from "./unit"

export class AuthPause extends Error {
  constructor(readonly perform: () => Promise<void>) { super("sign-in check pending") }
}

function once<Args extends unknown[]>(effect: (...args: Args) => Promise<Response | null>) {
  let result: { answer: Response | null } | undefined
  return async (...args: Args) => {
    if (!result) throw new AuthPause(async () => { result = { answer: await effect(...args) } })
    return result.answer?.clone() ?? null
  }
}

export function authEffects(store: Store) {
  const owner = claimAuthFlow(store, "owner-setup", "owner")
  let redeemed = false
  const verified = new Map<string, boolean>()
  return {
    guard: once(databaseGuard(store)),
    async verifyAccess(...args: Parameters<typeof accessLogin>): Promise<boolean> {
      const key = JSON.stringify(args[0])
      const answer = verified.get(key)
      if (answer !== undefined) return answer
      throw new AuthPause(async () => { verified.set(key, await accessLogin(...args)) })
    },
    redeem: once(async (...args: Parameters<typeof redeem>) => {
      const milliseconds = Number(ask("signupLease", "invite")) * 1000
      if (!(milliseconds > 0)) throw new StorageUnavailable("missing owner setup lease")
      try {
        // One request may ask Admin, including when two callers start on an empty database.
        await owner.take(milliseconds, { sql: "NOT EXISTS (SELECT 1 FROM core_owner WHERE id=1)" })
      } catch (error) {
        if (error instanceof Conflict && (error.fault === "revision" || error.fault === "guard")) return new Response(null, { status: 409 })
        throw error
      }
      const refused = await redeem(...args)
      redeemed = !refused
      return refused
    }),
    /** Installing the owner and releasing the claim happen in one write. */
    finish(unit: Unit, response: Response) {
      if (redeemed && response.ok) unit.beside([owner.finish()])
    },
    release: owner.release,
    async respond<T>(work: () => Promise<T>): Promise<T> {
      for (;;) {
        try { return await work() }
        catch (error) {
          if (!(error instanceof AuthPause)) throw error
          await error.perform()
        }
      }
    },
  }
}
