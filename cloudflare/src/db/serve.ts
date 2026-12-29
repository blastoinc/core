// Who answers Core's requests: the Durable Object, or the database its data was moved to.
import { decide } from "../blasto-policy"
import type { Env } from "../index"
import { openStore, StorageUnavailable } from "./store"

// What BLASTO_SERVE_FROM alone decides, so a request the Durable Object answers pays for the rule once.
const first = new Map<string, string>()
/** The row of core_meta that a passed check of the move leaves: `{ state, frozen_at, object_id }`. */
export const MOVED = "moved"
/** The direct admission phase for the current verified move. */
export const REVERSE_FREEZE = "reverse_frozen"
// When each deployment last found its database to be the one that holds Core's data.
const confirmed = new WeakMap<object, number>()

/**
 * "object" while the Durable Object answers, "database" once the move was checked into the selected
 * database. The storeServes rule decides. The database is served only if it carries the mark that
 * a check of the move leaves and, while the Durable Object exists, only if that is still frozen by
 * the same freeze. The rule lets a Worker go on for a short while before it looks again, so a thaw
 * of the Durable Object stops the database from being served. Anything else is StorageUnavailable:
 * a copy that may be stale is never served.
 */
export async function serves(env: Env): Promise<"object" | "database"> {
  const serve = env.BLASTO_SERVE_FROM ?? ""
  if (!first.has(serve)) first.set(serve, decide("storeServes", { serve, checked: false }))
  const quick = first.get(serve)
  const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
  if (quick === "object") {
    if (!namespace) throw new StorageUnavailable("no Durable Object is bound and BLASTO_SERVE_FROM is not database")
    return "object"
  }
  if (quick !== "check") throw new StorageUnavailable("BLASTO_SERVE_FROM is not durable_object or database")
  const looked = confirmed.get(env)
  if (looked !== undefined && decide("storeServes", { serve, checked: false, age: Math.floor((Date.now() - looked) / 1000) }) === "database")
    return "database"
  confirmed.delete(env)
  const store = await openStore(env)
  let state = "", at = 0
  try {
    const [row] = await store.query("SELECT v FROM core_meta WHERE k=?", [MOVED])
    const mark = row ? JSON.parse(String(row.v)) : null
    state = String(mark?.state ?? "")
    at = Number(mark?.frozen_at ?? 0)
  } finally {
    await store.close()
  }
  const facts: Record<string, unknown> = { serve, checked: true, state, object: !!namespace }
  if (namespace) {
    const moved = await namespace.get(namespace.idFromName("default")).moved()
    facts.frozen = moved.frozen === true
    facts.same = at > 0 && moved.frozen_at === at
  }
  if (decide("storeServes", facts) !== "database")
    throw new StorageUnavailable("the database is not marked as holding the data of this Core")
  confirmed.set(env, Date.now())
  return "database"
}
