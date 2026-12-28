import { limits } from "./legacy"
import type { ReverseFreeze } from "./reverse"
import { replaceLegacy, type LegacyImportPage } from "./reverse_apply"
import { openReverseImport, reversePacketLimit, type ImportRow, type ReverseDestination, type ReverseEnvelope, type ReverseReceipt } from "./reverse_plan"
import { Conflict, StorageUnavailable } from "./store"

type TargetState = { object_id: string; frozen: boolean; frozen_at: number; in_flight: number }
type Saved = ReverseReceipt & {
  salt: ArrayBuffer; manifest_bytes: number; forward_frozen_at: number; verified: number; applied: number
}
type Packet = { salt: ArrayBuffer; bytes: number; sha256: string }

const absent = () => new StorageUnavailable("invalid or incomplete staged reverse import")
const same = (left?: ReverseReceipt, right?: ReverseReceipt) => left?.plan_id === right?.plan_id &&
  left?.next_page === right?.next_page && left?.last_sha256 === right?.last_sha256
const text = (value: unknown) => typeof value === "string"
const integer = (value: unknown) => Number.isSafeInteger(value)
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)

type Shape = { keys: string[]; fields: Record<string, (value: unknown) => boolean> }
const nullableText = (value: unknown) => value === null || text(value)
const nullableInteger = (value: unknown) => value === null || integer(value)
const shape: Record<ReverseDestination["table"], Shape> = {
  fleet: { keys: ["part"], fields: { part: integer, data: text } },
  credentials: { keys: ["id"], fields: { id: text, data: text } },
  workers: { keys: ["id"], fields: { id: text, seen: nullableText, data: text } },
  jobs: { keys: ["id"], fields: { id: text, worker: nullableText, data: text } },
  events: { keys: ["id"], fields: { id: integer, job: text, data: text } },
  pending: { keys: ["id"], fields: { id: text, worker: text, kind: text, data: text } },
  cutover_live: { keys: ["part"], fields: { part: integer, data: text } },
  kv: { keys: ["key"], fields: { key: text, value: () => true } },
  foreman_checkpoints: { keys: ["id"], fields: { id: text, data: text } },
  core_checkpoints: { keys: ["id"], fields: { id: text, owner_user_id: value => value === "", scope_id: text,
    created_at: integer, object_key: nullableText, data: text } },
  core_object_chunks: { keys: ["object_hash", "part"], fields: { object_hash: text, part: integer, data: text } },
  core_telemetry: { keys: ["id"], fields: { id: text, owner_user_id: text, received_at: integer, status: text,
    lease_owner: nullableText, lease_until: nullableInteger, payload: text } },
  core_rate_limits: { keys: ["bucket", "window_start"], fields: { bucket: text, window_start: integer, count: integer } },
  core_remote_frames: { keys: ["session_id"], fields: { session_id: text, seq: integer, updated_at: integer, data: text } },
  core_containers: { keys: ["node_id"], fields: { node_id: text, status: text, lease_owner: nullableText,
    lease_until: nullableInteger, updated_at: integer, last_error: nullableText, revision: integer } },
  core_outbox: { keys: ["id"], fields: { id: text, topic: text, dedupe_key: text, status: text, due_at: integer,
    lease_owner: nullableText, lease_until: nullableInteger, attempts: integer, payload: text } },
}

function keysFor(table: ReverseDestination["table"], from: number, rows: ImportRow[], seen: Set<string>) {
  const { keys, fields } = shape[table]
  const columns = Object.entries(fields)
  for (const [index, row] of rows.entries()) {
    if (Object.keys(row).length !== columns.length || !columns.every(([name, valid]) => Object.hasOwn(row, name) && valid(row[name])))
      throw absent()
    if ((table === "fleet" || table === "cutover_live") && row.part !== from + index) throw absent()
    const key = JSON.stringify(keys.map(name => row[name]))
    if (seen.has(key)) throw absent()
    seen.add(key)
  }
}

/** Encrypted staging owned by the old Durable Object. It has no public route or live-table writes. */
export class ReverseImportTarget {
  constructor(private storage: DurableObjectStorage, private status: () => TargetState) {}

