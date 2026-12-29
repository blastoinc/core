import { ask } from "../blasto-policy"
import type { AuthFlowKind, OidcGrantKind } from "../fleet_state"
import type { WorkerModelScope } from "../ai_provider"
import { CHUNKS, EVENT_KEY, homeOf, KEYS, legacyRows, LISTS, sha256, SPLIT, type Row } from "./legacy"
import { Conflict, lockGuard, marks, retrying, type SqlValue, type Statement, type Store } from "./store"

// One request's view of Core's state. It loads the sections a route needs from the core_ tables,
// hands them to the fleet logic in the shape that logic has always used, and on commit writes only
// the rows that changed, each checked against the revision it was read at.
//
// A section is one piece of state under the name src/db/legacy.ts gives it: "doc:nodes" for a field
// of the fleet document, "cred:owner" for a credentials key. legacy.ts turns state into rows and
// this file turns rows back into state, so the two always agree.

/** A route used a section it did not load. The service loads it and runs the route again. */
export class NotLoaded extends Error {
  constructor(readonly section: string) { super("state not loaded: " + section) }
}

type Found = Record<string, any>
/** One read. `extra` rows help rebuild the state but belong to another section, so they are never written. */
type Read = { table: string, columns?: string, where?: string, params?: SqlValue[], order?: string, extra?: boolean }
type Synced = { worker: string | null, data: string }
type Loaded = { doc: Record<string, any>, credentials: Map<string, unknown>, jobs: Map<string, Synced>, latestJob?: number, archives: Map<string, string> }
type Shape = { reads: Read[], select?: (found: Found[][]) => Found[][], build(found: Found[][], state: Loaded): void }
export type HeartbeatScope = { node: string, token: string }
export type LeaseRecoveryScope = { nodes: string[], jobs: [project: string, task: string][] }
export type WorkScope = { heartbeat?: HeartbeatScope; recovery?: LeaseRecoveryScope; scheduleId?: string; intake?: boolean }

type Select = Statement & { lookup?: Read }

/** D1 batches reads in one call. On MySQL, combine lookups on the same table
 * into one round trip without enabling multi-statements. Keep each projection
 * and its key order, even when overlapping scopes select the same record.
 * Revision locks remain separate and are always read first. */
async function readBatch(store: Store, selects: Select[]): Promise<Found[][]> {
  if (store.dialect === "d1") return (await store.atomic(selects)).map(result => result.rows)
  const rows: Found[][] = selects.map(() => [])
  const groups = new Map<string, number[]>()
  selects.forEach(({ lookup }, index) => {
    if (lookup) {
      const group = groups.get(lookup.table) ?? []
      group.push(index)
      groups.set(lookup.table, group)
    }
  })
  for (const [index, { sql, params, lookup }] of selects.entries()) {
    const group = lookup && groups.get(lookup.table)
    if (!lookup || !group || group.length === 1) {
      rows[index] = await store.query(sql, params)
    } else if (index === group[0]) {
      const union = group.map(slot => "SELECT " + slot + " AS lookup_slot, t.* FROM " + lookup.table +
        " t WHERE " + selects[slot].lookup!.where).join(" UNION ALL ")
      const values = group.flatMap(slot => selects[slot].params ?? [])
      const result = await store.query(union + " ORDER BY lookup_slot, " + KEYS[lookup.table].join(", "), values)
      for (const { lookup_slot, ...record } of result) rows[Number(lookup_slot)].push(record)
    }
  }
  return rows
}

export type Tools = {
  /** LICENSE_TENANT_ID, or "owner". */
  tenant: string
  /** Encrypt and decrypt a file-server secret, the way Fleet does. */
  seal(value: unknown): Promise<unknown>
  open(sealed: any): Promise<unknown>
  /** What fields of the fleet document hold before anything is saved, such as the default configuration. */
  initial?: Record<string, unknown>
  /** Names in core_locks. A commit moves each one on, so of two requests that hold the same name only one commits. */
  locks?: string[]
  scope?: WorkScope
}

/** Fields of the fleet document that are stored with another piece of state. */
const TOGETHER: Record<string, string> = { jobs: "doc:queues", workspaceHomes: "doc:workspaces", tenant_users: "cred:users" }
const AUTH_DELETES = new Set(["core_sessions", "core_oidc_grants", "core_auth_flows", "core_sso_links"])
/** The section that holds a field of the fleet document. */
export const docSection = (field: string) => TOGETHER[field] ?? "doc:" + field

const answers = new Map<string, string>()
const rule = (op: string, table: string) => {
  const name = op + " " + table
  if (!answers.has(name)) answers.set(name, ask(op, table))
  return answers.get(name)!
}
/** The columns the store keeps itself, which a commit never overwrites. The storeKept rule names them. */
const kept = (table: string) => rule("storeKept", table).split(" ").filter(Boolean)
/** Whether deleting a row spends it, so the delete must remove exactly one. The storeOnce rule decides. */
const once = (table: string) => rule("storeOnce", table) === "once"

const parse = (text: unknown) => JSON.parse(String(text))
const map = (rows: Found[], key: string, column = "data") => Object.fromEntries(rows.map(row => [row[key], parse(row[column])]))
const some = <T extends object>(value: T) => Object.keys(value).length ? value : undefined
const keyOf = (table: string, row: Found) => table + "\0" + KEYS[table].map(column => row[column]).join("\0")
const jobKey = (project: string, task: string) => project + "\0" + task
const same = (saved: unknown, value: unknown) => value === null || value === undefined ? saved === null || saved === undefined
  : saved !== null && saved !== undefined && String(saved) === String(value)
const where = (table: string, row: Found) =>
  ({ sql: KEYS[table].map(column => column + "=?").join(" AND "), params: KEYS[table].map(column => row[column] as SqlValue) })
type DeleteKey = ReturnType<typeof where>

