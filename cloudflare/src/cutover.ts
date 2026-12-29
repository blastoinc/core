import { equal } from "./auth"
import { allows, decide } from "./blasto-policy"
import { MOVED } from "./db/serve"
import { importCheckpoints } from "./db/checkpoint_import"
import { legacyCheck, legacyCounts, legacyRows, legacyWrite, LegacyUnknown, sha256, type Legacy, type Row, limits } from "./db/legacy"
import { checkFrozenReverse } from "./db/reverse"
import { ReverseImportTarget } from "./db/reverse_target"
import { readReverseRequest, ReverseTransportError, type ReverseStep } from "./db/reverse_transport"
import { chunks } from "./fleet_state"
import { Conflict, openStore, storageFailure, StorageUnavailable, upsert, type Store } from "./db/store"
import type { Fleet } from "./fleet"
import type { Env } from "./index"

// The move of Core's data out of the ForemanState Durable Object and into the database chosen with
// BLASTO_DATABASE. scripts/migrate-to-mysql.mjs drives it through /api/migration/. The cutoverGate
// rule in blasto/storage.blasto decides what each call may do. All of this is temporary: it is
// deleted together with the Durable Object.

type Saved = { frozen: boolean, frozen_at?: number, unfrozen_at?: number }
type Hooks = {
  /** Create the Durable Object's tables if this is its first call. */
  initialize(): void
  /** The last report of each sync worker, which is kept in memory only. */
  synced(): Record<string, unknown>
  /** The rows of one of the Durable Object's own tables. */
  table(name: string): Record<string, any>[]
  /** Start the alarm again after a thaw. */
  wake(): Promise<void>
}

/** The Durable Object's tables, as the backup holds them. cutover_live is what was only in memory at the freeze. */
const SOURCES = ["fleet", "credentials", "workers", "jobs", "events", "pending", "cutover_live"]
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } })
const frozen = () => reply({ error: "frozen" }, 503, { "Retry-After": "30" })
// The move's own rows do not include the mark of a passed check, so it is removed before they are counted.
const unmark = (store: Store) => store.run("DELETE FROM core_meta WHERE k=?", [MOVED])

export class Cutover {
  /** Requests and alarms the Durable Object is still working on. The move waits for this to reach zero. */
  inFlight = 0
  private saved?: Saved
  /** The rows to write, mapped once. The state cannot change while Core is frozen. */
  private mapped?: { rows: Row[], skipped: string[] }
  /** How far the check of the copy has come without a gap, and how many rows differed so far. A restart forgets it. */
  private checking?: { next: number, wrong: number }
  /** Whether this instance froze Core itself. One that started frozen has lost what was in memory, and uses the saved copy. */
  private awake = false
  /** Forward migration steps drain before internal reverse staging can begin. */
  private forwardInFlight = 0
  /** Owned by the migration path. Ordinary Durable Object callers cannot reach it. */
  readonly reverseImport: ReverseImportTarget

  constructor(private ctx: DurableObjectState, private env: Env, private fleet: Fleet, private hooks: Hooks) {
    this.reverseImport = new ReverseImportTarget(ctx.storage, () => ({
      ...this.moved(), object_id: ctx.id.toString(), in_flight: this.inFlight + this.forwardInFlight,
    }))
  }

  private get state(): Saved {
    return this.saved ??= this.fleet.get("cutover") ?? { frozen: false }
  }

  /** Whether work the Durable Object starts itself ("alarm" or "wait") must stop: Core is frozen. */
  held(kind: "alarm" | "wait") {
    return decide("cutoverGate", { kind, frozen: this.state.frozen }) === "pass" ? null : frozen()
  }

  /** Whether Core is frozen, and by which freeze. The database is served only while this matches its mark. */
  moved() {
    return { frozen: this.state.frozen, frozen_at: this.state.frozen_at ?? 0 }
  }

