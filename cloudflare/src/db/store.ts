import { ask, decide, verdict } from "../blasto-policy"

// One storage interface for Cloudflare D1 and for MySQL 8 through Hyperdrive. A deployment uses
// exactly one of them. The rules (which database, what a fault means, when to retry) live in
// blasto/storage.blasto. This file and the two adapters only carry statements.

export type SqlValue = string | number | null
/** One statement of an atomic write. `requireChanges` is the exact number of rows it must change. */
export interface Statement { sql: string; params?: SqlValue[]; requireChanges?: number }
export interface Result { rows: Record<string, any>[]; changes: number }
export interface Store {
  dialect: "mysql" | "d1"
  query(sql: string, params?: SqlValue[]): Promise<Record<string, any>[]>
  run(sql: string, params?: SqlValue[]): Promise<Result>
  /** All statements or none. Throws Conflict and rolls back when a `requireChanges` does not hold. */
  atomic(statements: Statement[]): Promise<Result[]>
  /** MySQL only: read, lock and write on one connection. D1 has no interactive transactions. */
  transaction?<T>(fn: (tx: Store) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export type Fault = "revision" | "guard" | "duplicate" | "busy"

/** Another writer got there first. Reload and retry, or answer 409. */
export class Conflict extends Error {
  constructor(readonly fault: Fault, cause?: unknown) {
    super("storage conflict: " + fault, cause === undefined ? undefined : { cause })
    this.name = "Conflict"
  }
}

/** The selected database is missing or cannot answer. Never fall back to another one. */
export class StorageUnavailable extends Error {
  constructor(message = "storage unavailable", cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "StorageUnavailable"
  }
}

interface Outcome { again: boolean; wait_ms?: number; status?: number; retry_after?: number }
const outcome = (fault: string, attempt: number) => verdict<Outcome>("storeRetry", { fault, attempt })

/** The answer for a storage failure: 503 with Retry-After, or 409 for a lost race. */
export function storageFailure(error: unknown) {
  const { status = 503, retry_after } = outcome(error instanceof Conflict ? error.fault : "unavailable", 4)
  const headers: Record<string, string> = { "Cache-Control": "no-store" }
  if (retry_after) headers["Retry-After"] = String(retry_after)
  return Response.json({ error: status === 503 ? "storage_unavailable" : "conflict" }, { status, headers })
}

/** Turn a driver error into Conflict or StorageUnavailable. `evidence` is what the driver reported. */
export function classify(error: unknown, evidence: { errno?: number; unique?: boolean; guard?: boolean }) {
  if (error instanceof Conflict || error instanceof StorageUnavailable) return error
  const fault = decide("storeFault", evidence)
  return fault === "unavailable" ? new StorageUnavailable(undefined, error) : new Conflict(fault as Fault, error)
}

/** Run work that only touches the database. A lost race reloads and runs it again, with jitter. */
export async function retrying<T>(work: () => Promise<T>,
    sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (!(error instanceof Conflict)) throw error
      const { again, wait_ms = 0 } = outcome(error.fault, attempt)
      if (!again) throw error
      await sleep(Math.random() * wait_ms)
    }
  }
}

export interface StoreEnv {
  BLASTO_DATABASE?: string
  DB?: D1Database
  HYPERDRIVE?: Hyperdrive
}

const backend = (env: StoreEnv, saved?: string) => decide("storeBackend", {
  database: env.BLASTO_DATABASE, bindings: { d1: !!env.DB, mysql: !!env.HYPERDRIVE }, saved,
})

// The backend a database recorded for itself does not change while a Worker runs: only a frozen
// migration writes it. Check it once per isolate and per binding.
const agreed = new WeakSet<object>()

/**
 * Open the one database this deployment selected with BLASTO_DATABASE. A missing binding, or a
 * database that recorded a different backend at cutover, is unavailable. Close the store in `finally`.
 */