function intakeShape(read: Read): Shape {
  return { reads: [read], build: ([rows], state) => {
    const intake: Record<string, any> = {}
    for (const row of rows) {
      const entry = intake[row.owner_user_id === "owner" ? "intake" : "intake:" + encodeURIComponent(row.owner_user_id)] ??= {}
      const data = parse(row.data)
      if (row.kind === "settings") entry.settings = data
      else if (row.kind === "row") ((entry.store ??= {}).rows ??= []).push(data)
      else if (row.kind === "store") (entry.store ??= {})[row.id] = data
      else entry[row.id] = data
    }
    if (rows.length) Object.assign(state.doc.intake ??= {}, intake)
  } }
}

/** How one section is read and how its rows become state again: the reverse of legacyRows. */
async function shape(name: string, scope: WorkScope = {}): Promise<Shape> {
  const cut = name.indexOf(":"), kind = name.slice(0, cut), id = name.slice(cut + 1)
  const { intake, scheduleId, heartbeat, recovery } = scope
  const all = (table: string, order?: string): Read => ({ table, order })
  const one = (table: string, where: string, params: SqlValue[], order?: string): Read => ({ table, where, params, order })
  const leases = "node_id=? AND status='running'"
  const leaseParents = "(project_id,task_id) IN (SELECT project_id,task_id FROM core_jobs WHERE " + leases + ")"
  const membership = (column: string, values: string[]) => values.length ? column + " IN (" + marks(values.length) + ")" : "1=0"
  const recoveryKeys = !recovery ? "" : recovery.jobs.length
    ? "(project_id,task_id) IN (" + recovery.jobs.map(() => "(?,?)").join(",") + ")" : "1=0"
  const field = (key: string) => (value: unknown, state: Loaded) => { state.doc[key] = value }
  const saved = (value: unknown, state: Loaded) => { state.credentials.set(id, value) }
  const single = (read: Read, column: string, put: (value: unknown, state: Loaded) => void): Shape =>
    ({ reads: [read], build: ([rows], state) => { if (rows.length) put(parse(rows[0][column]), state) } })
  const table = (read: Read, key: string, put: (value: unknown, state: Loaded) => void, always = false): Shape =>
    ({ reads: [read], build: ([rows], state) => { if (always || rows.length) put(map(rows, key), state) } })
  const setting = (scope: string, owner: string, k: string, put: (value: unknown, state: Loaded) => void) =>
    single(one("core_settings", "scope=? AND owner_id=? AND k=?", [scope, owner, k]), "value", put)
  const settings = (k: string, put: (value: unknown, state: Loaded) => void): Shape => ({
    reads: [one("core_settings", "scope=? AND k=?", ["user", k])],
    build: ([rows], state) => { if (rows.length) put(map(rows, "owner_id", "value"), state) },
  })
  const unknown = () => new RangeError("no such state: " + name)

  const trust = (appendFor?: string): Shape => ({
    // Intake and scoped heartbeats append to the audit. Neither reads history,
    // which can contain megabytes of old job inputs. The list writer only
    // replaces rows it loaded. Keep the policies, leases and revision guards.
    reads: appendFor !== undefined
      ? [one("core_trust", "user_id=?", [appendFor]), one("core_trust_leases", "user_id=?", [appendFor])]
      : [all("core_trust"), all("core_trust_leases"),
        ...heartbeat ? [] : [one("core_audit", "kind=?", ["trust"], "id")]],
    build: ([users, leases, audit = []], state) => {
      const trust: Record<string, any> = {}
      for (const row of users) trust["u:" + row.user_id] = parse(row.data)
      // A row whose record is gone belongs to nothing and is left out.
      for (const row of leases) if (trust["u:" + row.user_id]) (trust["u:" + row.user_id].leases ??= []).push(parse(row.data))
      for (const row of audit) if (trust["u:" + row.user_id]) (trust["u:" + row.user_id].audit ??= []).push(parse(row.data))
      if (users.length) Object.assign(state.doc.trust ??= {}, trust)
    },
  })
  if (kind === "intake-trust") return trust(id)
  if (kind === "intake") return intakeShape(one("core_intake", "owner_user_id=?", [id], "created_at, id"))
  if (kind === "doc") switch (id) {
    case "nodes": return table(heartbeat ? one("core_nodes", "id=?", [heartbeat.node]) :
      recovery ? one("core_nodes", membership("id", recovery.nodes), recovery.nodes) : all("core_nodes"), "id", field(id), true)
    case "tokens": return table(heartbeat ? one("core_node_tokens", "id=?", [heartbeat.token]) : all("core_node_tokens"), "id", field(id), true)
    case "projects": return table(all("core_projects"), "id", field(id))
    case "reservations": return table(all("core_reservations"), "id", field(id))
    case "schedules": return table(scheduleId ? one("core_schedules", "id=?", [scheduleId]) : all("core_schedules"), "id", field(id))
    case "free_premium_usage": return table(all("core_usage"), "tenant_id", field(id))
    case "config": case "worker_updates": return setting("global", "", id, field(id))
    case "user_configs": return settings("config", field(id))
    case "config_version": case "paused": case "trust_global": case "trust_stopped_at":
      return single(one("core_meta", "k=?", [id]), "v", field(id))
    case "sso": return single(one("core_meta", "k=?", ["legacy:sso"]), "v", field(id))
    case "recoveries": return { reads: [all("core_recoveries", "id")], build: ([rows], state) => {
      if (rows.length) state.doc.recoveries = rows.map(row => parse(row.data))
    } }
    case "tombstones": return { reads: [all("core_job_tombstones")], build: ([rows], state) => {
      if (rows.length) state.doc.tombstones = Object.fromEntries(rows.map(row => [row.project_id + "/" + row.task_id, parse(row.data)]))
    } }
    case "project_shares": return { reads: [all("core_project_shares")], build: ([rows], state) => {
      const shares: Record<string, Record<string, unknown>> = {}
      // A pending invitation is keyed by NUL and the email address.
      for (const row of rows) (shares[row.project_id] ??= {})[row.subject.startsWith("e:") ? "\0" + row.subject.slice(2) : row.subject.slice(2)] = parse(row.data)
      if (rows.length) state.doc.project_shares = shares
    } }
    // The newest run comes first.
    case "schedule_runs": return { reads: [scheduleId
      ? one("core_schedule_runs", "schedule_id=?", [scheduleId], "created_at DESC, run_key DESC")
      : all("core_schedule_runs", "schedule_id, created_at DESC, run_key DESC")], build: ([rows], state) => {
      const runs: Record<string, unknown[]> = {}
      for (const row of rows) (runs[row.schedule_id] ??= []).push(parse(row.data))
      if (rows.length) state.doc.schedule_runs = runs
    } }
    case "trust": return trust()
    case "intake": return intakeShape(all("core_intake", "owner_user_id, created_at, id"))
    case "queues": {
      if (intake) return { reads: [
        { table: "core_projects", columns: "id", extra: true },
        { table: "core_jobs", columns: "MAX(created_at) AS newest", where: "project_id='default'", order: "newest", extra: true },
      ], build: ([projects, [newest]], state) => {
        // Intake only adds jobs. Existing task IDs and quota counts are read separately.
        state.doc.queues = Object.fromEntries(projects.map(row => [row.id, {}]))
        state.doc.queues.default ??= {}
        state.latestJob = Number(newest?.newest ?? 0)
      } }
      if (heartbeat || recovery) {
        const condition = heartbeat ? leases : "status='running' AND " + recoveryKeys
        const params = heartbeat ? [heartbeat.node] : recovery ? recovery.jobs.flat() : []
        const parents = heartbeat ? leaseParents : recoveryKeys
        const order = "project_id, created_at, task_id"
        return {
          reads: [
            one("core_jobs", condition, params, order),
            one("core_job_events", parents, params, "project_id, task_id, event_key"),
            one("core_job_dependencies", parents, params),
            { table: "core_projects", columns: "id", extra: true },
          ],
          select: ([jobs, events, dependencies, projects]) => {
            const key = (row: Found) => JSON.stringify([row.project_id, row.task_id])
            const selected = new Set(jobs.map(key))
            const belongs = (row: Found) => selected.has(key(row))
            return [jobs, events.filter(belongs), dependencies.filter(belongs), projects]
          },
          build: ([jobs, events, , projects], state) => {
            const queues: Record<string, Record<string, any>> = Object.fromEntries(projects.map(row => [row.id, {}]))
            for (const row of jobs) (queues[row.project_id] ??= {})[row.task_id] = parse(row.data)
            for (const row of events) (queues[row.project_id][row.task_id].events ??= []).push(parse(row.data))
            state.doc.queues = queues
          },
        }
      }
      // Every project has a queue, even an empty one. The dependency rows only index what each job holds.
      const live = "(project_id, task_id) IN (SELECT project_id, task_id FROM core_jobs)"
      return {
        reads: [all("core_jobs", "project_id, created_at, task_id"),
          one("core_job_events", live, [], "project_id, task_id, event_key"),
          one("core_job_dependencies", live, []), { table: "core_projects", columns: "id", extra: true },
          { table: "core_job_archive", columns: "project_id, task_id, status", order: "project_id, task_id", extra: true,
            where: "(project_id, task_id) IN (SELECT d.project_id, d.depends_on FROM core_job_dependencies d " +
              "JOIN core_jobs j ON j.project_id=d.project_id AND j.task_id=d.task_id)" }],
        build: ([jobs, events, , projects, archives], state) => {
          const queues: Record<string, Record<string, any>> = Object.fromEntries(projects.map(row => [row.id, {}]))
          for (const row of jobs) (queues[row.project_id] ??= {})[row.task_id] = parse(row.data)
          for (const row of events) if (queues[row.project_id]?.[row.task_id]) (queues[row.project_id][row.task_id].events ??= []).push(parse(row.data))
          // Archived prerequisites can unblock a claim, and never take part in the writable queue diff.
          for (const row of archives) state.archives.set(jobKey(row.project_id, row.task_id), row.status)
          // With no project stored there is only the one a new fleet starts with, and its queue comes with it.
          if (projects.length || jobs.length) state.doc.queues = queues
        },
      }
    }
    case "workspaces": return { reads: [all("core_workspaces")], build: ([rows], state) => {
      const spaces: Record<string, unknown> = {}, homes: Record<string, unknown> = {}
      for (const row of rows) {
        if (row.data !== "null") spaces[row.id] = parse(row.data)
        if (row.home_node_id !== null) homes[row.id] = row.home_node_id
      }
      state.doc.workspaces = some(spaces)
      state.doc.workspaceHomes = some(homes)
    } }
    // Stored encrypted. Unit.open opens them, since it holds the key.
    case "file_secrets": return { reads: [one("core_secrets", "kind=?", ["file_secret"])], build: ([rows], state) => {
      if (rows.length) state.doc.file_secrets = Object.fromEntries(rows.map(row => [row.original_key.slice("file_secret:".length), row.value]))
    } }
    default: throw unknown()
  }
  // One job a sync worker reported.
  if (kind === "sync") return { reads: [one("core_sync_jobs", "id=?", [id])], build: ([rows], state) => {
    if (rows.length) state.jobs.set(id, { worker: rows[0].worker_id, data: rows[0].data })
  } }
  // Every saved value whose key is `id` or starts with `id` and a colon, such as all AI keys.
  if (kind === "under") {
    const mine = (table: string) => one(table, "original_key=? OR substr(original_key,1,?)=?", [id, id.length + 1, id + ":"])
    return { reads: [mine("core_secrets"), mine("core_context")], build: ([secrets, context], state) => {
      for (const row of secrets) state.credentials.set(row.original_key, parse(row.value))
      for (const row of context) state.credentials.set(row.original_key, parse(row.data))
    } }
  }
  if (kind !== "cred") throw unknown()
  const [home, ...args] = homeOf("cred " + id).split(" ")
  switch (home) {
    case "meta": return single(one("core_meta", "k=?", [args[0]]), "v", saved)
    case "setting": return args[0] === "owner" ? setting("user", "owner", args[1], saved) : setting("global", "", args[1], saved)
    case "settings": return settings(args[0], saved)
    case "component": return single(one("core_components", "id=?", [args[0]]), "data", saved)
    case "vcs": {
      const rest = id.slice(4), at = rest.lastIndexOf(":")
      return setting("user", at < 0 ? "owner" : decodeURIComponent(rest.slice(at + 1)), "vcs:" + (at < 0 ? rest : rest.slice(0, at)), saved)
    }
    case "owner": return {
      reads: [one("core_owner", "id=?", [1]), one("core_api_tokens", "user_id=?", ["owner"])],
      build: ([rows], state) => { if (rows.length) saved(parse(rows[0].data), state) },
    }
    // People are stored once, with what the credentials and the fleet document each hold about them.
    case "users": return { reads: [all("core_users"), one("core_api_tokens", "user_id<>?", ["owner"])], build: ([rows], state) => {
      const users: Record<string, unknown> = {}, members: Record<string, unknown> = {}
      for (const row of rows) {
        const { user, tenant } = parse(row.data)
        if (user !== undefined) users[row.id] = user
        if (tenant !== undefined) members[row.id] = tenant
      }
      if (some(users)) saved(users, state)
      state.doc.tenant_users = some(members)
    } }
    case "idp_sessions": return table(all("core_sessions"), "sid", saved)
    case "idp_clients": return table(all("core_oidc_clients"), "client_id", saved)
    case "idp_refresh": case "idp_codes":
      return table(one("core_oidc_grants", "kind=?", [home === "idp_codes" ? "code" : "refresh"]), "token_hash", saved)
    case "flows": return table(one("core_auth_flows", "kind=?", [args[0]]), "id", saved)
    case "flow": return single(one("core_auth_flows", "kind=? AND id=?", [args[0], ""]), "data", saved)
    case "sso_links": return table(all("core_sso_links"), "id", saved)
    case "sso_audit": return { reads: [one("core_audit", "kind=?", ["sso"], "id")], build: ([rows], state) => {
      if (rows.length) saved(rows.map(row => parse(row.data)), state)
    } }
    case "secret": return single(one("core_secrets", "key_hash=?", [await sha256(id)]), "value", saved)
    case "context": return single(one("core_context", "key_hash=?", [await sha256(id)]), "data", saved)
    case "checkpoint": {
      const rest = id.slice(args[0].length), mine = args[0] === "checkpoint:", at = mine ? -1 : rest.indexOf(":")
      const who = mine ? "owner" : decodeURIComponent(rest.slice(0, Math.max(at, 0))), scope = rest.slice(at + 1)
      return {
        reads: [one("core_checkpoint_heads", "owner_user_id=? AND scope_id=?", [who, scope]), one("core_checkpoints",
          "id IN (SELECT checkpoint_id FROM core_checkpoint_heads WHERE owner_user_id=? AND scope_id=?)", [who, scope])],
        build: ([, rows], state) => { if (rows.length) saved(parse(rows[0].data), state) },
      }
    }
    default: throw unknown()
  }
}

