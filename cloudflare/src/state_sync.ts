import { userKey } from "./tenants"
import { Storage, type Config } from "./storage"
import { WORKER_STORAGE_RULES } from "./storage_policy"
import type { Env } from "./index"
import { allows } from "./blasto-policy"

interface Payload {
  task_state?: unknown
  context_summary?: string
  workspace?: unknown
  session?: unknown
  diff?: string
}

export interface Checkpoint extends Payload {
  scope_id: string
  lease_id?: string
}

interface Saved {
  id: string
  scope_id: string
  saved_at: number
  object_key?: string
  payload?: Payload
}

type Pointer = { id: string, storage: Config, record?: Saved }

export function checkpointKey(uid: string, scope: string) {
  return (uid === "owner" ? "checkpoint:" : userKey("user_checkpoint", uid) + ":") + scope
}

export const scopeId = (job: Record<string, unknown>) => (job.project ?? "default") + ":" + job.task_id

type Job = Record<string, any>
const party = (job: Job) => ({ owner: job.owner_user_id ?? "owner", bot: job.bot_id ?? "" })

/** The checkpoint scope of the failed task that this one continues, if it may read it. */
export function earlierScope(queue: Record<string, Job>, job: Job) {
  if (!job.continue_from || !Object.hasOwn(queue, job.continue_from)) return
  const earlier = queue[job.continue_from]
  if (allows("continuesTask", { ...party(job), earlier: { status: earlier.status, ...party(earlier) } })) return scopeId(earlier)
}

export async function saveCheckpoint(storage: Storage, data: Checkpoint): Promise<Pointer> {
  const scope = data.scope_id
  if (typeof scope !== "string" || !/^[\w.:-]{1,256}$/.test(scope) || scope in Object.prototype)
    throw Error("invalid scope")
  for (const key of ["diff", "context_summary"] as const)
    if (key in data && typeof data[key] !== "string") throw Error("invalid checkpoint payload")
  const fields = ["task_state", "context_summary", "workspace", "session", "diff"] as const
  const payload: Payload = Object.fromEntries(fields.filter(k => k in data).map(k => [k, data[k]]))
  if (!Object.keys(payload).length) throw Error("empty checkpoint")
  const id = crypto.randomUUID()
  const raw = JSON.stringify(payload)
  const record: Saved = { id, scope_id: scope, saved_at: Date.now() / 1000 }
  if (payload.diff || new TextEncoder().encode(raw).length > WORKER_STORAGE_RULES.max_bytes) {
    await storage.object(id, "PUT", raw)
    record.object_key = id
  } else record.payload = payload
  await storage.saveCheckpoint(id, record)
  return { id, storage: storage.config, record: storage.config.database === "durable_object" ? record : undefined }
}

export async function latestCheckpoint(env: Env, local: DurableObjectStorage, pointer: Pointer) {
  const storage = new Storage(env, local, pointer.storage)
  const record: Saved = pointer.record ?? JSON.parse((await storage.query(
    "SELECT data FROM foreman_checkpoints WHERE id=?", [pointer.id]))[0].data)
  const { payload, ...metadata } = record
  if (payload) return { ...metadata, ...payload }
  const raw = record.object_key && await storage.object(record.object_key, "GET")
  if (!raw || typeof raw !== "string") throw Error("checkpoint unavailable")
  return { ...metadata, ...JSON.parse(raw) as Payload }
}
