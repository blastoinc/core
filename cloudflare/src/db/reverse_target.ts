import { allows, ask, decide } from "../blasto-policy"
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
const fieldKind = (value: unknown) => value === null ? "n" : typeof value === "string" ? value ? "s" : "e"
  : Number.isSafeInteger(value) ? "i" : "?"

function keysFor(table: ReverseDestination["table"], from: number, rows: ImportRow[], seen: Set<string>) {
  const layout = ask("reverseRowLayout", table)
  if (!layout) throw absent()
  const [keyList, fieldList] = layout.split("|")
  const keys = keyList.split(" "), fields = fieldList.split(" ").map(field => field.split(":"))
  let malformed = 0, duplicates = 0, out_of_order = 0
  for (const [index, row] of rows.entries()) {
    if (Object.keys(row).length !== fields.length || fields.some(([name, kinds]) =>
      !Object.hasOwn(row, name) || (kinds !== "*" && !kinds.includes(fieldKind(row[name]))))) {
      malformed++
      continue
    }
    if (row.part !== from + index) out_of_order++
    const key = JSON.stringify(keys.map(name => row[name]))
    if (seen.has(key)) duplicates++
    seen.add(key)
  }
  if (!allows("reversePageRows", { table, malformed, duplicates, out_of_order })) throw absent()
}

/** Encrypted staging owned by the old Durable Object. It has no public route or live-table writes. */
export class ReverseImportTarget {
  constructor(private storage: DurableObjectStorage, private status: () => TargetState) {}

  private held(expected: ReverseFreeze) {
    const target = this.status()
    if (!allows("reverseTransportInput", { kind: "held-target", frozen: target.frozen,
      in_flight: target.in_flight, same_object: target.object_id === expected.object_id, frozen_at: target.frozen_at })) throw absent()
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
    return decide("reverseTargetStep", { kind: "forward", same_freeze: this.saved()?.forward_frozen_at === frozenAt }) === "blocked"
  }

  private write(page: number, bytes: Uint8Array<ArrayBuffer>) {
    const { part } = limits()
    for (let offset = 0; offset < bytes.length; offset += part) {
      this.storage.sql.exec("INSERT INTO reverse_import_parts VALUES (?,?,?)", page, offset / part, bytes.slice(offset, offset + part).buffer)
    }
  }

  private read(page: number, size: number) {
    if (!allows("reverseTransportInput", { kind: "decoded", length: size, max: reversePacketLimit() })) throw absent()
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
    const max = reversePacketLimit()
    if (!allows("reverseTransportInput", { kind: "decoded", length: envelope.manifest.length, max }) ||
        !allows("reverseTransportInput", { kind: "decoded", length: ciphertext.length, max }) ||
        !allows("reverseTransportInput", { kind: "salt", length: envelope.salt.length })) throw absent()
    envelope = { id: envelope.id, salt: envelope.salt.slice(), manifest: envelope.manifest.slice() }
    ciphertext = ciphertext.slice()
    const plan = await openReverseImport(envelope, secret, expected)
    if (!allows("reverseTransportInput", { kind: "target", same_object: plan.manifest.freeze.object_id === expected.object_id,
      same_time: plan.manifest.forward_frozen_at === frozenAt })) throw absent()
    const page = await plan.page(index, ciphertext, saved)
    if (page.action === "apply") keysFor(page.target.table, page.from, page.rows, new Set())
    await confirm?.()
    return this.storage.transactionSync(() => {
      const same_freeze = this.held(expected) === frozenAt
      const current = this.saved()
      const action = decide("reverseTargetStep", { kind: "stage", same_freeze,
        same_receipt: same(saved, current), duplicate: page.action === "duplicate" })
      if (action === "conflict") throw new Conflict("revision")
      if (action === "duplicate") return page.receipt
      if (action !== "stage") throw absent()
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
    const saved_pages = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM reverse_import_pages").one().count
    const orphans = sql.exec("SELECT 1 FROM reverse_import_parts p WHERE p.page <> -1 AND NOT EXISTS " +
      "(SELECT 1 FROM reverse_import_pages WHERE page=p.page) LIMIT 1").toArray()
    if (decide("reverseTargetStep", { kind: "complete", pages: count, next: saved.next_page, saved_pages,
      same_freeze: plan.manifest.forward_frozen_at === frozenAt && saved.forward_frozen_at === frozenAt,
      orphan_parts: orphans.length !== 0 }) !== "ready") throw absent()
    const replay = decide("reverseTargetStep", { kind: "verification", verified: !!saved.verified, applied: !!saved.applied })
    if (replay === "reset") this.storage.transactionSync(() => {
      if (decide("reverseTargetStep", { kind: "verify", same_freeze: this.held(expected) === frozenAt,
        same_receipt: same(saved, this.saved()) }) !== "ready") throw absent()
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
      if (collect && replay !== "applied" && page.target.kind === "legacy") collect({ table: page.target.table, rows: page.rows })
      receipt = page.receipt
    }
    if (!receipt || decide("reverseTargetStep", { kind: "receipt", present: !!saved,
      same_receipt: same(receipt, saved) }) !== "ready") throw absent()
    return { frozenAt, receipt }
  }

  /** Record that the staged import is complete and verified. */
  async verify(expected: ReverseFreeze, secret: string, confirm?: () => Promise<void>): Promise<ReverseReceipt> {
    const { frozenAt, receipt } = await this.checked(expected, secret)
    await confirm?.()
    this.storage.transactionSync(() => {
      if (decide("reverseTargetStep", { kind: "verify", same_freeze: this.held(expected) === frozenAt,
        same_receipt: same(receipt, this.saved()) }) !== "ready") throw absent()
      this.storage.sql.exec("UPDATE reverse_import_state SET verified=1 WHERE id=1")
    })
    return receipt
  }

  /** Apply the exact requested receipt once. This entry point is internal and leaves the Durable Object frozen. */
  async apply(expected: ReverseFreeze, secret: string, ready: ReverseReceipt, confirm?: () => Promise<void>) {
    if (decide("reverseTargetStep", { kind: "receipt", present: !!ready, same_receipt: same(ready, this.saved()) }) !== "ready")
      throw absent()
    const pages: LegacyImportPage[] = []
    const { frozenAt, receipt } = await this.checked(expected, secret, page => pages.push(page))
    if (decide("reverseTargetStep", { kind: "receipt", present: !!ready, same_receipt: same(ready, receipt) }) !== "ready")
      throw absent()
    await confirm?.()
    return this.storage.transactionSync(() => {
      const current = this.saved()
      const action = decide("reverseTargetStep", { kind: "apply", same_freeze: this.held(expected) === frozenAt,
        present: !!current, same_receipt: same(receipt, current), applied: !!current?.applied })
      if (action === "duplicate") return { action: "duplicate" as const, receipt }
      if (action !== "apply") throw absent()
      replaceLegacy(this.storage, pages, frozenAt)
      this.storage.sql.exec("UPDATE reverse_import_state SET verified=1,applied=1 WHERE id=1")
      return { action: "applied" as const, receipt }
    })
  }
}
