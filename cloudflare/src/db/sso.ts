import { BrokerPause, isBrokerPause, type BrokerEffects } from "../sso"
import { check, type Data } from "../../sso-broker/src/store"
import { StorageUnavailable, type Store } from "./store"

type Completed = { input: string } & ({ value: unknown } | { error: unknown })

/** Keep each external result for this HTTP request, including a result whose local write has to restart. */
export function databaseSso(store: Store) {
  const completed = new Map<string, Completed>()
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
  }
  return { effects,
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
