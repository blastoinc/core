// One request's work on the database: its own store, its own state and its own Fleet.
// See spec/database.blasto.blastospec, direct_storage.unit.
import { Fleet, fresh } from "../fleet"
import { unitState } from "../fleet_state"
import type { Env } from "../index"
import { seal, unseal } from "../vault"
import { decide, holds } from "../blasto-policy"
import { Conflict, insertIfAbsent, openStore, retrying, type Store } from "./store"
import { NotLoaded, Unit, type Tools, type WorkScope } from "./unit"

/**
 * What a request's state needs from the service. File server secrets are encrypted the way Fleet
 * encrypts: under BLASTO_CONNECTOR_KEY, or without one under a key Core makes itself and keeps
 * with the credentials. That key is read once for a request, and made the first time something
 * is encrypted.
 */
export function serviceTools(env: Env, store: Store, secret = env.BLASTO_CONNECTOR_KEY): Tools {
  const tools: Tools = {
    tenant: env.LICENSE_TENANT_ID?.trim() || "owner",
    // What a field of the fleet document holds before anything was stored in it.
    initial: fresh(),
    async seal(value) {
      const local = !secret
      return { ...await seal(value, local ? await key(true) : secret), local }
    },
    async open(saved) {
      return unseal(saved, saved.local ? await key(false) : secret)
    },
  }
  let known: string | undefined
  async function key(make: boolean): Promise<string | undefined> {
    if (known) return known
    // The key is saved as it is, so reading it needs no key.
    const unit = await Unit.open(store, ["cred:local_key"], tools)
    if (!unit.get("local_key") && make) {
      unit.put("local_key", crypto.randomUUID() + crypto.randomUUID())
      try {
        await unit.commit()
      } catch (error) {
        // Another request made the key first. Its key is the one to use.
        if (!(error instanceof Conflict)) throw error
        return key(false)
      }
    }
    return known = unit.get("local_key") ?? undefined
  }
  return tools
}

/**
 * Run the fleet logic for one request. Its state is the named sections, loaded from the database,
 * and what it changed is committed when the work returns. A failure of the work commits nothing.
 *
 * The work runs again in two cases, so it must change nothing but the state it is given. When it
 * reaches for a section it was not given, nothing is written, that section is loaded too and the
 * work starts over, as the storeWiden rule allows. `sections` is then only what the caller knows
 * the work needs, and may be empty. And a lost race loads the state again, as storeRetry allows.
 *
 * `kind` names work that is done again and again, such as one route of the API. What it loaded is
 * remembered under that name, so the next request of that kind loads it at once and runs once.
 */
export async function withFleet<T>(env: Env, sections: string[], work: (fleet: Fleet, unit: Unit) => T | Promise<T>, kind?: string): Promise<T> {
  const store = await openStore(env)
  try {
    const names = new Set([...sections, ...ACCOUNTS, ...kind === undefined ? [] : seen.get(kind) ?? []])
    const value = await onStore(store, env, serviceTools(env, store), names, work)
    if (kind !== undefined) learn(kind, names)
    return value
  } finally {
    await store.close()
  }
}

/** withFleet on a store the caller holds open, for work of a named kind. */
export async function workOn<T>(store: Store, env: Env, kind: string, work: (fleet: Fleet, unit: Unit) => T | Promise<T>,
    scope?: WorkScope, locks: string[] = [], loadConnections = true, sections: string[] = []): Promise<T> {
  const names = new Set([...sections, ...(loadConnections ? ACCOUNTS : []), ...seen.get(kind) ?? []])
  const tools = { ...serviceTools(env, store), scope }
  if (scope?.heartbeat) {
    names.add("doc:nodes")
    names.add("doc:worker_updates")
  }
  if (scope?.recovery) for (const name of ["doc:nodes", "doc:queues", "doc:recoveries"]) names.add(name)
  if (scope?.intake) names.add("doc:projects")
  if (locks.length) {
    tools.locks = [...new Set(locks)].sort()
    // Initialise guard rows before reading them so competing first requests conflict on revisions.
    await retrying(() => store.atomic(tools.locks!.map(name =>
      insertIfAbsent(store.dialect, "core_locks", ["name"], { name, revision: 0 }))))
  }
  const value = await onStore(store, env, tools, names, work, loadConnections)
  learn(kind, names)
  return value
}

