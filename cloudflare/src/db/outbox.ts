// The outbox: work that follows a change and reaches outside Core, such as an email. Its row is
// written in the same atomic write as the change, so the work happens if the change was kept and
// not otherwise. The work itself runs afterwards, outside any write.
import { ask, decide, holds } from "../blasto-policy"
import type { Session } from "../auth"
import { Hub } from "../connectors"
import { deliver, resolve } from "../email"
import type { Fleet } from "../fleet"
import type { Env } from "../index"
import { uploadIntakeAttachment } from "./intake_uploads"
import { logoutRequests, sendLogoutRequests } from "../idp"
import { withHubProvider } from "./hub_provider"
import { RequestEffectChanged } from "./request_effects"
import { serviceTools, withFleet } from "./request"
import { openStore, StorageUnavailable, type Statement, type Store } from "./store"

export type Effect =
  | { topic: "email", payload: { to: string, kind: Parameters<typeof deliver>[3], message: string } }
  | { topic: "oauth", payload: { origin: string, user: string } }
  | { topic: "logout", payload: { origin: string, sessions: Pick<Session, "sid" | "user_id">[] } }
  | { topic: "intake-upload", payload: { key: string, contentType: string } }

/** Seal new payloads before they reach SQL. Keep reading rows queued before payload encryption. */
export function outboxFor(env: Env, store: Store) {
  const secret = env.BLASTO_MASTER_KEY || env.CORE_SECRET_KEY || env.FOREMAN_SECRET_KEY || env.BLASTO_CONNECTOR_KEY
  const { seal, open } = serviceTools(env, store, secret)
  return {
    /** A duplicate key leaves the original row in place. The new ID then names no row. */
    async queue(effect: Effect, key: string, now = Date.now()): Promise<{ id: string, statement: Statement }> {
      const id = crypto.randomUUID()
      const sealed = await seal(effect.payload).catch(error => { throw new StorageUnavailable("cannot seal outbox payload", error) })
      const insert = "INSERT INTO core_outbox (id, topic, dedupe_key, status, due_at, attempts, payload) VALUES (?,?,?,'pending',?,0,?)"
      return { id, statement: {
        sql: insert + (store.dialect === "mysql" ? " AS incoming ON DUPLICATE KEY UPDATE dedupe_key=core_outbox.dedupe_key" : " ON CONFLICT(dedupe_key) DO NOTHING"),
        params: [id, effect.topic, key, now, JSON.stringify({ sealed })],
      } }
    },
    async read(payload: string): Promise<unknown> {
      const saved = JSON.parse(payload)
      return Object.hasOwn(saved, "sealed") ? open(saved.sealed) : saved
    },
  }
}

// Each answers whether the work is done. One that is not done, or throws, is tried again when its lease runs out.
const work: { [T in Effect["topic"]]: (env: Env, payload: Extract<Effect, { topic: T }>["payload"]) => Promise<boolean> } = {
  "intake-upload": (env, { key, contentType }) => uploadIntakeAttachment(env, key, contentType),
  // The provider is read from the saved state. The message is sent after that read, outside it.
  async email(env, { to, kind, message }) {
    const config = await withFleet(env, [], fleet => resolve(env, fleet), "outbox:email")
    return deliver(env, config, to, kind, message)
  },
  async logout(env, { origin, sessions }) {
    const requests = await withFleet(env, [], fleet => logoutRequests(fleet, env, origin, sessions), "outbox:logout")
    const statuses = await sendLogoutRequests(requests)
    return statuses.every(status => !holds("outboxAgain", String(status)))
  },
  // Read the accounts, ask the providers, then save what they answered for the accounts that did not
  // change in the meantime. The row's lease keeps a second renewal for the same user away meanwhile.
  async oauth(env, { origin, user }) {
    const { due, github } = await withFleet(env, [], async fleet =>
      ({ due: fleet.oauthDue(user), github: await new Hub(fleet, env, user).githubDue(origin) }), "outbox:oauth")
    let again = false
    const failed = (status: number) => { again ||= holds("outboxAgain", String(status)) }
    if (await due.refresh(origin, failed)) await withFleet(env, [], fleet => fleet.oauthRenewed(due, user), "outbox:oauth-save")
    for (const { target, refresh } of github ?? []) {
      try {
        await withHubProvider(env, target, ({ save }) => refresh(failed, save), () => {})
      } catch (error) {
        // Another request saved a new credential before this lease took effect.
        if (!(error instanceof RequestEffectChanged)) throw error
      }
    }
    // What was renewed is saved and not due any more, so another try asks only for the rest.
    return !again
  },
}

/**
 * Renew the tokens of the user that `owner` names before a request reads them, if one is about to
 * run out. The user's row in the outbox keeps two requests from using one refresh token: the second
 * waits for the first, for as long as the outboxWait rule allows, and then goes on with what is saved.
 */
export async function renewFirst(env: Env, origin: string, owner: (fleet: Fleet) => string | undefined) {
  const user = await withFleet(env, [], async fleet => {
    const user = owner(fleet)
    return user && (fleet.oauthDue(user).waits(origin) || await new Hub(fleet, env, user).githubDue(origin)) ? user : undefined
  }, "renew:due")
  if (!user) return
  const store = await openStore(env), key = "oauth:" + user, started = Date.now()
  try {
    const { statement } = await outboxFor(env, store).queue({ topic: "oauth", payload: { origin, user } }, key)
    await store.atomic([statement])
    for (let tried = false; !tried;) {
      const [row] = await store.query("SELECT id FROM core_outbox WHERE dedupe_key=?", [key])
      if (!row) return
      await drain(env, [String(row.id)], () => { tried = true })
      if (tried || decide("outboxWait", { waited: Date.now() - started }) !== "wait") return
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  } finally {
    await store.close()
  }
}

/**
 * Do the work that waits: the rows named by `ids`, or without them the rows that are due. The
 * outboxTake rule decides for each row, and outboxLease how long whoever takes it has. Work that
 * fails stays, and is taken again after its lease. After five tries it is marked dead and kept.
 */
export async function drain(env: Env, ids?: string[], tried?: (id: string) => void) {
  const store = await openStore(env)
  try {
    const outbox = outboxFor(env, store)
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
      tried?.(id)
      // Work that takes long keeps its row: the lease moves on until the work ends or this Worker is gone.
      let ok = false, kept: Promise<unknown> | undefined
      const keep = setInterval(() => {
        kept = store.run("UPDATE core_outbox SET lease_until=? WHERE id=? AND lease_owner=?", [Date.now() + seconds * 1000, id, owner])
          .catch(error => console.error("outbox lease", String(error)))
      }, seconds * 1000 / 3)
      try {
        const payload = await outbox.read(String(row.payload))
        ok = await (work[topic] as (env: Env, payload: unknown) => Promise<boolean>)(env, payload)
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
