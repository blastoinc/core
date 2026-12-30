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
  /** Make room for the archive. The other archive calls need it, except when the document refers to something in it. */
  createArchive(): void
  /** The saved patch, activity and reply of a job as JSON text, or "" when there is none. */
  archivedJob(project: string, id: string): string
  archivedJobs(): { project: string, id: string }[]
  archiveJob(project: string, id: string, text: string): void
  dropArchivedJob(project: string, id: string): void
  /** Save one audit row. The rows of a user are numbered from 1, oldest first. */
  archiveAudit(user: string, row: number, text: string): void
  /** The first `rows` audit rows of a user as JSON text, newest first. */
  archivedAudit(user: string, rows: number): Iterable<string>
  /** Remove every audit row of a user after the first `rows`. */
  dropArchivedAudit(user: string, rows: number): void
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
  const insert = (table: string, owner: string, id: string | number, text: string) => {
    let part = 0
    for (const chunk of chunks(text)) sql.exec("INSERT OR REPLACE INTO " + table + " VALUES (?,?,?,?)", owner, id, part++, chunk)
  }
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
    createArchive() {
      sql.exec("CREATE TABLE IF NOT EXISTS job_archive (project TEXT, id TEXT, part INTEGER, data TEXT, PRIMARY KEY (project, id, part))")
      sql.exec("CREATE TABLE IF NOT EXISTS audit_archive (user TEXT, row INTEGER, part INTEGER, data TEXT, PRIMARY KEY (user, row, part))")
    },
    archivedJob: (project, id) => sql.exec("SELECT data FROM job_archive WHERE project=? AND id=? ORDER BY part", project, id)
      .toArray().map(row => row.data).join(""),
    archivedJobs: () => sql.exec("SELECT project,id FROM job_archive WHERE part=0")
      .toArray().map(row => ({ project: String(row.project), id: String(row.id) })),
    archiveJob(project, id, text) {
      this.dropArchivedJob(project, id)
      insert("job_archive", project, id, text)
    },
    dropArchivedJob(project, id) { sql.exec("DELETE FROM job_archive WHERE project=? AND id=?", project, id) },
    archiveAudit(user, row, text) { insert("audit_archive", user, row, text) },
    *archivedAudit(user, rows) {
      // A few rows at a time, because a reader often needs only the newest and one row can hold a whole patch.
      for (let last = rows; last > 0; last -= 50) {
        const texts = new Map<number, string>()
        for (const { row, data } of sql.exec("SELECT row,data FROM audit_archive WHERE user=? AND row>? AND row<=? ORDER BY row DESC, part",
          user, last - 50, last).toArray()) texts.set(Number(row), (texts.get(Number(row)) ?? "") + data)
        yield* texts.values()
      }
    },
    dropArchivedAudit(user, rows) { sql.exec("DELETE FROM audit_archive WHERE user=? AND row>?", user, rows) },
    atomic: change => ctx().storage.transactionSync(change),
    alone: work => ctx().blockConcurrencyWhile(work),
  }
}
