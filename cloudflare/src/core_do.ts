import { TelemetryWindow } from "./intake-bridge"
import { control } from "./trust"
import { base as scheduleBase } from "./schedules"
import { Hub } from "./connectors"
import { Remote } from "./remote_desktop"
import { type MailState, type Notify } from "./email"
import { Licensing } from "./licensing"
import { databaseConfig, failure } from "./contract"
import { Storage } from "./storage"
import { cloudMode, ManagedStore } from "./db/managed"
import { StorageUnavailable } from "./db/store"
import { Access } from "./access"
import { DurableObject } from "cloudflare:workers"

import type { Env } from "./index"
import { BrowserSessions } from "./browser"
import { Fleet } from "./fleet"
import { ComponentUpdates } from "./component_updates"
import { StackUpdates } from "./stack_updates"
import { Updater } from "./update"
import { ensureReview } from "./review"
import { JobWaits, revised } from "./job_waits"
import { Cutover } from "./cutover"
import { CoreService, readJob, ownsSyncWorker, syncedSnapshot, type Heartbeat, type Host } from "./core_service"
import { reportedSyncJobs, reviewSyncJob, syncAudit, syncEventHistory, syncJobId, syncLiveReport, syncNotify,
  syncStatuses, syncStops, syncWorkerName } from "./sync_heartbeat"

