import { ask, verdict } from "../blasto-policy"
import type { SqlValue, Statement, Store } from "./store"

// The move of the Durable Object's state into the core_ tables. blasto/storage.blasto decides where
// each piece goes (storeHome) and how large one write may be (storeParts). This file only shapes
// the rows. Every record keeps its original JSON in `data`, `value` or `v`.

/** Everything the Durable Object stored, as read from it while it is frozen. */
export type Legacy = {
  /** LICENSE_TENANT_ID, or "owner". */
  tenant: string
  /** The Durable Object's ID, kept for reference. */
  object_id?: string
  /** The fleet document, as Fleet.read() returns it. */
  doc: Record<string, any>
  /** The credentials table: key to parsed value. */
  credentials: Record<string, any>
  workers?: { id: string, seen: string | null, data: string }[]
  jobs?: { id: string, worker: string | null, data: string }[]
  events?: { id: number, job: string, data: string }[]
  pending?: { id: string, worker: string, kind: string, data: string }[]
  /** Direct storage keys: the license, the machine hash and local object parts. */
  kv?: Record<string, any>
}

/** One row to write. `sealed` marks a value encrypted with a fresh nonce, which never compares equal. */
export type Row = { table: string, row: Record<string, SqlValue>, sealed?: boolean }

/** A piece of state with no known home, or two records that claim one key. The move stops. */
export class LegacyUnknown extends Error {
  constructor(readonly source: string, readonly key: string, readonly reason: "unknown" | "duplicate" | "malformed" = "unknown") {
    super(reason + " legacy state: " + source + " " + key)
  }
}

/** The key columns of every table the move writes. */
export const KEYS: Record<string, string[]> = {
  core_meta: ["k"], core_tenants: ["id"], core_users: ["id"], core_owner: ["id"], core_projects: ["id"],
  core_project_shares: ["project_id", "subject"], core_nodes: ["id"], core_node_tokens: ["id"],
  core_jobs: ["project_id", "task_id"], core_job_dependencies: ["project_id", "task_id", "depends_on"],
  core_job_events: ["project_id", "task_id", "event_key"], core_job_tombstones: ["project_id", "task_id"],
  core_sync_workers: ["id"], core_sync_jobs: ["id"], core_sync_events: ["id"], core_worker_commands: ["id"],
  core_sessions: ["sid"], core_api_tokens: ["token_hash"], core_oidc_clients: ["client_id"],
  core_oidc_grants: ["kind", "token_hash"], core_auth_flows: ["kind", "id"], core_sso_links: ["id"],
  core_secrets: ["key_hash"], core_settings: ["scope", "owner_id", "k"], core_trust: ["user_id"],
  core_trust_leases: ["id"], core_audit: ["id"], core_schedules: ["id"], core_schedule_runs: ["schedule_id", "run_key"],
  core_workspaces: ["id"], core_reservations: ["id"], core_checkpoints: ["id"],
  core_checkpoint_heads: ["owner_user_id", "scope_id"], core_objects: ["object_key"],
  core_intake: ["owner_user_id", "kind", "id"], core_licenses: ["tenant_id"], core_usage: ["tenant_id"],
  core_components: ["id"], core_recoveries: ["id"], core_context: ["key_hash"], core_object_chunks: ["object_hash", "part"],
}

/** A value too large for one row is stored as parts in core_object_chunks, with this pointer in its place. */
export const CHUNKS = "chunks:"

type Sizes = { part: number, rows: number, chars: number }
let sizes: Sizes | undefined
const limits = () => sizes ??= verdict<Sizes>("storeParts", {})

const J = (value: unknown) => JSON.stringify(value)
const text = (value: unknown, fallback = "") => typeof value === "string" ? value : value == null ? fallback : String(value)
const opt = (value: unknown) => typeof value === "string" && value ? value : null
const flag = (value: unknown) => value ? 1 : 0
const whole = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null
/** Seconds since the epoch, as the fleet stores most times, to milliseconds. */
const ms = (seconds: unknown) => typeof seconds === "number" && Number.isFinite(seconds) ? Math.round(seconds * 1000) : null
const at = (iso: unknown) => { const time = typeof iso === "string" ? Date.parse(iso) : NaN; return Number.isFinite(time) ? time : null }
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value)
const entries = (value: unknown): [string, any][] => record(value) ? Object.entries(value) : []
const list = (value: unknown): any[] => Array.isArray(value) ? value : []
const owner = (value: any) => text(value?.owner_user_id) || "owner"

