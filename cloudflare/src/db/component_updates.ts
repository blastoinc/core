import { Busy, ComponentUpdates, type ComponentStore } from "../component_updates"
import type { Env } from "../index"
import { serviceTools } from "./request"
import { Conflict, openStore, retrying } from "./store"
import { Unit } from "./unit"

const componentKey = "component-updates"

export function databaseComponentStore(env: Env, conflict: () => Error = () => new Busy()): ComponentStore {
  return {
    async get(key) {
      const store = await openStore(env)
      try {
        const unit = await Unit.open(store, ["cred:" + key], serviceTools(env, store))
        return unit.get(key)
      } finally {
        await store.close()
      }
    },
    async compareAndPut(key, previous, value) {
      const store = await openStore(env)
      try {
        const saved = await retrying(async () => {
          const unit = await Unit.open(store, ["cred:" + key], serviceTools(env, store))
          if (unit.get(key)?.revision !== previous) return false
          const expires = value.active ? Math.ceil(value.active.expires * 1000) : null
          unit.put(key, value)
          unit.beside([{ sql: "UPDATE core_components SET expires_at=? WHERE id=?", params: [expires, key] }])
          await unit.commit()
          return true
        })
        if (!saved) throw conflict()
      } catch (error) {
        if (error instanceof Conflict) throw conflict()
        throw error
      } finally {
        await store.close()
      }
    },
  }
}

export function databaseComponents(env: Env) {
  return new ComponentUpdates(databaseComponentStore(env), JSON.parse(env.BLASTO_UPDATE_ADAPTERS || "{}"))
}

export async function expireDatabaseComponents(env: Env) {
  const store = await openStore(env)
  let due: boolean
  try {
    // A saved Durable Object rollout has no indexed expiry until its first database write.
    due = (await store.query("SELECT id FROM core_components WHERE id=? AND (expires_at IS NULL OR expires_at<=?)",
      [componentKey, Date.now()])).length > 0
  } finally {
    await store.close()
  }
  if (!due) return
  try { await databaseComponents(env).expire() }
  catch (error) { if (!(error instanceof Busy)) throw error }
}