export class Unit {
  /** The rows of each loaded section as they are stored, by table and key. */
  private stored = new Map<string, Map<string, Found>>()
  /** Loaded with `under:`. Every key below one of these counts as loaded, also one that does not exist yet. */
  private prefixes = new Set<string>()
  private current = "{}"
  private credentials = new Map<string, unknown>()
  private synced = new Map<string, Synced>()
  /** Stored file-server secrets by what they hold, so an unchanged one is not encrypted again. */
  private sealed = new Map<string, unknown>()
  private locks = new Map<string, number>()
  private counted = new Set<string>()
  private spentAuth: string[] = []
  private heldRows = new Set<string>()
  private latestJob = 0
  private intakeOwners = new Set<string>()
  private intakeTrustOwners = new Set<string>()
  private changed = false
  private done = false
  private extra: Statement[] = []
  private missed = new Set<string>()
  private archives = new Map<string, string>()

  private constructor(private store: Store, private tools: Tools) {}

  /** The sections the work reached for and was not given. The work may have caught the refusal and gone on. */
  get missing() { return [...this.missed] }
  private miss(section: string) {
    this.missed.add(section)
    return new NotLoaded(section)
  }

  /** Load `sections` in one read. A section with nothing stored reads as empty, not as missing. */
  static async open(store: Store, sections: Iterable<string>, tools: Tools) {
    // Read projects before job counts, and model servers before their reservations. A request changing
    // either count moves the corresponding revision, including where one batch does not see one moment.
    const order = (name: string) => name === "doc:queues" ? 2 : name === "doc:reservations" ? 1 : 0
    const names = [...new Set(sections)].sort((a, b) => order(a) - order(b))
    const shapes = await Promise.all(names.map(name => shape(name, tools.scope)))
    // A split value is read after the row that points to it. If that row changed in between, the read lost a
    // race, and the storeRetry rule says whether it starts again.
    return retrying(async () => {
      const unit = await Unit.load(store, names, shapes, tools)
      if (!unit) throw new Conflict("revision")
      return unit
    })
  }

