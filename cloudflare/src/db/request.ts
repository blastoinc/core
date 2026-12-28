// One request's work on the database: its own store, its own state and its own Fleet.
// See spec/database.blasto.blastospec, direct_storage.unit.
import { Fleet } from "../fleet"
import { unitState } from "../fleet_state"
import type { Env } from "../index"
import { seal, unseal } from "../vault"
import { decide } from "../blasto-policy"
import { Conflict, openStore, retrying, type Store } from "./store"
import { NotLoaded, Unit, type Tools } from "./unit"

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
 *
 * The work runs again in two cases, so it must change nothing but the state it is given. When it
 * reaches for a section it was not given, nothing is written, that section is loaded too and the
 * work starts over, as the storeWiden rule allows. `sections` is then only what the caller knows
 * the work needs, and may be empty. And a lost race loads the state again, as storeRetry allows.
 */
export async function withFleet<T>(env: Env, sections: string[], work: (fleet: Fleet, unit: Unit) => T | Promise<T>): Promise<T> {
  const store = await openStore(env)
  try {
    const tools = serviceTools(env, store), names = new Set(sections)
    return await retrying(async () => {
      for (let round = 1; ; round++) {
        const unit = await Unit.open(store, names, tools)
        let value: T | undefined, failed: { error: unknown } | undefined
        try {
          value = await work(Fleet.on(env, unitState(unit)), unit)
        } catch (error) {
          failed = { error }
        }
        // The work may have caught the refusal itself and carried on as if the state were empty.
        const section = unit.missing
        if (section === undefined) {
          if (failed) throw failed.error
          await unit.commit()
          return value as T
        }
        if (decide("storeWiden", { known: names.has(section), round }) !== "again") throw failed?.error ?? new NotLoaded(section)
        names.add(section)
      }
    })
  } finally {
    await store.close()
  }
}
