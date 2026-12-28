// One request's work on the database: its own store, its own state and its own Fleet.
// See spec/database.blasto.blastospec, direct_storage.unit.
import { Fleet } from "../fleet"
import { unitState } from "../fleet_state"
import type { Env } from "../index"
import { seal, unseal } from "../vault"
import { Conflict, openStore, retrying, type Store } from "./store"
import { Unit, type Tools } from "./unit"

/**
 * What a request's state needs from the service. File server secrets are encrypted the way Fleet
 * encrypts: under BLASTO_CONNECTOR_KEY, or without one under a key Core makes itself and keeps
 * with the credentials. That key is read once for a request, and made the first time something
 * is encrypted.
 */
export function serviceTools(env: Env, store: Store): Tools {
  const tools: Tools = {
    tenant: env.LICENSE_TENANT_ID?.trim() || "owner",
    async seal(value) {
      const local = !env.BLASTO_CONNECTOR_KEY
      return { ...await seal(value, local ? await key(true) : env.BLASTO_CONNECTOR_KEY), local }
    },
    async open(saved) {
      return unseal(saved, saved.local ? await key(false) : env.BLASTO_CONNECTOR_KEY)
    },
  }
  let known: string | undefined
  async function key(make: boolean): Promise<string | undefined> {
    if (known) return known
    // The key is saved as it is, so reading it needs no key.
    const unit = await Unit.open(store, ["cred:local_key"], tools)
    if (!unit.get("local_key") && make) {
      unit.put("local_key", crypto.randomUUID() + crypto.randomUUID())
      try {
        await unit.commit()
      } catch (error) {
        // Another request made the key first. Its key is the one to use.
        if (!(error instanceof Conflict)) throw error
        return key(false)
      }
    }
    return known = unit.get("local_key") ?? undefined
  }
  return tools
}

/**
 * Run the fleet logic for one request. Its state is the named sections, loaded from the database,
 * and what it changed is committed when the work returns. A failure of the work commits nothing.
 * A lost race loads the state again and runs the work again, as the storeRetry rule allows, so
 * the work must change nothing but the state it is given.
 */
export async function withFleet<T>(env: Env, sections: string[], work: (fleet: Fleet, unit: Unit) => T | Promise<T>): Promise<T> {
  const store = await openStore(env)
  try {
    const tools = serviceTools(env, store)
    return await retrying(async () => {
      const unit = await Unit.open(store, sections, tools)
      const value = await work(Fleet.on(env, unitState(unit)), unit)
      await unit.commit()
      return value
    })
  } finally {
    await store.close()
  }
}