  private static async load(store: Store, names: string[], shapes: Shape[], tools: Tools) {
    const unit = new Unit(store, tools)
    const reads = shapes.flatMap(item => item.reads), intake = names.filter(name => name.startsWith("intake:"))
    const locks = [...new Set([...(tools.locks ?? []), ...intake])].sort()
    const asked = (read: Read): Select => ({
      lookup: read.where && !read.columns && !read.order &&
        ["core_secrets", "core_context", "core_meta", "core_settings"].includes(read.table) ? read : undefined,
      sql: "SELECT " + (read.columns ?? "*") + " FROM " + read.table + (read.where ? " WHERE " + read.where : "") +
        " ORDER BY " + (read.order ?? KEYS[read.table].join(", ")),
      params: read.params,
    })
    // Keep a section's reads together within the storeBatch limit. D1 takes one read snapshot per batch.
    // MySQL reads in order at READ COMMITTED. Writes on either engine check the revisions that were read.
    const room = Number(ask("storeBatch", store.dialect))
    if (reads.length + locks.length && !(room >= 1)) throw new RangeError("no batch size for " + store.dialect)
    const batches: Select[][] = [[]]
    // Read the locks first. At READ COMMITTED a lock read after its rows might already include a concurrent write
    // that the earlier SELECTs did not see.
    for (const together of [...locks.map(name => [{ sql: "SELECT revision FROM core_locks WHERE name=?", params: [name] }]),
      ...shapes.map(item => item.reads.map(asked))]) {
      if (batches.at(-1)!.length && batches.at(-1)!.length + together.length > room) batches.push([])
      batches.at(-1)!.push(...together)
    }
    const found: Found[][] = []
    for (const batch of batches) if (batch.length) found.push(...await readBatch(store, batch))
    // A lock nobody has held yet reads as -1 and is created by the commit.
    locks.forEach((name, index) => unit.locks.set(name, Number(found[index][0]?.revision ?? -1)))

    // A value that was split into parts is read whole before anything is rebuilt. The stored row keeps its pointer.
    const state: Loaded = { doc: {}, credentials: new Map(), jobs: new Map(), archives: new Map() }
    const split: { table: string, row: Found, column: string, pointer: string, held?: Map<string, Found> }[] = []
    let next = locks.length
    const rows = shapes.map((item, index) => {
      const name = names[index], under = name.startsWith("under:"), scoped = name.startsWith("intake:")
      const scopedTrust = name.startsWith("intake-trust:")
      const whole = under ? new Map<string, Found>() : unit.section(scoped ? "doc:intake" : scopedTrust ? "doc:trust" : name)
      if (under) unit.prefixes.add(name.slice(6))
      if (scoped) unit.intakeOwners.add(name.slice(7))
      if (scopedTrust) unit.intakeTrustOwners.add(name.slice("intake-trust:".length))
      const loaded = item.reads.map(() => found[next++])
      const selected = item.select?.(loaded) ?? loaded
      return item.reads.map((read, index) => selected[index].map(row => {
        // Under a prefix each key is a section of its own, as it is when loaded alone.
        const held = under ? unit.section("cred:" + row.original_key) : whole
        if (!read.extra) held.set(keyOf(read.table, row), { ...row })
        for (const column of SPLIT) if (typeof row[column] === "string" && row[column].startsWith(CHUNKS))
          split.push({ table: read.table, row, column, pointer: row[column], held: read.extra ? undefined : held })
        return row
      }))
    })
    // The parts, and then each pointing row once more. A change to a part moves its row's revision in the same write.
    // Each value takes two statements, and a batch holds as many values as the storeBatch rule allows.
    const most = Math.floor(Number(ask("storeBatch", store.dialect)) / 2)
    if (split.length && !(most >= 1)) throw new RangeError("no batch size for " + store.dialect)
    const parts: Found[][] = [], pointing: Found[][] = []
    for (let start = 0; start < split.length; start += most) {
      const group = split.slice(start, start + most)
      const answers = await readBatch(store, [
        ...group.map(({ pointer }) => ({ sql: "SELECT * FROM core_object_chunks WHERE object_hash=? ORDER BY part", params: [pointer.split(":")[1]] })),
        ...group.map(({ table, row }) => {
          const key = where(table, row)
          return { sql: "SELECT * FROM " + table + " WHERE " + key.sql, params: key.params }
        }),
      ])
      for (const index of group.keys()) {
        parts.push(answers[index])
        pointing.push(answers[group.length + index])
      }
    }
    for (const [index, { row, column, pointer, held }] of split.entries()) {
      const pieces = parts[index], [now] = pointing[index]
      if (!now || now[column] !== pointer || !same(now.revision, row.revision) || pieces.length !== Number(pointer.split(":")[2])) return null
      for (const piece of pieces) held?.set(keyOf("core_object_chunks", piece), piece)
      row[column] = pieces.map(piece => piece.data).join("")
    }
    shapes.forEach((item, index) => item.build(rows[index], state))

    // File-server secrets are stored encrypted and used in the clear.
    for (const [node, value] of Object.entries<string>(state.doc.file_secrets ?? {})) {
      const token = await tools.open(parse(value))
      unit.sealed.set(JSON.stringify(token), parse(value))
      state.doc.file_secrets[node] = token
    }
    for (const [name, value] of Object.entries(tools.initial ?? {}))
      if (unit.stored.has(docSection(name)) && state.doc[name] === undefined) state.doc[name] = structuredClone(value)
    unit.current = JSON.stringify(state.doc)
    unit.credentials = state.credentials
    unit.synced = state.jobs
    unit.archives = state.archives
    unit.latestJob = state.latestJob ?? 0
    return unit
  }

