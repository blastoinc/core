// Core's request handler on the database: one request, its own state, one write at the end.
import { Access } from "../access"
import { decide } from "../blasto-policy"
import { hash } from "../auth"
import { BrowserSessions, browserFrames } from "../browser"
import { ComponentUpdates } from "../component_updates"
import { Hub } from "../connectors"
import { CoreService, type Host, type WorkspaceExecution } from "../core_service"
import { notifier } from "../email"
import type { Fleet } from "../fleet"
import type { Env } from "../index"
import type { Language } from "../languages"
import { Licensing } from "../licensing"
import { Remote } from "../remote_desktop"
import { StackUpdates } from "../stack_updates"
import { Updater } from "../update"
import { databaseComponents, databaseComponentStore } from "./component_updates"
import { drain, queued, renewFirst, type Effect } from "./outbox"
import { remoteFrames } from "./remote_frames"
import { remoteFrameObjects } from "./remote_frame_objects"
import { workOn } from "./request"
import { requestEffects, RequestEffectChanged } from "./request_effects"
import { MOVED, serves } from "./serve"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, storageFailure, upsert, type Statement, type Store } from "./store"
import { stopSynced } from "./trust_stops"
import { NotLoaded } from "./unit"
import { finishWorkspaceExecution } from "./workspace_execution"

type Refusal = { error?: StorageUnavailable }

/** What the Durable Object keeps beside its tables and the handler still reads: the license record and the machine it was activated on. */
function licenseKeys(store: Store, tenant: string, later: (what: string) => never) {
  const column = (key: string) => key === "blasto-license" ? "data" : key === "machine-hash" ? "machine_hash" : later("the stored value " + key)
  return {
    async get(key: string) {
      const name = column(key), [row] = await store.query("SELECT machine_hash, data FROM core_licenses WHERE tenant_id=?", [tenant])
      if (!row) return undefined
      return (name === "data" ? JSON.parse(String(row.data)) : row.machine_hash) ?? undefined
    },
    /** The statements that save a value. */
    saving(key: string, value: unknown): Statement[] {
      const name = column(key)
      return [
        insertIfAbsent(store.dialect, "core_licenses", ["tenant_id"], { tenant_id: tenant, machine_hash: null, data: "null" }),
        { sql: "UPDATE core_licenses SET " + name + "=?, revision=revision+1 WHERE tenant_id=?",
          params: [name === "data" ? JSON.stringify(value) : String(value), tenant] },
      ]
    },
    async put(key: string, value: unknown) {
      await store.atomic(this.saving(key, value))
    },
  }
}

// The text an agent is writing lives in core_job_live between a worker's heartbeat and the next read of its job.
// It is no part of the job: it is replaced with every heartbeat and gone when the lease is.

/** What the workers of the job named in `path` last reported for its lease, by worker and lease. */
async function liveText(store: Store, path: string) {
  const heard = new Map<string, Record<string, string>>()
  const rows = await store.query("SELECT j.node_id, l.lease_id, l.partial FROM core_job_live l JOIN core_jobs j " +
    "ON j.project_id=l.project_id AND j.task_id=l.task_id AND j.lease_id=l.lease_id WHERE l.task_id=? AND j.status='running'",
    [decodeURIComponent(path.split("/")[3] ?? "")])
  for (const row of rows) heard.set(String(row.node_id), { ...heard.get(String(row.node_id)), [String(row.lease_id)]: String(row.partial) })
  return heard
}

/** Keep what the heartbeat of the worker named in `path` reported, in place of what its last one did. */
async function keepLiveText(store: Store, path: string, fleet: Fleet) {
  const node = path.split("/")[3] ?? "", heard = fleet.heard(node)
  if (!heard) return
  const jobs = await store.query("SELECT project_id, task_id, lease_id FROM core_jobs WHERE node_id=? AND status='running'", [node])
  const now = Date.now(), statements = jobs.map(({ project_id, task_id, lease_id }): Statement => heard[String(lease_id)]
    ? upsert(store.dialect, "core_job_live", ["project_id", "task_id"], { project_id, task_id, lease_id, partial: heard[String(lease_id)], updated_at: now })
    : { sql: "DELETE FROM core_job_live WHERE project_id=? AND task_id=?", params: [project_id, task_id] })
  if (statements.length) await store.atomic(statements)
}

