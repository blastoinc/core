// A Worker that exposes the direct store to the contract tests in test/direct_*.test.mjs. It opens
// one store per request and closes it afterwards, the way the service does. Nothing imports it, so it
// is never part of a deployed bundle.
import { drain, queued, renewFirst } from "./outbox"
import { ask, decide } from "../blasto-policy"
import { legacyCheck, legacyCounts, legacyRows, legacyWrite, LegacyUnknown } from "./legacy"
import { readFrozenLegacySnapshot } from "./reverse"
import { openReverseImport, planFrozenReverse, type ReverseReceipt } from "./reverse_plan"
import { acquireDirectActivity, freezeDirect, withDirectActivity } from "./reverse_freeze"
import {
  insertIfAbsent, lockGuard, openStore, retrying, revise, storageFailure, upsert,
  Conflict, StorageUnavailable, type SqlValue, type Statement, type Store, type StoreEnv,
} from "./store"
import { NotLoaded, Unit, type Tools } from "./unit"
import { seal as encrypt } from "../vault"
import { Hub } from "../connectors"
import { Fleet } from "../fleet"
import { unitState } from "../fleet_state"
import type { Env } from "../index"
import { fleetCalls, withFleet } from "./request"
import { updateReviews } from "../review"
import { hash } from "../auth"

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

// The stand-in for decryption, and the other things a unit needs from the service.
const tools = (extra: Partial<Tools> = {}): Tools => ({ tenant: "acme", seal, open: async sealed => sealed.sealed, ...extra })
const credentials = (unit: Unit, sections: string[]) =>
  Object.fromEntries(sections.filter(name => name.startsWith("cred:")).map(name => [name.slice(5), unit.get(name.slice(5))]))

// Arguments and answers of the fleet logic that JSON cannot carry.
const revive = (value: any) => value && typeof value === "object" && Array.isArray(value.$map) ? new Map(value.$map) : value
const plain = async (value: any) => value instanceof Response ? { status: value.status, body: await value.json() }
  : value instanceof Map ? { $map: [...value] } : value ?? null

// Call methods of the fleet logic by name. A call that throws is answered with its message. `swallow`
// is work that catches the refusal of state it was not given, and goes on.
async function called(fleet: any, calls: [string, ...unknown[]][], swallow = false) {
  const results = []
  for (const [method, ...args] of calls) {
    try {
      results.push(await plain(await fleet[method](...args.map(revive))))
    } catch (error) {
      if (error instanceof NotLoaded && !swallow) throw error
      results.push({ threw: String((error as Error)?.message ?? error) })
    }
  }
  return results
}