  has(section: string) { return this.stored.has(section) || (section.startsWith("under:") && this.prefixes.has(section.slice(6))) }

  archivedDependency(project: string, task: string) {
    if (!this.has("doc:queues")) throw this.miss("doc:queues")
    return this.archives.get(jobKey(project, task))
  }

  /** The caller is known only after authorization. Extend this request with
   * just that owner's intake and trust rows, including the original revisions
   * and the intake lock. The outer unit still commits all changes atomically. */
  async useIntake(owner: string) {
    if (this.intakeOwners.has(owner)) return
    if (!this.tools.scope?.intake || this.has("doc:intake") || this.has("doc:trust"))
      throw this.miss("intake:" + owner)
    const name = "intake:" + owner
    const scoped = await Unit.open(this.store, [name, "intake-trust:" + owner], { ...this.tools, locks: [] })
    this.current = JSON.stringify({ ...JSON.parse(this.current), ...JSON.parse(scoped.doc) })
    for (const [section, rows] of scoped.stored) this.stored.set(section, rows)
    this.locks.set(name, scoped.locks.get(name)!)
    this.intakeOwners.add(owner)
    this.intakeTrustOwners.add(owner)
  }

  useIntakeTrust(owner: string) {
    if (!this.intakeTrustOwners.has(owner)) throw this.miss("intake-trust:" + owner)
  }

