import { decide } from "../blasto-policy"
import { classify, Conflict, type Result, type SqlValue, type Statement, type Store } from "./store"

// blasto/storage.blasto holds the limits: D1's 100 bound parameters per statement
// (https://developers.cloudflare.com/d1/platform/limits/) and Core's own cap on one batch.
// The answer depends only on the two counts, so each pair is asked once per isolate.
const admitted = new Map<string, string>()
function admit(statements: number, params: number) {
  const key = statements + ":" + params
  let broken = admitted.get(key)
  if (broken === undefined) {
    broken = decide("storeAdmit", { dialect: "d1", statements, params })
    if (admitted.size < 1024) admitted.set(key, broken)
  }
  // A batch cannot be split without losing atomicity, so a write that does not fit is refused whole.
  if (broken) throw new RangeError("this write breaks the D1 limit on " + broken)
}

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

const bind = (db: D1Database | D1DatabaseSession, sql: string, params: SqlValue[] = []) => db.prepare(sql).bind(...params)

const result = (answer: D1Result<Record<string, any>>): Result =>
  ({ rows: answer.results ?? [], changes: answer.meta?.changes ?? 0 })

/** A store on a D1 binding. Reads start on the primary, so a read that precedes a write is current. */
export function d1Store(binding: D1Database): Store {
  const direct = (globalThis as { CORE_D1_DIAGNOSTIC_BINDING?: string }).CORE_D1_DIAGNOSTIC_BINDING === "direct"
  const db = !direct && typeof binding.withSession === "function" ? binding.withSession("first-primary") : binding
  return {
    dialect: "d1",
    async query(sql, params) {
      const traced = sql.includes("core_licenses")
      if (traced) console.log("INTAKE_DIAGNOSTIC D1 license query using " + (direct ? "direct" : "session"))
      admit(1, params?.length ?? 0)
      try {
        const query = bind(db, sql, params)
        if (traced) console.log("INTAKE_DIAGNOSTIC D1 license statement bound")
        const answer = await query.all<Record<string, any>>()
        if (traced) console.log("INTAKE_DIAGNOSTIC D1 license query returned")
        return answer.results ?? []
      } catch (error) {
        throw fault(error)
      }
    },
    async run(sql, params) {
      admit(1, params?.length ?? 0)
      try {
        return result(await bind(db, sql, params).run<Record<string, any>>())
      } catch (error) {
        throw fault(error)
      }
    },
    async atomic(statements: Statement[]) {
      if (!statements.length) return []
      admit(statements.length + statements.filter(statement => statement.requireChanges !== undefined).length,
        Math.max(...statements.map(statement => statement.params?.length ?? 0)))
      const batch: D1PreparedStatement[] = [], own: number[] = []
      for (const { sql, params, requireChanges } of statements) {
        own.push(batch.length)
        batch.push(bind(db, sql, params))
        if (requireChanges !== undefined) batch.push(bind(db, GUARD, [requireChanges]))
      }
      try {
        if (statements.some(statement => statement.sql.startsWith("INSERT INTO core_object_chunks"))) console.log("INTAKE_DIAGNOSTIC submitting D1 batch " + batch.length)
        const answers = await db.batch<Record<string, any>>(batch)
        if (statements.some(statement => statement.sql.startsWith("INSERT INTO core_object_chunks"))) console.log("INTAKE_DIAGNOSTIC D1 batch committed")
        return own.map(index => result(answers[index]))
      } catch (error) {
        const failed = fault(error)
        throw failed instanceof Conflict && failed.fault === "guard" ? new Conflict("revision", error) : failed
      }
    },
    async close() {},
  }
}
