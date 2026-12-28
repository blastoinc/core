import type { RemoteFrames } from "../remote_desktop"
import { ask } from "../blasto-policy"
import { CHUNKS, limits, sha256 } from "./legacy"
import { Conflict, StorageUnavailable, type Statement, type Store } from "./store"
import type { Unit } from "./unit"

const frameHash = (id: string) => sha256("remote-frame:" + id)
const frameLifetime = () => Number(ask("remoteFrameLifetime", ""))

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

export function remoteFrames(store: Store, unit: Unit): RemoteFrames {
  return {
    async read(id, now) {
      // The row and its parts are read together, so a frame is always from one sequence.
      const rows = await store.query("SELECT f.seq,f.updated_at,f.data,c.part,c.data AS chunk FROM core_remote_frames f " +
        "LEFT JOIN core_object_chunks c ON c.object_hash=? WHERE f.session_id=? ORDER BY c.part", [await frameHash(id), id])
      const [row] = rows
      if (!row) return
      const metadata = { seq: Number(row.seq), updated_at: Number(row.updated_at) }
      if (now - metadata.updated_at >= frameLifetime()) return { ...metadata, updated_at: now }
      let payload = String(row.data)
      if (payload.startsWith(CHUNKS)) {
        if (rows.length !== Number(payload.slice(CHUNKS.length)) || rows.some((piece, index) => piece.part == null || Number(piece.part) !== index))
          throw new StorageUnavailable("incomplete remote frame")
        payload = rows.map(piece => piece.chunk).join("")
      }
      try {
        return { ...JSON.parse(payload), ...metadata }
      } catch (error) {
        throw new StorageUnavailable("invalid remote frame", error)
      }
    },
    create(id) {
      unit.beside([{ sql: "INSERT INTO core_remote_frames (session_id,seq,updated_at,data) VALUES (?,0,0,'{}')", params: [id] }])
    },
    async write(id, frame, position, context) {
      // The session can be deleted or moved to another context while its worker is sending a frame.
      unit.guardSecret(context)
      const hash = await frameHash(id), text = JSON.stringify(frame), parts: string[] = [], length = limits().part
      if (text.length > length) {
        for (let at = 0; at < text.length;) {
          let end = Math.min(at + length, text.length)
          if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
          parts.push(text.slice(at, end))
          at = end
        }
      }
      const payload = parts.length ? CHUNKS + parts.length : text
      const seq = Number(frame.seq), now = Number(frame.updated_at)
      const rows: Statement[] = [position === undefined
        ? { sql: "INSERT INTO core_remote_frames (session_id,seq,updated_at,data) VALUES (?,?,?,?)", params: [id, seq, now, payload] }
        : { sql: "UPDATE core_remote_frames SET seq=?,updated_at=?,data=? WHERE session_id=? AND seq=?",
          params: [seq, now, payload, id, position], requireChanges: 1 },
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
