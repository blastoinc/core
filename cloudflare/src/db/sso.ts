import { BrokerPause, isBrokerPause, type BrokerEffects } from "../sso"
import { ask } from "../blasto-policy"
import { check, type Data } from "../../sso-broker/src/store"
import { claimAuthFlow } from "./auth_claim"
import { StorageUnavailable, type Store } from "./store"
import type { Unit } from "./unit"

type Completed = { input: string } & ({ value: unknown } | { error: unknown })

/** Keep each external result for this HTTP request, including a result whose local write has to restart. */
export function databaseSso(store: Store) {
  const completed = new Map<string, Completed>()
  const policy = claimAuthFlow(store, "sso-policy", "config")
  let configured = false
  const effects: BrokerEffects = {
    async run<T>(step: string, evidence: unknown, call: () => Promise<T>): Promise<T> {
      const input = JSON.stringify(evidence)
      const prior = completed.get(step)
      if (!prior) throw new BrokerPause(step, input, call)
      check(prior.input === input)
      if ("error" in prior) throw prior.error
      return prior.value as T
    },
    async takeFlow(state, validate) {
      const [row] = await store.query("SELECT data, revision FROM core_auth_flows WHERE kind=? AND id=? AND expires_at>?",
        ["sso_flows", state, Date.now()])
      check(row)
      let pending: Data
      try { pending = JSON.parse(String(row.data)) }
      catch (error) { throw new StorageUnavailable("unreadable broker sign-in flow", error) }
      validate(pending)
      // This write commits before the broker receives the code. Concurrent callbacks cannot both win.
      const { changes } = await store.run("DELETE FROM core_auth_flows WHERE kind=? AND id=? AND revision=? AND expires_at>?",
        ["sso_flows", state, Number(row.revision), Date.now()])
      check(changes === 1)
      return pending
    },
    async configure(revision, call) {
      // The broker policy call mutates its configuration. Keep another administrator from applying one before
      // this request records its result, and use only a configuration that was current when the claim was taken.
      const milliseconds = Number(ask("signupLease", "sso-policy")) * 1000
      if (!(milliseconds > 0)) throw new StorageUnavailable("missing broker policy lease")
      await policy.take(milliseconds)
      const [row] = await store.query("SELECT value FROM core_settings WHERE scope=? AND owner_id=? AND k=?", ["global", "", "sso"])
      let current: Data | undefined
      try { if (row) current = JSON.parse(String(row.value)) }
      catch (error) { throw new StorageUnavailable("unreadable broker configuration", error) }
      check(current?.revision === revision)
      const result = await call()
      configured = true
      return result
    },
  }
  return { effects,
    finish(unit: Unit, response: Response) {
      if (configured && response.ok) unit.beside([policy.finish()])
    },
    release: policy.release,
    async respond<T>(attempt: () => Promise<T>): Promise<T> {
      for (;;) {
        try { return await attempt() }
        catch (error) {
          if (!isBrokerPause(error)) throw error
          const { step, input, call } = error
          try { completed.set(step, { input, value: await call() }) }
          catch (error) { completed.set(step, { input, error }) }
        }
      }
    },
  }
}
