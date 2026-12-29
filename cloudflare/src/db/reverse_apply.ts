import { allows, ask } from "../blasto-policy"
import { limits } from "./legacy"
import type { ImportRow, ReverseDestination } from "./reverse_plan"
import { StorageUnavailable } from "./store"

type Table = Exclude<Extract<ReverseDestination, { kind: "legacy" }>["table"], "kv">
export type LegacyImportPage = { table: Table | "kv"; rows: ImportRow[] }

const schema: Record<Table, string[]> = {
  fleet: ["part", "data"],
  credentials: ["id", "data"],
  workers: ["id", "seen", "data"],
  jobs: ["id", "worker", "data"],
  events: ["id", "job", "data"],
  pending: ["id", "worker", "kind", "data"],
  cutover_live: ["part", "data"],
}
const invalid = () => new StorageUnavailable("invalid legacy replacement")
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const managed = (key: string) => ["license", "object"].includes(ask("storeHome", "kv " + key))

function readObject(value: string) {
  let result: unknown
  try { result = JSON.parse(value) } catch { throw invalid() }
  if (!object(result)) throw invalid()
  return result
}

/** Replace only the recognized legacy layout, inside the same synchronous transaction as the receipt. */
export function replaceLegacy({ sql, kv }: DurableObjectStorage, pages: LegacyImportPage[], frozenAt: number) {
  const join = (table: Table) => pages.filter(page => page.table === table).flatMap(page => page.rows.map(row => row.data)).join("")
  const freeze = pages.filter(page => page.table === "credentials").flatMap(page => page.rows).find(row => row.id === "cutover")
  const previous = sql.exec<{ data: string }>("SELECT data FROM credentials WHERE id='cutover'").toArray()[0]
  const stopped = (value: string) => {
    const proof = readObject(value)
    return allows("reverseTransportInput", { kind: "frozen-target", phase: proof.frozen === true ? "frozen" : "open",
      same_object: true, same_time: proof.frozen_at === frozenAt })
  }
  if (!previous || !stopped(previous.data) || !freeze || typeof freeze.data !== "string" || !stopped(freeze.data))
    throw invalid()
  readObject(join("fleet"))
  const { partials, synced } = readObject(join("cutover_live"))
  if (!object(partials) || !object(synced)) throw invalid()
  for (const page of pages) {
    if (page.table === "kv" && page.rows.some(row => typeof row.key !== "string" || !managed(row.key))) throw invalid()
  }

  for (const table of Object.keys(schema)) sql.exec("DELETE FROM " + table)
  // Materialize a page of keys before modifying the storage that lists them.
  const limit = limits().rows
  let startAfter: string | undefined
  for (;;) {
    const keys = Array.from(kv.list({ startAfter, limit }), ([key]) => key)
    for (const key of keys) if (managed(key)) kv.delete(key)
    if (keys.length < limit) break
    startAfter = keys[keys.length - 1]
  }
  for (const { table, rows } of pages) {
    if (table === "kv") {
      for (const row of rows) kv.put(String(row.key), row.value)
      continue
    }
    const columns = schema[table]
    const insert = "INSERT INTO " + table + " (" + columns.join(",") + ") VALUES (" + columns.map(() => "?").join(",") + ")"
    for (const row of rows) sql.exec(insert, ...columns.map(column => row[column]))
  }
}
