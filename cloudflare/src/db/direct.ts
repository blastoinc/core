// Core's request handler on the database: one request, its own state, one write at the end.
import { Access } from "../access"
import { decide, holds, verdict } from "../blasto-policy"
import { cookie, hash, type Session } from "../auth"
import { Hub } from "../connectors"
import { CoreService, syncedJobResponse, type Heartbeat, type Host, type Job } from "../core_service"
import { failure } from "../contract"
import { notifier, type MailState, type Notify } from "../email"
import { jobTombstone, type Fleet } from "../fleet"
import type { Env } from "../index"
import { Licensing } from "../licensing"
import { resolveLanguage, type Language } from "../languages"
import { authEffects } from "./auth_effects"
import { dashboard } from "./dashboard"
import { changeMarkers, projectEvents } from "./dashboard_events"
import { projectExists } from "./dashboard_rows"
import { databaseGithubBrowser } from "./github_browser"
import { introspectFromStore } from "./identity"
import { readJobDetail } from "./job_detail"
import { DirectJobWaits } from "./job_waits"
import { drain, outboxFor, renewFirst, type Effect } from "./outbox"
import { workOn } from "./request"
import { databaseSso } from "./sso"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, storageFailure, type Statement, type Store } from "./store"
import { syncHeartbeat } from "./sync_service"
import { NotLoaded } from "./unit"

type Refusal = { error?: StorageUnavailable }
const jobWaits = new DirectJobWaits(poll => Number(decide("dashboardTiming", { route: "job", poll })))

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

