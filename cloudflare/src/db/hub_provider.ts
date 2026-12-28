import { hash } from "../auth"
import { allows, ask, decide } from "../blasto-policy"
import { Hub, type HubProviderCheck, type HubProviderTarget, type HubProviderWrites } from "../connectors"
import type { Env } from "../index"
import { githubRepoOwnerInvalidation } from "./github_cache"
import { RequestEffectChanged } from "./request_effects"
import { withFleet } from "./request"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable } from "./store"

/** Serialize provider work for one saved account, including a single-use refresh token. */
export async function withHubProvider<T>(env: Env, target: HubProviderTarget, work: (writes: HubProviderWrites) => Promise<T>,
    remember: (version: string | undefined) => void, check?: HubProviderCheck): Promise<T> {
  const kind = "hub-provider", id = await hash(JSON.stringify([target.user, target.kind, target.id]))
  const owner = JSON.stringify(crypto.randomUUID())
  const ttl = Number(ask("outboxLease", "oauth")) * 1000
  if (!(ttl > 0)) throw new StorageUnavailable("Connector provider lease has no lifetime")
  const store = await openStore(env), started = Date.now()
  try {
    const initialize = insertIfAbsent(store.dialect, "core_auth_flows", ["kind", "id"],
      { kind, id, user_id: target.user, data: "null", expires_at: 0 })
    const key = [kind, id, owner]
    for (;;) {
      await store.run(initialize.sql, initialize.params)
      const now = Date.now()
      const result = await store.run("UPDATE core_auth_flows SET data=?, expires_at=?, revision=revision+1 " +
        "WHERE kind=? AND id=? AND expires_at<=?", [owner, now + ttl, kind, id, now])
      if (result.changes === 1) break
      if (decide("outboxWait", { waited: now - started }) !== "wait") throw new Conflict("revision")
      await new Promise(resolve => setTimeout(resolve, 200))
    }

    let pulse = Promise.resolve(), lost = false
    const extend = async () => {
      const now = Date.now()
      const result = await store.run("UPDATE core_auth_flows SET expires_at=?, revision=revision+1 WHERE kind=? AND id=? AND data=? AND expires_at>?",
        [now + ttl, ...key, now])
      if (result.changes !== 1) lost = true
    }
    const timer = setInterval(() => {
      pulse = pulse.then(extend).catch(() => { lost = true })
    }, ttl / 3)
    try {
      const admission = await withFleet(env, [], fleet => new Hub(fleet, env, target.user).providerDispatchFacts(target, check), "hub:provider-read")
      if (!allows("connectorProviderDispatch", admission)) throw new RequestEffectChanged()
      pulse = pulse.then(extend).catch(() => { lost = true })
      await pulse
      if (lost) throw new Conflict("revision")
      let expected = target
      const keep = async (credentials?: Record<string, unknown>) => {
        if (lost) throw new Conflict("revision")
        const saved = await withFleet(env, [], async (fleet, unit) => {
          const version = await new Hub(fleet, env, target.user).keepProviderAccount(expected, credentials)
          unit.beside([{ sql: "UPDATE core_auth_flows SET revision=revision+1 WHERE kind=? AND id=? AND data=? AND expires_at>?",
            params: [...key, Date.now()], requireChanges: 1 }, ...githubRepoOwnerInvalidation(target.user)])
          return version
        }, "hub:provider-save")
        if (saved) expected = saved
        remember(saved?.version)
      }
      return await work({ save: keep, remove: () => keep() })
    } finally {
      clearInterval(timer)
      await pulse
      await store.run("DELETE FROM core_auth_flows WHERE kind=? AND id=? AND data=?", key)
    }
  } finally {
    await store.close()
  }
}