  /** Answer a request the move owns or stops. Null lets the request through. */
  async answer(request: Request): Promise<Response | null> {
    const secret = this.env.CORE_MIGRATION_SECRET ?? "", url = new URL(request.url)
    const step = decide("cutoverGate", {
      kind: "request", frozen: this.state.frozen, method: request.method, path: url.pathname, configured: secret.length,
      match: !!secret && equal(request.headers.get("X-Blasto-Migration-Secret") ?? "", secret),
    })
    if (step === "pass") return null
    if (step === "frozen") return frozen()
    if (step === "off") return reply({ error: "not_found" }, 404)
    if (step === "denied") return reply({ error: "forbidden" }, 403)
    if (step === "thaw") return reply({ error: "not_frozen" }, 409)
    if (step === "reverse-stage" || step === "reverse-verify" || step === "reverse-apply")
      return this.reverse(request, step, secret)
    const changes = step !== "status"
    if (changes && this.reverseImport.blocksForward(this.moved().frozen_at))
      return reply({ error: "reverse_import_pending" }, 409)
    if (changes) this.forwardInFlight++
    try {
      this.hooks.initialize()
      const body = request.method === "POST" ? await request.json().catch(() => ({})) as { from?: unknown } : {}
      if (step === "freeze") await this.freeze()
      if (step === "unfreeze") await this.thaw()
      if (step === "plan") return reply(await this.plan())
      if (step === "copy" || step === "verify") {
        const { rows } = await this.rows(), whole = Number.isSafeInteger(body.from)
        const start = decide("cutoverFrom", { given: body.from !== undefined, whole, from: whole ? Number(body.from) : 0, total: rows.length })
        if (start === "") return reply({ error: "invalid_cursor" }, 400)
        const from = Number(start)
        return reply(await this.stored(async store => {
          if (step === "verify") return this.verify(store, from)
          // The database changes, so the mark of an earlier check no longer holds.
          await unmark(store)
          this.checking = undefined
          return legacyWrite(store, rows, from, limits().step)
        }))
      }
      if (step === "export") return reply(await this.backup(secret))
      return reply(this.status())
    } catch (error) {
      if (error instanceof LegacyUnknown) return reply({ error: "unknown", reason: error.reason, source: error.source, key: error.key }, 409)
      if (error instanceof RangeError) return reply({ error: "refused", message: error.message }, 409)
      if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
      throw error
    } finally {
      if (changes) this.forwardInFlight--
    }
  }

  private status() {
    return {
      ...this.state, in_flight: this.inFlight, database: this.env.BLASTO_DATABASE ?? null, object_id: this.ctx.id.toString(),
      backup: !!(this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET),
    }
  }

  private async reverse(request: Request, step: ReverseStep, secret: string) {
    try {
      const reverse = await readReverseRequest(request, step, { ...this.moved(), object_id: this.ctx.id.toString() })
      const { expected, freeze, backend } = reverse
      const confirm = async () => {
        const current = this.moved()
        if (!allows("reverseTransportInput", { kind: "frozen-target", phase: current.frozen ? "frozen" : "open",
          same_object: this.ctx.id.toString() === expected.object_id, same_time: current.frozen_at === expected.frozen_at }))
          throw new ReverseTransportError(409, "reverse_freeze_changed")
        await this.stored(async store => {
          if (store.dialect !== backend) throw new ReverseTransportError(409, "reverse_database_changed")
          const held = await checkFrozenReverse(store, freeze)
          if (!allows("reverseTransportInput", { kind: "target", same_object: freeze.object_id === expected.object_id,
            same_time: held.forwardFrozenAt === expected.frozen_at }))
            throw new ReverseTransportError(409, "reverse_freeze_changed")
        })
      }
      // Read it before doing cryptographic work, and again just before changing the target's storage.
      await confirm()
      if (reverse.step === "reverse-stage") return reply(await this.reverseImport.stage(freeze, secret, reverse.envelope,
        reverse.index, reverse.ciphertext, confirm))
      if (reverse.step === "reverse-apply") return reply(await this.reverseImport.apply(freeze, secret, reverse.receipt, confirm))
      return reply(await this.reverseImport.verify(freeze, secret, confirm))
    } catch (error) {
      if (error instanceof ReverseTransportError) return reply({ error: error.code }, error.status)
      if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
      throw error
    }
  }

  private async freeze() {
    if (this.state.frozen) return
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS cutover_live (part INTEGER PRIMARY KEY, data TEXT)")
    this.awake = true
    this.save({ frozen: true, frozen_at: Date.now() })
    // The key that encrypts file server secrets is created on first use. Create it now, so the state stays as it is.
    await this.source().seal("")
  }

