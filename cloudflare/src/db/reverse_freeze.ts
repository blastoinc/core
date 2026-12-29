import { allows, decide } from "../blasto-policy"
import { MOVED, REVERSE_FREEZE } from "./serve"
import { Conflict, retrying, StorageUnavailable, type Statement, type Store } from "./store"

export const REVERSE_ACTIVITY = "reverse_activity"
const LEGACY_OBJECT = "legacy_object_id"

export interface ForwardIdentity { object_id: string; frozen_at: number }
export type DirectActivity = "request" | "scheduled" | "queue"
type Scope = { object_id: string; forward_frozen_at: number; dialect: Store["dialect"] }
type Gate = Scope & (
  { state: "open" } | { state: "draining"; id: string; started_at: number } |
  { state: "frozen"; id: string; frozen_at: number; in_flight: 0 }
)
type Marker = { revision: number; raw: string; value: unknown }

const unavailable = (reason: string) => new StorageUnavailable("reverse freeze " + reason)
const width = (value: unknown) => typeof value === "string" ? value.length : -1
const clock = (value: unknown) => typeof value === "number" ? value : undefined
const label = (value: unknown) => typeof value === "string" ? value.slice(0, 16) : undefined

// Gate evidence changes only when a marker changes. Cache one typed verdict and check each storage read.
let checkedGate: { key: string; phase: string } | undefined

export async function readGate(store: Store, expected?: ForwardIdentity) {
  const rows = await store.query("SELECT k,v,revision FROM core_meta WHERE k IN (?,?,?) ORDER BY k", [MOVED, LEGACY_OBJECT, REVERSE_FREEZE])
  const markers = new Map<string, Marker>()
  for (const row of rows) {
    const raw = String(row.v), revision = Number(row.revision)
    if (!Number.isSafeInteger(revision) || revision < 0) throw unavailable("has a malformed marker revision")
    try { markers.set(row.k, { revision, raw, value: JSON.parse(raw) }) }
    catch { throw unavailable("has a malformed marker") }
  }
  const moved = markers.get(MOVED), legacy = markers.get(LEGACY_OBJECT), saved = markers.get(REVERSE_FREEZE)
  const verified = moved?.value as { state?: unknown; object_id?: unknown; frozen_at?: unknown } | undefined
  const gate = saved?.value as Gate | undefined
  const evidence = {
    forward_state: label(verified?.state), forward_at: clock(verified?.frozen_at), object_width: width(verified?.object_id),
    legacy_matches: !!legacy && legacy.value === verified?.object_id,
    expected_matches: !expected || expected.object_id === verified?.object_id && expected.frozen_at === verified?.frozen_at,
    gate_present: !!saved, gate_state: label(gate?.state), gate_object_matches: gate?.object_id === verified?.object_id,
    gate_dialect_matches: gate?.dialect === store.dialect, gate_forward_at: clock(gate?.forward_frozen_at),
    attempt_width: gate && gate.state !== "open" ? width(gate.id) : -1,
    started_at: gate?.state === "draining" ? clock(gate.started_at) : undefined,
    frozen_at: gate?.state === "frozen" ? clock(gate.frozen_at) : undefined,
    gate_count: gate?.state === "frozen" ? clock(gate.in_flight) : undefined,
  }
  const key = JSON.stringify(evidence)
  if (checkedGate?.key !== key) checkedGate = { key, phase: decide("reverseGateValidity", evidence) }
  const { phase } = checkedGate
  if (phase === "bad-forward" || !moved || !legacy || !verified) throw unavailable("does not match the verified forward move")
  if (!["open", "draining", "frozen"].includes(phase)) throw unavailable("has a gate for a different or invalid move")
  const { object_id, frozen_at } = verified as ForwardIdentity
  const scope: Scope = { object_id, forward_frozen_at: frozen_at, dialect: store.dialect }
  return { scope, gate, phase, rows, raw: saved?.raw, moved, legacy }
}

type ReadGate = Awaited<ReturnType<typeof readGate>>
function fenceForward({ moved, legacy }: ReadGate): Statement[] {
  return ([[MOVED, moved], [LEGACY_OBJECT, legacy]] as const).map(([key, marker]) => ({
    sql: "UPDATE core_meta SET revision=revision+1 WHERE k=? AND revision=? AND v=?",
    params: [key, marker.revision, marker.raw], requireChanges: 1,
  }))
}
function writeGate(prior: string | undefined, next: Gate): Statement {
  const v = JSON.stringify(next)
  return prior === undefined ? { sql: "INSERT INTO core_meta (k,v) VALUES (?,?)", params: [REVERSE_FREEZE, v] }
    : { sql: "UPDATE core_meta SET v=?,revision=revision+1 WHERE k=? AND v=?", params: [v, REVERSE_FREEZE, prior], requireChanges: 1 }
}

/** An admission and its durable ticket commit together. A late admission fails the open-phase check. */
export function acquireDirectActivity(store: Store, kind: DirectActivity, expected?: ForwardIdentity): Promise<string> {
  const id = crypto.randomUUID()
  const insert = "INSERT INTO core_auth_flows (kind,id,data) "
  const params = [REVERSE_ACTIVITY, id, JSON.stringify({ kind, started_at: Date.now() })]
  const ticket: Statement = { sql: insert + "VALUES (?,?,?)", params }
  return retrying(async () => {
    const before = await readGate(store, expected)
    if (decide("reverseFreezeStep", { intent: "admit", phase: before.phase }) !== "admit") throw unavailable("is no longer accepting direct activity")
    if (before.raw === undefined) {
      await store.atomic([...fenceForward(before), writeGate(undefined, { ...before.scope, state: "open" }), ticket])
    } else if (store.dialect === "d1") {
      // SQLite checks the gate and inserts the ticket in one statement.
      const admitted = await store.run(insert + "SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM core_meta WHERE k=? AND v=?)",
        [...params, REVERSE_FREEZE, before.raw])
      if (admitted.changes !== 1) throw new Conflict("revision")
    } else {
      // Concurrent admissions can share the open row. Only a phase change needs an exclusive lock.
      if (!store.transaction) throw unavailable("requires a transaction for admission")
      await store.transaction(async tx => {
        const [gate] = await tx.query("SELECT v FROM core_meta WHERE k=? FOR SHARE", [REVERSE_FREEZE])
        if (gate?.v !== before.raw) throw new Conflict("revision")
        await tx.run(ticket.sql, params)
      })
    }
    return id
  })
}

