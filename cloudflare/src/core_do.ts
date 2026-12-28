import { intakeBody, telemetryBusy, TelemetryWindow } from "./intake-bridge"
import { invoke, isBlastoRuntimeError } from "./blasto-runtime"
import { control, prepare, Reject, surface, tier } from "./trust"
import { base as scheduleBase } from "./schedules"
import { scrub } from "./redaction"
import { ask, docs } from "./help_docs"
import { Hub, meta } from "./connectors"
import { render, t } from "./i18n"
import { normalizeLanguage, resolveLanguage, type Language } from "./languages"
import { info, Remote } from "./remote_desktop"
import { importBody, ImportError } from "./memory_import"
import { contextFailure, contextError, contextPath, contextPeerName, systemContext } from "./system_context"
import { mailRoute, notifier, publicMail, recipient, type MailState, type Notify } from "./email"
import { versioned } from "./assets"
import { switcher } from "./switcher"
import { Licensing } from "./licensing"
import { databaseConfig, metadata, failure } from "./contract"
import { WORKER_STORAGE_RULES } from "./storage_policy"
import { Storage, checkKey, fileScope } from "./storage"
import { checkpointKey, latestCheckpoint, saveCheckpoint } from "./state_sync"
import * as sso from "./sso"
import * as idp from "./idp"
import { AI_ROUTE, aiPlan, aiRefusal } from "./ai_route"
import { Access, CHAT_PATH, chatSetting, isTheme, MFA_COOKIE, savePreference, THEME_PATH, themeCookie, userChatSendMode, userPreferences, userTheme, type Caller } from "./access"
import {
  account, cookie, cookieSession, endSessions, equal, hash, legacyGithub, liveSession, sessionCookie, signedIn, type Owner,
} from "./auth"
import { Refused, hasPermission } from "./rbac"
import { html, loginPage } from "./ui"
import { association } from "./well_known"
import { handles as qrHandles, isPublic as qrPublic, route as qrRoute } from "./qr_login"
import { clientIp, guard, loginCsp, siteKey } from "./turnstile"
import { DurableObject } from "cloudflare:workers"

import type { Env } from "./index"
import { tenantRoute, validateUserId, userKey } from "./tenants"
import { BrowserSessions, reply } from "./browser"
import { Fleet, transition } from "./fleet"
import { workerReport } from "./routing"
import { taskTitle } from "./titles"
import { API, Busy, ComponentUpdates } from "./component_updates"
import { StackUpdates, stackPath } from "./stack_updates"
import { Updater } from "./update"
import { ensureReview, type ReviewJob } from "./review"
import { JobWaits, revised } from "./job_waits"
import { Cutover } from "./cutover"

interface Job extends ReviewJob {
  task_id: string
  title?: string
  prompt?: string
  status: string
  human_question?: { asked_at: string }
}

