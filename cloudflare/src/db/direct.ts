// Core's request handler on the database: one request, its own state, one write at the end.
import { Access } from "../access"
import { decide } from "../blasto-policy"
import { CoreService, type Host } from "../core_service"
import type { Env } from "../index"
import { Licensing } from "../licensing"
import { workOn } from "./request"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, storageFailure, type Store } from "./store"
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
    async put(key: string, value: unknown) {
      const name = column(key)
      await store.atomic([
        insertIfAbsent(store.dialect, "core_licenses", ["tenant_id"], { tenant_id: tenant, machine_hash: null, data: "null" }),
        { sql: "UPDATE core_licenses SET " + name + "=?, revision=revision+1 WHERE tenant_id=?",
          params: [name === "data" ? JSON.stringify(value) : String(value), tenant] },
      ])
    },
  }
}

/** An object that refuses every member it was not given. A part of Core that has not moved fails closed. */
function only<T extends object>(given: object, later: (what: string) => never, what: string): T {
  return new Proxy(given as T, {
    get: (target, name, receiver) => typeof name === "symbol" || name in target ? Reflect.get(target, name, receiver) : later(what + "." + name),
    set: (target, name, value, receiver) => typeof name !== "symbol" && name in target ? Reflect.set(target, name, value, receiver) : later(what + "." + String(name)),
  })
}

/**
 * Answer one request from the database. `kind` is the route, as the storeRoute rule names it.
 *
 * The handler runs as one piece of work on the request's own state. If it reaches for state that
 * was not loaded, or loses a race at the write, it runs again, so everything it does besides
 * changing that state must be safe to repeat. That holds for the routes storeRoute lets through.
 * A part of Core that has not moved refuses its first use, the request answers 503 and nothing is written.
 */
async function respond(request: Request, env: Env, exec: ExecutionContext, kind: string): Promise<Response> {
  const body = request.body ? await request.arrayBuffer() : undefined
  const store = await openStore(env)
  try {
    const refusal: Refusal = {}
    const later = (what: string): never => {
      throw refusal.error ??= new StorageUnavailable(what + " is not answered from the database yet")
    }
    const keys = licenseKeys(store, env.LICENSE_TENANT_ID?.trim() || "owner", later)
    const storage = only<DurableObjectStorage>({ get: keys.get, put: keys.put }, later, "storage")
    // One for the whole request: a second run finds what the first one learned from Blasto Admin.
    const licensing = new Licensing(env, storage)
    let changed = new Set<string>()
    const response = await workOn(store, env, "route:" + kind, async (fleet, unit) => {
      refusal.error = undefined
      const projects = new Set<string>()
      const host = only<Host>({
        env, fleet, licensing, access: new Access(fleet), databaseChecked: true, claimingOwner: false, ready: true,
        ctx: only<DurableObjectState>({
          waitUntil: (promise: Promise<unknown>) => exec.waitUntil(promise),
          storage: only<DurableObjectStorage>({ get: keys.get, put: keys.put, transactionSync: <T>(change: () => T) => unit.atomic(change) }, later, "storage"),
        }, later, "ctx"),
        initialize: () => fleet.initialize(),
        // The cron does what the alarm did, so nothing is scheduled from here.
        scheduleAlarm: async () => {},
        wakeSchedules: async () => {},
        broadcast: (project?: string) => { projects.add(project ?? "*") },
      }, later, "host")
      const answer = await new CoreService(host).respond(new Request(request.url, { method: request.method, headers: request.headers, body: body?.slice(0) }))
      // The handler turned the refusal into an answer. What it changed before that is not kept.
      if (refusal.error) throw refusal.error
      changed = projects
      return answer
    })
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
    return await respond(request, env, exec, kind)
  } catch (error) {
    if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
    // State the request could not be given: the rule that widens what is loaded said stop.
    if (error instanceof NotLoaded) return storageFailure(new StorageUnavailable(error.message, error))
    throw error
  }
}
