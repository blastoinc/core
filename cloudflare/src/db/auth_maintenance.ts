import { ask } from "../blasto-policy"
import type { Store } from "./store"

/** Expire one page per table. The selected expiry and session revision keep renewed rows alive. */
export async function expireAuthRecords(store: Store, now = Date.now()) {
  for (const [table, columns] of [
    ["core_sessions", ["sid", "revision", "expires_at"]],
    ["core_oidc_grants", ["kind", "token_hash", "expires_at"]],
  ] as const) {
    // Leave room for the cutoff and send fewer than D1's maximum bound values.
    const limit = Math.floor((Number(ask("storeValues", store.dialect)) - 2) / columns.length)
    if (!(limit > 0)) throw new RangeError("no room for auth expiry")
    const rows = await store.query(`SELECT ${columns.join(",")} FROM ${table} WHERE expires_at<=? ORDER BY expires_at LIMIT ?`, [now, limit])
    if (!rows.length) continue
    const match = "(" + columns.map(column => column + "=?").join(" AND ") + ")"
    await store.run(`DELETE FROM ${table} WHERE expires_at<=? AND (${rows.map(() => match).join(" OR ")})`,
      [now, ...rows.flatMap(row => columns.map(column => row[column]))])
  }
}