// PR metadata and an absent or null route do not identify a new execution result.
const pullFields = new Set(["pr", "pr_url", "pr_unlinked", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"])
function reviewResult(job: Job) {
  return JSON.stringify(Object.entries(job).filter(([key, value]) =>
    !pullFields.has(key) && !(key === "resolved" && value == null)))
}

function readJob(data: unknown): Job {
  const job: Job = JSON.parse(String(data))
  job.title ||= taskTitle(job.prompt ?? "", job.task_id)
  return job
}

function ownsSyncWorker(id: string, current: string) {
  return current === "owner" ? !id.startsWith("user_sync:") : id.startsWith(userKey("user_sync", current) + "/")
}

interface Snapshot {
  version: string
  max_jobs: number
  paused: boolean
  provider_metrics?: Record<string, unknown>
  providers: Record<string, unknown>
  jobs: Job[]
}
interface Heartbeat {
  project: string
  worker: string
  heartbeat: string
  state: Snapshot
  events: { task_id: string }[]
  ack: string[]
  capabilities?: Record<string, unknown>
  telemetry?: Record<string, unknown>
}

export class ForemanState extends DurableObject<Env> {
  private claimingOwner = false
  private telemetry = new TelemetryWindow()
  private hub: Hub
  private fleet: Fleet
  private remote?: Remote
  private browser: BrowserSessions
  private updater: Updater
  private stack: StackUpdates
  private licensing: Licensing
  // Telemetry changes on every sync, so it stays in memory to save SQLite writes.
  private synced = new Map<string, Record<string, unknown>>()
  private access: Access
  private sql = this.ctx.storage.sql
  private clients = new Map<ReadableStreamDefaultController<Uint8Array>, string>()
  private waits = new JobWaits(() => {
    const mark = this.fleet.jobMarks()
    return (project, id) => mark(project, id) ?? this.syncedMark((project === "default" ? "" : project + "/") + id)
  })
  private encoder = new TextEncoder()
  // The move to the database. It goes with this Durable Object.
  private cutover: Cutover

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.fleet = new Fleet(this.sql, env, ctx)
    this.cutover = new Cutover(ctx, env, this.fleet, {
      initialize: () => this.initialize(), synced: () => Object.fromEntries(this.synced),
      table: name => this.sql.exec("SELECT * FROM " + name + " ORDER BY 1").toArray(),
      wake: () => this.scheduleAlarm(Date.now()),
    })
    this.fleet.onJobs = () => this.waits.check()
    ctx.blockConcurrencyWhile?.(() => this.fleet.loadConnections())
    this.hub = new Hub(this.fleet, env)
    this.licensing = new Licensing(env, ctx.storage)
    this.browser = new BrowserSessions(this.fleet)
    this.updater = new Updater(env, this.fleet)
    this.stack = new StackUpdates(this.fleet)
    this.access = new Access(this.fleet)
    this.ready = !!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending'").toArray().length
  }

  private alarmWrite = Promise.resolve()

  private scheduleAlarm(deadline: number) {
    // Serialize read/compare/write across component expiry, backup and schedule requests.
    const write = this.alarmWrite.then(async () => {
      if (typeof this.ctx.storage.getAlarm !== "function" || typeof this.ctx.storage.setAlarm !== "function") return
      const pending = await this.ctx.storage.getAlarm()
      if (pending === null || pending > deadline) await this.ctx.storage.setAlarm(deadline)
    })
    this.alarmWrite = write.catch(() => {})
    return write
  }

  private async wakeSchedules(state = this.fleet.current()) {
    let first = Infinity
    for (const record of this.fleet.schedules(state))
      if (record.status === "active" && record.next_run_at) first = Math.min(first, Date.parse(record.next_run_at))
    const lease = this.fleet.nextLeaseExpiry(state)
    if (Number.isFinite(lease)) first = Math.min(first, Math.ceil(lease * 1000) + 1000)
    if (Number.isFinite(first)) await this.scheduleAlarm(first)
  }

  private componentUpdates() {
    return new ComponentUpdates(this.fleet, JSON.parse(this.env.BLASTO_UPDATE_ADAPTERS || "{}"),
      undefined, undefined, expires => this.ctx.waitUntil(this.scheduleAlarm(Math.ceil(expires * 1000) + 1000)),
      this.env.BLASTO_ALERT_HOOK)
  }

  private databaseChecked = false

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

  private ready: boolean

  private initialize() {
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

  private broadcast(project?: string) {
    for (const [client, id] of this.clients) {
      if (project && id !== project) continue
      if ((client.desiredSize ?? 0) <= 0) {
        client.close()
        this.clients.delete(client)
      } else client.enqueue(this.encoder.encode("data: update\n\n"))
    }
  }

  private subscribe(project: string) {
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

  private sync(body: Heartbeat, owner: MailState, notify: Notify, current: string) {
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

  private stopSynced(current: string, stop: Record<string, string>) {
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

  private snapshot(prefix: string, current: string) {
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

  private enqueue(worker: string, kind: string, data: object) {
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
      await this.tick()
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
    const moving = await this.cutover.answer(request)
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

  private async respond(request: Request, reader?: { user: string }) {
    const url = new URL(request.url)
    let path = invoke("intakePath", url.pathname)
    const context = path === contextPath || path.startsWith(contextPath + "/")
    const get = request.method === "GET"
    const known = get && association(path, this.env as unknown as Record<string, string | undefined>)
    if (known) return Response.json(known, { headers: { "Cache-Control": "no-store" } })
    const post = request.method === "POST"
    if (this.env.BLASTO_DATABASE && !this.databaseChecked) {
      this.databaseChecked = true
      if (!this.fleet.get("storage")) await this.scheduleAlarm(Date.now())
    }
    const auth = request.headers.get("Authorization") ?? ""
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const browser = normalizeLanguage(cookie(request, "blasto_language"))
    let lang = resolveLanguage(browser, request.headers.get("Accept-Language"))
    const intake = path.startsWith("/api/intake/") && invoke("intakeRoute", request.method + " " + path)
    const trust = path.startsWith("/api/trust/")
    const schedules = path === scheduleBase || path.startsWith(scheduleBase + "/")
    const contract = /^\/api\/(workers$|capabilities$|browser\/)/.test(path)
    const refuse = (status: number) => trust || schedules ? Response.json({ ok: false, api_version: "v1",
      code: status === 401 ? "unauthorized" : "forbidden", error: t("rejected", lang) }, { status }) : contract ? reply({}, status) : failure(status, t("rejected", lang))
    try {
      const digest = await hash(token)
      const owner: Owner | null = this.fleet.get("owner")
      if (post && !owner && path === "/api/auth/password") path = "/auth/setup"
      const apiToken = this.env.CORE_API_TOKEN || this.env.FOREMAN_API_TOKEN
      const bearer = (!!apiToken && equal(auth, "Bearer " + apiToken))
        || (!!owner?.token && equal(digest, owner.token))
      const apiClient = token && path.startsWith("/api/")
      const session = apiClient ? null : await cookieSession(this.fleet, owner, request)
      const existing = !apiClient && (session ? session.user_id === "owner" : await signedIn(owner, request))
      const local: Caller | null = existing || bearer ? null
        : session && !token ? { user: this.access.users()[session.user_id], kind: "session" } : await sso.identify(this.fleet,this.access,token || sessionCookie(request))
          ?? await idp.appCaller({ fleet: this.fleet, access: this.access }, request.method + " " + path, token)
      const signed = existing || (!token && local?.user.id === "owner")
      const mfaToken = request.headers.get("X-Blasto-MFA") || request.headers.get("X-Foreman-MFA")
        || cookie(request, MFA_COOKIE) || cookie(request, "foreman_mfa")
      const verified = mfaToken ? await hash(mfaToken) : ""
      const app = path === AI_ROUTE && post && !token
        ? await idp.clientCaller({ fleet: this.fleet, access: this.access, env: this.env }, request) : null
      const caller = this.access.identify(token && digest, bearer, signed) ?? local ?? app?.caller ?? null
      let current = validateUserId(caller?.kind === "service" && request.headers.has("X-Blasto-User-Id")
        ? request.headers.get("X-Blasto-User-Id") : caller?.user.id ?? "owner")
      if (get && path === "/api/capabilities") return reply(metadata)
      const help = path === "/api/help/docs" || path === "/api/help/ask"
      const preferenceUser = help && caller ? caller.user.id : current
      const saved = userPreferences(this.fleet, preferenceUser).preferred_language ??
        (preferenceUser === "owner" ? this.fleet.get("preferred_language") : undefined)
      lang = resolveLanguage(saved ?? browser, request.headers.get("Accept-Language"))
      // authorize() below limits what each caller may do.
      const admin = !!caller
      const notify = notifier(this.env, promise => this.ctx.waitUntil(promise), this.fleet)
      const provider: idp.Context = { fleet: this.fleet, access: this.access, env: this.env, origin: url.origin, lang,
        service: bearer, session, caller, verified, notify }
      if (idp.handles(path)) {
        this.initialize()
        if (post && ["/token", "/introspect"].includes(path)) {
          const blocked = await (this.licensing ??= new Licensing(this.env, this.ctx.storage)).gate(lang)
          if (blocked) return blocked
        }
        return await idp.route(provider, request)
      }
      if (path === "/" || path === "/security") {
        const mode = signed ? "settings" : owner ? (owner.github ? "github" : "login")
          : apiToken || legacyGithub(this.env) ? "protected" : "setup"
        const login = !((signed || local) && path === "/")
        const page = (await versioned(render(login ? loginPage.replace("__MODE__", mode) : html, signed || local ? lang : browser ?? lang)))
          .replace("__TURNSTILE__", siteKey(this.env))
        return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": login ? loginCsp(this.env) : "img-src 'self' data: blob: https:" } })
      }
      const connector = path === "/api/connections/providers" ||
        (path.startsWith("/api/connectors/") && !/^\/api\/connectors\/1password(\/|$)/.test(path))
      const scoped = connector && !admin && token.startsWith("bt_")
      if (connector && !admin && !scoped) return Response.json({ ...meta, error: t("hub_auth", lang) }, { status: 401 })
      if (!get && (signed || (local && !token) || path.startsWith("/auth/")) && request.headers.get("Origin") !== url.origin) {
        if (connector) return Response.json({ ...meta, error: t("hub_origin", lang) }, { status: 403 })
        return context ? contextError(403, "forbidden", t("hub_origin", lang)) : refuse(403)
      }
      // Ending a broker session also ends the app sessions that came from it.
      const orphans = () => endSessions(this.fleet, s => !!s.sso && !liveSession(this.fleet, s.sid))
      if (post && path === "/auth/logout") {
        await sso.clear(this.fleet,request)
        orphans()
      }
      if (path === sso.adminPath || path.startsWith(sso.prefix)) {
        if (path === sso.adminPath || path === sso.prefix+"link/confirm") {
          if (!caller) return refuse(401)
          this.access.authorize(caller, request.method, path, "default", verified)
        }
        const response = await sso.route(this.fleet,this.access,request,caller,t("sso_error",lang))
        if (session && post && path === sso.prefix+"logout") endSessions(this.fleet, s => s.sid === session.sid)
        orphans()
        return response
      }
      // OAuth providers redirect the browser back here; the callback is bound to its state cookie.
      const oauthCallback = /^\/api\/connections\/oauth\/\w+\/callback$/.test(path)
      const recovery = post && publicMail.includes(path)
      if (!caller && get && path === "/api/tenants/me" && !owner && !apiToken && !legacyGithub(this.env))
        return tenantRoute({}, request.method, path, {}, current)!
      const viewer = get && path.startsWith("/api/browser/sessions/") && url.searchParams.has("view_token")
      const latest = get && path.match(/^\/api\/state\/checkpoints\/([\w.:-]+)\/latest$/)
      const checkpoint = latest || (post && path === "/api/state/checkpoints")
      const contextPeer = context && !caller && token && contextPeerName(this.fleet, request.method, url, digest)
      if (!admin && !contextPeer && !scoped && !recovery && !checkpoint && !oauthCallback && !viewer && !qrPublic(request.method, path) && path.startsWith("/api/") && !(token && (path.startsWith("/api/nodes/") || path === "/api/config" || qrHandles(request.method, path))))
        return context ? contextError(401, "unauthorized", t("context_unauthorized", lang)) : refuse(401)
      // Check for room before the license check-in, the body and the state, which all cost time under load.
      if (post && caller && path === "/api/intake/telemetry") {
        const wait = this.telemetry.admit(current)
        if (wait) return telemetryBusy(wait, lang)
      }
      if ((intake || !get || /^\/api\/nodes\/.*(claim|heartbeat|complete|register)$/.test(path)) &&
          !["/auth/setup", "/auth/login", "/auth/logout", "/api/license/activate", "/api/license/redeem",
            "/api/auth/sso/backchannel-logout", "/api/auth/qr/create", "/api/auth/qr/redeem",
            "/api/auth/qr/approve"].includes(path)) {
        const blocked = await (this.licensing ??= new Licensing(this.env, this.ctx.storage)).gate(lang)
        if (blocked) return blocked
        this.fleet.license = await this.licensing.periodicStatus(lang)
      }
      const form = path === "/auth/setup" && request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")
      const body = get || path === "/api/files" || path.startsWith("/api/files/") ? {} :
        context && invoke("contextRoute", request.method + " " + path.slice(contextPath.length + 1)) === "preview" ? await importBody(request) :
        intake ? await intakeBody(request) :
        form ? Object.fromEntries(new URLSearchParams(await request.text())) : JSON.parse((await request.text()) || "{}")
      if (post) {
        const blocked = await guard(path, body, this.env, clientIp(request), url.hostname, lang, "core")
        if (blocked) return blocked
      }
      if (path.startsWith("/api/updates/") && (!body || typeof body !== "object" || Array.isArray(body)))
        throw new TypeError()
      const readOnly = get && path !== "/api/updates/status" && path !== "/api/auth/qr/status"
      if (!readOnly && path !== "/api/trust/dry-run") this.initialize()
      if (contextPeer) return await systemContext(this.fleet, request.method, url, body, current, "member", true, lang, "peer:" + contextPeer)
      if ((trust || schedules || intake) && (!body || typeof body !== "object" || Array.isArray(body))) throw new Reject()
      const pid = url.searchParams.get("project") || body.project || "default"
      const bound = caller?.kind === "token" ? caller.user.token_surface : undefined
      const source = surface(bound, request.headers.get("X-Blasto-Surface"), url.searchParams.get("surface"), body.surface)
      const command = control(url, request.method, body)
      if (scoped) {
        current = this.fleet.connectorLease(digest, command)
        lang = resolveLanguage(userPreferences(this.fleet, current).preferred_language ?? browser,
          request.headers.get("Accept-Language"))
        command!.lease_token = token
      }
      if (caller && !oauthCallback && path.startsWith("/api/")) {
        if (intake) {
          this.access.authorize(caller, request.method, intake, "default", verified)
          if (!get && (bound || source === "carplay")) throw new Reject("carplay_forbidden")
          const intakeUrl = path === url.pathname ? url : new URL(path + url.search, url)
          const result = await this.fleet.intake(intakeUrl, request.method, body, current, caller.user, !!token, lang)
          if (!get) {
            const database = this.fleet.get("storage")?.database
            if (database && database !== "durable_object") await this.scheduleAlarm(Date.now() + 1000)
            this.broadcast("default")
          }
          return result
        }
        this.access.authorize(caller, request.method, path, pid, verified)
        if (reader) reader.user = current
        if (bound && !get && !trust) throw new Reject("carplay_forbidden")
        const key = path.match(/^\/api\/ai\/keys\/(global|user)\/([\w.-]+)$/)
        if (key) {
          if (key[1] === "global" && (caller.user.core_role !== "owner" || current !== caller.user.id)) return refuse(403)
          if (!get && source === "carplay") throw new Reject("carplay_forbidden")
          if (!["GET", "PUT", "DELETE"].includes(request.method)) return refuse(405)
        }
        if (path === "/api/files" || path.startsWith("/api/files/"))
          return await this.files(request, path, current, lang)
        if (schedules) {
          if (!get && source === "carplay") throw new Reject("carplay_forbidden")
          const result = await this.fleet.schedule(url, request.method,
            scrub(this.fleet.connections("", current).redact(body, true)), current, caller.user)
          if (!get) {
            await this.wakeSchedules()
            const database = this.fleet.get("storage")?.database
            if (database && database !== "durable_object") await this.scheduleAlarm(Date.now() + 1000)
            this.broadcast()
          }
          return result
        }
        if (trust) {
          if (post && path === "/api/trust/leases" && caller.user.core_role !== "owner") throw new Reject("forbidden")
          const data = get ? Object.fromEntries(url.searchParams) : body
          const prepared = await prepare(data, post && path === "/api/trust/leases")
          const result = this.fleet.trust(current, source, policy =>
            policy.route(request.method, path, data, prepared), get || path === "/api/trust/dry-run")
          const headers = { "Cache-Control": "no-store" }
          if (typeof result === "string") return new Response(result, { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } })
          if (result.drained) {
            this.stopSynced(current, result.stop)
            this.broadcast()
          }
          return Response.json({ ok: true, api_version: "v1", ...result }, { headers })
        }
        if (command && !connector) {
          const session = command.action === "browser.action" ?
            this.fleet.get("browser")?.sessions?.[path.split("/")[4]] : undefined
          const bot = session && (session.owner_user_id ?? "owner") === current ? session.bot_id : undefined
          const prepared = await prepare(bot ? { ...command, bot_id: bot } : command)
          this.fleet.trust(current, source, policy => policy.gate(command, prepared, bot))
        }
        if (key) return await this.fleet.keySettings(request.method, key[2], body, pid, key[1] === "user" ? current : undefined)
        if (help) {
          let identity = caller.kind === "service" ? "service:owner" : caller.user.id
          if (caller.kind !== "service" && caller.user.created_at) identity += ":" + caller.user.created_at
          if ("expected_user" in body && body.expected_user !== identity) return refuse(403)
          const language = normalizeLanguage(saved) ??
            resolveLanguage(get ? url.searchParams.get("lang") : body.language, request.headers.get("Accept-Language"))
          const headers = { "Cache-Control": "no-store" }
          if (get && path === "/api/help/docs") return Response.json(docs(language, identity), { headers })
          if (post && path === "/api/help/ask") {
            const suffix = Array.from(new TextEncoder().encode(identity), b => b.toString(16).padStart(2, "0")).join("")
            if (this.env[`BLASTO_AI_${suffix}`])
              this.fleet.trust(caller.user.id, source, policy =>
                policy.reserveRun({}, "model.infer", { product: body.product ?? "core" }, this.env))
            try {
              return Response.json(await ask(this.env, identity, language, body), { headers })
            } catch (e) {
              // A policy runtime failure is a service failure, not an invalid request.
              if (isBlastoRuntimeError(e)) throw e
              return failure(400, t("invalid_request", language))
            }
          }
          return refuse(405)
        }
        if (context) {
          const role = current === caller.user.id ? caller.user.core_role : this.access.users()[current]?.core_role ?? "member"
          return await systemContext(this.fleet, request.method, url, body, current, role, caller.kind === "service" && "service", lang,
            current, at => this.ctx.waitUntil(this.scheduleAlarm(at)))
        }
        if (get && path === "/api/app-switcher") {
          const state = await this.licensing.periodicStatus()
          const headers = { "Cache-Control": "no-store" }
          if (!state.valid) return Response.json({ code: state.code, renewUrl: state.renewUrl },
            { status: state.status === "unavailable" ? 503 : 402, headers })
          return Response.json(switcher(state, this.access.users()[current], this.env, url.hostname), { headers })
        }
        if (path === AI_ROUTE) {
          if (!post) return refuse(405)
          const plan = aiPlan(body, caller.kind === "service", app?.app)
          if (plan.status !== 200) return aiRefusal(plan.status, lang)
          return await this.fleet.routeAI(body, plan, current, source, lang)
        }
        if (path.startsWith("/api/license/")) return await this.licensing.handle(request.method, path, body, lang)
        if (Access.handles(path))
          return await this.access.handle(caller, request.method, path, body, url.origin, verified)
        if (idp.manages(path)) return await idp.manage(provider, request.method, path, body)
      }
      if (recovery || (admin && /^\/api\/(setup\/|email\/|notifications\/email\/)/.test(path)))
        return await mailRoute(this.fleet, this.env, owner, request.method, path, body, notify, current)
      if (path === "/api/preferences" && (get || post)) {
        if (get) return Response.json({ preferred_language: lang, theme_preference: userTheme(this.fleet, current) })
        const theme = body?.theme_preference, themed = theme !== undefined
        if (themed && !isTheme(theme)) return Response.json({ error: t("invalid_theme", lang) }, { status: 400 })
        const language = body?.preferred_language ?? body?.locale
        const preferred_language = themed && language === undefined ? lang : normalizeLanguage(language)
        if (!preferred_language) return Response.json({ error: t("invalid_language", lang) }, { status: 400 })
        if (language !== undefined) {
          savePreference(this.fleet, current, { preferred_language })
          if (current === "owner") this.fleet.put("preferred_language", preferred_language)
        }
        if (themed) savePreference(this.fleet, current, { theme_preference: theme })
        return Response.json({ preferred_language, theme_preference: userTheme(this.fleet, current) },
          themed ? { headers: { "Set-Cookie": themeCookie(theme, url) } } : {})
      }
      if (path === THEME_PATH) {
        if (get) return Response.json({ theme_preference: userTheme(this.fleet, current) })
        if (!["PUT", "PATCH", "POST"].includes(request.method)) return failure(405)
        const theme_preference = body?.theme_preference
        if (!isTheme(theme_preference)) return Response.json({ error: t("invalid_theme", lang) }, { status: 400 })
        savePreference(this.fleet, current, { theme_preference })
        return Response.json({ theme_preference }, { headers: { "Set-Cookie": themeCookie(theme_preference, url) } })
      }
      if (path === CHAT_PATH) {
        const chat_send_mode = body?.chat_send_mode, action = chatSetting(request.method, chat_send_mode)
        if (action === "method") return failure(405)
        if (action === "invalid") return Response.json({ error: t("invalid_chat_send_mode", lang) }, { status: 400 })
        if (action === "save") savePreference(this.fleet, current, { chat_send_mode })
        return Response.json({ chat_send_mode: userChatSendMode(this.fleet, current) })
      }
      if (qrHandles(request.method, path)) {
        // An app may also use the access token Core gave it.
        const app = caller ? null : await idp.appSession(provider, request.method + " " + path, token)
        return await qrRoute(provider, request, body, app?.user ?? caller?.user ?? null, app?.session ?? session, verified)
      }
      if (path.startsWith("/api/auth/") || (path.startsWith("/auth/") && !path.startsWith("/auth/github/"))) {
        // Do not consume two invites while concurrent requests await Admin.
        const claiming = post && path === "/auth/setup"
        if (claiming && (this.claimingOwner || this.fleet.get("owner"))) return new Response(null, { status: 409 })
        if (claiming) this.claimingOwner = true
        try {
          return await account(this.fleet, owner, path, request.method, body, signed, admin, apiToken,
            legacyGithub(this.env), notify, this.env, lang, session)
        } finally {
          if (claiming) this.claimingOwner = false
        }
      }
      if (caller && (/^\/api\/(remote-sessions|connectors\/1password)(\/|$)/.test(path) ||
        path === "/api/secrets" && (get || post && "kind" in body) ||
        path === "/api/secrets/match" && get || path.startsWith("/api/secrets/core-") && request.method === "DELETE")) {
        if (caller.user.core_role === "owner") {
          this.remote ??= new Remote(this.fleet, this.env, this.ctx.id.toString())
          return await this.remote.handle(url, request.method, body, current)
        }
        if (path !== "/api/secrets" || !get) return refuse(403)
      }
      if (connector) {
        const method = request.method as "GET" | "POST" | "PATCH" | "DELETE"
        if (!command) return await this.hub.handle(url, method, body, lang, current, undefined, caller?.user.id !== current)
        const prepared = await prepare(command)
        const response = await this.hub.handle(new URL(path, url.origin), method, command.payload.body, lang, current,
          () => { this.fleet.trust(current, source, policy => policy.gate(command, prepared)) })
        const output = scrub(this.fleet.connections("", current).redact(await response.json()))
        this.fleet.trust(current, source, policy => policy.audit(command.action, response.ok ? "completed" : "failed",
          command, null, output, tier(command.action, command.risk_tier)))
        return Response.json(output, { status: response.status, headers: { "Cache-Control": "no-store" } })
      }
      const prefix = pid === "default" ? "" : pid + "/"
      if (get && path === "/api/storage/policy") return Response.json({ ...metadata, policy: WORKER_STORAGE_RULES })
      if (path === "/api/storage/config" || path === "/api/storage/test") {
        const current = this.fleet.get("storage") ?? {}
        const input = get || !Object.keys(body).length ? current : body.config ?? body
        const access = this.fleet.fileAccess()
        const storage = new Storage(this.env, this.ctx.storage, input, access.nodes, access.secrets,
          Number(this.env.LEASE_TTL) || 120)
        if (request.method === "PUT" && path === "/api/storage/config") {
          await storage.test()
          this.fleet.put("storage", storage.config)
          if (storage.config.database !== "durable_object") await this.scheduleAlarm(Date.now() + 1000)
        } else if (post && path === "/api/storage/test") await storage.test()
        else if (!get || path !== "/api/storage/config") return failure(405)
        return Response.json(storage.status())
      }
      if (checkpoint) {
        const scope = latest ? latest[1] : body.scope_id
        const resolve = () => admin ? current : get || body.lease_id ?
          this.fleet.checkpointOwner(token, digest, scope, get ? undefined : body.lease_id) : undefined
        const uid = resolve()
        if (!uid) return failure(401)
        const allowed = () => uid === resolve()
        const key = checkpointKey(uid, scope)
        const vault = this.fleet.connections(admin ? "" : token, uid)
        if (latest) {
          const pointer = this.fleet.get(key)
          if (!pointer) return failure(404)
          const record = await latestCheckpoint(this.env, this.ctx.storage, pointer)
          if (!allowed()) return failure(409)
          return Response.json({ ...metadata, ...vault.redact(record) })
        }
        const storage = new Storage(this.env, this.ctx.storage, this.fleet.get("storage") ?? {})
        const previous = this.fleet.get(key)?.id
        const pointer = await saveCheckpoint(storage, vault.redact(body, true))
        // The lease can be revoked during an object upload.
        if (!allowed() || previous !== this.fleet.get(key)?.id) return failure(409)
        this.fleet.put(key, pointer)
        return Response.json({ ...metadata, id: pointer.id, scope_id: scope })
      }
      if (path.startsWith("/api/vcs/")) {
        if (post) await this.fleet.refreshOAuth(url.origin, current)
        return await this.fleet.vcs(url, request.method, body, pid, lang, current)
      }
      if (path.startsWith("/api/github/") || path.startsWith("/auth/github/")) {
        const api = admin && path.startsWith("/api/github/")
        if (api) await this.fleet.refreshOAuth(url.origin, current)
        const hub = api ? await this.hub.github(current, url.origin) : []
        const res = await this.fleet.github(url, request, body, admin, notify, lang, current, hub)
        if (res.ok && post && path.startsWith("/api/github/pulls/")) {
          this.broadcast(pid)
          const database = this.fleet.get("storage")?.database
          if (database && database !== "durable_object") await this.scheduleAlarm(Date.now() + 1000)
        }
        return res
      }
      if (/^\/api\/(connections|secrets)(\/|$)/.test(path))
        return await this.fleet.connectionRequest(url, request, body, admin, lang, current,
          admin && get && path === "/api/connections" ? await this.hub.github(current) : [])
      const workerRollout = path === "/api/updates/rollout" &&
        ["scope", "worker_ids", "force", "dry_run"].some(key => key in body)
      if (["/api/health", "/api/status", "/api/updates/components", "/api/updates/rollback"].includes(path) ||
          path.startsWith("/api/recovery/") || path === "/api/updates/rollout" && !workerRollout) {
        try {
          const result = await this.componentUpdates().handle(request.method, path.slice(5), body)
          if (path === "/api/health" || path === "/api/status") {
            result.capabilities = [...info.capabilities, ...result.capabilities, "trust_guardrails"]
            return Response.json({ ...result, trust_guardrails: metadata.capabilities.trust_guardrails },
              { headers: { "Cache-Control": "no-store" } })
          }
          return Response.json(result, { headers: { "Cache-Control": "no-store" } })
        } catch (e) {
          if (e instanceof Busy) return Response.json({error: t("recovery_busy", lang)}, {status: 409})
          throw e
        }
      }
      if (get && path === "/api/update/status") {
        const response = await this.updater.handle(url, request.method, admin, lang)
        return Response.json({ ...await response.json<object>(), ...API }, { headers: response.headers })
      }
      if (path.startsWith("/api/browser/")) {
        const response = await this.browser.handle(url, request.method, body, admin, current)
        if (response.ok && !get) this.broadcast()
        return response
      }
      if (path === stackPath || path.startsWith(stackPath + "/"))
        return this.stack.handle(request.method + " " + path, body, caller?.kind === "service", lang, current)
      if (path === "/api/update" || path.startsWith("/api/update/"))
        return await this.updater.handle(url, request.method, admin, lang)
      if (admin && post && path === "/api/sync/heartbeat")
        return this.sync(scrub(this.fleet.connections("", current).redact(body, true)), recipient(this.fleet, owner, current), notify, current)

      if (admin && post && ["/api/nodes/tokens", "/api/nodes/container"].includes(path)) {
        const tid = crypto.randomUUID(),
          value = tid + "." + crypto.randomUUID() + crypto.randomUUID()
        Object.assign(body, { tid, value, hash: await hash(value) })
      }
      if (admin && post && path === "/api/workers-ai/connect") Object.assign(body, await this.fleet.prepareWorkersAI(body))
      const completing = post && /^\/api\/nodes\/[\w.-]+\/complete$/.test(path)
      const claimOwner = completing ? this.fleet.completionOwner(token, digest, body)
        : path === "/api/nodes/secrets" ? this.fleet.claimOwner(token, digest, body) : undefined
      if (claimOwner && !completing) await this.fleet.refreshOAuth(url.origin, claimOwner)
      const github = claimOwner && !completing
        ? { owner: claimOwner, accounts: await this.hub.github(claimOwner, url.origin) } : undefined
      if (github) this.fleet.rememberGithub(github.accounts)
      const execute = () =>
        this.fleet.run(
          url,
          request.method,
          body,
          admin,
          token,
          digest,
          path === "/api/state" ? { ...this.snapshot(prefix, current), preferred_language: lang } :
            path === "/api/workers" ? { workers: [...this.synced.values()].filter(w => ownsSyncWorker(String(w.worker_id), current)) } : {},
          caller ? (project) => hasPermission(caller.user, "project:read", project) : undefined,
          current, owner?.username,
          lang,
          request.headers.get("X-Blasto-Surface") ?? "",
          !!caller && hasPermission(caller.user, "settings:read"),
          github,
        )
      // Worker status reads advance timers and may schedule the next batch.
      const res = readOnly ? execute() : this.ctx.storage.transactionSync(execute)
      if (res?.ok && post && path === "/api/nodes/register" && typeof body.machine_hash === "string")
        await this.ctx.storage.put("machine-hash", body.machine_hash)
      const database = res?.ok && !readOnly && this.fleet.get("storage")?.database
      if (database && database !== "durable_object")
        await this.scheduleAlarm(Date.now() + 1000)
      if (res?.ok && post && /^\/api\/workspaces\/[\w.-]+\/exec$/.test(path) && this.env.FOREMAN_WORKSPACE_EXECUTOR) {
        const output = await this.executeWorkspace(res, this.env.FOREMAN_WORKSPACE_EXECUTOR)
        const { status, stdout, stderr } = await output.clone().json<Record<string, any>>()
        this.fleet.trust(current, source, policy =>
          policy.audit("workspace.exec", status, command ?? {}, null, { stdout, stderr }, "high_risk"))
        return output
      }
      if (owner && res?.ok && post && /^\/api\/nodes\/[\w.-]+\/revoke$/.test(path))
        notify(owner, "notification", "Worker access revoked for " + path.split("/")[3] + ". Check active jobs.", "worker_health")
      if (res?.ok && post && /^\/api\/nodes\/[\w.-]+\/claim$/.test(path)) {
        const { task } = await res.clone().json<{ task: Job | null }>()
        if (task) {
          await this.fleet.refreshOAuth(url.origin, task.owner_user_id ?? "owner")
          await this.wakeSchedules()
        }
      }
      if (res?.ok && completing && claimOwner)
        notify(recipient(this.fleet, owner, claimOwner), "notification", "Open Blasto Core to review a task (" + body.status + ").",
          body.status === "needs_human" ? "human_needed" : "activity")
      if (res?.ok && post && /^\/api\/nodes\/[\w.-]+\/heartbeat$/.test(path)) {
        const state = this.fleet.current(), id = path.split("/")[3]
        await this.wakeSchedules(state)
        if (state.nodes[id]?.role === "file_server") {
          const access = this.fleet.fileAccess()
          const store = new Storage(this.env, this.ctx.storage, this.fleet.get("storage") ?? {},
            access.nodes, access.secrets, Number(this.env.LEASE_TTL) || 120)
          await store.catchUp(id)
          this.fleet.saveFileNodes(access.nodes)
        }
      }
      if (admin && get && path === "/api/events") return this.subscribe(pid)
      if (res?.ok && post && path === "/api/nodes/ai-chat") return await this.fleet.providerChat(body, lang)
      if (res?.ok && post && path === "/api/nodes/workers-ai") return await this.fleet.workersAI(body, lang, body.owner_user_id)
      if (res?.ok && post && path === "/api/nodes/container" && this.fleet.containerBinding) {
        const { node } = await res.clone().json<{ node: Record<string, unknown> }>()
        await this.fleet.launch(node, url, body.value)
      }
      if (res?.ok && !get)
        this.broadcast(path.startsWith("/api/jobs/") || path === "/api/tasks/submit" || path === "/api/review" ? pid : undefined)
      if (res && (!res.ok || path !== "/api/control")) return res
      if (!admin) return failure(401)
      return this.legacy(prefix, path, get, post, body, current)
    } catch (e) {
      if (isBlastoRuntimeError(e)) throw e
      if (e && typeof e === "object" && "response" in e && (e as { response: Response }).response instanceof Response)
        return (e as { response: Response }).response
      if (e instanceof Reject) return e.response(lang)
      if (trust || schedules || intake) {
        if (e instanceof Refused) return Response.json({ ...e.body, ok: false, api_version: "v1", code: "forbidden",
          error: t("trust_forbidden", lang) }, { status: e.status })
        return new Reject().response(lang)
      }
      if (e instanceof Refused) return Response.json(e.body, { status: e.status, headers: { "Cache-Control": "no-store" } })
      if (context && e instanceof ImportError) return contextFailure(e, lang)
      if (context) return contextError(400, "invalid_request", t("invalid_context", lang))
      if (path.startsWith("/api/updates/"))
        return Response.json({ ok: false, api_version: "1", error: {
          code: "invalid_request", message: t("invalid_body", lang) } }, { status: 400 })
      const error = t(path.startsWith("/api/storage/") ? "storage_unavailable" : "invalid_request", lang)
      return contract ? reply({ error }, 400) : failure(400, error)
    } finally {
      const ended = this.fleet.ended?.splice(0) ?? []
      if (ended.length) this.ctx.waitUntil(idp.notifyLogout(this.fleet, this.env, url.origin, ended))
    }
  }

  private async executeWorkspace(response: Response, executor: Fetcher) {
    const record = await response.json<Record<string, any>>()
    const start = Date.now()
    let result
    try {
      const reply = await executor.fetch("https://workspace/exec", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(record),
        signal: AbortSignal.timeout(Math.ceil(record.timeout * 1000)),
      })
      const { exit_code, stdout, stderr } = await reply.json<Record<string, unknown>>()
      if (!reply.ok || !Number.isInteger(exit_code) || typeof stdout !== "string" || typeof stderr !== "string")
        throw Error("Invalid executor response")
      result = { status: "completed", exit_code, stdout, stderr }
    } catch {
      result = { status: "failed", exit_code: null, stdout: "", stderr: "Workspace executor failed or timed out" }
    }
    result = scrub(result)
    delete record.env
    Object.assign(result, { duration_ms: Date.now() - start })
    this.ctx.storage.transactionSync(() => this.fleet.finishCommand(record.workspace_id, record.id, result))
    return Response.json({ ...record, ...result })
  }

  private legacy(prefix: string, path: string, get: boolean, post: boolean, body: any, current: string) {
    if (post && path === "/api/control") {
      const { action, max_jobs } = body
      if (
        !["pause", "resume"].includes(action) &&
        !(action === "max_jobs" && Number.isSafeInteger(max_jobs) && max_jobs > 0)
      )
        return new Response(null, { status: 400 })
      for (const { id } of this.sql.exec("SELECT id FROM workers").toArray())
        if (ownsSyncWorker(String(id), current)) this.enqueue(String(id), "control", { action, max_jobs })
      return Response.json({ ok: true })
    }
    const match = path.match(/^\/api\/jobs\/([\w.-]+)(?:\/(answer|append|pause|resume|stop|delete))?$/)
    if (match && this.ready) {
      const id = prefix + match[1]
      const [row] = this.sql.exec("SELECT * FROM jobs WHERE id=?", id).toArray()
      if (!row) return this.deletedJob(prefix, match[1], match[2], get, current)
      const job = readJob(row.data)
      if (!this.fleet.jobAccess(current)(job, prefix.slice(0, -1) || "default")) return failure(404)
      if (get && !match[2]) {
        ensureReview(job, "sync/" + id)
        const events = this.sql
          .exec("SELECT data FROM events WHERE job=? ORDER BY id DESC LIMIT 100", id)
          .toArray()
          .reverse()
          .map((e) => JSON.parse(String(e.data)))
        return Response.json(this.fleet.connections("", current).redact({ ...job, events }))
      }
      if (post && ["resume", "answer", "append"].includes(match[2]) &&
          this.fleet.trust(job.owner_user_id ?? "owner", "api", policy => policy.paused(job), true))
        throw new Reject("paused")
      if (post && match[2] === "append") {
        const { text } = body
        if (typeof text !== "string" || !text.trim()) return new Response(null, { status: 400 })
        if (job.status !== "waiting") return new Response(null, { status: 409 })
        this.enqueue(String(row.worker), "append", { task_id: match[1], text })
        return Response.json({ ok: true })
      }
      if (post && match[2] && match[2] !== "answer") {
        const status = transition(match[2], job.status)
        this.enqueue(String(row.worker), "task", { task_id: match[1], action: match[2] })
        if (status === "deleted") {
          // The worker owns the job and stops reporting it once it applies the command.
          this.fleet.buryJobs(prefix.slice(0, -1) || "default", [job])
          this.sql.exec("DELETE FROM jobs WHERE id=?", id)
          this.sql.exec("DELETE FROM events WHERE job=?", id)
        }
        return Response.json({ ok: true })
      }
      if (post && match[2]) {
        const { answer } = body
        if (job.status !== "needs_human" || typeof answer !== "string" || !answer.trim())
          return new Response(null, { status: 400 })
        this.enqueue(String(row.worker), "answer", {
          task_id: match[1],
          answer,
          asked_at: job.human_question?.asked_at,
        })
        return Response.json({ ok: true })
      }
    }
    return match ? this.deletedJob(prefix, match[1], match[2], get, current) : new Response(null, { status: 404 })
  }

  /** Answer a client that still polls, or deletes again, a job that was just deleted. */
  private deletedJob(prefix: string, id: string, action: string | undefined, get: boolean, current: string) {
    const deleted = (get ? !action : action === "delete") && this.fleet.tombstone(prefix.slice(0, -1) || "default", id, current)
    return deleted ? Response.json(get ? deleted : { ok: true }, { headers: { "Cache-Control": "no-store" } })
      : new Response(null, { status: 404 })
  }

  private objectStore() {
    const access = this.fleet.fileAccess()
    return { access, storage: new Storage(this.env, this.ctx.storage, this.fleet.get("storage") ?? {},
      access.nodes, access.secrets, Number(this.env.LEASE_TTL) || 120) }
  }

  private async files(request: Request, path: string, current: string, lang: Language) {
    this.initialize()
    const { access, storage } = this.objectStore()
    const key = path.slice("/api/files".length).replace(/^\//, "")
    const scope = await fileScope(current)
    const prefix = scope + "/"
    try {
      if (request.method === "GET" && !key) {
        const keys = (await storage.list(scope) as string[])
          .filter(item => item.startsWith(prefix)).map(item => item.slice(prefix.length))
        return Response.json({ keys })
      }
      if (!key) return failure(400, t("invalid_request", lang))
      checkKey(key)
      const scoped = prefix + key
      if (request.method === "PUT" || request.method === "POST") {
        const bytes = new Uint8Array(await request.arrayBuffer())
        if (bytes.length > 16000000) return failure(400, t("invalid_request", lang))
        await storage.object(scoped, "PUT", Array.from(bytes, b => String.fromCharCode(b)).join(""))
        this.fleet.saveFileNodes(access.nodes)
        return Response.json({ ok: true, key })
      }
      if (request.method === "GET") {
        if (!await storage.object(scoped, "HEAD")) return failure(404, t("invalid_request", lang))
        const text = String(await storage.object(scoped, "GET") ?? "")
        this.fleet.saveFileNodes(access.nodes)
        return new Response(Uint8Array.from(text, c => c.charCodeAt(0)), {
          headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } })
      }
      if (request.method === "DELETE") {
        await storage.object(scoped, "DELETE")
        this.fleet.saveFileNodes(access.nodes)
        return Response.json({ ok: true })
      }
      return failure(405, t("invalid_request", lang))
    } catch (e) {
      this.fleet.saveFileNodes(access.nodes)
      // A policy runtime failure is a service failure, not an invalid file request.
      if (isBlastoRuntimeError(e)) throw e
      return failure(400, t("invalid_request", lang))
    }
  }
}
