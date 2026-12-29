import type { GithubBrowserFlow, GithubBrowserEffects } from "../fleet"
import type { BrokerEffects } from "../sso"
import { StorageUnavailable, type Store } from "./store"

export function databaseGithubBrowser(store: Store, deferred: Pick<BrokerEffects, "run">): GithubBrowserEffects {
  let taken = false
  return {
    run: deferred.run,
    tookFlow: () => taken,
    async takeFlow(matches) {
      const [row] = await store.query("SELECT data, revision FROM core_auth_flows WHERE kind='gh_flow' AND id='' AND expires_at>=?", [Date.now()])
      if (!row) return false
      const saved = String(row.data)
      let pending: GithubBrowserFlow
      try { pending = JSON.parse(saved) }
      catch (error) { throw new StorageUnavailable("unreadable GitHub browser sign-in flow", error) }
      if (!matches(pending)) return false
      // A replacement flow may reuse the row's revision after deletion. It has different state.
      const { changes } = await store.run("DELETE FROM core_auth_flows WHERE kind='gh_flow' AND id='' AND revision=? AND data=? AND expires_at>=?",
        [Number(row.revision), saved, Date.now()])
      taken = changes === 1
      return taken
    },
  }
}