  private async thaw() {
    if (!this.state.frozen) return
    // The Durable Object changes again from here on, so the database no longer holds Core's data. The Worker that
    // answers from the database also asks whether Core is still frozen, so a mark that cannot be removed now is refused there.
    await this.stored(unmark).catch(error => console.error("cutover mark", String(error)))
    this.save({ frozen: false, frozen_at: this.state.frozen_at, unfrozen_at: Date.now() })
    this.ctx.storage.sql.exec("DROP TABLE IF EXISTS cutover_live")
    this.awake = false
    await this.hooks.wake()
  }

  private save(state: Saved) {
    this.ctx.storage.transactionSync(() => this.fleet.put("cutover", state))
    this.saved = state
    this.mapped = undefined
    this.checking = undefined
  }

  /**
   * The text agents are writing and the last report of each sync worker live only in memory, and
   * memory does not outlast a restart of the Durable Object. While Core is frozen they are kept in
   * SQLite. The instance that froze Core saves them again on every read, since a request that was
   * still running may have added to them. An instance that started frozen reads what was saved.
   */
  private live(partials: Record<string, Record<string, string>>): NonNullable<Legacy["live"]> {
    const at = this.state.frozen_at ?? 0, sql = this.ctx.storage.sql
    if (!this.state.frozen) return { at, partials, synced: this.hooks.synced() }
    if (this.awake) {
      sql.exec("DELETE FROM cutover_live")
      let part = 0
      for (const chunk of chunks(JSON.stringify({ partials, synced: this.hooks.synced() }))) sql.exec("INSERT INTO cutover_live VALUES (?,?)", part++, chunk)
    }
    const saved = sql.exec("SELECT data FROM cutover_live ORDER BY part").toArray().map(row => row.data).join("")
    // Nothing saved means the freeze did not finish. Guessing that memory was empty could lose work.
    if (!saved) throw new RangeError("what was in memory at the freeze was not saved; unfreeze and freeze again")
    return { at, ...JSON.parse(saved) }
  }

  /** Everything the Durable Object holds, with what heartbeats left in memory written down first. */
  private source() {
    const { doc, credentials, seal, open, live } = this.ctx.storage.transactionSync(() => {
      const settled = this.fleet.settle()
      return { ...settled, live: this.live(settled.partials) }
    })
    const table = (name: string) => this.hooks.table(name) as any[]
    const state = (kv: Record<string, unknown>): Legacy => ({
      tenant: this.env.LICENSE_TENANT_ID?.trim() || "owner", object_id: this.ctx.id.toString(), doc, credentials,
      workers: table("workers"), jobs: table("jobs"), events: table("events"), pending: table("pending"), kv, live,
    })
    return { state, seal, open }
  }

  private async rows() {
    if (this.mapped) return this.mapped
    const { state, seal } = this.source()
    const snapshot = await importCheckpoints(this.env, this.ctx.storage, state(Object.fromEntries(await this.ctx.storage.list())))
    const mapped = await legacyRows(snapshot, seal)
    if (this.state.frozen) this.mapped = mapped
    return mapped
  }

  /** What the move would write, without writing it. This also runs before Core is frozen. */
  private async plan() {
    const { rows, skipped } = await this.rows(), tables: Record<string, number> = {}
    for (const { table } of rows) tables[table] = (tables[table] ?? 0) + 1
    return { ...this.status(), total: rows.length, tables, skipped }
  }

  private async stored<T>(work: (store: Store) => Promise<T>) {
    const store = await openStore(this.env)
    try {
      return await work(store)
    } finally {
      await store.close()
    }
  }

