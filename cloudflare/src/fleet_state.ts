/** Where the fleet logic keeps its state: the Durable Object's SQLite. */
export interface FleetState {
  /** Whether anything has been stored yet. Reading works before that and finds nothing. */
  exists(): boolean
  /** Make room for the first write. */
  create(): void
  /** The fleet document as JSON text, or "" when none is stored. */
  document(): string
  replace(text: string): void
  /** One saved value by key, or null. */
  get(id: string): any
  put(id: string, value: unknown): void
  remove(ids: string[]): void
  /** The saved values whose key starts with `name` and a colon, as JSON text. `own` adds the key `name` itself. */
  list(name: string, own?: boolean): { id: string, data: string }[]
  /** Remove the values under `name` that expired by `now`, and answer when the next one expires. */
  expire(name: string, now: string): number
  /** Jobs that sync workers reported, by ID, each as its stored JSON text, or null for one that is not stored. */
  syncedJobs(ids: string[]): (string | null)[]
  /** Replace the stored text of one of them. */
  saveSyncedJob(id: string, data: string): void
  /** Save every change made inside, or none of them. */
  atomic<T>(change: () => T): T
  /** Let no other request start until this has finished. */
  alone<T>(work: () => Promise<T>): Promise<T>
}

/** The parts of a long text for one row each. Both halves of a character stay together. */
export function* chunks(text: string) {
  for (let at = 0, end; at < text.length; at = end) {
    end = at + 200000
    if (text.codePointAt(end - 1)! > 0xffff) end++
    yield text.slice(at, end)
  }
}

/** The Durable Object's SQLite. The statements are the ones the fleet logic has always sent. */
export function durableState(sql: SqlStorage, ctx: () => DurableObjectState): FleetState {
  // `name` is always a word from the code, never input.
  const under = (name: string) => "id GLOB '" + name + ":*'"
  return {
    exists: () => !!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credentials'").toArray().length,
    create() {
      sql.exec("CREATE TABLE IF NOT EXISTS fleet (part INTEGER PRIMARY KEY, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, data TEXT)")
    },
    document: () => sql.exec("SELECT data FROM fleet ORDER BY part").toArray().map(row => row.data).join(""),
    replace(text) {
      sql.exec("DELETE FROM fleet")
      let part = 0
      for (const chunk of chunks(text)) sql.exec("INSERT INTO fleet VALUES (?,?)", part++, chunk)
    },
    get: id => JSON.parse(String(sql.exec("SELECT data FROM credentials WHERE id=?", id).toArray()[0]?.data ?? "null")),
    put(id, value) { sql.exec("INSERT OR REPLACE INTO credentials VALUES (?,?)", id, JSON.stringify(value)) },
    remove(ids) {
      if (ids.length === 1) sql.exec("DELETE FROM credentials WHERE id=?", ids[0])
      else if (ids.length) sql.exec("DELETE FROM credentials WHERE id IN (" + ids.map(() => "?").join(",") + ")", ...ids)
    },
    list: (name, own) => sql.exec("SELECT id,data FROM credentials WHERE " + under(name) + (own ? " OR id='" + name + "'" : ""))
      .toArray().map(row => ({ id: String(row.id), data: String(row.data) })),
    expire(name, now) {
      sql.exec("DELETE FROM credentials WHERE " + under(name) + " AND json_extract(data, '$.expires_at') <= ?", now)
      const [next] = sql.exec("SELECT min(json_extract(data, '$.expires_at')) AS expiry FROM credentials WHERE " + under(name)).toArray()
      return Date.parse(String(next?.expiry))
    },
    syncedJobs: ids => ids.map(id => {
      const [row] = sql.exec("SELECT data FROM jobs WHERE id=?", id).toArray()
      return row ? String(row.data) : null
    }),
    saveSyncedJob(id, data) { sql.exec("UPDATE jobs SET data=? WHERE id=?", data, id) },
    atomic: change => ctx().storage.transactionSync(change),
    alone: work => ctx().blockConcurrencyWhile(work),
  }
}
