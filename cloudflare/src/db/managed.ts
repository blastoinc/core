// The existing Core handler requires synchronous SQL, including for authentication.
// One private Durable Object per workspace coordinates those operations. Its SQLite
// tables are a rebuildable working copy. Aurora owns the committed revision.
import { equal } from "../auth"
import { decide, verdict } from "../blasto-policy"
import type { Env } from "../index"
import type { Config } from "../storage"
import { mysqlStore } from "./mysql"
import { StorageUnavailable, type Statement, type Store } from "./store"

export function cloudMode(env: Env, request?: Request) {
  const url = request && new URL(request.url)
  return decide("cloudMode", {
    serve: env.BLASTO_SERVE_FROM ?? "", workspace: env.BLASTO_CLOUD_ID, tenant: env.LICENSE_TENANT_ID,
    cluster: env.BLASTO_CLOUD_CLUSTER, origin: env.BLASTO_PUBLIC_URL, database: env.BLASTO_DATABASE,
    mysql: !!env.HYPERDRIVE, bucket: !!env.R2_BUCKET && !env.STORAGE_BUCKET,
    local: env.BLASTO_LOCAL_MODE === "true", object: !!env.CORE_STATE,
    gateway: !!env.BLASTO_GATEWAY_SECRET?.trim(), request: url?.origin, path: url?.pathname,
    method: request?.method, bound: request && equal(request.headers.get("X-Blasto-Gateway") ?? "", env.BLASTO_GATEWAY_SECRET ?? ""),
  })
}

// Only these fixed identifiers are interpolated into local queries, never a name from a row.
const tables = [
  ["fleet", "part", "data"], ["credentials", "id", "data"], ["workers", "id", "seen", "data"],
  ["jobs", "id", "worker", "data"], ["events", "id", "job", "data"], ["pending", "id", "worker", "kind", "data"],
]
const metadata = ["machine-hash", "blasto-license"]
const head = "SELECT revision,seat_limit FROM blasto_workspace WHERE slot=1 AND workspace_id=? AND cluster_name=? AND serving=1"
const put = "INSERT INTO blasto_core_rows(collection,row_key,seq,payload) VALUES (?,?,?,?) " +
  "ON DUPLICATE KEY UPDATE seq=VALUES(seq),payload=VALUES(payload)"
const remove = "DELETE FROM blasto_core_rows WHERE collection=? AND row_key=?"

export class ManagedStore {
  private revision?: number
  private serial = Promise.resolve()
  private cached = new Map<string, string>()
  private broken = false
  private readonly identity: string[]
  constructor(private ctx: DurableObjectState, private env: Env) {
    this.identity = [env.BLASTO_CLOUD_ID!, env.BLASTO_CLOUD_CLUSTER!]
  }