  /** Compare one step of rows. The last step also counts every table and opens the secrets that were encrypted on the way. */
  private async verify(store: Store, from: number) {
    if (from === 0) {
      await unmark(store)
      this.checking = { next: 0, wrong: 0 }
    }
    const { rows } = await this.rows(), result = await legacyCheck(store, rows, from, limits().step)
    this.checking = this.checking?.next === from ? { next: result.next, wrong: this.checking.wrong + result.wrong.length } : undefined
    if (!result.done) return result
    const counts = (await legacyCounts(store, rows)).filter(row => row.expected !== row.stored)
    const secrets = rows.filter(item => item.sealed), { state, open } = this.source(), tokens = state({}).doc.file_secrets ?? {}
    let unreadable = 0
    for (const { row } of secrets) {
      const [found] = await store.query("SELECT value FROM core_secrets WHERE key_hash=?", [row.key_hash])
      const token = await Promise.resolve().then(() => open(JSON.parse(String(found?.value)))).catch(() => undefined)
      if (token === undefined || token !== tokens[String(row.original_key).slice("file_secret:".length)]) unreadable++
    }
    // A check that passed from the first row to the last marks the database as holding Core's data as of this freeze.
    const mark = decide("cutoverMark", { done: true, whole: !!this.checking, wrong: this.checking?.wrong ?? 0, counts: counts.length, unreadable })
    if (mark) await store.atomic([upsert(store.dialect, "core_meta", ["k"],
      { k: MOVED, v: JSON.stringify({ state: mark, frozen_at: this.state.frozen_at ?? 0, object_id: this.ctx.id.toString() }) })])
    return { ...result, counts, secrets: { checked: secrets.length, unreadable }, marked: !!mark }
  }

  /**
   * Write an encrypted copy of everything the Durable Object holds to the object store. Each file
   * holds lines of JSON, encrypted with AES-256-GCM under a key derived from the migration secret
   * with HKDF-SHA-256. The first 12 bytes of a file are its nonce. manifest.json lists the files,
   * and the rows and SHA-256 of every table.
   *
   * Each export has its own key, so its files go in a folder of their own and manifest.json is
   * replaced last, in one write. An export that fails leaves the backup before it readable.
   */
  private async backup(secret: string) {
    const bucket = this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET
    if (!bucket) throw new RangeError("no object store is bound for the backup")
    // Write down what heartbeats left in memory before the tables are read.
    const { state } = this.source()
    const kv = [...await this.ctx.storage.list()].map(([key, value]) => ({ key, value }))
    const { checkpointHistory } = await importCheckpoints(this.env, this.ctx.storage, state(Object.fromEntries(kv.map(({ key, value }) => [key, value]))))
    const salt = crypto.getRandomValues(new Uint8Array(16)), encoder = new TextEncoder()
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("blasto-core-cutover-backup") },
      await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]),
      { name: "AES-GCM", length: 256 }, false, ["encrypt"])
    const prefix = "cutover/" + this.ctx.id.toString() + "/" + (this.state.frozen_at ?? 0) + "/", attempt = crypto.randomUUID()
    const tables: Record<string, { rows: number, sha256: string }> = {}, files: { key: string, lines: number, sha256: string }[] = []
    let lines: string[] = [], size = 0
    const flush = async () => {
      if (!lines.length) return
      const plain = encoder.encode(lines.join("")), nonce = crypto.getRandomValues(new Uint8Array(12))
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain))
      const body = new Uint8Array(12 + sealed.length)
      body.set(nonce)
      body.set(sealed, 12)
      const name = prefix + attempt + "/" + String(files.length + 1).padStart(6, "0") + ".ndjson.enc"
      await bucket.put(name, body)
      files.push({ key: name, lines: lines.length, sha256: await sha256(plain) })
      lines = [], size = 0
    }
    const source = [...SOURCES.map(name => [name, this.hooks.table(name)] as const), ["kv", kv] as const,
      ...(checkpointHistory.length ? [["foreman_checkpoints", checkpointHistory] as const] : [])]
    for (const [table, rows] of source) {
      const text = rows.map(row => JSON.stringify({ table, row }) + "\n")
      tables[table] = { rows: rows.length, sha256: await sha256(text.join("")) }
      for (const line of text) {
        if (size && size + line.length > limits().file) await flush()
        lines.push(line)
        size += line.length
      }
    }
    await flush()
    const manifest = {
      version: 1, object_id: this.ctx.id.toString(), frozen_at: this.state.frozen_at ?? 0, cipher: "AES-256-GCM",
      kdf: "HKDF-SHA-256", info: "blasto-core-cutover-backup", salt: base64(salt), attempt, tables, files,
    }
    await bucket.put(prefix + "manifest.json", JSON.stringify(manifest))
    return { prefix, files: files.length, tables }
  }
}