  private section(name: string) {
    let held = this.stored.get(name)
    if (!held) this.stored.set(name, held = new Map())
    return held
  }

  /** Whether a credentials key was loaded, alone or under a prefix. */
  private holds(id: string) {
    if (this.stored.has("cred:" + id)) return true
    for (const name of this.prefixes) if (id === name || id.startsWith(name + ":")) return !!this.section("cred:" + id)
    return false
  }

  /** The saved values whose key starts with `name` and a colon, in key order. `own` adds the key `name` itself. */
  list(name: string, own = false) {
    if (![...this.prefixes].some(loaded => loaded === name || name.startsWith(loaded + ":"))) throw this.miss("under:" + name)
    return [...this.credentials].filter(([id, value]) => value !== null && value !== undefined && (id.startsWith(name + ":") || own && id === name))
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, value]) => ({ id, value: structuredClone(value) }))
  }

  /** What was decided depends on how many jobs of this project run. Of two requests that decide so, one commits. */
  hold(project: string) {
    if (!this.stored.has("doc:projects")) throw this.miss("doc:projects")
    this.counted.add(project)
  }

  guardOidcGrant(kind: OidcGrantKind, digest: string) {
    this.spentAuth.push(keyOf("core_oidc_grants", { kind, token_hash: digest }))
  }

  guardAuthFlow(kind: AuthFlowKind, id: string) {
    this.spentAuth.push(keyOf("core_auth_flows", { kind, id }))
  }

  private holdRow(section: string, table: string, keys: Record<string, SqlValue>) {
    const rows = this.stored.get(section)
    if (!rows) throw this.miss(section)
    const id = keyOf(table, keys)
    if (!rows.has(id)) throw new Conflict("revision")
    this.heldRows.add(id)
  }

  holdNode(id: string) { this.holdRow("doc:nodes", "core_nodes", { id }) }

  /** A worker token, node and active claim authorize a model request. */
  holdModelWorker({ node, token, claim }: WorkerModelScope) {
    this.holdNode(node)
    this.holdRow("doc:tokens", "core_node_tokens", { id: token })
    if (claim) this.holdRow("doc:queues", "core_jobs", { project_id: claim.project, task_id: claim.task })
  }

  /**
   * Statements for rows outside the state, written in the same atomic write as the state: all of
   * it is kept, or none. Without a change to the state they are written on their own.
   */
  beside(statements: Statement[]) {
    this.extra.push(...statements)
  }

  /** Fence a write that is authorized by an unchanged, loaded secret. */
  guardSecret(id: string) {
    if (!this.holds(id)) throw this.miss("cred:" + id)
    const row = [...this.section("cred:" + id).entries()].find(([key]) => key.startsWith("core_secrets\0"))?.[1]
    if (!row) throw new Conflict("revision")
    this.beside([{ sql: "UPDATE core_secrets SET revision=revision+1 WHERE key_hash=? AND revision=?",
      params: [row.key_hash, row.revision], requireChanges: 1 }])
  }

  /** Make changes that are kept together or not at all. If `change` throws, the state is as it was before. */
  atomic<T>(change: () => T): T {
    const doc = this.current, changed = this.changed, credentials = new Map(this.credentials), synced = new Map(this.synced)
    const extra = this.extra.length, spent = this.spentAuth.length
    try {
      return change()
    } catch (error) {
      this.current = doc
      this.changed = changed
      this.extra.length = extra
      this.spentAuth.length = spent
      this.credentials = credentials
      this.synced = synced
      throw error
    }
  }

  /**
   * Jobs that sync workers reported, each as its stored JSON text, or null for one that is not
   * stored. All that are not loaded are asked for at once, so a list costs one more run, not one each.
   */
  jobs(ids: string[]) {
    const absent = ids.filter(id => !this.stored.has("sync:" + id)).map(id => this.miss("sync:" + id))
    if (absent.length) throw absent[0]
    return ids.map(id => this.synced.get(id)?.data ?? null)
  }
  /** Replace the stored text of a loaded job. A sync worker creates and removes them, a request only changes one. */
  saveJob(id: string, data: string) {
    const held = this.jobs([id]) && this.synced.get(id)
    if (!held) throw new RangeError("no such synced job: " + id)
    if (held.data === data) return
    this.synced.set(id, { ...held, data })
    this.changed = true
  }

  /** The loaded fields of the fleet document, as JSON. */
  get doc() { return this.current }
  set doc(after: string) {
    if (after !== this.current) this.changed = true
    this.current = after
  }

  /** Wrap a parsed fleet document so that a field whose section was not loaded is refused, not read as empty. */
  guarded<T extends Record<string, any>>(doc: T): T {
    const check = (name: string | symbol) => {
      if (typeof name === "string" && !this.stored.has(docSection(name)) && homeOf("doc " + name)) throw this.miss(docSection(name))
    }
    return new Proxy(doc, {
      get: (target, name, receiver) => (check(name), Reflect.get(target, name, receiver)),
      has: (target, name) => (check(name), Reflect.has(target, name)),
      set: (target, name, value, receiver) => (check(name), Reflect.set(target, name, value, receiver)),
      deleteProperty: (target, name) => (check(name), Reflect.deleteProperty(target, name)),
    })
  }

  /** A credentials value, or null when nothing is saved under the key. */
  get(id: string): any {
    if (!this.holds(id)) throw this.miss("cred:" + id)
    const value = this.credentials.get(id)
    return value === undefined || value === null ? null : structuredClone(value)
  }
  put(id: string, value: unknown) {
    if (!this.holds(id)) throw this.miss("cred:" + id)
    this.credentials.set(id, value === undefined ? null : structuredClone(value))
    this.changed = true
  }
  delete(id: string) { this.put(id, null) }

  /**
   * Write what changed, as one atomic write, and answer how many statements that took. A row that
   * another request changed since it was read fails the whole write with a Conflict, and so does a
   * row that both requests created. A unit commits once.
   */
  async commit() {
    if (this.done) throw new Error("this unit has already committed")
    this.done = true
    if (!this.changed) {
      if (this.extra.length) await this.store.atomic(this.extra)
      return this.extra.length
    }
    const { rows } = await legacyRows({
      tenant: this.tools.tenant, doc: JSON.parse(this.current),
      credentials: Object.fromEntries([...this.credentials].filter(([, value]) => value !== null && value !== undefined)),
      jobs: [...this.synced].map(([id, job]) => ({ id, ...job })),
    }, async value => this.sealed.get(JSON.stringify(value)) ?? this.tools.seal(value))

    const wanted = new Map<string, Map<string, Row>>([...this.stored.keys()].map(section => [section, new Map()]))
    for (const item of rows) {
      if (item.section === "base") continue
      const mine = wanted.get(item.section)
      if (!mine) throw this.miss(item.section)
      // A list row has no lasting key, so it is filed by its place.
      mine.set(LISTS[item.table] ? item.table + "\0\0" + mine.size : keyOf(item.table, item.row), item)
    }

    const now = Date.now(), deletes: Statement[] = [], updates: Statement[] = [], inserts: { table: string, row: Found }[] = []
    const authDeletes = new Map<string, DeleteKey[]>()
    for (const [section, before] of this.stored) {
      const after = wanted.get(section)!, unchanged = new Set<Row>(), touched = new Set<Row>()
      // A row that gains or changes something of its own answers for it: its job, its trust record, the row that points to its parts.
      const touch = (item: Row) => { for (let parent = item.parent; parent; parent = parent.parent) touched.add(parent) }
      // A new job goes behind every job already queued, also one that another request queued a moment ago.
      let place = Math.max(now, this.latestJob + 1)
      for (const [id, saved] of before) if (id.startsWith("core_jobs\0")) place = Math.max(place, Number(saved.created_at) + 1)
      for (const [id, item] of after) {
        const { table, row } = item
        if (LISTS[table]) continue
        const saved = before.get(id), columns = Object.keys(row).filter(column => !KEYS[table].includes(column) && !kept(table).includes(column))
        if (saved && columns.every(column => same(saved[column], row[column]))) { unchanged.add(item); continue }
        touch(item)
        if (!saved) {
          inserts.push({ table, row: table === "core_jobs" ? { ...row, created_at: place++, updated_at: now,
            finished_at: rule("jobArchiveTerminal", String(row.status)) === "true" ? now : null } : row })
          continue
        }
        const key = where(table, row), revised = "revision" in saved
        const finished = table === "core_jobs" && row.status !== saved.status
          ? ",finished_at=" + (rule("jobArchiveTerminal", String(row.status)) === "true" ? now : "NULL") : ""
        const extra = (kept(table).includes("updated_at") ? ",updated_at=" + now : "") + finished + (revised ? ",revision=revision+1" : "")
        updates.push({
          sql: "UPDATE " + table + " SET " + columns.map(column => column + "=?").join(",") + extra + " WHERE " + key.sql + (revised ? " AND revision=?" : ""),
          params: [...columns.map(column => row[column]), ...key.params, ...(revised ? [Number(saved.revision)] : [])],
          requireChanges: revised ? 1 : undefined,
        })
      }
      this.lists(before, after, deletes, inserts, touch)
      for (const item of unchanged) if (item.table === "core_projects" && this.counted.has(String(item.row.id))) touched.add(item)
      for (const item of unchanged) if (this.heldRows.has(keyOf(item.table, item.row))) touched.add(item)
      // Parts, events and the like have no revision of their own. A change to one moves the revision of the row
      // it belongs to, so it fails if that row was changed or deleted in the meantime.
      for (const parent of touched) {
        const saved = before.get(keyOf(parent.table, parent.row))
        if (!saved || !unchanged.has(parent) || !("revision" in saved)) continue
        const key = where(parent.table, parent.row)
        updates.push({
          sql: "UPDATE " + parent.table + " SET revision=revision+1 WHERE " + key.sql + " AND revision=?",
          params: [...key.params, Number(saved.revision)], requireChanges: 1,
        })
      }
      for (const [id, saved] of before) {
        const table = id.slice(0, id.indexOf("\0"))
        if (LISTS[table] || after.has(id)) continue
        const key = where(table, saved), revised = "revision" in saved, spent = this.spentAuth.includes(id)
        const predicate = {
          sql: key.sql + (revised ? " AND revision=?" : "") + (spent ? " AND expires_at>?" : ""),
          params: [...key.params, ...(revised ? [Number(saved.revision)] : []), ...(spent ? [now] : [])],
        }
        const requireChanges = revised || once(table) ? 1 : undefined
        if (requireChanges && AUTH_DELETES.has(table)) {
          const group = authDeletes.get(table) ?? []
          group.push(predicate)
          authDeletes.set(table, group)
        } else deletes.push({ ...predicate, sql: "DELETE FROM " + table + " WHERE " + predicate.sql, requireChanges })
      }
    }

    await this.checkArchiveIDs(inserts)
    const statements = [...deletes, ...this.deletedAuth(authDeletes), ...updates, ...this.inserted(inserts)]
    if (!statements.length) {
      if (this.extra.length) await this.store.atomic(this.extra)
      return this.extra.length
    }
    statements.push(...this.extra)
    const guards = [...this.locks].map(([name, revision]): Statement => {
      if (revision >= 0) return lockGuard(name, revision)
      const insert = "INSERT INTO core_locks (name, revision) VALUES (?, 1)"
      // Both databases report one inserted row. An existing row reports zero on D1 and
      // two on MySQL, so the guard rolls back the batch and retries with a fresh revision.
      const sql = this.store.dialect === "d1" ? insert + " ON CONFLICT(name) DO NOTHING"
        : insert + " ON DUPLICATE KEY UPDATE revision=core_locks.revision+1"
      return { sql, params: [name], requireChanges: 1 }
    })
    await this.store.atomic([...guards, ...statements])
    return guards.length + statements.length
  }

  /** A logout or expiry cleanup can remove many auth rows. Check every key and revision together. */
  private deletedAuth(groups: Map<string, DeleteKey[]>): Statement[] {
    const statements: Statement[] = [], most = Number(rule("storeValues", this.store.dialect))
    for (const [table, predicates] of groups) {
      let clauses: string[] = [], params: SqlValue[] = []
      const flush = () => {
        if (!clauses.length) return
        statements.push({ sql: "DELETE FROM " + table + " WHERE " + clauses.join(" OR "), params, requireChanges: clauses.length })
        clauses = []
        params = []
      }
      for (const predicate of predicates) {
        if (predicate.params.length > most) throw new RangeError("no statement size for " + this.store.dialect)
        if (params.length + predicate.params.length > most) flush()
        clauses.push("(" + predicate.sql + ")")
        params.push(...predicate.params)
      }
      flush()
    }
    return statements
  }

  private async checkArchiveIDs(inserts: { table: string, row: Found }[]) {
    const jobs = inserts.filter(({ table }) => table === "core_jobs").map(({ row }) => row)
    if (!jobs.length) return
    const size = Math.floor(Number(rule("storeValues", this.store.dialect)) / 2)
    for (let start = 0; start < jobs.length; start += size) {
      const part = jobs.slice(start, start + size)
      const taken = await this.store.query("SELECT 1 FROM core_job_archive WHERE " +
        part.map(() => "(project_id=? AND task_id=?)").join(" OR ") + " LIMIT 1",
        part.flatMap(({ project_id, task_id }) => [project_id, task_id]))
      if (taken.length) throw new Conflict("duplicate")
    }
  }

  /** Lists keep what they share with what is stored: rows no longer at the front go, and new rows are added at the end. */
  private lists(before: Map<string, Found>, after: Map<string, Row>, deletes: Statement[], inserts: { table: string, row: Found }[],
    touch: (item: Row) => void) {
    for (const [table, { group, order }] of Object.entries(LISTS)) {
      const label = (row: Found) => group.map(column => row[column]).join("\0")
      const old = new Map<string, Found[]>(), next = new Map<string, Row[]>()
      for (const [id, row] of before) if (id.startsWith(table + "\0")) old.set(label(row), [...old.get(label(row)) ?? [], row])
      for (const item of after.values()) if (item.table === table) next.set(label(item.row), [...next.get(label(item.row)) ?? [], item])
      for (const name of new Set([...old.keys(), ...next.keys()])) {
        const saved = old.get(name) ?? [], items = next.get(name) ?? [], rows = items.map(item => item.row)
        let drop = 0
        while (drop < saved.length && !(saved.length - drop <= rows.length && saved.slice(drop).every((row, index) => same(row.data, rows[index].data)))) drop++
        if (rows.length > saved.length - drop) touch(items[0])
        if (drop) deletes.push({
          sql: "DELETE FROM " + table + " WHERE " + [...group.map(column => column + "=?"), order + "<=?"].join(" AND "),
          params: [...group.map(column => saved[0][column] as SqlValue), saved[drop - 1][order]],
        })
        // A counter column fills itself. An event key carries on after the last one this list has used.
        let key = saved.length ? Number(saved[saved.length - 1].event_key) + 1 : 0
        for (const { id: _, ...row } of rows.slice(saved.length - drop))
          inserts.push({ table, row: order === "event_key" ? { ...row, event_key: String(key++).padStart(EVENT_KEY, "0") } : row })
      }
    }
  }

  /** Rows for one table with the same columns go into one statement, as far as the values fit. */
  private inserted(rows: { table: string, row: Found }[]) {
    // A statement takes only so many bound values, so a longer insert is sent as several. The storeValues rule says how many.
    const statements: Statement[] = [], groups = new Map<string, Found[]>(), values = Number(rule("storeValues", this.store.dialect))
    if (rows.length && !(values >= 1)) throw new RangeError("no statement size for " + this.store.dialect)
    for (const { table, row } of rows) {
      const name = table + "\0" + Object.keys(row).join(",")
      groups.set(name, [...groups.get(name) ?? [], row])
    }
    for (const [name, list] of groups) {
      const [table, columns] = name.split("\0"), width = columns.split(",").length, most = Math.max(1, Math.floor(values / width))
      for (let from = 0; from < list.length; from += most) {
        const batch = list.slice(from, from + most)
        statements.push({
          sql: "INSERT INTO " + table + " (" + columns + ") VALUES " + batch.map(() => "(" + Array(width).fill("?").join(",") + ")").join(","),
          params: batch.flatMap(row => Object.values(row) as SqlValue[]),
        })
      }
    }
    return statements
  }
}
