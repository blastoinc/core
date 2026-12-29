import { insertIfAbsent, StorageUnavailable, type Statement, type Store } from "./store"

const missing = (key: string): never => { throw new StorageUnavailable(key + " is not available as a license key") }

/** The license record and the ID of the machine it was activated on. */
export function licenseKeys(store: Store, tenant: string, later: (what: string) => never = missing) {
  // The two keys are columns of one row. A request reads them together.
  let loaded: Promise<Record<string, any>[]> | undefined
  const column = (key: string) => key === "blasto-license" ? "data" : key === "machine-hash" ? "machine_hash" : later("the stored value " + key)
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const name = column(key)
      loaded ??= store.query("SELECT machine_hash, data FROM core_licenses WHERE tenant_id=?", [tenant])
      const [row] = await loaded
      if (!row) return undefined
      return (name === "data" ? JSON.parse(String(row.data)) : row.machine_hash) ?? undefined
    },
    saving(key: string, value: unknown): Statement[] {
      const name = column(key)
      loaded = undefined
      return [
        insertIfAbsent(store.dialect, "core_licenses", ["tenant_id"], { tenant_id: tenant, machine_hash: null, data: "null" }),
        { sql: "UPDATE core_licenses SET " + name + "=?, revision=revision+1 WHERE tenant_id=?",
          params: [name === "data" ? JSON.stringify(value) : String(value), tenant] },
      ]
    },
    async put(key: string, value: unknown) {
      await store.atomic(this.saving(key, value))
    },
  }
}
