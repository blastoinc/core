import type { Env } from "../index"
import type { IntakeUpload } from "../intake-bridge"
import { localObjectParts } from "../storage"
import { sha256 } from "./legacy"
import { insertObjectParts } from "./objects"
import { openStore, StorageUnavailable, type Statement, type Store } from "./store"

const pending = "intake_pending"
const partKey = (key: string) => sha256("intake-upload:" + key)

export async function stageIntakeUpload(store: Store, { bytes, info }: IntakeUpload): Promise<Statement[]> {
  console.log("INTAKE_DIAGNOSTIC stage bytes " + bytes.length)
  const digest = await sha256(bytes), hash = await partKey(info.key)
  let text = ""
  for (let offset = 0; offset < bytes.length; offset += 30_000)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 30_000))
  console.log("INTAKE_DIAGNOSTIC built SQL parts " + text.length)
  return [
    { sql: "INSERT INTO core_objects (object_key,backend,size_bytes,sha256,created_at) VALUES (?,?,?,?,?)",
      params: [info.key, pending, bytes.length, digest, Date.now()], requireChanges: 1 },
    ...insertObjectParts(store, hash, localObjectParts(text)),
  ]
}

/** The attachment bytes and the intake record are committed before they reach the object store. */
export async function uploadIntakeAttachment(env: Env, key: string, contentType: string): Promise<boolean> {
  console.log("INTAKE_DIAGNOSTIC outbox started")
  const bucket = env.STORAGE_BUCKET ?? env.R2_BUCKET
  if (!bucket) return false
  const hash = await partKey(key), reader = await openStore(env)
  let rows
  try {
    rows = await reader.query("SELECT o.sha256,o.size_bytes,c.part,c.data FROM core_objects o " +
      "LEFT JOIN core_object_chunks c ON c.object_hash=? WHERE o.object_key=? AND o.backend=? ORDER BY c.part", [hash, key, pending])
  } finally {
    await reader.close()
  }
  if (!rows.length) return true
  if (rows.some((part, at) => part.part == null || Number(part.part) !== at || typeof part.data !== "string"))
    throw new StorageUnavailable("incomplete intake attachment")
  const size = rows.reduce((total, { data }) => total + data.length, 0)
  if (size !== Number(rows[0].size_bytes)) throw new StorageUnavailable("invalid intake attachment size")
  const bytes = new Uint8Array(size)
  let written = 0
  for (const { data } of rows) {
    for (let at = 0; at < data.length; at++) bytes[written++] = data.charCodeAt(at)
  }
  if (await sha256(bytes) !== rows[0].sha256) throw new StorageUnavailable("invalid intake attachment")
  console.log("INTAKE_DIAGNOSTIC outbox read the SQL parts")
  await bucket.put(key, bytes, { httpMetadata: { contentType } })
  const writer = await openStore(env)
  try {
    await writer.atomic([
      { sql: "DELETE FROM core_objects WHERE object_key=? AND backend=? AND sha256=?", params: [key, pending, rows[0].sha256], requireChanges: 1 },
      { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [hash] },
    ])
  } finally {
    await writer.close()
  }
  return true
}