export async function openStore(env: StoreEnv): Promise<Store> {
  const dialect = backend(env)
  if (!dialect) throw new StorageUnavailable("no database is selected")
  const binding = (dialect === "d1" ? env.DB : env.HYPERDRIVE) as object
  const store = dialect === "d1" ? (await import("./d1")).d1Store(env.DB!) : (await import("./mysql")).mysqlStore(env.HYPERDRIVE!)
  if (agreed.has(binding)) return store
  try {
    const [row] = await store.query("SELECT value FROM core_settings WHERE scope=? AND owner_id=? AND k=?",
      ["global", "", "storage_backend"])
    if (backend(env, row ? String(JSON.parse(row.value)) : undefined) !== dialect)
      throw new StorageUnavailable("BLASTO_DATABASE does not match the backend this database recorded")
    agreed.add(binding)
    return store
  } catch (error) {
    await store.close().catch(() => {})
    throw error
  }
}

/** Portable `?` placeholders for a list of values. */
export const marks = (count: number) => Array(count).fill("?").join(",")

// MySQL's ON DUPLICATE KEY UPDATE answers a clash on any unique key, while D1's ON CONFLICT names
// one, so the two statements below would behave differently on a table with a second unique key.
// The storeUpsert rule refuses those tables, which are written with a plain INSERT and UPDATE.
// test/direct_store.test.mjs checks the rule against the schema.
const refused = new Map<string, string>()

function oneKey(table: string) {
  if (!refused.has(table)) refused.set(table, ask("storeUpsert", table))
  if (refused.get(table)) throw new RangeError(table + " has two unique keys: use INSERT and UPDATE")
}

/**
 * Insert a row or replace its other columns. `keys` are the columns of the table's one unique key
 * that a row can clash on: the primary key, or the unique key of a table whose primary key is a
 * counter. Do not combine with `requireChanges`: MySQL counts an insert as 1 row and a replacement as 2.
 */
export function upsert(dialect: Store["dialect"], table: string, keys: string[], row: Record<string, SqlValue>): Statement {
  oneKey(table)
  const columns = Object.keys(row), rest = columns.filter(column => !keys.includes(column))
  const insert = "INSERT INTO " + table + " (" + columns.join(",") + ") VALUES (" + marks(columns.length) + ")"
  const sql = dialect === "mysql"
    ? insert + " AS incoming ON DUPLICATE KEY UPDATE " +
      (rest.length ? rest : keys.slice(0, 1)).map(column => column + "=incoming." + column).join(",")
    : insert + " ON CONFLICT(" + keys.join(",") + ") DO " +
      (rest.length ? "UPDATE SET " + rest.map(column => column + "=excluded." + column).join(",") : "NOTHING")
  return { sql, params: Object.values(row) }
}

/** Insert a row unless its key exists. `keys` as for `upsert`. Use it to create guard rows before a transaction. */
export function insertIfAbsent(dialect: Store["dialect"], table: string, keys: string[], row: Record<string, SqlValue>): Statement {
  oneKey(table)
  const columns = Object.keys(row)
  const insert = "INSERT INTO " + table + " (" + columns.join(",") + ") VALUES (" + marks(columns.length) + ")"
  return { sql: dialect === "mysql" ? insert + " AS incoming ON DUPLICATE KEY UPDATE " + keys[0] + "=" + table + "." + keys[0]
    : insert + " ON CONFLICT(" + keys.join(",") + ") DO NOTHING", params: Object.values(row) }
}

/**
 * The portable revision check: change one row only if nobody changed it since it was read.
 * `where` names the primary key columns. The caller's revision is the last parameter.
 */
export function revise(table: string, set: Record<string, SqlValue>, where: Record<string, SqlValue>, revision: number): Statement {
  return {
    sql: "UPDATE " + table + " SET " + Object.keys(set).map(column => column + "=?").join(",") +
      (Object.keys(set).length ? "," : "") + "revision=revision+1 WHERE " +
      Object.keys(where).map(column => column + "=?").join(" AND ") + " AND revision=?",
    params: [...Object.values(set), ...Object.values(where), revision], requireChanges: 1,
  }
}

/** Serialize related writes: every operation that changes one invariant bumps the same named row. */
export function lockGuard(name: string, revision: number): Statement {
  return revise("core_locks", {}, { name }, revision)
}
