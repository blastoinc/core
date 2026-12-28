// Core's request handler on the database: one request, its own state, one write at the end.
import { Access } from "../access"
import { decide } from "../blasto-policy"
import { hash } from "../auth"
import { Hub } from "../connectors"
import { CoreService, type Host } from "../core_service"
import { notifier } from "../email"
import type { Fleet } from "../fleet"
import type { Env } from "../index"
import { Licensing } from "../licensing"
import { openLocalObjects } from "./objects"
import { authorizeCheckpoint } from "./checkpoints"
import { drain, queued, renewFirst, type Effect } from "./outbox"
import { workOn } from "./request"
import { requestEffects } from "./request_effects"
import { admitTelemetry, intakeJobs, processedTelemetry } from "./telemetry"
import { stageIntakeUpload } from "./intake_uploads"
import { intakeBody, type IntakeUpload } from "../intake-bridge"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, storageFailure, upsert, type Statement, type Store } from "./store"
import { NotLoaded } from "./unit"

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
    effects?: ReturnType<typeof requestEffects>): Promise<Response> {
  const body = kind !== "telemetry" && request.body ? await request.arrayBuffer() : undefined
  let telemetryBody: Promise<ArrayBuffer | undefined> | undefined
  const withBody = (bytes?: ArrayBuffer) => new Request(request.url, {
    method: request.method, headers: request.headers, body: bytes?.slice(0),
  })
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
    let changed = new Set<string>(), last: Fleet | undefined, queue: string[] = []
    const ticket = crypto.randomUUID()
    const response = await workOn(store, env, "route:" + kind, async (fleet, unit) => {
      refusal.error = undefined
      for (const [node, partials] of heard ?? []) fleet.hear(node, partials)
      const projects = new Set<string>(), staged = new Map<string, unknown>(), waiting: string[] = []
      const telemetry = { permit: undefined as Awaited<ReturnType<typeof admitTelemetry>> | undefined }
      // Work for the outbox. Its row is written with what this run changes, and a run that is thrown away queues nothing.
      const afterwards = (effect: Effect, key: string) => {
        const { id, statement } = queued(store.dialect, effect, key)
        unit.beside([statement])
        waiting.push(id)
      }
      let checkpoint: Statement | undefined
      const host = only<Host>({
        env, fleet, licensing, access: new Access(fleet), databaseChecked: true, claimingOwner: false, ready: true,
        selectedDatabase: store.dialect === "mysql" ? { database: "hyperdrive", dialect: "mysql" } : { database: "d1" },
        propagateStorageErrors: true,
        ...(kind === "storage-io" ? {
          localObjects: openLocalObjects(() => openStore(env)), objectEffect: effects!.run,
          checkpointOwner: async (token: string, digest: string, scope: string, lease?: string) => {
            const access = await authorizeCheckpoint(store, token, digest, scope, lease)
            checkpoint = access?.guard
            return access?.owner
          },
          guardCheckpoint: () => {
            if (!checkpoint) throw new Conflict("revision")
            unit.beside([checkpoint])
          },
        } : {}),
        ...(kind === "telemetry" ? {
          readIntake: async () => {
            telemetryBody ??= request.body ? request.arrayBuffer() : Promise.resolve(undefined)
            return intakeBody(withBody(await telemetryBody))
          },
          admitTelemetry: async (current: string) => {
            telemetry.permit = await admitTelemetry(store, current)
            if (!telemetry.permit.allowed) return telemetry.permit.retryAfter
            unit.beside(telemetry.permit.statements)
            return 0
          },
        } : {}),
        ...(kind === "telemetry" || kind === "intake" ? {
          telemetryIntake: (current: string) => ({
            jobs: (linked: string[]) => intakeJobs(store, current, linked),
            ...(kind === "telemetry" ? { accepted: async (batch: Parameters<typeof processedTelemetry>[2]) => {
              if (!telemetry.permit?.allowed || telemetry.permit.owner !== current) throw new Conflict("revision")
              unit.beside(await processedTelemetry(store, telemetry.permit, batch, ticket))
            } } : {}),
            uploads: async (uploads: IntakeUpload[]) => {
              for (const upload of uploads) {
                unit.beside(await stageIntakeUpload(store, upload))
                afterwards({ topic: "intake-upload", payload: { key: upload.info.key, contentType: upload.info.type } }, "intake-upload:" + upload.info.key)
              }
            },
          }),
        } : {}),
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
      const answer = await new CoreService(host).respond(withBody(body))
      // The handler turned the refusal into an answer. What it changed before that is not kept.
      if (refusal.error) throw refusal.error
      changed = projects
      queue = waiting
      last = fleet
      return answer
    })
    // Start on the queued work now. What does not get done here is found by the clock.
    if (queue.length) exec.waitUntil(drain(env, queue).catch(error => console.error("outbox", String(error))))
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
    if (kind === "storage-io") {
      const effects = requestEffects()
      return await effects.respond(() => respond(request.clone(), env, exec, kind, effects))
    }
    return await respond(request, env, exec, kind)
  } catch (error) {
    if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
    // State the request could not be given: the rule that widens what is loaded said stop.
    if (error instanceof NotLoaded) return storageFailure(new StorageUnavailable(error.message, error))
    throw error
  }
}