/** An object that refuses every member it was not given. A part of Core that has not moved fails closed. */
function only<T extends object>(given: object, later: (what: string) => never, what: string): T {
  return new Proxy(given as T, {
    get: (target, name, receiver) => typeof name === "symbol" || name in target ? Reflect.get(target, name, receiver) : later(what + "." + name),
    set: (target, name, value, receiver) => typeof name !== "symbol" && name in target ? Reflect.set(target, name, value, receiver) : later(what + "." + String(name)),
  })
}

/** A worker gets tokens that still work. The providers are asked before the request, so that a second run of it does not ask again. */
async function renewSecrets(request: Request, env: Env, body?: ArrayBuffer) {
  const auth = request.headers.get("Authorization") ?? "", token = auth.startsWith("Bearer ") ? auth.slice(7) : ""
  let asked: unknown
  // The handler answers a body it cannot read.
  try { asked = JSON.parse(new TextDecoder().decode(body)) } catch { return }
  if (!token || !asked || typeof asked !== "object") return
  const digest = await hash(token)
  await renewFirst(env, new URL(request.url).origin, fleet => fleet.claimOwner(token, digest, asked))
}

/**
 * Answer one request from the database. `kind` is the route, as the storeRoute rule names it.
 *
 * The handler runs as one piece of work on the request's own state. If it reaches for state that
 * was not loaded, or loses a race at the write, it runs again, so everything it does besides
 * changing that state must be safe to repeat. That holds for the routes storeRoute lets through:
 * the license is checked once for the request, the machine a worker registers on is written with
 * the registration, and what reaches outside Core (an email, a renewal of OAuth tokens) is queued
 * in the outbox with the change and done after it. A part of Core that has not moved refuses its first use, the request
 * answers 503 and nothing is written.
 */
