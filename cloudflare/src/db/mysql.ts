import { classify, Conflict, StorageUnavailable, type Result, type SqlValue, type Statement, type Store } from "./store"

// The mysql2 types need Node type definitions, which conflict with the Workers types.
interface Connection {
  query(sql: string, values?: SqlValue[]): Promise<[unknown, unknown]>
  end(): Promise<void>
}

export interface MySQLBinding { host: string; port: number; user: string; password: string; database: string }

const fault = (error: unknown) => classify(error, { errno: Number((error as { errno?: number })?.errno) || 0 })

function result(answer: unknown): Result {
  if (Array.isArray(answer)) return { rows: answer as Record<string, any>[], changes: 0 }
  return { rows: [], changes: Number((answer as { affectedRows?: number })?.affectedRows ?? 0) }
}

/**
 * A store on one MySQL 8 connection, normally through a Hyperdrive binding with caching disabled.
 * It connects on first use. Open one per request and close it in `finally`.
 */
export function mysqlStore(binding: MySQLBinding): Store {
  let connecting: Promise<Connection> | undefined
  const connect = () => connecting ??= (async () => {
    try {
      const { createConnection } = await import("mysql2/promise")
      const { host, port, user, password, database } = binding
      // Workers forbid eval, which mysql2 uses by default to compile row parsers.
      // No session settings are sent. Hyperdrive pools connections per transaction and resets them
      // in between, so a setting would not reach the next transaction. READ COMMITTED is set on the
      // database server, and every write here is also correct under REPEATABLE READ.
      return await createConnection({ host, port, user, password, database, disableEval: true }) as unknown as Connection
    } catch (error) {
      throw new StorageUnavailable(undefined, error)
    }
  })()

  // The text protocol: Hyperdrive does not keep prepared statements across pooled connections.
  async function send(sql: string, params: SqlValue[] = []) {
    const client = await connect()
    try {
      return result((await client.query(sql, params))[0])
    } catch (error) {
      throw fault(error)
    }
  }

  async function each(statements: Statement[]) {
    const results: Result[] = []
    for (const { sql, params, requireChanges } of statements) {
      const answer = await send(sql, params)
      if (requireChanges !== undefined && answer.changes !== requireChanges) throw new Conflict("revision")
      results.push(answer)
    }
    return results
  }

  let open = false
  async function transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    if (open) throw Error("a MySQL transaction is already open on this connection")
    // Taken before the first wait, so a second call that starts meanwhile is refused.
    open = true
    try {
      await send("START TRANSACTION")
      // A failed write may have applied its earlier statements. The transaction can then only be
      // rolled back, even if the caller catches the error and carries on.
      let failed: { error: unknown } | undefined
      const watched = async <T>(work: Promise<T>) => {
        try {
          return await work
        } catch (error) {
          failed ??= { error }
          throw error
        }
      }
      const value = await fn({
        ...store, transaction: undefined, atomic: statements => watched(each(statements)),
        run: (sql, params) => watched(send(sql, params)), query: async (sql, params) => (await watched(send(sql, params))).rows,
      })
      if (failed) throw failed.error
      await send("COMMIT")
      return value
    } catch (error) {
      await send("ROLLBACK").catch(() => {})
      throw error
    } finally {
      open = false
    }
  }

  // A statement sent on its own while a transaction is open would join that transaction, and be undone with it.
  const alone = (sql: string, params?: SqlValue[]) => {
    if (open) throw Error("a MySQL transaction is already open on this connection")
    return send(sql, params)
  }
  const store: Store = {
    dialect: "mysql",
    query: async (sql, params) => (await alone(sql, params)).rows,
    run: async (sql, params) => alone(sql, params),
    atomic: statements => statements.length ? transaction(() => each(statements)) : Promise.resolve([]),
    transaction,
    async close() {
      const pending = connecting
      connecting = undefined
      if (pending) await pending.then(client => client.end(), () => {})
    },
  }
  return store
}