export class ForemanState extends DurableObject<Env> {
  claimingOwner = false
  telemetry = new TelemetryWindow()
  hub: Hub
  fleet: Fleet
  remote?: Remote
  browser: BrowserSessions
  updater: Updater
  stack: StackUpdates
  licensing: Licensing
  // Telemetry changes on every sync, so it stays in memory to save SQLite writes.
  synced = new Map<string, Record<string, unknown>>()
  access: Access
  sql = this.ctx.storage.sql
  private clients = new Map<ReadableStreamDefaultController<Uint8Array>, string>()
  private waits = new JobWaits(() => {
    const mark = this.fleet.jobMarks()
    return (project, id) => mark(project, id) ?? this.syncedMark((project === "default" ? "" : project + "/") + id)
  })
  private encoder = new TextEncoder()
  // The move to the database. It goes with this Durable Object.
  private cutover: Cutover
  private managed?: ManagedStore

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.fleet = new Fleet(this.sql, env, ctx)
    this.cutover = new Cutover(ctx, env, this.fleet, {
      initialize: () => this.initialize(), synced: () => Object.fromEntries(this.synced),
      // In the order the rows were stored: queued commands are delivered in that order.
      table: name => this.sql.exec("SELECT * FROM " + name + " ORDER BY rowid").toArray(),
      wake: () => this.scheduleAlarm(Date.now()),
    })
    this.fleet.onJobs = () => this.waits.check()
    const mode = cloudMode(env)
    if (mode === "managed") {
      this.managed = new ManagedStore(ctx, env)
    } else if (mode === "existing") {
      ctx.blockConcurrencyWhile?.(() => this.fleet.loadConnections())
    } else throw new StorageUnavailable()
    this.hub = new Hub(this.fleet, env)
    this.licensing = new Licensing(env, ctx.storage)
    this.browser = new BrowserSessions(this.fleet)
    this.updater = new Updater(env, this.fleet)
    this.stack = new StackUpdates(this.fleet)
    this.access = new Access(this.fleet)
    this.ready = !!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending'").toArray().length
  }

  private coordinate<T>(work: () => Promise<T>) {
    if (!this.managed) return work()
    return this.managed.run(() => this.initialize(), async config => {
      if (JSON.stringify(this.fleet.get("storage")) !== JSON.stringify(config)) this.fleet.put("storage", config)
      await this.fleet.loadConnections()
      await this.wakeSchedules()
    }, async (seatLimit, checkpoint) => {
      this.fleet.cloudSeatLimit = seatLimit
      this.fleet.commitUsage = checkpoint
      try { return await work() }
      finally { this.fleet.commitUsage = undefined }
    })
  }

  private alarmWrite = Promise.resolve()

  scheduleAlarm(deadline: number) {
    // Serialize read/compare/write across component expiry, backup and schedule requests.
    const write = this.alarmWrite.then(async () => {
      if (typeof this.ctx.storage.getAlarm !== "function" || typeof this.ctx.storage.setAlarm !== "function") return
      const pending = await this.ctx.storage.getAlarm()
      if (pending === null || pending > deadline) await this.ctx.storage.setAlarm(deadline)
    })
    this.alarmWrite = write.catch(() => {})
    return write
  }

  async wakeSchedules(state = this.fleet.current()) {
    let first = Infinity
    for (const record of this.fleet.schedules(state))
      if (record.status === "active" && record.next_run_at) first = Math.min(first, Date.parse(record.next_run_at))
    const lease = this.fleet.nextLeaseExpiry(state)
    if (Number.isFinite(lease)) first = Math.min(first, Math.ceil(lease * 1000) + 1000)
    if (Number.isFinite(first)) await this.scheduleAlarm(first)
  }

  componentUpdates() {
    return new ComponentUpdates(this.fleet, JSON.parse(this.env.BLASTO_UPDATE_ADAPTERS || "{}"),
      undefined, undefined, expires => this.ctx.waitUntil(this.scheduleAlarm(Math.ceil(expires * 1000) + 1000)),
      this.env.BLASTO_ALERT_HOOK)
  }

  databaseChecked = false

  // BLASTO_DATABASE applies until the owner saves a storage configuration.
  private async setupDatabase() {
    if (!this.env.BLASTO_DATABASE) return
    try {
      const storage = new Storage(this.env, this.ctx.storage, databaseConfig(this.env.BLASTO_DATABASE))
      await storage.test()
      this.initialize()
      const saved = this.fleet.get("storage")
      if (saved) return saved
      this.fleet.put("storage", storage.config)
      return storage.config
    } catch (e) {
      console.error("database setup", String(e))
    }
  }

  ready: boolean

  initialize() {
    this.fleet.initialize()
    if (this.ready) return
    // Schema writes count against the rows-written quota; skip once the tables exist.
    try {
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending'").toArray().length)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY, seen TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, worker TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, job TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, worker TEXT, kind TEXT, data TEXT);
    `)
    } catch (e) {
      console.error("do schema", String(e))
    }
    this.ready = true
  }

  broadcast(project?: string) {
    for (const [client, id] of this.clients) {
      if (project && id !== project) continue
      if ((client.desiredSize ?? 0) <= 0) {
        client.close()
        this.clients.delete(client)
      } else client.enqueue(this.encoder.encode("data: update\n\n"))
    }
  }

  subscribe(project: string) {
    let client: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = controller
        this.clients.set(client, project)
        client.enqueue(this.encoder.encode("data: connected\n\n"))
      },
      cancel: () => {
        this.clients.delete(client)
      },
    })
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    })
  }

  sync(body: Heartbeat, owner: MailState, notify: Notify, current: string) {
    this.fleet.ensureProject(body.project)
    const { state, heartbeat, events, ack } = body
    const worker = syncWorkerName(body.project, body.worker, current), key = (task: string) => syncJobId(body.project, task)
    if (!ownsSyncWorker(worker, current)) return failure(400)
    const { jobs: reported, ...summary } = state
    const pending = this.sql.exec("SELECT id, kind, data FROM pending WHERE worker=? AND kind='task'", worker).toArray()
      .map(row => ({ id: String(row.id), kind: String(row.kind), data: String(row.data) }))
    const jobs = reportedSyncJobs(reported, pending, ack)
    const tasks = new Set(jobs.map(job => job.task_id))
    for (const job of jobs) {
      const [row] = this.sql.exec("SELECT data FROM jobs WHERE id=?", key(job.task_id)).toArray()
      if (row && (readJob(row.data).owner_user_id ?? "owner") !== current) return failure(409)
      job.owner_user_id = current
    }
    this.synced.set(worker, syncLiveReport(body, worker, Date.now()))
    const [prev] = this.sql.exec("SELECT data FROM workers WHERE id=?", worker).toArray()
    const stored = new Map(this.sql.exec("SELECT id, data FROM jobs WHERE worker=?", worker).toArray()
      .map((r) => [String(r.id), String(r.data)]))
    const same = prev && String(prev.data) === JSON.stringify(summary) && !events.length && !ack.length &&
      stored.size === jobs.length &&
      jobs.every(job => stored.get(key(job.task_id)) === JSON.stringify(job))
    if (same) return this.pendingReply(worker)
    const statuses = syncStatuses(body.project, jobs, stored)
    const incoming = new Map(jobs.map(job => [key(job.task_id), job]))
    const removed = [...stored.keys()].filter(id => !incoming.has(id))
    for (const [id, job] of incoming) {
      const next = reviewSyncJob(job, stored.get(id))
      if (next) incoming.set(id, next)
      else incoming.delete(id)
    }
    syncAudit(this.fleet, current, statuses, events)
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT OR REPLACE INTO workers VALUES (?,?,?)",
        worker,
        heartbeat,
        JSON.stringify(summary),
      )
      if (removed.length) this.fleet.buryJobs(body.project, removed.map(id => readJob(stored.get(id))))
      for (const id of removed) {
        this.sql.exec("DELETE FROM jobs WHERE id=?", id)
        this.sql.exec("DELETE FROM events WHERE job=?", id)
      }
      for (const [id, job] of incoming) this.sql.exec("INSERT OR REPLACE INTO jobs VALUES (?,?,?)", id, worker, JSON.stringify(job))
      for (const event of events) {
        if (!tasks.has(event.task_id)) continue
        this.sql.exec("INSERT INTO events(job,data) VALUES (?,?)", key(event.task_id), JSON.stringify(event))
      }
      this.sql.exec("DELETE FROM events WHERE id <= (SELECT max(id) FROM events)-?", syncEventHistory())
      for (const id of ack) this.sql.exec("DELETE FROM pending WHERE id=? AND worker=?", id, worker)
    })
    syncNotify(owner, notify, statuses)
    for (const { kind, data } of syncStops(this.fleet, current, state.paused, statuses)) this.enqueue(worker, kind, data)
    this.broadcast(body.project)
    this.waits.check()
    return this.pendingReply(worker)
  }

  private syncedMark(id: string) {
    const [row] = !this.ready ? [] : this.sql.exec(
      "SELECT data, (SELECT max(id) FROM events WHERE job=jobs.id) AS event FROM jobs WHERE id=?", id).toArray()
    return row && row.event + "/" + row.data
  }

  stopSynced(current: string, stop: Record<string, string>) {
    for (const { id } of this.sql.exec("SELECT id FROM workers").toArray()) {
      const worker = String(id)
      if (stop.scope !== "global" && !ownsSyncWorker(worker, current)) continue
      if (["global", "tenant", "user"].includes(stop.scope)) {
        this.sql.exec("DELETE FROM pending WHERE worker=?", worker)
        this.enqueue(worker, "control", { action: "pause" })
      }
      for (const row of this.sql.exec("SELECT data FROM jobs WHERE worker=?", worker).toArray()) {
        const job = JSON.parse(String(row.data))
        if (["bot", "store", "org"].includes(stop.scope) && job[stop.scope + "_id"] !== stop.scope_id) continue
        if (["waiting", "running", "needs_human"].includes(job.status))
          this.enqueue(worker, "task", { task_id: job.task_id, action: "stop" })
      }
    }
  }

  private pendingReply(worker: string) {
    const pending = (kind: string) =>
      this.sql
        .exec("SELECT * FROM pending WHERE worker=? AND kind=? ORDER BY rowid", worker, kind)
        .toArray()
        .map((row) => ({ ...JSON.parse(String(row.data)), id: row.id }))
    // Task actions have their own key: older workers would apply them to the whole queue.
    return Response.json({ answers: pending("answer"), appends: pending("append"), commands: pending("control"), tasks: pending("task") })
  }

  snapshot(prefix: string, current: string) {
    const workers = !this.ready ? [] : this.sql.exec("SELECT * FROM workers ORDER BY seen DESC").toArray()
      .filter(row => ownsSyncWorker(String(row.id), current))
    const jobs = !this.ready ? [] : this.sql.exec("SELECT data FROM jobs WHERE substr(id,1,instr(id,'/'))=?", prefix).toArray()
    return syncedSnapshot(prefix, workers, jobs)
  }

  enqueue(worker: string, kind: string, data: object) {
    this.sql.exec(
      "INSERT INTO pending VALUES (?,?,?,?)",
      crypto.randomUUID(),
      worker,
      kind,
      JSON.stringify(data),
    )
  }

  async alarm() {
    // A frozen Core changes nothing. The thaw starts the alarm again.
    if (this.cutover.held("alarm")) return
    // The move waits for an alarm that is already at work.
    this.cutover.inFlight++
    try {
      await this.coordinate(() => this.tick())
    } finally {
      this.cutover.inFlight--
    }
  }

  private async tick() {
    try {
      this.initialize()
      // Recover jobs first. A slow or failing component update must not delay them.
      this.fleet.expireStaleLeases()
      const preview = this.fleet.expireContextPreviews()
      if (Number.isFinite(preview)) await this.scheduleAlarm(preview)
      await this.componentUpdates().expire()
      for (const record of this.fleet.schedules()) {
        if (record.status !== "active" || !record.next_run_at || Date.parse(record.next_run_at) > Date.now()) continue
        const blocked = await this.licensing.gate()
        this.fleet.license = await this.licensing.periodicStatus()
        const url = new URL(scheduleBase + "/" + record.id + "/run", "https://core.blasto.dev")
        await this.fleet.schedule(url, "POST", {}, record.owner_user_id, undefined, !!blocked)
        this.broadcast(record.project)
      }
    } finally {
      await this.wakeSchedules()
    }
    const config = this.fleet.get("storage") ?? await this.setupDatabase()
    if (!config || config.database === "durable_object") return
    const storage = new Storage(this.env, this.ctx.storage, config)
    const { state, health } = this.fleet.snapshot()
    await storage.save("state", "fleet", state)
    await storage.save("health", "fleet", health)
  }

  async fetch(request: Request) {
    const url = new URL(request.url)
    const moving = this.managed ? undefined : await this.cutover.answer(request)
    if (moving) return moving
    this.cutover.inFlight++
    try {
      const job = request.method === "GET" && url.pathname.match(/^\/api\/jobs\/([\w.-]+)$/)
      if (!job) return await this.respond(request)
      return await this.waits.answer(url.searchParams, job[1], async () => {
        // A request that waited for its job answers after the freeze began.
        const held = this.cutover.held("wait")
        if (held) return { response: held, user: "" }
        const reader = { user: "" }
        return revised(await this.respond(request, reader), reader.user)
      })
    } finally {
      this.cutover.inFlight--
    }
  }

  /** For the Worker that answers from the database: whether this Durable Object is frozen, and by which freeze. */
  moved() {
    return this.cutover.moved()
  }

  private respond(request: Request, reader?: { user: string }) {
    // The base class keeps env and ctx to itself. The handler reads them from here all the same.
    return this.coordinate(() => new CoreService(this as unknown as Host).respond(request, reader))
  }
}
