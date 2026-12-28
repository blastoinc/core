import type { RemoteFrames } from "../remote_desktop"
import { CHUNKS, limits, sha256 } from "./legacy"
import { decodeFrame, expiredFrame, frameLifetime, frameObject, type FrameHead, type remoteFrameObjects } from "./remote_frame_objects"
import { Conflict, StorageUnavailable, type Statement, type Store } from "./store"
import type { Unit } from "./unit"

const frameHash = (id: string) => sha256("remote-frame:" + id)
const databaseMillis = (dialect: Store["dialect"]) => dialect === "mysql" ? "UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000" : "unixepoch('subsec')*1000"
export async function frameClock(store: Store) {
  const [row] = await store.query("SELECT " + databaseMillis(store.dialect) + " AS now_ms")
  const now = Math.floor(Number(row?.now_ms))
  if (!Number.isSafeInteger(now) || now <= 0) throw new StorageUnavailable("remote frame clock unavailable")
  return now
}

export async function expireRemoteFrames(store: Store, clock = Date.now()) {
  const rows = await store.query("SELECT session_id,seq,updated_at FROM core_remote_frames WHERE updated_at>0 AND updated_at<=? " +
    "ORDER BY updated_at LIMIT 25", [clock - frameLifetime()])
  for (const row of rows) {
    try {
      await store.atomic([{ sql: "UPDATE core_remote_frames SET data='{}',updated_at=0 WHERE session_id=? AND seq=? AND updated_at=?",
        params: [row.session_id, row.seq, row.updated_at], requireChanges: 1 },
      { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [await frameHash(row.session_id)] }])
    } catch (error) {
      if (!(error instanceof Conflict)) throw error
    }
  }
}

export function remoteFrames(store: Store, unit: Unit, objects?: ReturnType<typeof remoteFrameObjects>): RemoteFrames {
  return {
    async read(id, now, context, sequenceOnly) {
      if (sequenceOnly) {
        const [row] = await store.query("SELECT seq,updated_at FROM core_remote_frames WHERE session_id=?", [id])
        return row && { seq: Number(row.seq), updated_at: Number(row.updated_at) }
      }
      const clock = () => frameClock(store)
      const saved = await objects?.download(id, context, now, clock)
      if (saved) return saved
      // The row and its parts are read together, so a frame is always from one sequence.
      const rows = await store.query("SELECT f.seq,f.updated_at,f.data,c.part,c.data AS chunk FROM core_remote_frames f " +
        "LEFT JOIN core_object_chunks c ON c.object_hash=? WHERE f.session_id=? ORDER BY c.part", [await frameHash(id), id])
      const [row] = rows
      if (!row) return
      const metadata: FrameHead = { seq: Number(row.seq), updated_at: Number(row.updated_at) }
      if (now - metadata.updated_at >= frameLifetime()) return expiredFrame(metadata, now)
      let payload = String(row.data)
      const object = frameObject(payload)
      if (object) {
        if (!objects) throw new StorageUnavailable("remote frame bucket unavailable")
        return objects.download(id, context, now, clock, { head: metadata, object })
      }
      if (payload.startsWith(CHUNKS)) {
        if (rows.length !== Number(payload.slice(CHUNKS.length)) || rows.some((piece, index) => piece.part == null || Number(piece.part) !== index))
          throw new StorageUnavailable("incomplete remote frame")
        payload = rows.map(piece => piece.chunk).join("")
      }
      return decodeFrame(payload, metadata)
    },
    create(id) {
      unit.beside([{ sql: "INSERT INTO core_remote_frames (session_id,seq,updated_at,data) VALUES (?,0,0,'{}')", params: [id] }])
    },
    async write(id, frame, position, context) {
      // The session can be deleted or moved to another context while its worker is sending a frame.
      unit.guardSecret(context)
      const hash = await frameHash(id), text = JSON.stringify(frame), parts: string[] = [], length = limits().part
      let payload: string, until: number | undefined
      if (objects && text.length > length) {
        const { seq, updated_at, ...body } = frame
        const saved = await objects.upload(id, context, JSON.stringify(body))
        payload = saved.data
        frame.updated_at = saved.at
        until = saved.until
      } else {
        if (text.length > length) {
          for (let at = 0; at < text.length;) {
            let end = Math.min(at + length, text.length)
            if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
            parts.push(text.slice(at, end))
            at = end
          }
        }
        payload = parts.length ? CHUNKS + parts.length : text
      }
      const fence = until == null ? "" : databaseMillis(store.dialect) + "<?"
      const expiry = until == null ? [] : [until]
      const seq = Number(frame.seq), now = Number(frame.updated_at)
      const rows: Statement[] = [position === undefined
        ? { sql: "INSERT INTO core_remote_frames (session_id,seq,updated_at,data)" +
            (fence ? " SELECT ?,?,?,? WHERE " + fence : " VALUES (?,?,?,?)"),
          params: [id, seq, now, payload, ...expiry], requireChanges: 1 }
        : { sql: "UPDATE core_remote_frames SET seq=?,updated_at=?,data=? WHERE session_id=? AND seq=?" +
            (fence ? " AND " + fence : ""),
          params: [seq, now, payload, id, position, ...expiry], requireChanges: 1 },
        { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [hash] }]
      for (const [index, data] of parts.entries()) rows.push({
        sql: "INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,?,?)", params: [hash, index, data],
      })
      unit.beside(rows)
    },
    async remove(id) {
      unit.beside([{ sql: "DELETE FROM core_remote_frames WHERE session_id=?", params: [id] },
        { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [await frameHash(id)] }])
    },
  }
}