/** Keep what the heartbeat of the worker named in `path` reported, in place of what its last one did. */
async function keepLiveText(store: Store, path: string, fleet: Fleet) {
  const node = path.split("/")[3] ?? "", heard = fleet.heard(node)
  if (!heard) return
  const jobs = await store.query("SELECT project_id, task_id, lease_id FROM core_jobs WHERE node_id=? AND status='running'", [node])
  const now = Date.now(), statements = jobs.map(({ project_id, task_id, lease_id }): Statement => {
    const partial = heard[String(lease_id)]
    if (!partial) return { sql: "DELETE FROM core_job_live WHERE project_id=? AND task_id=? AND lease_id=?", params: [project_id, task_id, lease_id] }
    const insert = "INSERT INTO core_job_live (project_id,task_id,lease_id,partial,updated_at) VALUES (?,?,?,?,?)"
    const sql = store.dialect === "mysql"
      ? insert + " AS incoming ON DUPLICATE KEY UPDATE " +
        "revision=core_job_live.revision+(core_job_live.lease_id<>incoming.lease_id OR core_job_live.partial<>incoming.partial)," +
        "updated_at=incoming.updated_at,lease_id=incoming.lease_id,partial=incoming.partial"
      : insert + " ON CONFLICT(project_id,task_id) DO UPDATE SET " +
        "revision=core_job_live.revision+(core_job_live.lease_id<>excluded.lease_id OR core_job_live.partial<>excluded.partial)," +
        "updated_at=excluded.updated_at,lease_id=excluded.lease_id,partial=excluded.partial"
    return { sql, params: [project_id, task_id, lease_id, partial, now] }
  })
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
async function respond(request: Request, env: Env, exec: ExecutionContext, kind: string, reader?: { user: string }): Promise<Response> {
  const body = request.body ? await request.arrayBuffer() : undefined
  if (kind === "secrets") await renewSecrets(request, env, body)
  const store = await openStore(env)
  const auth = authEffects(store)
  const broker = kind === "sso" || kind === "github-browser" ? databaseSso(store) : undefined
  const githubBrowser = kind === "github-browser" && broker ? databaseGithubBrowser(store, broker.effects) : undefined
  try {
    const refusal: Refusal = {}
    const later = (what: string): never => {
      throw refusal.error ??= new StorageUnavailable(what + " is not answered from the database yet")
    }
    const keys = licenseKeys(store, env.LICENSE_TENANT_ID?.trim() || "owner", later), path = new URL(request.url).pathname
    const storage = only<DurableObjectStorage>({ get: (key: string) => keys.get(key), put: (key: string, value: unknown) => keys.put(key, value) }, later, "storage")
    // One for the whole request, and one verdict: a second run does not ask Blasto Admin again.
    const licensing = new Licensing(env, storage, true)
    if (kind === "introspect") {
      const lang = resolveLanguage(cookie(request, "blasto_language"), request.headers.get("Accept-Language"))
      return await licensing.gate(lang) ?? await introspectFromStore(new Request(request.url, {
        method: request.method, headers: request.headers, body,
      }), env, store)
    }
    const outbox = outboxFor(env, store)
    let last: Fleet | undefined, queue: string[] = [], subscription: string | undefined
    const ticket = crypto.randomUUID()
    const signIn = holds("storeAuthRuntime", kind)
    const run = () => workOn(store, env, "route:" + kind, async (fleet, unit) => {
      refusal.error = undefined
      const projects = new Set<string>(), staged = new Map<string, unknown>()
      const effects: { effect: Effect, key: string }[] = [], waiting: string[] = []
      let subscribed: string | undefined
      // Work for the outbox. Its row is written with what this run changes, and a run that is thrown away queues nothing.
      const afterwards = (effect: Effect, key: string) => {
        effects.push({ effect, key })
      }
      const host = only<Host>({
        env, fleet, licensing, access: new Access(fleet), databaseChecked: true, claimingOwner: false, ready: true,
        guard: signIn ? auth.guard : undefined, verifyAccess: auth.verifyAccess,
        redeemInvite: auth.redeem, propagateStorageErrors: true,
        ssoEffects: kind === "sso" ? broker?.effects : undefined, githubBrowser,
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
        subscribe: (project: string) => { subscribed = project; return new Response(null) },
        dashboard: (url: URL, project: string, current: string, lang: string, readable: (project: string) => boolean, settings: boolean) =>
          dashboard(store, fleet, url, project, current, lang, readable, settings),
        sync: (body: Heartbeat, owner: MailState, notify: Notify, current: string, lang?: Language) =>
          syncHeartbeat(store, unit, fleet, body, owner, notify, current, lang),
        async jobDetail(project: string, id: string, current: string) {
          fleet.requireProject(project, await projectExists(store, project))
          const detail = await readJobDetail(store, project, id, fleet.jobAccess(current))
          if (!detail) return failure(404)
          if (detail.source === "tombstone") {
            const job = jobTombstone(project, id, detail.tombstone)
            return job ? Response.json(job, { headers: { "Cache-Control": "no-store" } }) : failure(404)
          }
          if (detail.source === "sync") return syncedJobResponse(fleet, current, detail.id, detail.job as Job, detail.job.events)
          if (detail.partial) fleet.hear(detail.partial.node_id, { [detail.partial.lease_id]: detail.partial.text })
          return fleet.indexedJob(project, current, detail.job as Job, detail.node)
        },
        notify: notifier(env, () => {}, undefined, async (to, kind, message) =>
          (afterwards({ topic: "email", payload: { to, kind, message } }, "email:" + ticket + ":" + effects.length), true)),
        notifyLogout: (origin: string, ended: Session[]) => {
          const sessions = ended.map(({ sid, user_id }) => ({ sid, user_id }))
          afterwards({ topic: "logout", payload: { origin, sessions } }, "logout:" + ticket)
        },
        // The accounts as they are saved. What was due has been renewed before this request reads them.
        ...(kind === "secrets" ? { hub: only<Hub>({ github: (user: string) => new Hub(fleet, env).github(user) }, later, "hub") } : {}),
        // One renewal waits for a user at a time.
        renewOAuth: (origin: string, user: string) => kind === "secrets" ? undefined : afterwards({ topic: "oauth", payload: { origin, user } }, "oauth:" + user),
      }, later, "host")
      const answer = await new CoreService(host).respond(new Request(request.url, { method: request.method, headers: request.headers, body: body?.slice(0) }), reader)
      // The handler turned the refusal into an answer. What it changed before that is not kept.
      if (refusal.error) throw refusal.error
      if (unit.missing.length) return answer
      auth.finish(unit, answer)
      broker?.finish(unit, answer)
      for (const { effect, key } of effects) {
        const { id, statement } = await outbox.queue(effect, key)
        unit.beside([statement])
        waiting.push(id)
      }
      unit.beside(changeMarkers(store.dialect, projects))
      queue = waiting
      subscription = subscribed
      last = fleet
      return answer
    }, signIn ? ["sso"] : [], !signIn)
    const response = await auth.respond(() => broker ? broker.respond(run) : run())
    // Start on the queued work now. What does not get done here is found by the clock.
    if (queue.length) exec.waitUntil(drain(env, queue).catch(error => console.error("outbox", String(error))))
    // A heartbeat that is lost costs one update of the text, not the lease it renewed.
    if (kind === "heartbeat" && last) await keepLiveText(store, path, last).catch(error => console.error("live text", String(error)))
    if (subscription !== undefined) return projectEvents(() => openStore(env), subscription,
      verdict<{ pollMs: number; closeMs: number }>("dashboardTiming", { route: "events" }), request.signal)
    return response
  } finally {
    await auth.release().catch(() => console.error("cannot release owner setup claim"))
    await broker?.release().catch(() => console.error("cannot release broker policy claim"))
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
    if (kind === "job" || kind === "job-wait") {
      const task = url.pathname.split("/")[3] ?? ""
      return await jobWaits.answer(url.searchParams, task, () => openStore(env), async () => {
        const reader = { user: "" }
        const response = await respond(request, env, exec, "job", reader)
        return { response, user: reader.user }
      }, request.signal)
    }
    return await respond(request, env, exec, kind)
  } catch (error) {
    if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
    // State the request could not be given: the rule that widens what is loaded said stop.
    if (error instanceof NotLoaded) return storageFailure(new StorageUnavailable(error.message, error))
    throw error
  }
}