  private held(expected: ReverseFreeze) {
    const target = this.status()
    if (!target.frozen || target.in_flight !== 0 || target.object_id !== expected.object_id ||
        !Number.isSafeInteger(target.frozen_at) || target.frozen_at <= 0) throw absent()
    return target.frozen_at
  }

  private saved(): Saved | undefined {
    const { sql } = this.storage
    if (!sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reverse_import_state'").toArray().length)
      return undefined
    return sql.exec<Saved>("SELECT plan_id,salt,manifest_bytes,forward_frozen_at,next_page,last_sha256,verified,applied " +
      "FROM reverse_import_state WHERE id=1").toArray()[0]
  }

  private initialize() {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS reverse_import_state (
        id INTEGER PRIMARY KEY CHECK (id=1), plan_id TEXT NOT NULL, salt BLOB NOT NULL, manifest_bytes INTEGER NOT NULL,
        forward_frozen_at INTEGER NOT NULL, next_page INTEGER NOT NULL, last_sha256 TEXT,
        verified INTEGER NOT NULL CHECK (verified IN (0,1)), applied INTEGER NOT NULL CHECK (applied IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS reverse_import_pages (
        page INTEGER PRIMARY KEY, salt BLOB NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reverse_import_parts (
        page INTEGER NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (page,part)
      );
    `)
  }

  /** Leave the source and destination frozen until a reverse coordinator authorizes the handoff. */
  blocksForward(frozenAt: number) {
    return this.saved()?.forward_frozen_at === frozenAt
  }

  private write(page: number, bytes: Uint8Array<ArrayBuffer>) {
    const { part } = limits()
    for (let offset = 0; offset < bytes.length; offset += part) {
      this.storage.sql.exec("INSERT INTO reverse_import_parts VALUES (?,?,?)", page, offset / part, bytes.slice(offset, offset + part).buffer)
    }
  }

  private read(page: number, size: number) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > reversePacketLimit()) throw absent()
    const { part } = limits(), count = Math.ceil(size / part)
    const parts = this.storage.sql.exec<{ part: number; data: ArrayBuffer }>(
      "SELECT part,data FROM reverse_import_parts WHERE page=? ORDER BY part LIMIT ?", page, count + 1).toArray()
    if (parts.length !== count) throw absent()
    const bytes = new Uint8Array(size)
    for (const [index, row] of parts.entries()) {
      const offset = index * part
      if (row.part !== index || row.data.byteLength !== Math.min(part, size - offset)) throw absent()
      bytes.set(new Uint8Array(row.data), offset)
    }
    return bytes
  }

  /** Commit one authenticated page and its next receipt together. A lost response can be retried. */
  async stage(expected: ReverseFreeze, secret: string, envelope: ReverseEnvelope, index: number,
      ciphertext: Uint8Array<ArrayBuffer>, confirm?: () => Promise<void>): Promise<ReverseReceipt> {
    const frozenAt = this.held(expected), saved = this.saved()
    // Copy mutable call inputs before asynchronous authentication so only validated bytes can be written.
    if (envelope.manifest.length > reversePacketLimit() || ciphertext.length > reversePacketLimit() ||
        envelope.salt.length !== 16) throw absent()
    envelope = { id: envelope.id, salt: envelope.salt.slice(), manifest: envelope.manifest.slice() }
    ciphertext = ciphertext.slice()
    const plan = await openReverseImport(envelope, secret, expected)
    if (plan.manifest.forward_frozen_at !== frozenAt) throw absent()
    const page = await plan.page(index, ciphertext, saved)
    if (page.action === "apply") keysFor(page.target.table, page.from, page.rows, new Set())
    await confirm?.()
    return this.storage.transactionSync(() => {
      if (this.held(expected) !== frozenAt) throw absent()
      const current = this.saved()
      if (!same(saved, current)) throw new Conflict("revision")
      if (page.action === "duplicate") return page.receipt
      const { sql } = this.storage
      if (!current) {
        this.initialize()
        this.write(-1, envelope.manifest)
        sql.exec("INSERT INTO reverse_import_state VALUES (1,?,?,?,?,0,NULL,0,0)",
          envelope.id, envelope.salt.buffer, envelope.manifest.length, frozenAt)
      }
      this.write(index, ciphertext)
      sql.exec("INSERT INTO reverse_import_pages VALUES (?,?,?,?)", index, envelope.salt.buffer, ciphertext.length, page.receipt.last_sha256)
      sql.exec("UPDATE reverse_import_state SET next_page=?,last_sha256=?,verified=0 WHERE id=1",
        page.receipt.next_page, page.receipt.last_sha256)
      return page.receipt
    })
  }

  /** Each verification or apply reopens every page and replays the receipt chain. */
  private async checked(expected: ReverseFreeze, secret: string, collect?: (page: LegacyImportPage) => void) {
    const frozenAt = this.held(expected), saved = this.saved()
    if (!saved) throw absent()
    const { sql } = this.storage, envelope: ReverseEnvelope = { id: saved.plan_id, salt: new Uint8Array(saved.salt),
      manifest: this.read(-1, saved.manifest_bytes) }
    const plan = await openReverseImport(envelope, secret, expected)
    const count = plan.manifest.pages.length
    if (plan.manifest.forward_frozen_at !== frozenAt || saved.forward_frozen_at !== frozenAt || saved.next_page !== count ||
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM reverse_import_pages").one().count !== count ||
        sql.exec("SELECT 1 FROM reverse_import_parts p WHERE p.page <> -1 AND NOT EXISTS " +
          "(SELECT 1 FROM reverse_import_pages WHERE page=p.page) LIMIT 1").toArray().length) throw absent()
    if (saved.verified && !saved.applied) this.storage.transactionSync(() => {
      if (this.held(expected) !== frozenAt || !same(saved, this.saved())) throw absent()
      sql.exec("UPDATE reverse_import_state SET verified=0 WHERE id=1 AND applied=0")
    })

    let receipt: ReverseReceipt | undefined, table: ReverseDestination["table"] | undefined
    const seen = new Set<string>()
    for (let index = 0; index < count; index++) {
      const entry = sql.exec<Packet>("SELECT salt,bytes,sha256 FROM reverse_import_pages WHERE page=?", index).toArray()[0]
      if (!entry || entry.sha256 !== plan.manifest.pages[index].sha256) throw absent()
      const page = await plan.page(index, this.read(index, entry.bytes), receipt, new Uint8Array(entry.salt))
      if (page.action !== "apply") throw absent()
      if (table !== page.target.table) {
        table = page.target.table
        seen.clear()
      }
      keysFor(table, page.from, page.rows, seen)
      if (collect && !saved.applied && page.target.kind === "legacy") collect({ table: page.target.table, rows: page.rows })
      receipt = page.receipt
    }
    if (!receipt || !same(receipt, saved)) throw absent()
    return { frozenAt, receipt }
  }

  /** Record that the staged import is complete and verified. */
  async verify(expected: ReverseFreeze, secret: string, confirm?: () => Promise<void>): Promise<ReverseReceipt> {
    const { frozenAt, receipt } = await this.checked(expected, secret)
    await confirm?.()
    this.storage.transactionSync(() => {
      if (this.held(expected) !== frozenAt || !same(receipt, this.saved())) throw absent()
      this.storage.sql.exec("UPDATE reverse_import_state SET verified=1 WHERE id=1")
    })
    return receipt
  }

  /** Apply the exact requested receipt once. This entry point is internal and leaves the Durable Object frozen. */
  async apply(expected: ReverseFreeze, secret: string, ready: ReverseReceipt, confirm?: () => Promise<void>) {
    if (!ready || !same(ready, this.saved())) throw absent()
    const pages: LegacyImportPage[] = []
    const { frozenAt, receipt } = await this.checked(expected, secret, page => pages.push(page))
    if (!same(ready, receipt)) throw absent()
    await confirm?.()
    return this.storage.transactionSync(() => {
      const current = this.saved()
      if (this.held(expected) !== frozenAt || !current || !same(receipt, current)) throw absent()
      if (current.applied) return { action: "duplicate" as const, receipt }
      replaceLegacy(this.storage, pages, frozenAt)
      this.storage.sql.exec("UPDATE reverse_import_state SET verified=1,applied=1 WHERE id=1")
      return { action: "applied" as const, receipt }
    })
  }
}