export async function sha256(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * Every row the legacy state becomes, in a stable order. `seal` encrypts a file-server secret the
 * way Fleet does. Null credentials are values Core cleared, so they are left behind and listed in
 * `skipped`. Throws LegacyUnknown for a document field, credentials key, storage key or table
 * that has no home.
 */
export async function legacyRows(source: Legacy, seal: (value: unknown) => Promise<unknown>, tables: string[] = []) {
  const rows: Row[] = [], skipped: string[] = [], doc = source.doc ?? {}, tenant = source.tenant || "owner"
  const add = (table: string, row: Record<string, SqlValue>) => { rows.push({ table, row }) }
  const route = (kind: string, key: string) => {
    const home = ask("storeHome", kind + " " + key)
    if (!home) throw new LegacyUnknown(kind, key)
    return home.split(" ")
  }
  const decode = (kind: string, key: string, part: string) => {
    try { return decodeURIComponent(part) } catch { throw new LegacyUnknown(kind, key, "malformed") }
  }
  const meta = (k: string, value: unknown) => add("core_meta", { k, v: J(value) })
  const setting = (scope: string, owner_id: string, k: string, value: unknown) =>
    add("core_settings", { scope, owner_id, k, value: J(value) })
  const users = new Map<string, { user?: any, tenant?: any }>()
  const person = (id: string) => users.get(id) ?? users.set(id, {}).get(id)!
  let audit = 0

  for (const table of tables) route("table", table)
  add("core_tenants", { id: tenant, name: "", data: "{}" })
  if (source.object_id) meta("legacy_object_id", source.object_id)

  // The fleet document.
  for (const [key, value] of Object.entries(doc)) {
    const [home, ...args] = route("doc", key)
    if (value === undefined || value === null) continue
    switch (home) {
      case "meta": meta(args[0], value); break
      case "setting": setting("global", "", args[1], value); break
      case "settings": for (const [id, mine] of entries(value)) setting("user", id, args[0], mine); break
      case "nodes":
        for (const [id, node] of entries(value)) add("core_nodes", {
          id, tenant_id: tenant, owner_user_id: owner(node), role: text(node?.role), revoked: flag(node?.revoked),
          health: opt(node?.health), drained: flag(node?.drained), last_heartbeat: ms(node?.last_heartbeat), data: J(node),
        })
        break
      case "tokens":
        for (const [id, token] of entries(value)) add("core_node_tokens", {
          id, node_id: opt(token?.node_id), owner_user_id: owner(token), token_hash: text(token?.hash), data: J(token),
        })
        break
      case "projects":
        for (const [id, project] of entries(value)) add("core_projects", { id, tenant_id: tenant, owner_user_id: owner(project), data: J(project) })
        break
      case "project_shares":
        // A pending invitation is keyed by NUL and the email address.
        for (const [project_id, shares] of entries(value)) for (const [who, share] of entries(shares)) add("core_project_shares", {
          project_id, subject: who.startsWith("\0") ? "e:" + who.slice(1) : "u:" + who, role: text(share?.role), data: J(share),
        })
        break
      case "reservations":
        for (const [id, hold] of entries(value)) add("core_reservations", {
          id, server_id: text(hold?.server), worker_id: text(hold?.worker), expires_at: ms(hold?.expires) ?? 0, data: J(hold),
        })
        break
      case "recoveries":
        list(value).forEach((event, index) => add("core_recoveries", {
          id: index + 1, node_id: text(event?.node_id), created_at: ms(event?.at) ?? 0, data: J(event),
        }))
        break
      case "tombstones":
        for (const [id, stone] of entries(value)) {
          const cut = id.indexOf("/")
          if (cut < 0) throw new LegacyUnknown("doc", "tombstones/" + id, "malformed")
          add("core_job_tombstones", {
            project_id: id.slice(0, cut), task_id: id.slice(cut + 1), owner_user_id: owner(stone), expires_at: whole(stone?.expires) ?? 0, data: J(stone),
          })
        }
        break
      case "file_secrets":
        for (const [node, token] of entries(value)) {
          const original_key = "file_secret:" + node
          rows.push({ sealed: true, table: "core_secrets", row: {
            key_hash: await sha256(original_key), original_key, kind: "file_secret", owner_user_id: null, value: J(await seal(token)), expires_at: null,
          } })
        }
        break
      case "free_premium_usage":
        for (const [tenant_id, usage] of entries(value)) add("core_usage", { tenant_id, data: J(usage) })
        break
      case "tenant_users":
        for (const [id, member] of entries(value)) person(id).tenant = member
        break
      case "trust":
        for (const [id, saved] of entries(value)) {
          if (!id.startsWith("u:") || !record(saved)) throw new LegacyUnknown("doc", "trust/" + id, "malformed")
          const user_id = id.slice(2), { leases, audit: events, ...rest } = saved
          add("core_trust", { user_id, data: J(rest) })
          for (const lease of list(leases)) add("core_trust_leases", {
            id: text(lease?.id), user_id, digest: text(lease?.digest), expires_at: ms(lease?.expires_at), revoked: flag(lease?.revoked), data: J(lease),
          })
          for (const event of list(events)) add("core_audit", { id: ++audit, user_id, kind: "trust", created_at: at(event?.at) ?? 0, data: J(event) })
        }
        break
      case "schedules":
        for (const [id, schedule] of entries(value)) add("core_schedules", {
          id, owner_user_id: owner(schedule), project_id: text(schedule?.project, "default"), status: text(schedule?.status),
          next_run_at: at(schedule?.next_run_at), lease_owner: null, lease_until: null, data: J(schedule),
        })
        break
      case "schedule_runs":
        for (const [schedule_id, runs] of entries(value)) list(runs).forEach((run, index) => add("core_schedule_runs", {
          schedule_id, run_key: text(run?.run_id) || "legacy:" + index, created_at: at(run?.started_at) ?? 0, data: J(run),
        }))
        break
      case "intake":
        for (const [id, saved] of entries(value)) {
          if (id !== "intake" && !id.startsWith("intake:")) throw new LegacyUnknown("doc", "intake/" + id, "malformed")
          const owner_user_id = id === "intake" ? "owner" : decode("doc", "intake/" + id, id.slice(7))
          const { settings, store, ...rest } = record(saved) ? saved : {} as Record<string, any>
          const { rows: seen, ...counters } = record(store) ? store : {} as Record<string, any>
          const keep = (kind: string, key: string, created_at: number, data: unknown) =>
            add("core_intake", { owner_user_id, kind, id: key, created_at, data: J(data) })
          if (settings !== undefined) keep("settings", "", 0, settings)
          list(seen).forEach((row, index) => keep("row", text(row?.event?.fingerprint) || "legacy:" + index, whole(row?.stats?.first_seen) ?? 0, row))
          // The task, triage and hit times, and anything else the store or the entry holds.
          for (const [kind, data] of Object.entries(counters)) keep("store", kind, 0, data)
          for (const [kind, data] of Object.entries(rest)) keep("entry", kind, 0, data)
        }
        break
      // Jobs and workspaces each come from two fields, handled together below.
      case "queues": case "jobs": case "workspaces": case "workspaceHomes": break
      default: throw new LegacyUnknown("doc", key)
    }
  }

  // Jobs, in queue order. A document from before projects kept them in `jobs`.
  const queues = new Map<string, [string, any][]>(entries(doc.queues).map(([project, jobs]) => [project, entries(jobs)]))
  const old = entries(doc.jobs).filter(([task]) => !queues.get("default")?.some(([id]) => id === task))
  if (old.length) queues.set("default", [...queues.get("default") ?? [], ...old])
  let position = 0
  for (const [project_id, jobs] of queues) for (const [task_id, job] of jobs) {
    if (!record(job)) throw new LegacyUnknown("doc", "queues/" + project_id + "/" + task_id, "malformed")
    const events = Array.isArray(job.events) ? job.events : undefined
    const body = events ? { ...job, events: undefined } : job
    add("core_jobs", {
      project_id, task_id, tenant_id: tenant, owner_user_id: owner(job), status: text(job.status), node_id: opt(job.node_id),
      lease_id: opt(job.lease_id), lease_expires_at: ms(job.lease_expires_at),
      // The fleet kept no times for a job. Its place in the queue keeps the order, ahead of every new job.
      created_at: position++, updated_at: 0, finished_at: null, data: J(body),
    })
    // The list stays in `data`. These rows only index it.
    for (const needs of new Set(list(job.depends_on).filter(item => typeof item === "string")))
      add("core_job_dependencies", { project_id, task_id, depends_on: needs })
    events?.forEach((event, index) => add("core_job_events", {
      project_id, task_id, lease_id: opt(job.lease_id), event_key: String(index).padStart(6, "0"), created_at: 0, data: J(event),
    }))
  }

  // Workspaces and where each one lives. A home can outlast its workspace, and an old document
  // kept the home in place of the workspace.
  const homes = new Map<string, any>(entries(doc.workspaceHomes))
  for (const [id, space] of entries(doc.workspaces)) if (typeof space === "string" && !homes.has(id)) homes.set(id, space)
  for (const [id, space] of entries(doc.workspaces)) if (record(space)) {
    add("core_workspaces", { id, owner_user_id: owner(space), home_node_id: opt(homes.get(id)), data: J(space) })
    homes.delete(id)
  }
  for (const [id, node] of homes) add("core_workspaces", { id, owner_user_id: "", home_node_id: opt(node), data: "null" })

  // The credentials table.
  for (const [key, value] of Object.entries(source.credentials ?? {})) {
    if (value === undefined || value === null) { skipped.push(key); continue }
    const [home, ...args] = route("cred", key)
    switch (home) {
      case "meta": meta(args[0], value); break
      case "setting": args[0] === "owner" ? setting("user", "owner", args[1], value) : setting("global", "", args[1], value); break
      case "settings": for (const [id, mine] of entries(value)) setting("user", id, args[0], mine); break
      case "component": add("core_components", { id: args[0], expires_at: null, data: J(value) }); break
      case "vcs": {
        const rest = key.slice(4), cut = rest.lastIndexOf(":")
        setting("user", cut < 0 ? "owner" : decode("cred", key, rest.slice(cut + 1)), "vcs:" + (cut < 0 ? rest : rest.slice(0, cut)), value)
        break
      }
      case "owner":
        add("core_owner", { id: 1, data: J(value) })
        if (opt(value.token)) add("core_api_tokens", { token_hash: value.token, user_id: "owner", data: "{}" })
        break
      case "users":
        for (const [id, user] of entries(value)) {
          person(id).user = user
          if (opt(user?.token)) add("core_api_tokens", { token_hash: user.token, user_id: id, data: J({ surface: user.token_surface ?? null }) })
        }
        break
      case "idp_sessions":
        for (const [sid, session] of entries(value)) add("core_sessions", {
          sid, user_id: text(session?.user_id), sso_key: opt(session?.sso), expires_at: ms(session?.expires) ?? 0,
          revoked: flag(session?.revoked), data: J(session),
        })
        break
      case "idp_refresh": case "idp_codes":
        for (const [token_hash, grant] of entries(value)) add("core_oidc_grants", {
          kind: home === "idp_codes" ? "code" : "refresh", token_hash, sid: text(grant?.sid), client_id: text(grant?.client_id),
          expires_at: ms(grant?.expires) ?? 0, data: J(grant),
        })
        break
      case "idp_clients":
        for (const [client_id, client] of entries(value)) add("core_oidc_clients", { client_id, data: J(client) })
        break
      case "flows":
        for (const [id, flow] of entries(value)) add("core_auth_flows", {
          kind: args[0], id, user_id: opt(flow?.user) ?? opt(flow?.user_id), expires_at: ms(flow?.expires), data: J(flow),
        })
        break
      // The one GitHub sign-in in progress. Its expiry is already in milliseconds.
      case "flow": add("core_auth_flows", { kind: args[0], id: "", user_id: null, expires_at: whole(value.expires), data: J(value) }); break
      case "sso_links":
        for (const [id, link] of entries(value)) add("core_sso_links", { id, user_id: text(link?.user), data: J(link) })
        break
      case "sso_audit":
        for (const event of list(value)) add("core_audit", { id: ++audit, user_id: "", kind: "sso", created_at: ms(event?.time) ?? 0, data: J(event) })
        break
      case "secret": {
        // The original key is kept whole: remote desktop state is encrypted with its key name.
        const [kind, mode] = args
        let who: string | null = null, expires: number | null = null
        if (mode === "owner") who = "owner"
        else if (mode === "connectors" || mode === "workers_ai")
          who = key.length > mode.length ? decode("cred", key, key.slice(mode.length + 1)) : "owner"
        else if (mode === "ai_key:user:") {
          const rest = key.slice(mode.length), cut = rest.indexOf(":")
          who = cut < 0 ? "owner" : decode("cred", key, rest.slice(cut + 1))
        } else if (mode === "remote-user:") who = decode("cred", key, key.slice(mode.length).split(":")[0])
        if (kind === "connect") who = owner(value)
        if (kind === "connect" || kind === "oauth_state") expires = whole(value.expires)
        add("core_secrets", { key_hash: await sha256(key), original_key: key, kind, owner_user_id: who, value: J(value), expires_at: expires })
        break
      }
      case "context": {
        let who: string | null = null, expires: number | null = null
        if (key === "system_context") who = "owner"
        else if (key.startsWith("system_context:")) who = decode("cred", key, key.slice(15))
        else if (key.startsWith("memory_import_preview:")) {
          const parts = key.split(":")
          who = parts.length > 3 ? decode("cred", key, parts[3]) : "owner"
          expires = at(value.expires_at)
        }
        add("core_context", { key_hash: await sha256(key), original_key: key, owner_user_id: who, expires_at: expires, data: J(value) })
        break
      }
      case "checkpoint": {
        const rest = key.slice(args[0].length), mine = args[0] === "checkpoint:", cut = mine ? -1 : rest.indexOf(":")
        if (!mine && cut < 0) throw new LegacyUnknown("cred", key, "malformed")
        const owner_user_id = mine ? "owner" : decode("cred", key, rest.slice(0, cut)), scope_id = rest.slice(cut + 1)
        const id = text(value.id) || "legacy:" + await sha256(key)
        add("core_checkpoints", {
          id, owner_user_id, scope_id, created_at: ms(value.record?.saved_at) ?? 0, object_key: opt(value.record?.object_key), data: J(value),
        })
        add("core_checkpoint_heads", { owner_user_id, scope_id, checkpoint_id: id })
        break
      }
      default: throw new LegacyUnknown("cred", key)
    }
  }

  for (const [id, { user, tenant: member }] of users) add("core_users", {
    id, tenant_id: tenant, username: opt(user?.username), email: opt(user?.email) ?? opt(member?.email),
    active: user?.active === false ? 0 : 1, data: J({ user, tenant: member }),
  })

  // The tables workers sync into, as they are.
  for (const worker of source.workers ?? []) add("core_sync_workers", { id: worker.id, seen: text(worker.seen), data: worker.data })
  for (const job of source.jobs ?? []) {
    let data: any
    try { data = JSON.parse(job.data) } catch { throw new LegacyUnknown("table", "jobs/" + job.id, "malformed") }
    const cut = job.id.indexOf("/")
    add("core_sync_jobs", {
      id: job.id, project_id: cut < 0 ? "default" : job.id.slice(0, cut), worker_id: text(job.worker), owner_user_id: owner(data), data: job.data,
    })
  }
  for (const event of source.events ?? []) add("core_sync_events", { id: event.id, job_id: event.job, data: event.data })
  // Written in their old order, which the new counter keeps.
  for (const item of source.pending ?? []) add("core_worker_commands", { id: item.id, worker_id: item.worker, kind: item.kind, data: item.data })

  // Direct storage: the license and the parts of locally stored objects.
  const kv = source.kv ?? {}, objects = new Map<string, [number, string][]>()
  for (const [key, value] of Object.entries(kv)) {
    if (route("kv", key)[0] !== "object") continue
    const cut = key.lastIndexOf(":"), part = Number(key.slice(cut + 1))
    if (cut < 7 || !Number.isInteger(part) || typeof value !== "string") throw new LegacyUnknown("kv", key, "malformed")
    const name = key.slice(7, cut)
    objects.set(name, [...objects.get(name) ?? [], [part, value]])
  }
  if (kv["blasto-license"] != null || kv["machine-hash"] != null)
    add("core_licenses", { tenant_id: tenant, machine_hash: opt(kv["machine-hash"]), data: J(kv["blasto-license"] ?? null) })
  for (const [object_key, parts] of objects) {
    parts.sort((a, b) => a[0] - b[0])
    const body = parts.map(part => part[1]).join(""), object_hash = await sha256("object:" + object_key)
    // Each character of a stored object is one byte.
    add("core_objects", { object_key, backend: "local", size_bytes: body.length, sha256: await sha256(body), created_at: 0 })
    parts.forEach(([, data], part) => add("core_object_chunks", { object_hash, part, data }))
  }

  // Split what is too large for one value, then refuse two records with one key.
  const { part } = limits(), seen = new Set<string>(), fitted: Row[] = []
  for (const item of rows) {
    const keys = KEYS[item.table], id = keys.map(key => item.row[key]).join("\0")
    if (seen.has(item.table + "\0" + id)) throw new LegacyUnknown(item.table, id.replaceAll("\0", " "), "duplicate")
    seen.add(item.table + "\0" + id)
    fitted.push(item)
    for (const column of ["data", "value", "v"]) {
      const value = item.row[column]
      if (item.table === "core_object_chunks" || typeof value !== "string" || value.length <= part) continue
      const object_hash = await sha256("row:" + item.table + ":" + column + ":" + id), count = Math.ceil(value.length / part)
      for (let index = 0; index < count; index++)
        fitted.push({ table: "core_object_chunks", row: { object_hash, part: index, data: value.slice(index * part, (index + 1) * part) } })
      item.row[column] = CHUNKS + object_hash + ":" + count
    }
  }
  return { rows: fitted, skipped }
}

const where = (table: string, row: Record<string, SqlValue>) =>
  ({ sql: KEYS[table].map(key => key + "=?").join(" AND "), params: KEYS[table].map(key => row[key]) })

/**
 * Write rows `from` up to `from + count`, in order, and answer where to continue. Each row replaces
 * the one with its key, so a stopped move can start again from any earlier point.
 */
export async function legacyWrite(store: Store, rows: Row[], from = 0, count = rows.length) {
  const { rows: most, chars: room } = limits(), end = Math.min(rows.length, from + count)
  let batch: Statement[] = [], size = 0, next = from
  const send = async () => {
    if (batch.length) await store.atomic(batch)
    batch = [], size = 0
  }
  for (; next < end; next++) {
    const { table, row } = rows[next], columns = Object.keys(row), key = where(table, row)
    const length = Object.values(row).reduce((sum: number, value) => sum + (typeof value === "string" ? value.length : 8), 0)
    if (batch.length && (batch.length >= most * 2 || size + length > room)) await send()
    batch.push({ sql: "DELETE FROM " + table + " WHERE " + key.sql, params: key.params })
    batch.push({
      sql: "INSERT INTO " + table + " (" + columns.join(",") + ") VALUES (" + columns.map(() => "?").join(",") + ")",
      params: Object.values(row),
    })
    size += length
  }
  await send()
  return { next, total: rows.length, done: next >= rows.length }
}

/** Compare rows `from` up to `from + count` with what is stored. Answers the rows that are missing or differ. */
export async function legacyCheck(store: Store, rows: Row[], from = 0, count = rows.length) {
  const { rows: most } = limits(), end = Math.min(rows.length, from + count), wrong: { table: string, key: SqlValue[] }[] = []
  for (let start = from; start < end; start += most * 2) {
    const slice = rows.slice(start, Math.min(end, start + most * 2))
    const found = await store.atomic(slice.map(({ table, row }) => {
      const key = where(table, row)
      return { sql: "SELECT * FROM " + table + " WHERE " + key.sql, params: key.params }
    }))
    slice.forEach(({ table, row, sealed }, index) => {
      const saved = found[index].rows[0]
      const same = !!saved && Object.entries(row).every(([column, value]) =>
        sealed && column === "value" || (value === null ? saved[column] === null : saved[column] !== null && String(saved[column]) === String(value)))
      if (!same) wrong.push({ table, key: KEYS[table].map(key => row[key]) })
    })
  }
  return { next: end, total: rows.length, done: end >= rows.length, wrong }
}

/** How many rows each table should hold after the move, beside how many it holds. */
export async function legacyCounts(store: Store, rows: Row[]) {
  const expected: Record<string, number> = {}
  for (const { table } of rows) expected[table] = (expected[table] ?? 0) + 1
  const tables = Object.keys(KEYS)
  const found = await store.atomic(tables.map(table => ({ sql: "SELECT COUNT(*) AS n FROM " + table })))
  return tables.map((table, index) => ({ table, expected: expected[table] ?? 0, stored: Number(found[index].rows[0]?.n ?? 0) }))
}
