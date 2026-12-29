import { insertIfAbsent, type Statement, type Store } from "./store"

/** A short reservation that survives execution outside a database attempt. Only its holder can finish it. */
export function claimAuthFlow(store: Store, kind: string, id: string) {
  const holder = JSON.stringify(crypto.randomUUID())
  const remove = "DELETE FROM core_auth_flows WHERE kind=? AND id=? AND data=?"
  let held = false
  return {
    async take(milliseconds: number, condition?: Pick<Statement, "sql" | "params">) {
      const now = Date.now()
      await store.atomic([
        insertIfAbsent(store.dialect, "core_auth_flows", ["kind", "id"], { kind, id, expires_at: 0, data: "null" }),
        { sql: "UPDATE core_auth_flows SET data=?, expires_at=?, revision=revision+1 WHERE kind=? AND id=? AND expires_at<=?" +
            (condition ? " AND (" + condition.sql + ")" : ""),
          params: [holder, now + milliseconds, kind, id, now, ...(condition?.params ?? [])], requireChanges: 1 },
      ])
      held = true
    },
    /** Commit removing the claim with the local result, so an expired or replaced claim cannot be used. */
    finish(): Statement {
      return { sql: remove + " AND expires_at>?", params: [kind, id, holder, Date.now()], requireChanges: 1 }
    },
    async release() {
      if (held) await store.run(remove, [kind, id, holder])
    },
  }
}
