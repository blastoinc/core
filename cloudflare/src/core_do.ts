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
import { userKey } from "./tenants"
import { BrowserSessions } from "./browser"
import { Fleet } from "./fleet"
import { workerReport } from "./routing"
import { API, ComponentUpdates } from "./component_updates"
import { StackUpdates } from "./stack_updates"
import { Updater } from "./update"
import { ensureReview } from "./review"
import { JobWaits, revised } from "./job_waits"
import { Cutover } from "./cutover"
import { CoreService, readJob, reviewResult, ownsSyncWorker, type Heartbeat, type Host, type Snapshot } from "./core_service"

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
    }, seatLimit => {
      this.fleet.cloudSeatLimit = seatLimit
      return work()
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
    const prefix = body.project === "default" ? "" : body.project + "/"
    const worker = current === "owner" ? prefix + body.worker : userKey("user_sync", current) + "/" + prefix + body.worker
    if (!ownsSyncWorker(worker, current)) return failure(400)
    const { jobs: reported, ...summary } = state
    // Until the worker applies a delete it still reports the job. Do not bring it back meanwhile.
    const deleting = new Set(this.sql.exec("SELECT id, data FROM pending WHERE worker=? AND kind='task'", worker).toArray()
      .filter(row => !ack.includes(String(row.id))).map(row => JSON.parse(String(row.data)))
      .filter(command => command.action === "delete").map(command => command.task_id))
    const jobs = reported.filter(job => !deleting.has(job.task_id))
    const tasks = new Set(jobs.map(job => job.task_id))
    for (const job of jobs) {
      const [row] = this.sql.exec("SELECT data FROM jobs WHERE id=?", prefix + job.task_id).toArray()
      if (row && (readJob(row.data).owner_user_id ?? "owner") !== current) return failure(409)
      job.owner_user_id = current
    }
    const { capabilities = {}, telemetry = {} } = workerReport(body)
    const { max_concurrency, active_jobs }: Record<string, unknown> = body.capabilities ?? {}
    this.synced.set(worker, { node_id: worker, worker_id: worker, kind: "sync", version: state.version,
      last_heartbeat: Date.now() / 1000, telemetry,
      capabilities: { toolchains: {}, features: [], ...capabilities, max_concurrency, active_jobs } })
    const [prev] = this.sql.exec("SELECT data FROM workers WHERE id=?", worker).toArray()
    const stored = new Map(this.sql.exec("SELECT id, data FROM jobs WHERE worker=?", worker).toArray()
      .map((r) => [String(r.id), String(r.data)]))
    const same = prev && String(prev.data) === JSON.stringify(summary) && !events.length && !ack.length &&
      stored.size === jobs.length &&
      jobs.every((job: any) => stored.get(prefix + job.task_id) === JSON.stringify(job))
    if (same) return this.pendingReply(worker)
    const byTask = new Map(jobs.map(job => [job.task_id, job]))
    this.fleet.trust(current, "worker", policy => {
      for (const event of events) {
        const job = byTask.get(event.task_id)
        if (job) policy.reportTools(job, [event])
      }
      for (const job of jobs) {
        const previous = stored.get(prefix + job.task_id)
        if (previous && readJob(previous).status === job.status) continue
        if (job.status === "running") policy.audit("jobs.run", "reported", job, { prompt: job.prompt })
        else if (previous) policy.finishRun(job, job)
      }
    })
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT OR REPLACE INTO workers VALUES (?,?,?)",
        worker,
        heartbeat,
        JSON.stringify(summary),
      )
      // A heartbeat replaces this worker's snapshot. Carry dashboard edits
      // forward only when the same worker reports the same result.
      const incoming = new Map(jobs.map(job => {
        delete job.review
        return [prefix + job.task_id, job]
      }))
      const removed: string[] = []
      for (const row of this.sql.exec("SELECT id, data FROM jobs WHERE worker=?", worker)) {
        const id = String(row.id)
        const job = incoming.get(id)
        if (!job) removed.push(id)
        else {
          const { review, ...old } = JSON.parse(String(row.data))
          if (JSON.stringify(old) === JSON.stringify(job)) incoming.delete(id)
          else if (review && reviewResult(old) === reviewResult(job)) job.review = review
        }
      }
      if (removed.length) this.fleet.buryJobs(body.project, removed.map(id => readJob(stored.get(id))))
      for (const id of removed) {
        this.sql.exec("DELETE FROM jobs WHERE id=?", id)
        this.sql.exec("DELETE FROM events WHERE job=?", id)
      }
      for (const [id, job] of incoming) {
        ensureReview(job)
        this.sql.exec("INSERT OR REPLACE INTO jobs VALUES (?,?,?)", id, worker, JSON.stringify(job))
      }
      for (const event of events) {
        if (!tasks.has(event.task_id)) continue
        this.sql.exec("INSERT INTO events(job,data) VALUES (?,?)", prefix + event.task_id, JSON.stringify(event))
      }
      this.sql.exec("DELETE FROM events WHERE id <= (SELECT max(id) FROM events)-2000")
      for (const id of ack) this.sql.exec("DELETE FROM pending WHERE id=? AND worker=?", id, worker)
    })
    if (owner?.email) {
      for (const job of jobs) {
        if (!["needs_human", "review", "blocked"].includes(job.status)) continue
        const previous = stored.get(prefix + job.task_id)
        if (previous && readJob(previous).status === job.status) continue
        notify(owner, "notification", "Review task " + job.task_id + " (" + job.status + ") in Blasto Core.",
          job.status === "needs_human" ? "human_needed" : "activity")
      }
    }
    // A worker can join or receive more work after the initial pause.
    this.fleet.trust(current, "worker", policy => {
      const paused = policy.paused({})
      if (paused && !state.paused) this.enqueue(worker, "control", { action: "pause" })
      for (const job of jobs)
        if (["waiting", "running", "needs_human"].includes(job.status) && (paused || policy.paused(job)))
          this.enqueue(worker, "task", { task_id: job.task_id, action: "stop" })
    }, true)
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
    const provider_metrics: Record<string, unknown> = {}
    const providers: Record<string, unknown> = {}
    let version = "0.2.2",
      max_jobs = 0,
      paused = false
    for (const row of workers) {
      const state: Snapshot = JSON.parse(String(row.data))
      for (const [k, m] of Object.entries(state.provider_metrics ?? {}))
        provider_metrics[String(row.id).slice(0, 8) + "/" + k] = m
      version = state.version
      max_jobs += state.max_jobs
      paused ||= state.paused
      for (const [key, value] of Object.entries(state.providers)) {
        providers[String(row.id).slice(0, 8) + "/" + key] = value
      }
    }
    const counts: Record<string, number> = {
      waiting: 0, running: 0, review: 0, needs_human: 0, blocked: 0, paused: 0, stopped: 0,
    }
    const jobs = !this.ready ? [] : this.sql
      .exec("SELECT data FROM jobs WHERE substr(id,1,instr(id,'/'))=?", prefix)
      .toArray()
      .map((row) => {
        const job = readJob(row.data)
        ensureReview(job, "sync/" + prefix + job.task_id)
        if (Object.hasOwn(counts, job.status)) counts[job.status]++
        return job
      })
    return {
      ...API,
      provider_metrics,
      version,
      providers,
      max_jobs,
      paused,
      counts,
      jobs,
      workers: workers.map(({ id, seen }) => ({ id, seen })),
    }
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