const operations: Record<string, (store: Store, input: any, env?: StoreEnv, ctx?: ExecutionContext) => Promise<unknown>> = {
  reverseFreeze: (store, { expected, id, now }) => freezeDirect(store, expected, id, now),
  async reverseRacingActivity(store, { expected, id }) {
    let first = true
    const racing: Store = { ...store, async query(sql, params) {
      const rows = await store.query(sql, params)
      if (first) {
        first = false
        await freezeDirect(store, expected, id)
      }
      return rows
    } }
    return acquireDirectActivity(racing, "request", expected)
  },
  async reverseRacingFreeze(store, { expected, id }) {
    let first = true
    const racing: Store = { ...store, async query(sql, params) {
      const rows = await store.query(sql, params)
      if (first) {
        first = false
        // A forward verifier can replace its receipt with a row at the same starting revision.
        await store.run("UPDATE core_meta SET v=? WHERE k='moved'", [JSON.stringify({ ...expected, state: "verified",
          frozen_at: expected.frozen_at + 1 })])
      }
      return rows
    } }
    return freezeDirect(racing, expected, id)
  },
  reverseActivity: (_, { kind, expected, foreground, background, nested, uncertain }, env, ctx) =>
    withDirectActivity(() => openStore(env!), kind, ctx!, async (tracked, unknown) => {
      const gate = async (step: string) => { await (await fetch("https://reverse-fixture.test/" + step)).text() }
      if (foreground) await gate(foreground)
      if (background) tracked.waitUntil(gate(background).then(() => {
        if (nested) tracked.waitUntil(gate(nested))
      }))
      if (uncertain) unknown()
      return { admitted: true }
    }, expected),
  // Methods of the fleet logic called one after another on the request's store, each its own piece of work.
  // Calls in one inner list are started together. A call that fails is answered with its message.
  async calls(store, { groups }, env) {
    const fleet: any = fleetCalls(env as Env, store), results = []
    for (const group of groups as [string, ...unknown[]][][])
      results.push(await Promise.all(group.map(([method, ...args]) =>
        fleet[method](...args.map(revive)).then(plain, (error: Error) => ({ threw: String(error?.message ?? error) })))))
    return results
  },

  // One call of the API as the service hands it to the fleet logic, as one piece of work on the database.
  // A call with a `token` is a worker's. The service prepares the token, its digest and a new token's value.
  // `between` is another call that commits after this one decided and before it commits.
  async route(_, { url, method = "GET", body = {}, token = "", current = "owner", kind, between }, env) {
    const digest = token ? await hash(token) : "", target = new URL(url, "https://core.example")
    if (!token && target.pathname === "/api/nodes/tokens") {
      const tid = crypto.randomUUID(), value = tid + "." + crypto.randomUUID() + crypto.randomUUID()
      Object.assign(body, { tid, value, hash: await hash(value) })
    }
    let tries = 0
    const response = await withFleet(env as Env, [], async (fleet, unit) => {
      tries++
      const answer = await fleet.run(target, method, structuredClone(body), !token, token, digest, {}, undefined, current)
      if (between && !unit.missing.length) {
        const other = between
        between = undefined
        await operations.route(_, other, env)
      }
      return answer
    }, kind)
    return { status: response?.status ?? 0, body: response ? await response.json() : null, tries }
  },

  // Work for the outbox, queued as a request queues it beside its change, and the pass that does it.
  async outboxQueue(store, { effect, key }) {
    const { id, statement } = queued(store.dialect, effect, key)
    await store.atomic([statement])
    return id
  },
  outboxDrain: (_, { ids }, env) => drain(env as Env, ids),
  // What a request does before it reads a user's tokens.
  renewFirst: (_, { user = "owner", origin = "https://core.test" }, env) => renewFirst(env as Env, origin, () => user),
  // A GitHub sign-in saved in Connectors, and what is saved now.
  githubSave: (_, { credentials }, env) => withFleet(env as Env, [], async fleet => {
    fleet.initialize()
    fleet.put("connectors", await encrypt({ accounts: { gh: { id: "gh", provider: "github", auth_mode: "oauth", credentials } }, custom: {}, pending: {} }, (env as Env).BLASTO_CONNECTOR_KEY))
  }),
  githubSaved: (_, __, env) => withFleet(env as Env, [], async fleet => (await new Hub(fleet, env as Env).github("owner")).map(account => account.credentials)),
  // A saved OAuth account as a provider's callback leaves it, or a change to its grant, and what is saved now.
  oauthSave: (_, { user = "owner", provider, grant }, env) => withFleet(env as Env, [], async fleet => {
    const vault = fleet.connections("", user)
    const id = vault.accounts.find(account => account.provider === provider)?.id ?? vault.save({ provider, token: grant.access_token }, undefined, true).id
    const account = vault.accounts.find(account => account.id === id)!
    account.oauth = grant
    account.env[Object.keys(account.env)[0]] = grant.access_token
    await (fleet as unknown as { saveConnections(vault: unknown): Promise<void> }).saveConnections(vault)
  }),
  oauthSaved: (_, { user = "owner" }, env) => withFleet(env as Env, [], fleet =>
    fleet.connections("", user).accounts.map(account => ({ provider: account.provider, env: account.env, oauth: account.oauth }))),

  // The saved provider accounts that a request's fleet logic knows.
  async accounts(_, { current = "owner" }, env) {
    let tries = 0
    const ids = await withFleet(env as Env, [], fleet => (tries++, fleet.connections("", current).accounts.map(account => account.id)))
    return { ids, tries }
  },

  // The review of jobs that sync workers reported, on a request's own state.
  async review(_, { project, body }, env) {
    let tries = 0
    const response = await withFleet(env as Env, [], (_fleet, unit) => (tries++, updateReviews(unitState(unit), project, {}, body)))
    return { status: response.status, body: await response.json(), tries }
  },

  // A whole request as the service runs it: its own store, state, encryption and retries. `set` writes
  // paths of the fleet document. `between` is another request that commits during the first try.
  // `fail` is work that fails after it made its changes.
  async request(_, { sections, calls = [], set = [], between, env: extra = {}, swallow, fail }, env) {
    const all = { ...env, ...extra } as Env
    let tries = 0
    const results = await withFleet(all, sections, async (fleet, unit) => {
      if (++tries === 1 && between) await operations.request(_, between, env)
      const doc = unit.guarded(JSON.parse(unit.doc))
      for (const [path, value] of set as [string[], unknown][]) {
        let at: any = doc
        for (const key of path.slice(0, -1)) at = at[key] ??= {}
        at[path[path.length - 1]] = value
      }
      if (set.length) unit.doc = JSON.stringify(doc)
      const answers = await called(fleet, calls, swallow)
      if (fail) throw new RangeError("the work failed")
      return answers
    })
    return { results, tries }
  },

  // Changes made together that then fail: none of them may be left in the unit.
  async unitAtomic(store, { sections, put = {}, set = [] }) {
    const unit = await Unit.open(store, sections, tools())
    let threw = false
    try {
      unit.atomic(() => {
        for (const [key, value] of Object.entries(put)) unit.put(key, value)
        const doc = JSON.parse(unit.doc)
        for (const [[field, ...path], value] of set as [string[], unknown][]) {
          let at = doc
          for (const name of [field, ...path].slice(0, -1)) at = at[name]
          at[[field, ...path].at(-1)!] = value
        }
        unit.doc = JSON.stringify(doc)
        throw new Error("stop")
      })
    } catch {
      threw = true
    }
    return { threw, doc: JSON.parse(unit.doc), credentials: credentials(unit, sections), statements: await unit.commit() }
  },

  // The real fleet logic on one request's state. Each call names a method and its arguments. A call
  // that throws is answered with its message, and the request still commits what the others changed.
  async fleet(store, { sections, initial, env = {}, calls, between }) {
    const unit = await Unit.open(store, sections, tools({ initial }))
    const results = await called(Fleet.on(env, unitState(unit)), calls)
    if (between) await operations.fleet(store, between)
    return { results, statements: await unit.commit() }
  },

  // One request's state: the loaded fields of the fleet document and the loaded credentials.
  // `between` is another request that commits after the rows are read and before their split values are.
  async unitRead(store, { sections, initial, between }) {
    let reads = 0
    const racing: Store = { ...store, atomic: async statements => {
      if (between && ++reads === 2) await operations.unitWrite(store, between)
      return store.atomic(statements)
    } }
    const unit = await Unit.open(racing, sections, tools({ initial }))
    return { doc: JSON.parse(unit.doc), credentials: credentials(unit, sections) }
  },
  // Load, change and commit. `set` and `remove` take paths into the fleet document and `put` takes
  // credentials, where null deletes. `between` is a second request that commits first.
  async unitWrite(store, { sections, set = [], remove = [], put = {}, locks, between, beside = [] }) {
    const unit = await Unit.open(store, sections, tools({ locks }))
    const doc = unit.guarded(JSON.parse(unit.doc))
    for (const [path, value] of set as [string[], unknown][]) {
      let at: any = doc
      for (const key of path.slice(0, -1)) at = at[key] ??= {}
      at[path[path.length - 1]] = value
    }
    for (const path of remove as string[][]) {
      let at: any = doc
      for (const key of path.slice(0, -1)) at = at?.[key]
      if (at) delete at[path[path.length - 1]]
    }
    unit.doc = JSON.stringify(doc)
    for (const [id, value] of Object.entries(put)) unit.put(id, value)
    unit.beside((beside as Spec[]).map(spec => statement(store, spec)))
    if (between) await operations.unitWrite(store, between)
    return { statements: await unit.commit() }
  },
  // What reading a field or a credential answers when only `sections` are loaded.
  async unitUse(store, { sections, field, credential }) {
    const unit = await Unit.open(store, sections, tools())
    return credential ? unit.get(credential) : (unit.guarded(JSON.parse(unit.doc))[field] ?? null)
  },

  dialect: async store => store.dialect,
  // The move of the Durable Object's state. The stand-in seal marks a value the way encryption would.
  legacyRows: async (_, { source, tables }) => legacyRows(source, seal, tables),
  legacyWrite: async (store, { source, from, count }) => legacyWrite(store, (await legacyRows(source, seal)).rows, from, count),
  legacyCheck: async (store, { source, from, count }) => {
    const { rows } = await legacyRows(source, seal)
    return { ...await legacyCheck(store, rows, from, count), counts: (await legacyCounts(store, rows)).filter(row => row.expected !== row.stored) }
  },
  async reverseSnapshot(store, { freeze, changeMarker }) {
    let changed = false
    const fixture = { ...store, async query(sql: string, params?: SqlValue[]) {
      if (changeMarker && !changed && sql.startsWith("SELECT * FROM core_node_live")) {
        changed = true
        await store.run("UPDATE core_meta SET revision=revision+1 WHERE k='reverse_frozen'")
      }
      return store.query(sql, params)
    } }
    const { source, checks } = await readFrozenLegacySnapshot(fixture, freeze, tools())
    return { checks, taskOrder: Object.keys(source.doc.queues.default),
      promptSize: source.doc.queues.default.t1.prompt.length, eventCount: source.doc.queues.default.t1.events.length,
      archive: { promptSize: source.doc.queues.default["archive-large"]?.prompt.length,
        eventSize: source.doc.queues.default["archive-large"]?.events?.[0]?.text.length,
        dependsOn: source.doc.queues.default["archive-large"]?.depends_on },
      commands: source.pending?.map(row => row.id), workerIds: source.workers?.map(row => row.id),
      eventIds: source.events?.map(row => row.id), objectParts: Object.keys(source.kv ?? {}).filter(key => key.startsWith("object:")),
      liveWorkers: Object.keys(source.live?.synced ?? {}), liveJobs: Object.keys(source.live?.partials ?? {}),
      credentialKeys: Object.keys(source.credentials).sort(), target: source.object_id }
  },
  async reversePlan(store, { freeze }) {
    const secret = "local reverse encryption fixture only"
    const open = (envelope: Awaited<ReturnType<typeof planFrozenReverse>>["envelope"]) => openReverseImport(envelope, secret, freeze)
    const plan = await planFrozenReverse(store, freeze, tools(), secret)
    const attempt = await open(plan.envelope), sidecar: Record<string, unknown[]> = {}
    let receipt: ReverseReceipt | undefined, first: Uint8Array<ArrayBuffer> | undefined, index = 0
    for await (const ciphertext of plan.pages) {
      first ??= ciphertext
      const page = await attempt.page(index++, ciphertext, receipt)
      if (page.action !== "apply") throw new Error("expected a fresh page")
      if (page.target.kind === "sidecar") (sidecar[page.target.table] ??= []).push(...page.rows)
      receipt = page.receipt
    }
    const blocked = async (work: () => Promise<unknown>) => {
      try { await work(); return false } catch (error) { return error instanceof StorageUnavailable }
    }
    const corrupted = first!.slice()
    corrupted[corrupted.length - 1] ^= 1
    const fresh = await planFrozenReverse(store, freeze, tools(), secret)
    const repeated = await open(fresh.envelope)
    const { value: newFirst } = await fresh.pages.next()
    const replay = await repeated.page(0, newFirst!, receipt)
    await fresh.pages.return()
    return {
      sidecar, count: attempt.manifest.pages.length, receipt, replay: replay.action,
      stable: plan.envelope.id === fresh.envelope.id, newSalt: plan.envelope.salt.some((value, offset) => value !== fresh.envelope.salt[offset]),
      wrongTarget: await blocked(() => openReverseImport(plan.envelope, secret, { ...freeze, object_id: "wrong-target" })),
      wrongSecret: await blocked(() => openReverseImport(plan.envelope, "different local reverse fixture secret", freeze)),
      outOfOrder: await blocked(() => attempt.page(1, first!)), tampered: await blocked(() => attempt.page(0, corrupted)),
      wrongReceipt: await blocked(() => attempt.page(0, first!, { ...receipt!, plan_id: "wrong-plan" })),
    }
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
  async caught(store, { name, single }) {
    if (!store.transaction) throw new RangeError("this database has no interactive transactions")
    return store.transaction(async tx => {
      const half = { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name, "half"] }
      // `single` sends the statements one by one: the first is applied, the second clashes with it.
      if (single) {
        await tx.run(half.sql, half.params)
        await tx.run(half.sql, half.params).catch(() => {})
      } else await tx.atomic([half, lockGuard(name, 999)]).catch(() => {})
      return "carried on"
    })
  },

  // Two writes started together on one connection: the second is refused, not mixed into the first.
  // A statement sent on its own while a transaction is open. Answers what became of each.
  async beside(store, { name }) {
    const answers = await Promise.allSettled([
      store.atomic([{ sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name + ":in", "1"] }, { sql: "INSERT INTO core_meta (k, v) VALUES (?, ?)", params: [name + ":in", "1"] }]),
      store.run("INSERT INTO core_meta (k, v) VALUES (?, ?)", [name + ":beside", "1"]),
      store.query("SELECT 1 AS n"),
    ])
    return answers.map(answer => answer.status === "fulfilled" ? "done" : String(answer.reason?.fault ?? answer.reason?.message))
  },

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
  async fetch(request: Request, env: StoreEnv, ctx: ExecutionContext): Promise<Response> {
    const { op, input } = await request.json<{ op: string; input: unknown }>()
    let store: Store | undefined
    try {
      store = await openStore(env)
      return Response.json({ result: await operations[op](store, input, env, ctx) ?? null })
    } catch (error) {
      if (error instanceof Conflict || error instanceof StorageUnavailable) {
        const response = storageFailure(error)
        // The cause is for a failing test's output. The service never returns it.
        const cause = op === "reverseSnapshot" ? error.message : (error.cause as Error)?.message
        return Response.json({ ...await response.json<object>(), fault: error instanceof Conflict ? error.fault : undefined, cause },
          { status: response.status, headers: response.headers })
      }
      if (error instanceof RangeError) return Response.json({ error: "range", message: error.message }, { status: 400 })
      if (error instanceof NotLoaded) return Response.json({ error: "not_loaded", section: error.section }, { status: 400 })
      if (error instanceof LegacyUnknown) return Response.json({ error: error.reason, source: error.source, key: error.key }, { status: 400 })
      throw error
    } finally {
      await store?.close()
    }
  },
}
