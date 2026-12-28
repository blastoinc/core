import { classify, Conflict, type Result, type SqlValue, type Statement, type Store } from "./store"

// D1 allows 100 bound parameters per statement: https://developers.cloudflare.com/d1/platform/limits/
const MAX_PARAMS = 100
// Core's own cap. It keeps an atomic write small enough to finish well inside one request.
const MAX_BATCH = 100

// A conditional write that changes no rows does not abort a D1 batch. This insert follows every
// required statement. When the count is wrong it adds a row that breaks the CHECK on
// core_tx_guard, which rolls the whole batch back.
const GUARD = "INSERT INTO core_tx_guard(id, ok) SELECT 1, 0 WHERE changes() <> ?"

function fault(error: unknown) {
  if (error instanceof RangeError) return error
  const message = String((error as Error)?.message ?? error)
  return classify(error, {
    guard: message.includes("core_tx_guard"),
    unique: /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message),
  })
}

function bind(db: D1Database | D1DatabaseSession, sql: string, params: SqlValue[] = []) {
  if (params.length > MAX_PARAMS) throw new RangeError("a D1 statement takes at most " + MAX_PARAMS + " parameters")
  return db.prepare(sql).bind(...params)
}

const result = (answer: D1Result<Record<string, any>>): Result =>
  ({ rows: answer.results ?? [], changes: answer.meta?.changes ?? 0 })

/** A store on a D1 binding. Reads start on the primary, so a read that precedes a write is current. */
export function d1Store(binding: D1Database): Store {
  const db = typeof binding.withSession === "function" ? binding.withSession("first-primary") : binding
  return {
    dialect: "d1",
    async query(sql, params) {
      try {
        return (await bind(db, sql, params).all<Record<string, any>>()).results ?? []
      } catch (error) {
        throw fault(error)
      }
    },
    async run(sql, params) {
      try {
        return result(await bind(db, sql, params).run<Record<string, any>>())
      } catch (error) {
        throw fault(error)
      }
    },
    async atomic(statements: Statement[]) {
      if (!statements.length) return []
      const batch: D1PreparedStatement[] = [], own: number[] = []
      for (const { sql, params, requireChanges } of statements) {
        own.push(batch.length)
        batch.push(bind(db, sql, params))
        if (requireChanges !== undefined) batch.push(bind(db, GUARD, [requireChanges]))
      }
      // A batch cannot be split without losing atomicity.
      if (batch.length > MAX_BATCH) throw new RangeError("a D1 batch takes at most " + MAX_BATCH + " statements, guards included")
      try {
        const answers = await db.batch<Record<string, any>>(batch)
        return own.map(index => result(answers[index]))
      } catch (error) {
        const failed = fault(error)
        throw failed instanceof Conflict && failed.fault === "guard" ? new Conflict("revision", error) : failed
      }
    },
    async close() {},
  }
}
