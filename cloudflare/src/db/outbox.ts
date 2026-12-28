// The outbox: work that follows a change and reaches outside Core, such as an email. Its row is
// written in the same atomic write as the change, so the work happens if the change was kept and
// not otherwise. The work itself runs afterwards, outside any write.
import { ask, decide, holds } from "../blasto-policy"
import { deliver, resolve } from "../email"
import type { Env } from "../index"
import { withFleet } from "./request"
import { openStore, type Statement, type Store } from "./store"

export type Effect =
  | { topic: "email", payload: { to: string, kind: Parameters<typeof deliver>[3], message: string } }
  | { topic: "oauth", payload: { origin: string, user: string } }

/**
 * The statement that queues one piece of work, and the ID of its row. While a row with the same
 * `key` waits, a second one is not queued: the ID then names no row.
 */
export function queued(dialect: Store["dialect"], effect: Effect, key: string, now = Date.now()): { id: string, statement: Statement } {
  const id = crypto.randomUUID()
  // The table has two unique keys. The ID is new, so only the key can clash, and a clash changes nothing.
  const insert = "INSERT INTO core_outbox (id, topic, dedupe_key, status, due_at, attempts, payload) VALUES (?,?,?,'pending',?,0,?)"
  return { id, statement: {
    sql: insert + (dialect === "mysql" ? " AS incoming ON DUPLICATE KEY UPDATE dedupe_key=core_outbox.dedupe_key" : " ON CONFLICT(dedupe_key) DO NOTHING"),
    params: [id, effect.topic, key, now, JSON.stringify(effect.payload)],
  } }
}

// Each answers whether the work is done. One that is not done, or throws, is tried again when its lease runs out.
const work: { [T in Effect["topic"]]: (env: Env, payload: Extract<Effect, { topic: T }>["payload"]) => Promise<boolean> } = {
  // The provider is read from the saved state. The message is sent after that read, outside it.
  async email(env, { to, kind, message }) {
    const config = await withFleet(env, [], fleet => resolve(env, fleet), "outbox:email")
    return deliver(env, config, to, kind, message)
  },
  // Read the accounts, ask the providers, then save what they answered for the accounts that did not
  // change in the meantime. The row's lease keeps a second renewal for the same user away meanwhile.
  async oauth(env, { origin, user }) {
    const due = await withFleet(env, [], fleet => fleet.oauthDue(user), "outbox:oauth")
    let again = false
    if (await due.refresh(origin, status => { again ||= holds("outboxAgain", String(status)) }))
      await withFleet(env, [], fleet => fleet.oauthRenewed(due, user), "outbox:oauth-save")
    // What was renewed is saved and not due any more, so another try asks only for the rest.
    return !again
  },
}

/**
 * Do the work that waits: the rows named by `ids`, or without them the rows that are due. The
 * outboxTake rule decides for each row, and outboxLease how long whoever takes it has. Work that
 * fails stays, and is taken again after its lease. After five tries it is marked dead and kept.
 */
export async function drain(env: Env, ids?: string[]) {
  const store = await openStore(env)
  try {
    const started = Date.now(), owner = crypto.randomUUID(), most = Number(ask("storeBatch", store.dialect))
    const columns = "SELECT id, topic, status, due_at, lease_until, attempts, payload FROM core_outbox WHERE "
    const named = ids?.slice(0, most)
    const rows = named ? named.length ? await store.query(columns + "id IN (" + named.map(() => "?").join(",") + ")", named) : []
      : await store.query(columns + "status='pending' AND due_at<=? ORDER BY due_at LIMIT " + Math.floor(most), [started])
    let done = 0
    for (const row of rows) {
      // The work before this row took its time. The lease starts when the row is taken.
      const now = Date.now()
      const id = String(row.id), topic = String(row.topic) as Effect["topic"], attempts = Number(row.attempts)
      const step = decide("outboxTake", { status: String(row.status), attempts, due: Number(row.due_at) <= now,
        leased: row.lease_until != null && Number(row.lease_until) > now })
      if (step === "dead") {
        // Its key is free again, so the same work can be queued anew.
        await store.run("UPDATE core_outbox SET status='dead', dedupe_key=? WHERE id=? AND status='pending' AND attempts=?", ["dead:" + id, id, attempts])
        console.error("outbox work gave up", { topic, attempts })
        continue
      }
      const seconds = Number(ask("outboxLease", topic))
      if (step !== "take" || !(seconds > 0) || !Object.hasOwn(work, topic)) continue
      // Only one taker changes the row as it was read.
      const taken = await store.run("UPDATE core_outbox SET lease_owner=?, lease_until=?, attempts=attempts+1 " +
        "WHERE id=? AND status='pending' AND attempts=? AND (lease_until IS NULL OR lease_until<=?)", [owner, now + seconds * 1000, id, attempts, now])
      if (taken.changes !== 1) continue
      // Work that takes long keeps its row: the lease moves on until the work ends or this Worker is gone.
      let ok = false, kept: Promise<unknown> | undefined
      const keep = setInterval(() => {
        kept = store.run("UPDATE core_outbox SET lease_until=? WHERE id=? AND lease_owner=?", [Date.now() + seconds * 1000, id, owner])
          .catch(error => console.error("outbox lease", String(error)))
      }, seconds * 1000 / 3)
      try {
        ok = await (work[topic] as (env: Env, payload: unknown) => Promise<boolean>)(env, JSON.parse(String(row.payload)))
      } catch (error) {
        // Never the payload: it can hold an address or a message.
        console.error("outbox work failed", { topic, attempts: attempts + 1, detail: (error instanceof Error ? error.name : "error") })
      } finally {
        clearInterval(keep)
        await kept
      }
      if (ok) done += (await store.run("DELETE FROM core_outbox WHERE id=? AND lease_owner=?", [id, owner])).changes
    }
    return done
  } finally {
    await store.close()
  }
}
