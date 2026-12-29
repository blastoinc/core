import { userKey } from "./tenants"
import { Storage, type Config, type LocalObjects } from "./storage"
import { WORKER_STORAGE_RULES } from "./storage_policy"
import type { Env } from "./index"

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

export async function saveCheckpoint(storage: Storage, data: Checkpoint, databaseMode = false): Promise<Pointer> {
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
  if (!databaseMode) await storage.save("checkpoints", id, record)
  return { id, storage: storage.config, record: databaseMode || storage.config.database === "durable_object" ? record : undefined }
}

export async function latestCheckpoint(env: Env, local: DurableObjectStorage, pointer: Pointer, databaseLocal?: LocalObjects) {
  const storage = new Storage(env, local, pointer.storage, undefined, undefined, undefined, databaseLocal)
  const record: Saved = pointer.record ?? JSON.parse((await storage.query(
    "SELECT data FROM foreman_checkpoints WHERE id=?", [pointer.id]))[0].data)
  const { payload, ...metadata } = record
  if (payload) return { ...metadata, ...payload }
  const raw = record.object_key && await storage.object(record.object_key, "GET")
  if (!raw || typeof raw !== "string") throw Error("checkpoint unavailable")
  return { ...metadata, ...JSON.parse(raw) as Payload }
}
