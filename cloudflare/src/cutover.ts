import { equal } from "./auth"
import { decide } from "./blasto-policy"
import { legacyCheck, legacyCounts, legacyRows, legacyWrite, LegacyUnknown, sha256, type Legacy, type Row } from "./db/legacy"
import { Conflict, openStore, storageFailure, StorageUnavailable, type Store, type StoreEnv } from "./db/store"
import type { Fleet } from "./fleet"

// The move of Core's data out of the ForemanState Durable Object and into the database chosen with
// BLASTO_DATABASE. scripts/migrate-to-mysql.mjs drives it through /api/migration/. The cutoverGate
// rule in blasto/storage.blasto decides what each call may do. All of this is temporary: it is
// deleted together with the Durable Object.

type Env = StoreEnv & {
  CORE_MIGRATION_SECRET?: string
  LICENSE_TENANT_ID?: string
  STORAGE_BUCKET?: R2Bucket
  R2_BUCKET?: R2Bucket
}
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

/** Rows written or checked in one call. Small enough to stay inside one request's limits on both databases. */
const STEP = 400
/** The most characters of plain text in one file of the backup. */
const CHUNK = 4_000_000
const SOURCES = ["fleet", "credentials", "workers", "jobs", "events", "pending"]
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } })
const frozen = () => reply({ error: "frozen" }, 503, { "Retry-After": "30" })

export class Cutover {
  /** Requests and alarms the Durable Object is still working on. The move waits for this to reach zero. */
  inFlight = 0
  private saved?: Saved
  /** The rows to write, mapped once. The state cannot change while Core is frozen. */
  private mapped?: { rows: Row[], skipped: string[] }

  constructor(private ctx: DurableObjectState, private env: Env, private fleet: Fleet, private hooks: Hooks) {}

  private get state(): Saved {
    return this.saved ??= this.fleet.get("cutover") ?? { frozen: false }
  }

  /** Whether work the Durable Object starts itself ("alarm" or "wait") must stop: Core is frozen. */
  held(kind: "alarm" | "wait") {
    return decide("cutoverGate", { kind, frozen: this.state.frozen }) === "pass" ? null : frozen()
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
    try {
      this.hooks.initialize()
      const body = request.method === "POST" ? await request.json().catch(() => ({})) as { from?: unknown } : {}
      const from = Number.isSafeInteger(body.from) && Number(body.from) > 0 ? Number(body.from) : 0
      if (step === "freeze") await this.freeze()
      if (step === "unfreeze") await this.thaw()
      if (step === "plan") return reply(await this.plan())
      if (step === "copy") return reply(await this.stored(async store => legacyWrite(store, (await this.rows()).rows, from, STEP)))
      if (step === "verify") return reply(await this.stored(store => this.verify(store, from)))
      if (step === "export") return reply(await this.backup(secret))
      return reply(this.status())
    } catch (error) {
      if (error instanceof LegacyUnknown) return reply({ error: "unknown", reason: error.reason, source: error.source, key: error.key }, 409)
      if (error instanceof RangeError) return reply({ error: "refused", message: error.message }, 409)
      if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
      throw error
    }
  }

  private status() {
    return {
      ...this.state, in_flight: this.inFlight, database: this.env.BLASTO_DATABASE ?? null, object_id: this.ctx.id.toString(),
      backup: !!(this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET),
    }
  }

  private async freeze() {
    if (this.state.frozen) return
    this.save({ frozen: true, frozen_at: Date.now() })
    // The key that encrypts file server secrets is created on first use. Create it now, so the state stays as it is.
    await this.source().seal("")
  }

  private async thaw() {
    if (!this.state.frozen) return
    this.save({ frozen: false, frozen_at: this.state.frozen_at, unfrozen_at: Date.now() })
    await this.hooks.wake()
  }

  private save(state: Saved) {
    this.ctx.storage.transactionSync(() => this.fleet.put("cutover", state))
    this.saved = state
    this.mapped = undefined
  }

