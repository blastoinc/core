import { hash } from "../auth"
import { attemptWindow, guard } from "../turnstile"
import { Conflict, marks, retrying, revise, StorageUnavailable, type Store } from "./store"

const kind = "auth-attempts"

/** Reserve an attempt before checking passwords or contacting Turnstile. */
export async function countAuthAttempt(store: Store, scope: string, ip: string, path: string, limit: number, clock = Date.now) {
  const id = await hash(JSON.stringify([scope, ip || "local", path]))
  return retrying(async () => {
    const [row] = await store.query("SELECT data, expires_at, revision FROM core_auth_flows WHERE kind=? AND id=?", [kind, id])
    let saved: unknown = []
    if (row) {
      try { saved = JSON.parse(String(row.data)) }
      catch (error) { throw new StorageUnavailable("unreadable form rate limit state", error) }
    }
    const outcome = attemptWindow(saved, clock(), limit)
    if (!outcome.allowed) return false
    const data = JSON.stringify(outcome.hits)
    try {
      await store.atomic([row
        // Expiry also fences this writer if the sweep removed the old bucket and another request recreated it.
        ? revise("core_auth_flows", { data, expires_at: outcome.expires }, { kind, id, expires_at: Number(row.expires_at) }, Number(row.revision))
        : { sql: "INSERT INTO core_auth_flows (kind,id,data,expires_at) VALUES (?,?,?,?)",
          params: [kind, id, data, outcome.expires], requireChanges: 1 }])
    } catch (error) {
      // Competing first attempts can both see an empty bucket. Reload to count against the winner.
      if (!row && error instanceof Conflict && error.fault === "duplicate") throw new Conflict("revision", error)
      throw error
    }
    return true
  })
}

/** Use the same form and challenge policy with an attempt counter shared by Worker isolates. */
export function databaseGuard(store: Store): typeof guard {
  return (path, data, env, ip, hostname, language, scope, passwordGrant) =>
    guard(path, data, env, ip, hostname, language, scope, passwordGrant,
      (scope, ip, path, limit) => countAuthAttempt(store, scope, ip, path, limit))
}

/** Delete a bounded page of expired buckets. A bucket refreshed after the read is kept. */
export async function expireAuthAttempts(store: Store, now = Date.now()) {
  const rows = await store.query("SELECT id FROM core_auth_flows WHERE kind=? AND expires_at<=? ORDER BY expires_at LIMIT 50", [kind, now])
  if (rows.length) await store.run(`DELETE FROM core_auth_flows WHERE kind=? AND expires_at<=? AND id IN (${marks(rows.length)})`,
    [kind, now, ...rows.map(row => String(row.id))])
}