/** Release only the completed activity. A lost response can safely retry the same deletion. */
export async function releaseDirectActivity(store: Store, id: string): Promise<void> {
  await store.run("DELETE FROM core_auth_flows WHERE kind=? AND id=?", [REVERSE_ACTIVITY, id])
}

async function outstanding(store: Store): Promise<number> {
  const [row] = await store.query("SELECT COUNT(*) AS total FROM core_auth_flows WHERE kind=?", [REVERSE_ACTIVITY])
  const total = Number(row?.total)
  if (!Number.isSafeInteger(total) || total < 0) throw unavailable("cannot count in-flight activities")
  return total
}

/** Inspect the current phase and ticket count without creating or advancing a freeze. */
export async function inspectDirectFreeze(store: Store, expected: ForwardIdentity, id?: string) {
  const { gate, scope, phase } = await readGate(store, expected)
  const current: Gate = gate ?? { ...scope, state: "open" }
  const evidence = { intent: "inspect", phase, named_attempt: id !== undefined,
    same_attempt: current.state !== "open" && current.id === id }
  if (decide("reverseFreezeStep", evidence) === "conflict") throw new Conflict("revision")
  const in_flight = await outstanding(store)
  const step = decide("reverseFreezeStep", { ...evidence, in_flight })
  if (step === "existing") return current
  if (step === "wait") return { ...current, in_flight }
  throw unavailable("contains activity after becoming frozen")
}

/** The first step closes admission. Poll with the same ID to obtain the frozen marker once drained. */
export function freezeDirect(store: Store, expected: ForwardIdentity, id: string, now = Date.now()) {
  if (!allows("reverseTransportInput", { kind: "freeze-input", object_width: width(expected?.object_id),
    forward_at: clock(expected?.frozen_at), attempt_width: width(id), now: clock(now) }))
    throw unavailable("needs the exact verified forward identity, attempt ID and time")
  return retrying(async () => {
    const before = await readGate(store, expected)
    const gate = before.gate
    const evidence = { intent: "freeze", phase: before.phase, forward_at: before.scope.forward_frozen_at, now,
      same_attempt: !!gate && gate.state !== "open" && id === gate.id,
      started_at: gate?.state === "draining" ? gate.started_at : undefined }
    const step = decide("reverseFreezeStep", evidence)
    if (step === "before-forward") throw unavailable("starts before its forward move")
    if (step === "conflict") throw new Conflict("revision")
    if (step === "begin") {
      const next: Gate = { ...before.scope, state: "draining", id, started_at: now }
      await store.atomic([...fenceForward(before), writeGate(before.raw, next)])
      return { ...next, in_flight: await outstanding(store) }
    }
    if (!gate || step !== "count") throw unavailable("has a gate for a different or invalid move")
    const in_flight = await outstanding(store)
    const ready = decide("reverseFreezeStep", { ...evidence, in_flight })
    if (ready === "existing") return gate
    if (ready === "wait") return { ...gate, in_flight }
    if (ready === "before-drain") throw unavailable("ends before admission was closed")
    if (ready !== "finish") throw unavailable("contains activity after becoming frozen")
    const next: Gate = { ...before.scope, state: "frozen", id, frozen_at: now, in_flight: 0 }
    await store.atomic([...fenceForward(before), writeGate(before.raw, next)])
    return next
  })
}

/** Keep the ticket until the work and its waitUntil promises have completed. An uncertain result keeps it. */
export async function withDirectActivity<T>(open: () => Promise<Store>, kind: DirectActivity, ctx: ExecutionContext,
    execute: (tracked: ExecutionContext, uncertain: () => void, cancelled: () => void) => Promise<T>, expected?: ForwardIdentity): Promise<T> {
  const call = async <Result>(work: (store: Store) => Promise<Result>) => {
    const store = await open()
    try { return await work(store) } finally { await store.close() }
  }
  const id = await call(store => acquireDirectActivity(store, kind, expected))
  const pending = new Set<Promise<void>>()
  let unknown = false, completed = false
  const uncertain = () => { unknown = true }
  const waitUntil = (work: Promise<unknown>) => {
    const settled: Promise<void> = work.then(() => {}, uncertain).finally(() => pending.delete(settled))
    pending.add(settled)
    ctx.waitUntil(work)
  }
  const tracked = new Proxy(ctx, {
    get(target, name) {
      if (name === "waitUntil") return waitUntil
      const value = Reflect.get(target, name, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const finish = async () => {
    while (pending.size) await Promise.all(pending)
    if (!unknown) await call(store => releaseDirectActivity(store, id))
  }
  try {
    // Only a cancellation point between completed reads can report a safe early exit.
    const answer = await execute(tracked, uncertain, () => { completed = true })
    completed = true
    return answer
  } finally {
    if (completed && pending.size) ctx.waitUntil(finish())
    else if (completed) await finish()
  }
}
