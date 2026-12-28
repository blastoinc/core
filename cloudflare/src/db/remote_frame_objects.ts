import { ask } from "../blasto-policy"
import { sha256 } from "./legacy"
import { RequestEffectChanged, type requestEffects } from "./request_effects"
import { StorageUnavailable } from "./store"

// File APIs cannot name this prefix. Keys are immutable and sort by their publish deadline.
const prefix = "@core/remote-frames/v1/"
const pointer = "r2:"
const ordinalWidth = 16

export type FrameHead = { seq: number, updated_at: number }
type FrameObject = { key: string, bytes: number, sha: string }
type Snapshot = { head: FrameHead, object: FrameObject }

export const frameLifetime = () => Number(ask("remoteFrameLifetime", ""))
export const expiredFrame = (head: FrameHead, now: number) => ({ ...head, updated_at: now })
function deadline(key: string) {
  const parsed = key.startsWith(prefix) &&
    /^(\d{16})\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.exec(key.slice(prefix.length))
  const time = parsed ? Number(parsed[1]) : NaN
  return Number.isSafeInteger(time) && time > 0 ? time : undefined
}
export function frameObject(data: string): FrameObject | undefined {
  if (!data.startsWith(pointer)) return
  try {
    const object: FrameObject = JSON.parse(data.slice(pointer.length))
    if (typeof object.key !== "string" || !deadline(object.key) || !Number.isSafeInteger(object.bytes) ||
        object.bytes <= 0 || typeof object.sha !== "string" || !/^[0-9a-f]{64}$/.test(object.sha)) throw Error()
    return object
  } catch {
    throw new StorageUnavailable("invalid remote frame object")
  }
}

export function decodeFrame(text: string, head: FrameHead) {
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error()
    return { ...data, ...head }
  } catch {
    throw new StorageUnavailable("invalid remote frame")
  }
}

/** R2 work and the first authorized GET snapshot live for one HTTP request. */
export function remoteFrameObjects(bucket: R2Bucket, run: ReturnType<typeof requestEffects>["run"]) {
  let read: (Snapshot & { id: string, context: string }) | undefined
  return {
    async upload(id: string, context: string, text: string) {
      const bytes = new TextEncoder().encode(text)
      const digest = await sha256(bytes)
      return run("remote-frame-put", JSON.stringify([id, context, digest]), async () => {
        const at = Date.now(), until = at + frameLifetime()
        const key = prefix + String(until).padStart(ordinalWidth, "0") + "/" + crypto.randomUUID()
        try {
          const saved = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } })
          if (!saved || saved.size !== bytes.length) throw Error()
        } catch {
          throw new StorageUnavailable("remote frame upload failed")
        }
        const object: FrameObject = { key, bytes: bytes.length, sha: digest }
        return { data: pointer + JSON.stringify(object), at, until }
      })
    },
    async download(id: string, context: string, now: number, clock: () => Promise<number>, current?: Snapshot) {
      if (!read && current) read = { id, context, ...current }
      if (!read) return
      if (read.id !== id || read.context !== context) throw new RequestEffectChanged()
      const { head, object } = read
      const until = Math.min(deadline(object.key)!, head.updated_at + frameLifetime())
      const checked = Math.max(now, await clock())
      if (checked >= until) return expiredFrame(head, checked)
      // Authorization reruns before this method. A replacement can coexist with the original snapshot.
      const payload = await run("remote-frame-get", object.key, async () => {
        try {
          const found = await bucket.get(object.key)
          if (!found) return null
          if (found.size !== object.bytes) throw Error()
          const bytes = new Uint8Array(await found.arrayBuffer())
          if (await sha256(bytes) !== object.sha) throw Error()
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)
        } catch {
          throw new StorageUnavailable("remote frame object unreadable")
        }
      })
      const readAt = Date.now()
      if (readAt >= until) return expiredFrame(head, readAt)
      if (payload === null) throw new StorageUnavailable("remote frame object missing")
      return decodeFrame(payload, head)
    },
  }
}

/** The publication deadline is checked by the same database clock before a frame can refer to a key. */
export async function expireRemoteFrameObjects(bucket: R2Bucket, databaseNow: number) {
  const cutoff = databaseNow - frameLifetime()
  // A frame stream can produce many versions per minute. Work through up to ten R2 pages in key order.
  let startAfter: string | undefined
  for (let page = 0; page < 10; page++) {
    const found = await bucket.list({ prefix, limit: 1000, startAfter })
    const expired = found.objects.filter(object => (deadline(object.key) ?? Infinity) <= cutoff).map(object => object.key)
    if (expired.length) await bucket.delete(expired)
    if (!found.truncated || found.objects.some(object => (deadline(object.key) ?? 0) > cutoff)) break
    startAfter = found.objects.at(-1)?.key
    if (!startAfter) break
  }
}
