// A Worker that exposes the direct store to the contract tests in test/direct_*.test.mjs. It opens
// one store per request and closes it afterwards, the way the service does. Nothing imports it, so it
// is never part of a deployed bundle.
import { ask, decide } from "../blasto-policy"
import { legacyCheck, legacyCounts, legacyRows, legacyWrite, LegacyUnknown } from "./legacy"
import {
  insertIfAbsent, lockGuard, openStore, retrying, revise, storageFailure, upsert,
  Conflict, StorageUnavailable, type SqlValue, type Statement, type Store, type StoreEnv,
} from "./store"

type Row = Record<string, SqlValue>
// A statement as the tests write it: plain SQL, or one of the portable builders.
type Spec = Statement | { upsert: [string, string[], Row] } | { insertIfAbsent: [string, string[], Row] }
  | { revise: [string, Row, Row, number] } | { lockGuard: [string, number] }

function statement(store: Store, spec: Spec): Statement {
  if ("upsert" in spec) return upsert(store.dialect, ...spec.upsert)
  if ("insertIfAbsent" in spec) return insertIfAbsent(store.dialect, ...spec.insertIfAbsent)
  if ("revise" in spec) return revise(...spec.revise)
  if ("lockGuard" in spec) return lockGuard(...spec.lockGuard)
  return spec
}

const revision = async (store: Store, name: string) =>
  Number((await store.query("SELECT revision FROM core_locks WHERE name=?", [name]))[0]?.revision ?? -1)

const seal = async (value: unknown) => ({ sealed: value, nonce: crypto.randomUUID() })

const operations: Record<string, (store: Store, input: any) => Promise<unknown>> = {
  dialect: async store => store.dialect,
  // The move of the Durable Object's state. The stand-in seal marks a value the way encryption would.
  legacyRows: async (_, { source, tables }) => legacyRows(source, seal, tables),
  legacyWrite: async (store, { source, from, count }) => legacyWrite(store, (await legacyRows(source, seal)).rows, from, count),
  legacyCheck: async (store, { source, from, count }) => {
    const { rows } = await legacyRows(source, seal)
    return { ...await legacyCheck(store, rows, from, count), counts: (await legacyCounts(store, rows)).filter(row => row.expected !== row.stored) }
  },
  // The tables the insert-or-update rule refuses.
  twoUniqueKeys: async (_store, tables: string[]) => tables.filter(table => ask("storeUpsert", table)),
  query: (store, [sql, params]) => store.query(sql, params),
  run: (store, [sql, params]) => store.run(sql, params),
  atomic: (store, specs: Spec[]) => store.atomic(specs.map(spec => statement(store, spec))),

  // Read, then write only if nobody else wrote. A lost race reloads and tries again.
  // `collide` makes that many attempts lose to a writer that gets in between the read and the write.
  async bump(store, { name, collide = 0 }) {
    let attempts = 0
    return retrying(async () => {
      const seen = await revision(store, name)
      if (++attempts <= collide) await store.atomic([lockGuard(name, seen)])
      await store.atomic([lockGuard(name, seen),
        { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name + ":" + seen, String(attempts)] }])
      return { revision: seen + 1, attempts }
    }, async () => {})
  },

  // Lease one queued job to one worker. The job row and the worker's lock change together or not at all.
  async claim(store, { project, task, worker, now }) {
    return retrying(async () => {
      const [job] = await store.query("SELECT status, revision FROM core_jobs WHERE project_id=? AND task_id=?", [project, task])
      if (job?.status !== "queued") return { claimed: false }
      const lock = "claim:" + worker
      const absent = insertIfAbsent(store.dialect, "core_locks", ["name"], { name: lock, revision: 0 })
      await store.run(absent.sql, absent.params)
      await store.atomic([
        revise("core_jobs", { status: "running", node_id: worker, lease_id: worker + ":" + task, lease_expires_at: now + 60_000, updated_at: now },
          { project_id: project, task_id: task }, Number(job.revision)),
        lockGuard(lock, await revision(store, lock)),
      ])
      return { claimed: true }
    })
  },

  // MySQL only: lock the row, then write, on one connection.
  async locked(store, { name }) {
    if (!store.transaction) throw new RangeError("this database has no interactive transactions")
    return store.transaction(async tx => {
      const [row] = await tx.query("SELECT revision FROM core_locks WHERE name=? FOR UPDATE", [name])
      await tx.atomic([lockGuard(name, Number(row.revision))])
      return Number(row.revision) + 1
    })
  },

  // A transaction that fails half way leaves nothing behind.
  async abandoned(store, { name }) {
    if (!store.transaction) throw new RangeError("this database has no interactive transactions")
    return store.transaction(async tx => {
      await tx.run("INSERT INTO core_meta (k, v) VALUES (?, ?)", [name, "half"])
      await tx.atomic([lockGuard(name, 999)])
    })
  },

  // A caller that catches a failed write inside a transaction still gets nothing saved.
  async caught(store, { name }) {
    if (!store.transaction) throw new RangeError("this database has no interactive transactions")
    return store.transaction(async tx => {
      await tx.atomic([{ sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name, "half"] }, lockGuard(name, 999)]).catch(() => {})
      return "carried on"
    })
  },

  // Two writes started together on one connection: the second is refused, not mixed into the first.
  async overlap(store, { name }) {
    const write = (k: string) => store.atomic([{ sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [k, "1"] }])
    const answers = await Promise.allSettled([write(name + ":a"), write(name + ":b")])
    return answers.map(answer => answer.status === "fulfilled" ? "saved" : String(answer.reason?.message))
  },

  // Whether each column takes the width the MySQL schema gives it. Answers the columns that do not.
  widths: async (_store, columns: [string, number][]) => columns.filter(([name, width]) =>
    decide("storeFits", { columns: [name], chars: [width || 10_000_000] }) !== "" ||
    (width ? decide("storeFits", { columns: [name], chars: [width + 1] }) !== name : false)).map(([name]) => name),

  // Lock two rows in the given order. Two callers with opposite orders deadlock, and MySQL stops one of them.
  async cross(store, { first, second, pause }) {
    let attempts = 0
    return retrying(async () => {
      attempts++
      await store.transaction!(async tx => {
        const lock = async (name: string) =>
          Number((await tx.query("SELECT revision FROM core_locks WHERE name=? FOR UPDATE", [name]))[0].revision)
        const one = await lock(first)
        await new Promise(resolve => setTimeout(resolve, pause))
        await tx.atomic([lockGuard(second, await lock(second)), lockGuard(first, one)])
      })
      return attempts
    })
  },
}

export default {
  async fetch(request: Request, env: StoreEnv): Promise<Response> {
    const { op, input } = await request.json<{ op: string; input: unknown }>()
    let store: Store | undefined
    try {
      store = await openStore(env)
      return Response.json({ result: await operations[op](store, input) ?? null })
    } catch (error) {
      if (error instanceof Conflict || error instanceof StorageUnavailable) {
        const response = storageFailure(error)
        // The cause is for a failing test's output. The service never returns it.
        const cause = (error.cause as Error)?.message
        return Response.json({ ...await response.json<object>(), fault: error instanceof Conflict ? error.fault : undefined, cause },
          { status: response.status, headers: response.headers })
      }
      if (error instanceof RangeError) return Response.json({ error: "range", message: error.message }, { status: 400 })
      if (error instanceof LegacyUnknown) return Response.json({ error: error.reason, source: error.source, key: error.key }, { status: 400 })
      throw error
    } finally {
      await store?.close()
    }
  },
}
