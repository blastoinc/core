import type { Env } from "../index"
import { allows } from "../blasto-policy"
import { Storage, type Config } from "../storage"
import { homeOf, LegacyUnknown, type Legacy, type LegacyCheckpoint } from "./legacy"
import { StorageUnavailable } from "./store"

type Pointer = { id?: unknown, storage?: Config, record?: unknown }
const database = ({ database, dialect }: Config) => database === "hyperdrive" ? database + ":" + (dialect ?? "postgres") : database

/** Read legacy SQL checkpoint records while Core is frozen, using the database stored with each pointer. */
export async function importCheckpoints(env: Env, local: DurableObjectStorage, snapshot: Legacy) {
  const stores = new Map<string, Storage>()
  const credentials = { ...snapshot.credentials }, records = new Map<string, LegacyCheckpoint>()
  const storedAt = new Set<string>()
  const keys = Object.keys(credentials).filter(key => homeOf("cred " + key).startsWith("checkpoint "))
  const remember = (saved?: Config) => {
    if (!saved || saved.database === "durable_object") return
    const name = database(saved)
    if (!stores.has(name)) {
      try { stores.set(name, new Storage(env, local, saved)) }
      catch { throw new LegacyUnknown("cred", "storage", "malformed") }
    }
  }
  remember(credentials.storage)
  for (const key of keys) remember((credentials[key] as Pointer | null)?.storage)
  for (const [source, storage] of stores) {
    let after = ""
    for (;;) {
      let rows: { data: string }[]
      try {
        rows = await storage.query("SELECT id,data FROM foreman_checkpoints WHERE id>? ORDER BY id LIMIT 100", [after])
      } catch (error) {
        throw new StorageUnavailable("legacy checkpoints could not be read", error)
      }
      for (const row of rows as { id: string; data: string }[]) {
        const id = String(row.id)
        let record: LegacyCheckpoint["record"]
        try { record = JSON.parse(String(row.data)) } catch { throw new LegacyUnknown("foreman_checkpoints", id, "malformed") }
        if (!allows("storeCheckpoint", { kind: "row", id, recordId: record?.id, scope: record?.scope_id, savedAt: record?.saved_at }))
          throw new LegacyUnknown("foreman_checkpoints", id, "malformed")
        const known = records.get(id)
        if (known && JSON.stringify(known.record) !== JSON.stringify(record)) throw new LegacyUnknown("foreman_checkpoints", id, "duplicate")
        if (!known) records.set(id, { id, record, storage: storage.config, source })
        storedAt.add(source + "\0" + id)
        after = id
      }
      if (rows.length < 100) break
    }
  }
  for (const key of keys) {
    const pointer = credentials[key] as Pointer | null
    if (!pointer?.storage || pointer.storage.database === "durable_object" || pointer.record) continue
    const record = typeof pointer.id === "string" ? records.get(pointer.id) : undefined
    if (!record || !storedAt.has(database(pointer.storage) + "\0" + record.id)) throw new LegacyUnknown("cred", key, "malformed")
    credentials[key] = { ...pointer, record: record.record }
  }
  return { ...snapshot, credentials, checkpointHistory: [...records.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }
}
