import { ask } from "../blasto-policy"
import { localObjectParts, type LocalObjects } from "../storage"
import { sha256 } from "./legacy"
import { insertIfAbsent, marks, StorageUnavailable, upsert, type Statement, type Store } from "./store"

function bytes(text: string) {
  const data = new Uint8Array(text.length)
  for (let index = 0; index < data.length; index++) data[index] = text.charCodeAt(index)
  return data
}
const utf8 = (text: string) => new TextEncoder().encode(text)
const hashKey = (key: string) => sha256("object:" + key)

export function insertObjectParts(store: Store, hash: string, parts: string[]): Statement[] {
  const bound = Math.floor(Number(ask("storeValues", store.dialect)) / 3)
  if (!(bound > 0)) throw new StorageUnavailable("missing local object batch size")
  const statements: Statement[] = [], tuple = "(" + marks(3) + ")"
  for (let first = 0; first < parts.length; first += bound) {
    const part = parts.slice(first, first + bound)
    statements.push({ sql: "INSERT INTO core_object_chunks (object_hash,part,data) VALUES " + part.map(() => tuple).join(","),
      params: part.flatMap((text, index) => [hash, first + index, text]) })
  }
  return statements
}

/** The local object tables retain the same key and part format used by the forward move. */
export function localObjects(store: Store): LocalObjects {
  return {
    async list(prefix: string) {
      const scope = prefix.replace(/\/$/, "")
      const rows = await store.query("SELECT object_key FROM core_objects WHERE backend='local'" +
        (scope ? " AND (object_key=? OR (object_key>=? AND object_key<?))" : "") + " ORDER BY object_key",
      scope ? [scope, scope + "/", scope + "0"] : [])
      return rows.map(row => String(row.object_key))
    },
    async exists(key: string) {
      return (await store.query("SELECT 1 FROM core_objects WHERE object_key=? AND backend='local'", [key])).length === 1
    },
    async read(key: string) {
      const hash = await hashKey(key)
      const rows = await store.query("SELECT o.size_bytes, o.sha256, c.part, c.data FROM core_objects AS o " +
        "LEFT JOIN core_object_chunks AS c ON c.object_hash=? WHERE o.object_key=? AND o.backend='local' ORDER BY c.part",
      [hash, key])
      if (!rows.length) return undefined
      if (rows.some((part, index) => part.part == null || Number(part.part) !== index || typeof part.data !== "string"))
        throw new StorageUnavailable("incomplete local object")
      const text = rows.map(part => part.data).join("")
      const saved = rows[0], size = Number(saved.size_bytes)
      // Moved files use one character per byte. Moved checkpoints can also be UTF-8.
      const binary = bytes(text)
      if (binary.length === size && await sha256(binary) === saved.sha256) return text
      const encoded = utf8(text)
      if (encoded.length === size && await sha256(encoded) === saved.sha256) return text
      throw new StorageUnavailable("invalid local object")
    },
    async write(key: string, text: string) {
      const hash = await hashKey(key), data = /[^\u0000-\u00ff]/.test(text) ? utf8(text) : bytes(text)
      await store.atomic([
        upsert(store.dialect, "core_objects", ["object_key"], { object_key: key, backend: "local",
          sha256: await sha256(data), size_bytes: data.length, created_at: Date.now() }),
        { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [hash] },
        ...insertObjectParts(store, hash, localObjectParts(text)),
      ])
    },
    async remove(key: string) {
      const hash = await hashKey(key)
      // Acquire the same parent-row lock as a writer, including when this key has never existed.
      await store.atomic([
        insertIfAbsent(store.dialect, "core_objects", ["object_key"], {
          object_key: key, backend: "local", sha256: "", size_bytes: 0, created_at: 0,
        }),
        { sql: "DELETE FROM core_object_chunks WHERE object_hash=?", params: [hash] },
        { sql: "DELETE FROM core_objects WHERE object_key=? AND backend='local'", params: [key] },
      ])
    },
  }
}

/** File I/O runs outside the request's unit. Each operation owns its own connection. */
export function openLocalObjects(open: () => Promise<Store>): LocalObjects {
  const use = async <T>(action: (objects: LocalObjects) => Promise<T>) => {
    const store = await open()
    try {
      return await action(localObjects(store))
    } finally {
      await store.close()
    }
  }
  return {
    list: prefix => use(objects => objects.list(prefix)),
    exists: key => use(objects => objects.exists(key)),
    read: key => use(objects => objects.read(key)),
    write: (key, text) => use(objects => objects.write(key, text)),
    remove: key => use(objects => objects.remove(key)),
  }
}