  /** Everything the Durable Object holds, with what heartbeats left in memory written down first. */
  private source() {
    const { doc, credentials, partials, seal, open } = this.ctx.storage.transactionSync(() => this.fleet.settle())
    const table = (name: string) => this.hooks.table(name) as any[]
    const state = (kv: Record<string, unknown>): Legacy => ({
      tenant: this.env.LICENSE_TENANT_ID?.trim() || "owner", object_id: this.ctx.id.toString(), doc, credentials,
      workers: table("workers"), jobs: table("jobs"), events: table("events"), pending: table("pending"), kv,
      live: { at: this.state.frozen_at ?? 0, partials, synced: this.hooks.synced() },
    })
    return { state, seal, open }
  }

  private async rows() {
    if (this.mapped) return this.mapped
    const { state, seal } = this.source()
    const mapped = await legacyRows(state(Object.fromEntries(await this.ctx.storage.list())), seal)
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
    const { rows } = await this.rows(), result = await legacyCheck(store, rows, from, STEP)
    if (!result.done) return result
    const counts = (await legacyCounts(store, rows)).filter(row => row.expected !== row.stored)
    const secrets = rows.filter(item => item.sealed), { state, open } = this.source(), tokens = state({}).doc.file_secrets ?? {}
    let unreadable = 0
    for (const { row } of secrets) {
      const [found] = await store.query("SELECT value FROM core_secrets WHERE key_hash=?", [row.key_hash])
      const token = await Promise.resolve().then(() => open(JSON.parse(String(found?.value)))).catch(() => undefined)
      if (token === undefined || token !== tokens[String(row.original_key).slice("file_secret:".length)]) unreadable++
    }
    return { ...result, counts, secrets: { checked: secrets.length, unreadable } }
  }

  /**
   * Write an encrypted copy of everything the Durable Object holds to the object store. Each file
   * holds lines of JSON, encrypted with AES-256-GCM under a key derived from the migration secret
   * with HKDF-SHA-256. The first 12 bytes of a file are its nonce. manifest.json lists the files,
   * and the rows and SHA-256 of every table.
   */
  private async backup(secret: string) {
    const bucket = this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET
    if (!bucket) throw new RangeError("no object store is bound for the backup")
    // Write down what heartbeats left in memory before the tables are read.
    this.source()
    const kv = [...await this.ctx.storage.list()].map(([key, value]) => ({ key, value }))
    const salt = crypto.getRandomValues(new Uint8Array(16)), encoder = new TextEncoder()
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("blasto-core-cutover-backup") },
      await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]),
      { name: "AES-GCM", length: 256 }, false, ["encrypt"])
    const prefix = "cutover/" + this.ctx.id.toString() + "/" + (this.state.frozen_at ?? 0) + "/"
    const tables: Record<string, { rows: number, sha256: string }> = {}, files: { key: string, lines: number, sha256: string }[] = []
    let lines: string[] = [], size = 0
    const flush = async () => {
      if (!lines.length) return
      const plain = encoder.encode(lines.join("")), nonce = crypto.getRandomValues(new Uint8Array(12))
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain))
      const body = new Uint8Array(12 + sealed.length)
      body.set(nonce)
      body.set(sealed, 12)
      const name = prefix + String(files.length + 1).padStart(6, "0") + ".ndjson.enc"
      await bucket.put(name, body)
      files.push({ key: name, lines: lines.length, sha256: await sha256(plain) })
      lines = [], size = 0
    }
    for (const [table, rows] of [...SOURCES.map(name => [name, this.hooks.table(name)] as const), ["kv", kv] as const]) {
      const text = rows.map(row => JSON.stringify({ table, row }) + "\n")
      tables[table] = { rows: rows.length, sha256: await sha256(text.join("")) }
      for (const line of text) {
        if (size && size + line.length > CHUNK) await flush()
        lines.push(line)
        size += line.length
      }
    }
    await flush()
    const manifest = {
      version: 1, object_id: this.ctx.id.toString(), frozen_at: this.state.frozen_at ?? 0, cipher: "AES-256-GCM",
      kdf: "HKDF-SHA-256", info: "blasto-core-cutover-backup", salt: base64(salt), tables, files,
    }
    await bucket.put(prefix + "manifest.json", JSON.stringify(manifest))
    return { prefix, files: files.length, tables }
  }
}
