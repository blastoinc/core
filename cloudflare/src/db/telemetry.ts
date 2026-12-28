import { ask, verdict } from "../blasto-policy"
import type { IntakeBatch } from "../intake-bridge"
import { CHUNKS, limits, sha256, splitStoredText } from "./legacy"
import { insertIfAbsent, marks, StorageUnavailable, type Statement, type Store } from "./store"

interface TelemetryPermit {
  allowed: true
  owner: string
  receivedAt: number
  statements: Statement[]
}

type TelemetryWindow = { start: number; limit: number; retry_after: number }

/** Check admission before parsing the body. Commit the returned guard with the intake changes. */
export async function admitTelemetry(store: Store, owner: string, now = Date.now()):
    Promise<TelemetryPermit | { allowed: false; retryAfter: number }> {
  const policy = verdict<TelemetryWindow | null>("telemetryDatabaseWindow", { now })
  if (!policy) throw new StorageUnavailable("invalid telemetry window")
  const { start, limit, retry_after } = policy
  const bucket = "telemetry:" + await sha256(owner)
  const slot = [bucket, start, limit]
  const full = await store.query("SELECT 1 FROM core_rate_limits WHERE bucket=? AND window_start=? AND count>=?", slot)
  if (full.length) return { allowed: false, retryAfter: retry_after }
  // The check above avoids planning saturated requests. This guard settles races at commit time.
  return { allowed: true, owner, receivedAt: now, statements: [
    insertIfAbsent(store.dialect, "core_rate_limits", ["bucket", "window_start"], { bucket, window_start: start, count: 0 }),
    { sql: "UPDATE core_rate_limits SET count=count+1 WHERE bucket=? AND window_start=? AND count<?", params: slot, requireChanges: 1 },
  ] }
}

/** Keep only the canonical events returned by intakePlan, after synchronous intake succeeds. */
export async function processedTelemetry(store: Store, permit: TelemetryPermit, batch: IntakeBatch,
    id: string = crypto.randomUUID()): Promise<Statement[]> {
  const { owner, receivedAt } = permit
  let payload = JSON.stringify(batch)
  const writes: Statement[] = []
  if (payload.length > limits().part) {
    const hash = await sha256("row:core_telemetry:payload:" + id), parts = splitStoredText(payload)
    const tuple = "(" + marks(3) + ")"
    const size = Math.floor(Number(ask("storeValues", store.dialect)) / 3)
    const rows = parts.map((data, part) => [hash, part, data])
    for (let start = 0; start < rows.length; start += size) {
      const group = rows.slice(start, start + size)
      writes.push({ sql: "INSERT INTO core_object_chunks (object_hash, part, data) VALUES " + group.map(() => tuple).join(","),
        params: group.flat(), requireChanges: group.length })
    }
    payload = CHUNKS + hash + ":" + parts.length
  }
  writes.push({ sql: "INSERT INTO core_telemetry (id, owner_user_id, received_at, status, payload) VALUES (?,?,?,?,?)",
    params: [id, owner, receivedAt, "processed", payload], requireChanges: 1 })
  return writes
}