async function respond(request: Request, env: Env, exec: ExecutionContext, kind: string,
    acceptWorkspace?: (execution: WorkspaceExecution) => void, effects?: ReturnType<typeof requestEffects>, frames?: ReturnType<typeof remoteFrameObjects>): Promise<Response> {
  const body = request.body ? await request.arrayBuffer() : undefined
  if (kind === "secrets") await renewSecrets(request, env, body)
  const store = await openStore(env)
  try {
    const refusal: Refusal = {}
    const later = (what: string): never => {
      throw refusal.error ??= new StorageUnavailable(what + " is not answered from the database yet")
    }
    const keys = licenseKeys(store, env.LICENSE_TENANT_ID?.trim() || "owner", later), path = new URL(request.url).pathname
    const storage = only<DurableObjectStorage>({ get: (key: string) => keys.get(key), put: (key: string, value: unknown) => keys.put(key, value) }, later, "storage")
    // One for the whole request, and one verdict: a second run does not ask Blasto Admin again.
    const licensing = new Licensing(env, storage, true)
    const heard = kind === "job" ? await liveText(store, path) : undefined
    const mark = kind === "remote" ? (await store.query("SELECT v FROM core_meta WHERE k=?", [MOVED]))[0] : undefined
    const remoteId = mark ? String(JSON.parse(String(mark.v)).object_id ?? "") : ""
    let changed = new Set<string>(), last: Fleet | undefined, queue: string[] = []
    const workspace = { execution: undefined as WorkspaceExecution | undefined }
    const ticket = crypto.randomUUID()
    const response = await workOn(store, env, "route:" + kind, async (fleet, unit) => {
      refusal.error = undefined
      workspace.execution = undefined
      for (const [node, partials] of heard ?? []) fleet.hear(node, partials)
      const projects = new Set<string>(), staged = new Map<string, unknown>(), waiting: string[] = []
      // Work for the outbox. Its row is written with what this run changes, and a run that is thrown away queues nothing.
      const afterwards = (effect: Effect, key: string) => {
        const { id, statement } = queued(store.dialect, effect, key)
        unit.beside([statement])
        waiting.push(id)
      }
      const host = only<Host>({
        env, fleet, licensing, access: new Access(fleet), databaseChecked: true, claimingOwner: false, ready: true,
        propagateStorageErrors: true,
        ...(kind === "remote" ? { remote: new Remote(fleet, env, remoteId, remoteFrames(store, unit, frames), effects!.run) } : {}),
        ...(["browser", "browser-stream"].includes(kind) ? { browser: new BrowserSessions(fleet) } : {}),
        ...(kind === "stack-update" ? { stack: new StackUpdates(fleet) } : {}),
        ...(kind === "update-read" ? { updater: new Updater(env, fleet, effects!.run) } : {}),
        ...(kind === "update-write" ? { startUpdate: async (current: string, lang: Language) => {
          const token = fleet.connections().github("default")?.env.GITHUB_TOKEN
          const fingerprint = await hash(JSON.stringify([current, token, lang]))
          const result = await effects!.run("update-start", fingerprint, async () => {
            const storage = databaseComponentStore(env, () => new Conflict("revision"))
            const response = await new Updater(env, fleet, undefined, storage, () => token).handle(new URL(request.url), "POST", true, lang)
            return { status: response.status, body: await response.json() }
          })
          return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } })
        } } : {}),
        ...(kind === "component-read" ? { componentUpdates: () => new ComponentUpdates(fleet, JSON.parse(env.BLASTO_UPDATE_ADAPTERS || "{}")) } : {}),
        ...(kind === "component-write" ? { componentOperation: async (path: string, body: Record<string, unknown>, current: string) => {
          const fingerprint = await hash(JSON.stringify([current, path, body]))
          return effects!.run("component-update", fingerprint, () => databaseComponents(env).handle("POST", path, body))
        } } : {}),
        ...(kind === "trust" ? { stopSynced: (owner: string, stop: Record<string, string>) => stopSynced(store, unit, owner, stop) } : {}),
        ...(acceptWorkspace ? { deferWorkspace: (execution: WorkspaceExecution) => {
          const { record, current } = execution
          if (!fleet.finishCommand(record.workspace_id, record.id, { status: "running" }, current))
            throw refusal.error ??= new StorageUnavailable("workspace command could not start")
          workspace.execution = execution
        } } : {}),
        ctx: only<DurableObjectState>({
          waitUntil: (promise: Promise<unknown>) => exec.waitUntil(promise),
          // What the handler saves here is written with the state it changed, or not at all.
          storage: only<DurableObjectStorage>({
            get: async (key: string) => staged.has(key) ? staged.get(key) : keys.get(key),
            put: async (key: string, value: unknown) => { unit.beside(keys.saving(key, value)); staged.set(key, value) },
            transactionSync: <T>(change: () => T) => unit.atomic(change),
          }, later, "storage"),
        }, later, "ctx"),
        initialize: () => fleet.initialize(),
        // The cron does what the alarm did, so nothing is scheduled from here.
        scheduleAlarm: async () => {},
        wakeSchedules: async () => {},
        broadcast: (project?: string) => { projects.add(project ?? "*") },
        notify: notifier(env, () => {}, undefined, async (to, kind, message) =>
          (afterwards({ topic: "email", payload: { to, kind, message } }, "email:" + ticket + ":" + waiting.length), true)),
        // The accounts as they are saved. What was due has been renewed before this request reads them.
        ...(kind === "secrets" ? { hub: only<Hub>({ github: (user: string) => new Hub(fleet, env).github(user) }, later, "hub") } : {}),
        // One renewal waits for a user at a time.
        renewOAuth: (origin: string, user: string) => kind === "secrets" ? undefined : afterwards({ topic: "oauth", payload: { origin, user } }, "oauth:" + user),
      }, later, "host")
      const answer = await new CoreService(host).respond(new Request(request.url, { method: request.method, headers: request.headers, body: body?.slice(0) }))
      // The handler turned the refusal into an answer. What it changed before that is not kept.
      if (refusal.error) throw refusal.error
      changed = projects
      queue = waiting
      last = fleet
      return answer
    })
    // Start on the queued work now. What does not get done here is found by the clock.
    if (queue.length) exec.waitUntil(drain(env, queue).catch(error => console.error("outbox", String(error))))
    if (response.ok && workspace.execution) acceptWorkspace?.(workspace.execution)
    // A heartbeat that is lost costs one update of the text, not the lease it renewed.
    if (kind === "heartbeat" && last) await keepLiveText(store, path, last).catch(error => console.error("live text", String(error)))
    // Readers that follow a project look for this mark. A mark that is lost costs them one update, not the change.
    for (const project_id of changed)
      await store.atomic([insertIfAbsent(store.dialect, "core_changes", ["project_id"], { project_id, revision: 0 }),
        { sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id=?", params: [project_id] }]).catch(error => console.error("change mark", String(error)))
    return response
  } finally {
    await store.close()
  }
}

/**
 * Answer a request while the database holds Core's data. `object` reaches the Durable Object while
 * it still exists: only the steps of the move go there, also when the database cannot be served
 * (`down`), since they are the way back. A route that has not moved answers 503.
 */
export async function direct(request: Request, env: Env, exec: ExecutionContext, object?: (request: Request) => Promise<Response>,
                             down?: StorageUnavailable): Promise<Response> {
  const url = new URL(request.url)
  const kind = decide("storeRoute", { method: request.method, path: url.pathname,
    waits: url.searchParams.has("wait") || url.searchParams.has("after") })
  if (kind === "move" && object) return object(request)
  if (down) return storageFailure(down)
  if (kind === "later" || kind === "move") return storageFailure(new StorageUnavailable(request.method + " " + url.pathname + " is not answered from the database yet"))
  try {
    if (["update-read", "update-write", "component-write", "remote"].includes(kind)) {
      const effects = requestEffects()
      const frames = kind === "remote" && env.STORAGE_BUCKET ? remoteFrameObjects(env.STORAGE_BUCKET, effects.run) : undefined
      return await effects.respond(() => respond(request.clone(), env, exec, kind, undefined, effects, frames))
    }
    if (kind === "browser-stream" && url.searchParams.get("format") === "sse") {
      url.searchParams.delete("format")
      const read = () => respond(new Request(url, { headers: request.headers, signal: request.signal }), env, exec, kind)
      const first = await read()
      if (!first.ok) return first
      let buffered: Response | undefined = first
      return browserFrames(async () => {
        if (request.signal.aborted) return null
        if (await serves(env) !== "database") return null
        const frame = buffered ?? await read()
        buffered = undefined
        return frame.ok ? frame.json<Record<string, unknown>>() : null
      })
    }
    if (kind === "workspaces") {
      const accepted = { execution: undefined as WorkspaceExecution | undefined }
      const response = await respond(request, env, exec, kind, execution => { accepted.execution = execution })
      return accepted.execution ? await finishWorkspaceExecution(env, accepted.execution) : response
    }
    return await respond(request, env, exec, kind)
  } catch (error) {
    if (error instanceof RequestEffectChanged) return storageFailure(new Conflict("revision"))
    if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
    // State the request could not be given: the rule that widens what is loaded said stop.
    if (error instanceof NotLoaded) return storageFailure(new StorageUnavailable(error.message, error))
    throw error
  }
}
