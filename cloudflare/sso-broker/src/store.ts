export type Data = Record<string, any>
export const now = () => Math.floor(Date.now() / 1000)
export function check(condition: unknown): asserts condition {
  if (!condition) throw Error()
}
export const usable = (value: unknown) => typeof value === "string" && !!value.length && value.length <= 4096
export function required(value: unknown): string {
  check(typeof value === "string" && usable(value))
  return value
}

export interface Store {
  get(key: string): Data | undefined
  put(key: string, data: Data, ttl?: number): void
  take(key: string): Data | undefined
}

// One coordinator. No await between checking a binding and consuming a grant.
export class Records implements Store {
  private sql: SqlStorage
  constructor(sql: SqlStorage) {
    this.sql = sql
    sql.exec("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, value TEXT, expires INTEGER)")
    sql.exec("CREATE INDEX IF NOT EXISTS expiry ON records(expires)")
  }
  get(key: string): Data | undefined {
    const [row] = this.sql.exec("SELECT value FROM records WHERE id=? AND (expires IS NULL OR expires>?)", key, now()).toArray()
    return row && JSON.parse(String(row.value))
  }
  put(key: string, data: Data, ttl?: number) {
    this.sql.exec("INSERT OR REPLACE INTO records VALUES (?,?,?)", key, JSON.stringify(data), ttl ? now()+ttl : null)
  }
  take(key: string) {
    const record = this.get(key)
    this.sql.exec("DELETE FROM records WHERE id=?", key)
    return record
  }
  purge() {
    this.sql.exec("DELETE FROM records WHERE id IN (SELECT id FROM records WHERE expires<=? LIMIT 200)", now())
  }
}