// A local queue shares only a completion signal, never a store or request
// data. Other isolates can still race. The database guards every commit.
export function orderedWrites() {
  const writers = new WeakMap<Env, { tail: Promise<void>, completed: number }>()
  return async function ordered<T>(env: Env, work: () => Promise<T>) {
    const queue = writers.get(env) ?? { tail: Promise.resolve(), completed: 0 }
    const prior = queue.tail
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    queue.tail = done
    writers.set(env, queue)
    try {
      // If the predecessor was cancelled and no writer makes progress, fall back
      // to the normal optimistic transaction instead of holding the isolate up.
      for (;;) {
        const before = queue.completed
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          const idle = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), 10_000) })
          if (!await Promise.race([prior, idle]) || before === queue.completed) break
        } finally { clearTimeout(timer) }
      }
      return await work()
    } finally {
      queue.completed++
      release()
      if (writers.get(env)?.tail === done) writers.delete(env)
    }
  }
}

// Distinct owners can submit tasks to the same project during intake.
// Let the first attempts run concurrently and order only contending retries.
const intakeRetry = orderedWrites()

/** withFleet on a store that is already open. `names` grows by what the work reached for. */
function onStore<T>(store: Store, env: Env, tools: Tools, names: Set<string>, work: (fleet: Fleet, unit: Unit) => T | Promise<T>,
    loadConnections = true): Promise<T> {
  const attempt = async () => {
    for (let round = 1; ; round++) {
      let unit = await Unit.open(store, names, tools)
      if (tools.scope?.heartbeat) {
        const state = JSON.parse(unit.doc), role = state.nodes[tools.scope.heartbeat.node]?.role
        // Inventory rollouts and file replication need the other nodes as well.
        if (state.worker_updates || role === "file_server") unit = await Unit.open(store, names, { ...tools, scope: undefined })
      }
      let value: T | undefined, failed: { error: unknown } | undefined
      try {
        // The Durable Object reads the saved accounts and keys once, when it starts. Here each piece of work has
        // a fleet of its own, which reads them from its own state before the work runs.
        const fleet = Fleet.on(env, unitState(unit))
        if (loadConnections) await fleet.loadConnections()
        value = await work(fleet, unit)
      } catch (error) {
        failed = { error }
      }
      // The work may have caught the refusal itself and carried on as if the state were empty.
      const missing = unit.missing
      if (!missing.length) {
        if (failed) throw failed.error
        await unit.commit()
        return value as T
      }
      if (decide("storeWiden", { known: missing.every(section => names.has(section)), round }) !== "again")
        throw failed?.error ?? new NotLoaded(missing[0])
      for (const section of missing) names.add(section)
    }
  }
  let first = true
  return retrying(() => {
    if (!first && tools.scope?.intake) return intakeRetry(env, attempt)
    first = false
    return attempt()
  })
}

/** The fleet logic as code on either storage calls it: the same methods, each answering later. */
export type FleetCalls = {
  [K in keyof Fleet as Fleet[K] extends (...args: any[]) => any ? K : never]:
    Fleet[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never
}

// Where the saved accounts and keys are, which every piece of work reads first. If the fleet logic comes to
// read them elsewhere, that is found like any other state the work reaches for.
const ACCOUNTS = ["under:connectors", "under:ai_key", "under:workers_ai", "cred:connections"]

// What each kind of work was seen to load. Only names from the code are remembered, since there is a
// fixed number of those: fields of the fleet document, prefixes, and saved keys with no colon. A key
// made for one user, session or job has a colon and the ID after its name.
const seen = new Map<string, Set<string>>()
const lasting = (section: string) => section.startsWith("doc:") || section.startsWith("under:") ||
  (section.startsWith("cred:") && !section.includes(":", 5))
function learn(kind: string, names: Set<string>) {
  seen.set(kind, new Set([...names].filter(lasting)))
}

/**
 * The fleet logic on the database for one request. Each method call is one piece of work with its
 * own state, committed when the method returns, as each is one transaction on the Durable Object.
 * Calls take turns, since a store does one thing at a time.
 *
 * A piece of work may run more than once, so a method that reaches outside Core's own data is
 * refused, as the storeOutside rule names them. Those stay on the Durable Object until each is
 * split into the state it reads, the call it makes and the state it writes.
 */
export function fleetCalls(env: Env, store: Store): FleetCalls {
  const tools = serviceTools(env, store)
  let turn: Promise<unknown> = Promise.resolve()
  return new Proxy({}, {
    get: (_, method) => (...args: unknown[]) => {
      const name = String(method), names = new Set([...ACCOUNTS, ...seen.get(name) ?? []])
      if (holds("storeOutside", name)) return Promise.reject(new TypeError(name + " reaches outside Core and is not run on the database"))
      const call = turn.then(() => onStore(store, env, tools, names, fleet => (fleet as any)[name](...args)))
      turn = call.then(() => learn(name, names), () => {})
      return call
    },
  }) as FleetCalls
}