  private watch() {
    const sql = this.ctx.storage.sql
    sql.exec("CREATE TABLE IF NOT EXISTS cloud_changes(t TEXT,k TEXT,PRIMARY KEY(t,k))")
    for (const [table, key] of tables) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const source = event === "DELETE" ? "old" : "new"
        sql.exec("CREATE TRIGGER IF NOT EXISTS changed_" + table + "_" + event + " AFTER " + event + " ON " + table +
          " BEGIN INSERT INTO cloud_changes(t,k) VALUES ('" + table + "'," + source + "." + key + ") ON CONFLICT DO NOTHING; END")
      }
    }
  }

  // Read a consistent ordered copy, including pending command order and license state.
  private async restore(store: Store) {
    const storage = this.ctx.storage, sql = storage.sql
    this.watch()
    await store.transaction!(async tx => {
      const [row] = await tx.query(head + " FOR UPDATE", this.identity)
      if (!row) throw new StorageUnavailable()
      const version = Number(row.revision)
      for (const [name] of tables) sql.exec("DELETE FROM " + name)
      await storage.delete(metadata)
      this.cached.clear()
      let offset = 0
      for (;;) {
        const rows = await tx.query("SELECT collection,seq,payload FROM blasto_core_rows ORDER BY collection,seq LIMIT 64 OFFSET ?", [offset])
        if (!rows.length) break
        for (const entry of rows) {
          const table = tables.find(([name]) => name === entry.collection)
          if (!table) {
            const key = String(entry.collection)
            if (!metadata.includes(key)) throw new StorageUnavailable()
            await storage.put(key, JSON.parse(entry.payload))
            this.cached.set(key, entry.payload)
            continue
          }
          const [name, ...columns] = table
          const data = JSON.parse(entry.payload)
          // Preserve sequence gaps. A later insert must sort after all restored commands.
          const fields = name === "events" ? columns : ["rowid", ...columns]
          sql.exec("INSERT INTO " + name + "(" + fields.join(",") + ") VALUES (" + fields.map(() => "?").join(",") + ")",
            ...fields.map(column => column === "rowid" ? entry.seq : data[column]))
        }
        offset += rows.length
      }
      sql.exec("DELETE FROM cloud_changes")
      this.revision = version
    })
  }

  private async changes() {
    const sql = this.ctx.storage.sql, writes: Statement[] = []
    const touched = sql.exec("SELECT DISTINCT t FROM cloud_changes").toArray()
    for (const [name, key] of tables) {
      if (!touched.some(row => row.t === name)) continue
      const rows = sql.exec("SELECT c.k AS changed,r.rowid AS seq,r.* FROM cloud_changes c LEFT JOIN " +
        name + " r ON r." + key + "=c.k WHERE c.t=?", name)
      for (const { changed, seq, ...data } of rows) {
        writes.push(seq === null ? { sql: remove, params: [name, String(changed)] }
          : { sql: put, params: [name, String(changed), Number(seq), JSON.stringify(data)] })
      }
    }
    const values = await this.ctx.storage.get(metadata)
    for (const name of metadata) {
      const value = JSON.stringify(values.get(name))
      if (value === this.cached.get(name)) continue
      if (value === undefined) {
        writes.push({ sql: remove, params: [name, name] })
        this.cached.delete(name)
      } else {
        writes.push({ sql: put, params: [name, name, 0, value] })
        this.cached.set(name, value)
      }
    }
    return writes
  }

  private async commit(store: Store, seatLimit: number) {
    const writes = await this.changes()
    if (writes.length) {
      // A move first fences the source. Stale writers cannot succeed even
      // when dispatch began before the fence or the object ran twice.
      await store.atomic([{ sql: "UPDATE blasto_workspace SET revision=revision+1 WHERE slot=1 AND " +
        "workspace_id=? AND cluster_name=? AND serving=1 AND revision=? AND seat_limit=?",
        params: [...this.identity, this.revision!, seatLimit], requireChanges: 1 }, ...writes])
      this.revision!++
      this.ctx.storage.sql.exec("DELETE FROM cloud_changes")
    } else if (!(await store.query(head + " AND revision=?", [...this.identity, this.revision!])).length) {
      throw new StorageUnavailable()
    }
  }

  // Serialize only a single handler invocation. A long poll waits outside this
  // section so a heartbeat can still complete the job it is waiting for.
  async run<T>(prepare: () => void, initialize: (config: Config) => Promise<void>, handler: (seatLimit: number, checkpoint: () => Promise<void>) => Promise<T>): Promise<T> {
    const previous = this.serial
    let release!: () => void
    this.serial = new Promise<void>(resolve => { release = resolve })
    await previous
    const store = mysqlStore(this.env.HYPERDRIVE!)
    try {
      if (this.broken) throw new StorageUnavailable()
      const [row] = await store.query(head, this.identity)
      if (!row) throw new StorageUnavailable()
      if (this.revision === undefined) {
        prepare()
        await this.restore(store)
        await initialize(verdict<Config>("cloudStorage", { database: this.env.BLASTO_DATABASE }))
      } else if (Number(row.revision) !== this.revision) {
        throw new StorageUnavailable()
      }
      // The operator can temporarily lower the ceiling while a smaller
      // subscription is pending. A concurrent invitation must lose its commit.
      const seatLimit = Number(row.seat_limit)
      const checkpoint = async () => {
        if (this.broken) throw new StorageUnavailable()
        try {
          await this.commit(store, seatLimit)
        } catch {
          // Even a handler that translates a storage error to an HTTP response
          // must not retry an ambiguous commit or use the working copy again.
          this.broken = true
          throw new StorageUnavailable()
        }
      }
      const response = await handler(seatLimit, checkpoint)
      await checkpoint()
      return response
    } catch {
      // A lost commit reply is ambiguous. Never reuse any in-memory state after
      // a failed transaction. A new object reconstructs it from Aurora.
      this.broken = true
      this.ctx.abort("managed storage unavailable")
      throw new StorageUnavailable()
    } finally {
      release()
      await store.close().catch(() => {})
    }
  }
}
