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
import { metadata, failure } from "./contract"
import { WORKER_STORAGE_RULES } from "./storage_policy"
import { Storage, checkKey, fileScope, type Config, type LocalObjects } from "./storage"
import { checkpointKey, latestCheckpoint, saveCheckpoint } from "./state_sync"
import * as sso from "./sso"
import * as idp from "./idp"
import { AI_ROUTE, aiPlan, aiRefusal } from "./ai_route"
import type { ModelEffects } from "./ai_provider"
import type { ConnectionOAuthEffects } from "./oauth"
import { Access, CHAT_PATH, chatSetting, isTheme, MFA_COOKIE, savePreference, THEME_PATH, themeCookie, userChatSendMode, userPreferences, userTheme, type Caller } from "./access"
import { account, cookie, cookieSession, endSessions, equal, hash, legacyGithub, liveSession, sessionCookie, signedIn, type accessLogin, type Owner, type Session } from "./auth"
import { allows, decide } from "./blasto-policy"
import { Refused, hasPermission } from "./rbac"
import { html, loginPage } from "./ui"
import { association } from "./well_known"
import { handles as qrHandles, isPublic as qrPublic, route as qrRoute } from "./qr_login"
import { clientIp, guard, loginCsp, siteKey } from "./turnstile"
import type { redeem } from "./signup"
import { AuthPause } from "./db/auth_effects"

import type { Env } from "./index"
import { tenantRoute, validateUserId, userKey } from "./tenants"
import { BrowserSessions, reply } from "./browser"
import { Fleet, transition, type GithubBrowserEffects, type GitHubPullHooks, type IntakeOptions } from "./fleet"
import { taskTitle } from "./titles"
import { API, Busy, ComponentUpdates } from "./component_updates"
import { StackUpdates, stackPath } from "./stack_updates"
import { Updater } from "./update"
import { ensureReview, type ReviewJob } from "./review"
import { Conflict, StorageUnavailable, storageFailure } from "./db/store"
import { isRequestEffectPause, RequestEffectChanged, type requestEffects } from "./db/request_effects"
import type { GitHubRepoHooks } from "./github_repos"
import type { VcsRequestEffect } from "./vcs"
import { executeWorkspaceCommand } from "./workspaces"

export interface Job extends ReviewJob {
  task_id: string
  title?: string
  prompt?: string
  status: string
  human_question?: { asked_at: string }
}

// PR metadata and an absent or null route do not identify a new execution result.
export const pullFields = new Set(["pr", "pr_url", "pr_unlinked", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"])
export function reviewResult(job: Job) {
  return JSON.stringify(Object.entries(job).filter(([key, value]) =>
    !pullFields.has(key) && !(key === "resolved" && value == null)))
}

export function readJob(data: unknown): Job {
  const job: Job = JSON.parse(String(data))
  job.title ||= taskTitle(job.prompt ?? "", job.task_id)
  return job
}

export function syncedJobResponse(fleet: Fleet, current: string, id: string, job: Job, events: unknown[]) {
  job.title ||= taskTitle(job.prompt ?? "", job.task_id)
  ensureReview(job, "sync/" + id)
  return Response.json(fleet.connections("", current).redact({ ...job, events }))
}

export function ownsSyncWorker(id: string, current: string) {
  return current === "owner" ? !id.startsWith("user_sync:") : id.startsWith(userKey("user_sync", current) + "/")
}

export interface Snapshot {
  version: string
  max_jobs: number
  paused: boolean
  provider_metrics?: Record<string, unknown>
  providers: Record<string, unknown>
  jobs: Job[]
}
/** Keep the synced portion of the dashboard consistent across the two stores. */
export function syncedSnapshot(prefix: string, workers: Record<string, unknown>[], jobRows: Record<string, unknown>[]) {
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
  const jobs = jobRows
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

export interface Heartbeat {
  project: string
  worker: string
  heartbeat: string
  state: Snapshot
  events: { task_id: string }[]
  ack: string[]
  capabilities?: Record<string, unknown>
  telemetry?: Record<string, unknown>
}

/**
 * What the request handler needs from where it runs. The Durable Object provides it today. Each
 * member here is something the database-backed service has to provide before it can serve.
 */
export interface WorkspaceExecution {
  record: Record<string, any>
  current: string
  source: string
  command: ReturnType<typeof control>
}

export interface Host {
  env: Env
  ctx: DurableObjectState
  sql: SqlStorage
  fleet: Fleet
  access: Access
  hub: Hub
  remote?: Remote
  browser: BrowserSessions
  updater: Updater
  stack: StackUpdates
  licensing: Licensing
  telemetry: TelemetryWindow
  synced: Map<string, Record<string, unknown>>
  ready: boolean
  databaseChecked: boolean
  claimingOwner: boolean
  initialize(): void
  scheduleAlarm(deadline: number): Promise<void>
  wakeSchedules(state?: any): Promise<void>
  componentUpdates(): ComponentUpdates
  componentOperation?: (path: string, body: Record<string, unknown>, current: string) => Promise<Record<string, any>>
  startUpdate?: (current: string, lang: Language) => Promise<Response>
  broadcast(project?: string): void
  subscribe(project: string): Response
  jobDetail?: (project: string, id: string, current: string) => Promise<Response>
  dashboard?: (url: URL, project: string, current: string, lang: Language,
    readable: (project: string) => boolean, settings: boolean) => Promise<Response>
  sync(body: Heartbeat, owner: MailState, notify: Notify, current: string, lang?: Language): Response | Promise<Response>
  stopSynced(current: string, stop: Record<string, string>): void | Promise<void>
  snapshot(prefix: string, current: string): any
  commands?: ReturnType<typeof import("./db/sync_workers").commandStore>
  enqueue(worker: string, kind: string, data: object): any
  /** In place of sending a notification at once: a host that sends it after its change is saved. */
  notify?: Notify
  notifyLogout?: (origin: string, ended: Session[]) => void
  guard?: typeof guard
  verifyAccess?: typeof accessLogin
  redeemInvite?: typeof redeem
  ssoEffects?: sso.BrokerEffects
  githubBrowser?: GithubBrowserEffects
  propagateStorageErrors?: boolean
  /** The storage host can renew after its commit, or use the saved tokens for a settings request. */
  renewOAuth?: (origin: string, user: string) => Promise<void> | void
  launchContainer?: (node: Record<string, unknown>, owner: string, origin: string, token: string) => Promise<void>
  stopContainer?: (node: string) => Promise<void>
  githubRepos?: (user: string) => GitHubRepoHooks
  githubPulls?: (user: string) => GitHubPullHooks
  vcsDispatch?: VcsRequestEffect
  modelEffects?: ModelEffects
  connectionOAuth?: ConnectionOAuthEffects
  /** A database provider request keeps its trust admission through the replay of its result. */
  admitProvider?: (reserve: () => void) => void
  localObjects?: LocalObjects
  selectedDatabase?: Pick<Config, "database" | "dialect">
  objectEffect?: ReturnType<typeof requestEffects>["run"]
  checkpointOwner?: (token: string, digest: string, scope: string, lease?: string) => Promise<string | undefined>
  guardCheckpoint?: (token: string, digest: string, scope: string, lease: string, owner: string) => void
  admitTelemetry?: (current: string) => Promise<number>
  telemetryIntake?: (current: string) => IntakeOptions
  readIntake?: () => ReturnType<typeof intakeBody>
  deferWorkspace?: (execution: WorkspaceExecution) => void
}

/** Core's request handling: sign-in, permissions and every route. It keeps nothing between requests. */
export class CoreService {
  constructor(private host: Host) {}

  async respond(request: Request, reader?: { user: string }) {
    const url = new URL(request.url)
    let path = invoke("intakePath", url.pathname)
    const context = path === contextPath || path.startsWith(contextPath + "/")
    const get = request.method === "GET"
    const known = get && association(path, this.host.env as unknown as Record<string, string | undefined>)
    if (known) return Response.json(known, { headers: { "Cache-Control": "no-store" } })
    const post = request.method === "POST"
    if (this.host.env.BLASTO_DATABASE && !this.host.databaseChecked) {
      this.host.databaseChecked = true
      if (!this.host.fleet.get("storage")) await this.host.scheduleAlarm(Date.now())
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
      const modelEffects = "modelEffects" in this.host ? this.host.modelEffects : undefined
      const digest = await hash(token)
      const owner: Owner | null = this.host.fleet.get("owner")
      if (post && !owner && path === "/api/auth/password") path = "/auth/setup"
      const apiToken = this.host.env.CORE_API_TOKEN || this.host.env.FOREMAN_API_TOKEN
      const bearer = (!!apiToken && equal(auth, "Bearer " + apiToken))
        || (!!owner?.token && equal(digest, owner.token))
      const apiClient = token && path.startsWith("/api/")
      const session = apiClient ? null : await cookieSession(this.host.fleet, owner, request)
      const existing = !apiClient && (session ? session.user_id === "owner" : await signedIn(owner, request, this.host.verifyAccess))
      const local: Caller | null = existing || bearer ? null
        : session && !token ? { user: this.host.access.users()[session.user_id], kind: "session" } : await sso.identify(this.host.fleet,this.host.access,token || sessionCookie(request))
          ?? await idp.appCaller({ fleet: this.host.fleet, access: this.host.access }, request.method + " " + path, token)
      const signed = existing || (!token && local?.user.id === "owner")
      const mfaToken = request.headers.get("X-Blasto-MFA") || request.headers.get("X-Foreman-MFA")
        || cookie(request, MFA_COOKIE) || cookie(request, "foreman_mfa")
      const verified = mfaToken ? await hash(mfaToken) : ""
      const app = path === AI_ROUTE && post && !token
        ? await idp.clientCaller({ fleet: this.host.fleet, access: this.host.access, env: this.host.env }, request) : null
      const caller = this.host.access.identify(token && digest, bearer, signed) ?? local ?? app?.caller ?? null
      let current = validateUserId(caller?.kind === "service" && request.headers.has("X-Blasto-User-Id")
        ? request.headers.get("X-Blasto-User-Id") : caller?.user.id ?? "owner")
      if (get && path === "/api/capabilities") return reply(metadata)
      const help = path === "/api/help/docs" || path === "/api/help/ask"
      const preferenceUser = help && caller ? caller.user.id : current
      const saved = userPreferences(this.host.fleet, preferenceUser).preferred_language ??
        (preferenceUser === "owner" ? this.host.fleet.get("preferred_language") : undefined)
      lang = resolveLanguage(saved ?? browser, request.headers.get("Accept-Language"))
      const managed = allows("cloudCheck", { serve: this.host.env.BLASTO_SERVE_FROM, method: request.method, path })
      if (managed) {
        const blocked = await this.host.licensing.gate(lang)
        if (blocked) return blocked
        this.host.fleet.license = await this.host.licensing.periodicStatus(lang)
      }
      // authorize() below limits what each caller may do.
      const admin = !!caller
      const notify = this.host.notify ?? notifier(this.host.env, promise => this.host.ctx.waitUntil(promise), this.host.fleet)
      const provider: idp.Context = { fleet: this.host.fleet, access: this.host.access, env: this.host.env, origin: url.origin, lang,
        service: bearer, session, caller, verified, notify, guard: this.host.guard,
        propagate: (error: unknown) => {
          if (error instanceof AuthPause || (this.host.propagateStorageErrors && (error instanceof StorageUnavailable || error instanceof Conflict))) throw error
        } }
      if (idp.handles(path)) {
        this.host.initialize()
        if (post && ["/token", "/introspect"].includes(path)) {
          const blocked = await (this.host.licensing ??= new Licensing(this.host.env, this.host.ctx.storage)).gate(lang)
          if (blocked) return blocked
        }
        return await idp.route(provider, request)
      }
      if (path === "/" || path === "/security") {
        const mode = signed ? "settings" : owner ? (owner.github ? "github" : "login")
          : apiToken || legacyGithub(this.host.env) ? "protected" : "setup"
        const login = !((signed || local) && path === "/")
        const page = (await versioned(render(login ? loginPage.replace("__MODE__", mode) : html, signed || local ? lang : browser ?? lang)))
          .replace("__TURNSTILE__", siteKey(this.host.env))
        return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": login ? loginCsp(this.host.env) : "img-src 'self' data: blob: https:" } })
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
      const orphans = () => endSessions(this.host.fleet, s => !!s.sso && !liveSession(this.host.fleet, s.sid))
      if (post && path === "/auth/logout") {
        await sso.clear(this.host.fleet,request)
        orphans()
      }
      if (path === sso.adminPath || path.startsWith(sso.prefix)) {
        if (path === sso.adminPath || path === sso.prefix+"link/confirm") {
          if (!caller) return refuse(401)
          this.host.access.authorize(caller, request.method, path, "default", verified)
        }
        const response = await sso.route(this.host.fleet,this.host.access,request,caller,t("sso_error",lang), this.host.ssoEffects)
        if (session && post && path === sso.prefix+"logout") endSessions(this.host.fleet, s => s.sid === session.sid)
        orphans()
        return response
      }
      // OAuth providers redirect the browser back here; the callback is bound to its state cookie.
      const oauthCallback = /^\/api\/connections\/oauth\/\w+\/callback$/.test(path)
      const recovery = post && publicMail.includes(path)
      if (!caller && get && path === "/api/tenants/me" && !owner && !apiToken && !legacyGithub(this.host.env))
        return tenantRoute({}, request.method, path, {}, current)!
      const viewer = get && path.startsWith("/api/browser/sessions/") && url.searchParams.has("view_token")
      const latest = get && path.match(/^\/api\/state\/checkpoints\/([\w.:-]+)\/latest$/)
      const checkpoint = latest || (post && path === "/api/state/checkpoints")
      const contextPeer = context && !caller && token && contextPeerName(this.host.fleet, request.method, url, digest)
      if (!admin && !contextPeer && !scoped && !recovery && !checkpoint && !oauthCallback && !viewer && !qrPublic(request.method, path) && path.startsWith("/api/") && !(token && (path.startsWith("/api/nodes/") || path === "/api/config" || qrHandles(request.method, path))))
        return context ? contextError(401, "unauthorized", t("context_unauthorized", lang)) : refuse(401)
      // Check for room before the license check-in, the body and the state, which all cost time under load.
      if (post && caller && path === "/api/intake/telemetry") {
        const wait = "admitTelemetry" in this.host ? await this.host.admitTelemetry!(current) : this.host.telemetry.admit(current)
        if (wait) return telemetryBusy(wait, lang)
      }
      if (!managed && (intake || !get || /^\/api\/nodes\/.*(claim|heartbeat|complete|register)$/.test(path)) &&
          !["/auth/setup", "/auth/login", "/auth/logout", "/api/license/activate", "/api/license/redeem",
            "/api/auth/sso/backchannel-logout", "/api/auth/qr/create", "/api/auth/qr/redeem",
            "/api/auth/qr/approve"].includes(path)) {
        const blocked = await (this.host.licensing ??= new Licensing(this.host.env, this.host.ctx.storage)).gate(lang)
        if (blocked) return blocked
        this.host.fleet.license = await this.host.licensing.periodicStatus(lang)
      }
      const form = path === "/auth/setup" && request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")
      const body = get || path === "/api/files" || path.startsWith("/api/files/") ? {} :
        context && invoke("contextRoute", request.method + " " + path.slice(contextPath.length + 1)) === "preview" ? await importBody(request) :
        intake ? await ("readIntake" in this.host ? this.host.readIntake!() : intakeBody(request)) :
        form ? Object.fromEntries(new URLSearchParams(await request.text())) : JSON.parse((await request.text()) || "{}")
      if (post) {
        const blocked = await (this.host.guard ?? guard)(path, body, this.host.env, clientIp(request), url.hostname, lang, "core")
        if (blocked) return blocked
      }
      if (path.startsWith("/api/updates/") && (!body || typeof body !== "object" || Array.isArray(body)))
        throw new TypeError()
      const readOnly = get && path !== "/api/updates/status" && path !== "/api/auth/qr/status"
      if (!readOnly && path !== "/api/trust/dry-run") this.host.initialize()
      if (contextPeer) return await systemContext(this.host.fleet, request.method, url, body, current, "member", true, lang, "peer:" + contextPeer)
      if ((trust || schedules || intake) && (!body || typeof body !== "object" || Array.isArray(body))) throw new Reject()
      const pid = url.searchParams.get("project") || body.project || "default"
      const bound = caller?.kind === "token" ? caller.user.token_surface : undefined
      const source = surface(bound, request.headers.get("X-Blasto-Surface"), url.searchParams.get("surface"), body.surface)
      const command = control(url, request.method, body)
      if (scoped) {
        current = this.host.fleet.connectorLease(digest, command)
        lang = resolveLanguage(userPreferences(this.host.fleet, current).preferred_language ?? browser,
          request.headers.get("Accept-Language"))
        command!.lease_token = token
      }
      if (caller && !oauthCallback && path.startsWith("/api/")) {
        if (intake) {
          this.host.access.authorize(caller, request.method, intake, "default", verified)
          if (!get && (bound || source === "carplay")) throw new Reject("carplay_forbidden")
          const intakeUrl = path === url.pathname ? url : new URL(path + url.search, url)
          const options = "telemetryIntake" in this.host ? this.host.telemetryIntake!(current) : undefined
          const result = await this.host.fleet.intake(intakeUrl, request.method, body, current, caller.user, !!token, lang, options)
          if (!get) {
            const database = this.host.fleet.get("storage")?.database
            if (database && database !== "durable_object") await this.host.scheduleAlarm(Date.now() + 1000)
            this.host.broadcast("default")
          }
          return result
        }
        this.host.access.authorize(caller, request.method, path, pid, verified)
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
          const result = await this.host.fleet.schedule(url, request.method,
            scrub(this.host.fleet.connections("", current).redact(body, true)), current, caller.user)
          if (!get) {
            await this.host.wakeSchedules()
            const database = this.host.fleet.get("storage")?.database
            if (database && database !== "durable_object") await this.host.scheduleAlarm(Date.now() + 1000)
            this.host.broadcast()
          }
          return result
        }
        if (trust) {
          if (post && path === "/api/trust/leases" && caller.user.core_role !== "owner") throw new Reject("forbidden")
          const data = get ? Object.fromEntries(url.searchParams) : body
          const prepared = await prepare(data, post && path === "/api/trust/leases")
          const result = this.host.fleet.trust(current, source, policy =>
            policy.route(request.method, path, data, prepared), get || path === "/api/trust/dry-run")
          const headers = { "Cache-Control": "no-store" }
          if (typeof result === "string") return new Response(result, { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } })
          if (result.drained) {
            await this.host.stopSynced(current, result.stop)
            this.host.broadcast()
          }
          return Response.json({ ok: true, api_version: "v1", ...result }, { headers })
        }
        if (command && !connector) {
          const session = command.action === "browser.action" ?
            this.host.fleet.get("browser")?.sessions?.[path.split("/")[4]] : undefined
          const bot = session && (session.owner_user_id ?? "owner") === current ? session.bot_id : undefined
          const prepared = await prepare(bot ? { ...command, bot_id: bot } : command)
          const reserve = () => this.host.fleet.trust(current, source, policy => policy.gate(command, prepared, bot))
          if ("admitProvider" in this.host && this.host.admitProvider) this.host.admitProvider(reserve)
          else reserve()
        }
        if (key) return await this.host.fleet.keySettings(request.method, key[2], body, pid, key[1] === "user" ? current : undefined)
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
            if (this.host.env[`BLASTO_AI_${suffix}`]) {
              this.host.fleet.trust(caller.user.id, source, policy =>
                policy.reserveRun({}, "model.infer", { product: body.product ?? "core" }, this.host.env))
              await this.host.fleet.commitUsage?.()
            }
            try {
              return Response.json(await ask(this.host.env, identity, language, body), { headers })
            } catch (e) {
              // A policy runtime failure is a service failure, not an invalid request.
              if (isBlastoRuntimeError(e)) throw e
              return failure(400, t("invalid_request", language))
            }
          }
          return refuse(405)
        }
        if (context) {
          const role = current === caller.user.id ? caller.user.core_role : this.host.access.users()[current]?.core_role ?? "member"
          return await systemContext(this.host.fleet, request.method, url, body, current, role, caller.kind === "service" && "service", lang,
            current, at => this.host.ctx.waitUntil(this.host.scheduleAlarm(at)))
        }
        if (get && path === "/api/app-switcher") {
          const state = await this.host.licensing.periodicStatus()
          const headers = { "Cache-Control": "no-store" }
          if (!state.valid) return Response.json({ code: state.code, renewUrl: state.renewUrl },
            { status: state.status === "unavailable" ? 503 : 402, headers })
          return Response.json(switcher(state, this.host.access.users()[current], this.host.env, url.hostname), { headers })
        }
        if (path === AI_ROUTE) {
          if (!post) return refuse(405)
          const plan = aiPlan(body, caller.kind === "service", app?.app)
          if (plan.status !== 200) return aiRefusal(plan.status, lang)
          return await this.host.fleet.routeAI(body, plan, current, source, lang, modelEffects)
        }
        if (path.startsWith("/api/license/")) return await this.host.licensing.handle(request.method, path, body, lang)
        if (Access.handles(path))
          return await this.host.access.handle(caller, request.method, path, body, url.origin, verified)
        if (idp.manages(path)) return await idp.manage(provider, request.method, path, body)
      }
      if (recovery || (admin && /^\/api\/(setup\/|email\/|notifications\/email\/)/.test(path)))
        return await mailRoute(this.host.fleet, this.host.env, owner, request.method, path, body, notify, current)
      if (path === "/api/preferences" && (get || post)) {
        if (get) return Response.json({ preferred_language: lang, theme_preference: userTheme(this.host.fleet, current) })
        const theme = body?.theme_preference, themed = theme !== undefined
        if (themed && !isTheme(theme)) return Response.json({ error: t("invalid_theme", lang) }, { status: 400 })
        const language = body?.preferred_language ?? body?.locale
        const preferred_language = themed && language === undefined ? lang : normalizeLanguage(language)
        if (!preferred_language) return Response.json({ error: t("invalid_language", lang) }, { status: 400 })
        if (language !== undefined) {
          savePreference(this.host.fleet, current, { preferred_language })
          if (current === "owner") this.host.fleet.put("preferred_language", preferred_language)
        }
        if (themed) savePreference(this.host.fleet, current, { theme_preference: theme })
        return Response.json({ preferred_language, theme_preference: userTheme(this.host.fleet, current) },
          themed ? { headers: { "Set-Cookie": themeCookie(theme, url) } } : {})
      }
      if (path === THEME_PATH) {
        if (get) return Response.json({ theme_preference: userTheme(this.host.fleet, current) })
        if (!["PUT", "PATCH", "POST"].includes(request.method)) return failure(405)
        const theme_preference = body?.theme_preference
        if (!isTheme(theme_preference)) return Response.json({ error: t("invalid_theme", lang) }, { status: 400 })
        savePreference(this.host.fleet, current, { theme_preference })
        return Response.json({ theme_preference }, { headers: { "Set-Cookie": themeCookie(theme_preference, url) } })
      }
      if (path === CHAT_PATH) {
        const chat_send_mode = body?.chat_send_mode, action = chatSetting(request.method, chat_send_mode)
        if (action === "method") return failure(405)
        if (action === "invalid") return Response.json({ error: t("invalid_chat_send_mode", lang) }, { status: 400 })
        if (action === "save") savePreference(this.host.fleet, current, { chat_send_mode })
        return Response.json({ chat_send_mode: userChatSendMode(this.host.fleet, current) })
      }
      if (qrHandles(request.method, path)) {
        // An app may also use the access token Core gave it.
        const app = caller ? null : await idp.appSession(provider, request.method + " " + path, token)
        return await qrRoute(provider, request, body, app?.user ?? caller?.user ?? null, app?.session ?? session, verified)
      }
      if (path.startsWith("/api/auth/") || (path.startsWith("/auth/") && !path.startsWith("/auth/github/"))) {
        // Do not consume two invites while concurrent requests await Admin.
        const claiming = post && path === "/auth/setup"
        if (claiming && (this.host.claimingOwner || this.host.fleet.get("owner"))) return new Response(null, { status: 409 })
        if (claiming) this.host.claimingOwner = true
        try {
          return await account(this.host.fleet, owner, path, request.method, body, signed, admin, apiToken,
            legacyGithub(this.host.env), notify, this.host.env, lang, session, this.host.redeemInvite)
        } finally {
          if (claiming) this.host.claimingOwner = false
        }
      }
      if (caller && (/^\/api\/(remote-sessions|connectors\/1password)(\/|$)/.test(path) ||
        path === "/api/secrets" && (get || post && "kind" in body) ||
        path === "/api/secrets/match" && get || path.startsWith("/api/secrets/core-") && request.method === "DELETE")) {
        if (caller.user.core_role === "owner") {
          this.host.remote ??= new Remote(this.host.fleet, this.host.env, this.host.ctx.id.toString())
          return await this.host.remote.handle(url, request.method, body, current)
        }
        if (path !== "/api/secrets" || !get) return refuse(403)
      }
      if (connector) {
        const method = request.method as "GET" | "POST" | "PATCH" | "DELETE"
        if (!command) return await this.host.hub.handle(url, method, body, lang, current, undefined, caller?.user.id !== current)
        const prepared = await prepare(command)
        const admit = () => { this.host.fleet.trust(current, source, policy => policy.gate(command, prepared)) }
        const gate = () => {
          if ("admitProvider" in this.host && this.host.admitProvider) this.host.admitProvider(admit)
          else admit()
        }
        const response = await this.host.hub.handle(new URL(path, url.origin), method, command.payload.body, lang, current,
          gate)
        const output = scrub(this.host.fleet.connections("", current).redact(await response.json()))
        this.host.fleet.trust(current, source, policy => policy.audit(command.action, response.ok ? "completed" : "failed",
          command, null, output, tier(command.action, command.risk_tier)))
        return Response.json(output, { status: response.status, headers: { "Cache-Control": "no-store" } })
      }
      const prefix = pid === "default" ? "" : pid + "/"
      if (get && path === "/api/storage/policy") return Response.json({ ...metadata, policy: WORKER_STORAGE_RULES })
      if (path === "/api/storage/config" || path === "/api/storage/test") {
        const saved = this.host.fleet.get("storage") ?? {}
        const selected = "selectedDatabase" in this.host ? this.host.selectedDatabase : undefined
        const current = selected ? { ...saved, ...selected } : saved
        const requested = get || !Object.keys(body).length ? current : body.config ?? body
        if (selected && !allows("storeConfigSelection", {
          selected_database: selected.database, selected_dialect: selected.dialect,
          requested_database: typeof requested.database === "string" ? requested.database : undefined,
          requested_dialect: typeof requested.dialect === "string" ? requested.dialect : undefined,
          requested_present: Boolean(requested.database),
        })) return failure(409)
        const input = selected ? { ...requested, ...selected } : requested
        const access = this.host.fleet.fileAccess()
        const local = "localObjects" in this.host ? this.host.localObjects : undefined
        const storage = new Storage(this.host.env, this.host.ctx.storage, input, access.nodes, access.secrets,
          Number(this.host.env.LEASE_TTL) || 120, local)
        const probe = async () => {
          if (!selected) return storage.test()
          const fingerprint = await hash(JSON.stringify([current, storage.config, access.nodes, access.secrets]))
          await this.host.objectEffect!("storage-probe", fingerprint, () => storage.testObjects())
        }
        if (request.method === "PUT" && path === "/api/storage/config") {
          await probe()
          this.host.fleet.put("storage", storage.config)
          if (storage.config.database !== "durable_object") await this.host.scheduleAlarm(Date.now() + 1000)
        } else if (post && path === "/api/storage/test") await probe()
        else if (!get || path !== "/api/storage/config") return failure(405)
        return Response.json(storage.status())
      }
      if (checkpoint) {
        const scope = latest ? latest[1] : body.scope_id
        const worker = "checkpointOwner" in this.host ? this.host.checkpointOwner! : this.host.fleet.checkpointOwner.bind(this.host.fleet)
        const resolve = async () => admin ? current : get || body.lease_id ?
          worker(token, digest, scope, get ? undefined : body.lease_id) : undefined
        const uid = await resolve()
        if (!uid) return failure(401)
        const allowed = async () => uid === await resolve()
        const key = checkpointKey(uid, scope)
        const vault = this.host.fleet.connections(admin ? "" : token, uid)
        const local = "localObjects" in this.host ? this.host.localObjects : undefined
        const effect = "objectEffect" in this.host ? this.host.objectEffect : undefined
        if (latest) {
          const pointer = this.host.fleet.get(key)
          if (!pointer) return failure(404)
          const load = () => latestCheckpoint(this.host.env, this.host.ctx.storage, pointer, local)
          const record = effect ? await effect("checkpoint-read", await hash(JSON.stringify([uid, key, pointer])), load) : await load()
          if (!await allowed()) return failure(409)
          return Response.json({ ...metadata, ...vault.redact(record) })
        }
        const storage = new Storage(this.host.env, this.host.ctx.storage, this.host.fleet.get("storage") ?? {},
          undefined, undefined, undefined, local)
        const previous = this.host.fleet.get(key)?.id
        const payload = vault.redact(body, true)
        const save = () => saveCheckpoint(storage, payload, !!effect)
        const pointer = effect ? await effect("checkpoint-save", await hash(JSON.stringify([uid, key, previous, storage.config, payload])), save) : await save()
        // The lease can be revoked during an object upload.
        if (!await allowed() || previous !== this.host.fleet.get(key)?.id) return failure(409)
        if (!admin && "guardCheckpoint" in this.host)
          this.host.guardCheckpoint!(token, digest, scope, body.lease_id, uid)
        this.host.fleet.put(key, pointer)
        return Response.json({ ...metadata, id: pointer.id, scope_id: scope })
      }
      const renewOAuth = (user: string) => this.host.renewOAuth ? this.host.renewOAuth(url.origin, user) : this.host.fleet.refreshOAuth(url.origin, user)
      if (path.startsWith("/api/vcs/")) {
        if (post) await renewOAuth(current)
        const dispatch = "vcsDispatch" in this.host ? this.host.vcsDispatch : undefined
        return await this.host.fleet.vcs(url, request.method, body, pid, lang, current, dispatch)
      }
      if (path.startsWith("/api/github/") || path.startsWith("/auth/github/")) {
        const api = admin && path.startsWith("/api/github/")
        const cache = api && "githubRepos" in this.host ? this.host.githubRepos?.(current) : undefined
        const pulls = api && "githubPulls" in this.host ? this.host.githubPulls?.(current) : undefined
        if (api && !pulls) await renewOAuth(current)
        const hub = api ? await this.host.hub.github(current, url.origin) : []
        const res = await this.host.fleet.github(url, request, body, admin, notify, lang, current, hub, cache, pulls, this.host.githubBrowser)
        if (res.ok && post && path.startsWith("/api/github/pulls/")) {
          this.host.broadcast(pid)
          const database = this.host.fleet.get("storage")?.database
          if (database && database !== "durable_object") await this.host.scheduleAlarm(Date.now() + 1000)
        }
        return res
      }
      if (/^\/api\/(connections|secrets)(\/|$)/.test(path)) {
        const oauth = "connectionOAuth" in this.host ? this.host.connectionOAuth : undefined
        return await this.host.fleet.connectionRequest(url, request, body, admin, lang, current,
          admin && get && path === "/api/connections" ? await this.host.hub.github(current) : [], oauth)
      }
      const workerRollout = path === "/api/updates/rollout" &&
        ["scope", "worker_ids", "force", "dry_run"].some(key => key in body)
      if (["/api/health", "/api/status", "/api/updates/components", "/api/updates/rollback"].includes(path) ||
          path.startsWith("/api/recovery/") || path === "/api/updates/rollout" && !workerRollout) {
        try {
          const result = post && this.host.componentOperation
            ? await this.host.componentOperation(path.slice(5), body, current)
            : await this.host.componentUpdates().handle(request.method, path.slice(5), body)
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
        const response = await this.host.updater.handle(url, request.method, admin, lang)
        return Response.json({ ...await response.json<object>(), ...API }, { headers: response.headers })
      }
      if (path.startsWith("/api/browser/")) {
        const response = await this.host.browser.handle(url, request.method, body, admin, current)
        if (response.ok && !get) this.host.broadcast()
        return response
      }
      if (path === stackPath || path.startsWith(stackPath + "/"))
        return this.host.stack.handle(request.method + " " + path, body, caller?.kind === "service", lang, current)
      if (post && path === "/api/update" && this.host.startUpdate) return await this.host.startUpdate(current, lang)
      if (path === "/api/update" || path.startsWith("/api/update/"))
        return await this.host.updater.handle(url, request.method, admin, lang)
      if (admin && post && path === "/api/sync/heartbeat")
        return await this.host.sync(scrub(this.host.fleet.connections("", current).redact(body, true)),
          recipient(this.host.fleet, owner, current), notify, current, lang)

      if (admin && post && ["/api/nodes/tokens", "/api/nodes/container"].includes(path)) {
        const tid = crypto.randomUUID(),
          value = tid + "." + crypto.randomUUID() + crypto.randomUUID()
        Object.assign(body, { tid, value, hash: await hash(value) })
      }
      if (admin && post && path === "/api/workers-ai/connect") Object.assign(body, await this.host.fleet.prepareWorkersAI(body))
      const completing = post && /^\/api\/nodes\/[\w.-]+\/complete$/.test(path)
      const claimOwner = completing ? this.host.fleet.completionOwner(token, digest, body)
        : path === "/api/nodes/secrets" ? this.host.fleet.claimOwner(token, digest, body) : undefined
      if (claimOwner && !completing) await renewOAuth(claimOwner)
      const github = claimOwner && !completing
        ? { owner: claimOwner, accounts: await this.host.hub.github(claimOwner, url.origin) } : undefined
      if (github) this.host.fleet.rememberGithub(github.accounts)
      if (admin && get && path === "/api/events") return this.host.subscribe(pid)
      const detail = admin && get && path.match(/^\/api\/jobs\/([\w.-]+)$/)
      if (detail && "jobDetail" in this.host)
        return await this.host.jobDetail!(pid, detail[1], current)
      if (caller && get && ["/api/state", "/api/workers"].includes(path) && "dashboard" in this.host)
        return await this.host.dashboard!(url, pid, current, lang, project => hasPermission(caller.user, "project:read", project),
          hasPermission(caller.user, "settings:read"))
      const execute = () =>
        this.host.fleet.run(
          url,
          request.method,
          body,
          admin,
          token,
          digest,
          path === "/api/state" ? { ...this.host.snapshot(prefix, current), preferred_language: lang } :
            path === "/api/workers" ? { workers: [...this.host.synced.values()].filter(w => ownsSyncWorker(String(w.worker_id), current)) } : {},
          caller ? (project) => hasPermission(caller.user, "project:read", project) : undefined,
          current, owner?.username,
          lang,
          request.headers.get("X-Blasto-Surface") ?? "",
          !!caller && hasPermission(caller.user, "settings:read"),
          github,
          !!modelEffects,
        )
      // Worker status reads advance timers and may schedule the next batch.
      const res = readOnly ? execute() : this.host.ctx.storage.transactionSync(execute)
      if (res?.ok && post && path === "/api/nodes/register" && typeof body.machine_hash === "string")
        await this.host.ctx.storage.put("machine-hash", body.machine_hash)
      const database = res?.ok && !readOnly && this.host.fleet.get("storage")?.database
      if (database && database !== "durable_object")
        await this.host.scheduleAlarm(Date.now() + 1000)
      if (res?.ok && post && /^\/api\/workspaces\/[\w.-]+\/exec$/.test(path) && this.host.env.FOREMAN_WORKSPACE_EXECUTOR) {
        const record = await res.json<Record<string, any>>()
        if ("deferWorkspace" in this.host) {
          this.host.deferWorkspace!({ record, current, source, command })
          return Response.json(null)
        }
        const result = await executeWorkspaceCommand(record, this.host.env.FOREMAN_WORKSPACE_EXECUTOR)
        this.host.ctx.storage.transactionSync(() => this.host.fleet.finishCommand(record.workspace_id, record.id, result))
        const { status, stdout, stderr } = result
        this.host.fleet.trust(current, source, policy =>
          policy.audit("workspace.exec", status, command ?? {}, null, { stdout, stderr }, "high_risk"))
        delete record.env
        return Response.json({ ...record, ...result })
      }
      if (res?.ok && post && /^\/api\/nodes\/[\w.-]+\/revoke$/.test(path)) {
        const id = path.split("/")[3]
        if (owner) notify(owner, "notification", "Worker access revoked for " + id + ". Check active jobs.", "worker_health")
        if (this.host.stopContainer && decide("containerStep", { phase: "revoke", kind: this.host.fleet.current().nodes[id]?.kind }) === "stop")
          await this.host.stopContainer(id)
      }
      if (res?.ok && post && /^\/api\/nodes\/[\w.-]+\/claim$/.test(path)) {
        const { task } = await res.clone().json<{ task: Job | null }>()
        if (task) {
          await renewOAuth(task.owner_user_id ?? "owner")
          await this.host.wakeSchedules()
        }
      }
      if (res?.ok && completing && claimOwner)
        notify(recipient(this.host.fleet, owner, claimOwner), "notification", "Open Blasto Core to review a task (" + body.status + ").",
          body.status === "needs_human" ? "human_needed" : "activity")
      if (res?.ok && post && /^\/api\/nodes\/[\w.-]+\/heartbeat$/.test(path)) {
        const state = this.host.fleet.current(), id = path.split("/")[3]
        await this.host.wakeSchedules(state)
        if (state.nodes[id]?.role === "file_server") {
          const access = this.host.fleet.fileAccess()
          const store = new Storage(this.host.env, this.host.ctx.storage, this.host.fleet.get("storage") ?? {},
            access.nodes, access.secrets, Number(this.host.env.LEASE_TTL) || 120)
          await store.catchUp(id)
          this.host.fleet.saveFileNodes(access.nodes)
        }
      }
      if (res?.ok && post && path === "/api/nodes/ai-chat") return await this.host.fleet.providerChat(body, lang, modelEffects)
      if (res?.ok && post && path === "/api/nodes/workers-ai") return await this.host.fleet.workersAI(body, lang, body.owner_user_id, modelEffects)
      if (res?.ok && post && path === "/api/nodes/container" && this.host.fleet.containerBinding) {
        const { node } = await res.clone().json<{ node: Record<string, unknown> }>()
        if (this.host.launchContainer) await this.host.launchContainer(node, current, url.origin, body.value)
        else await this.host.fleet.launch(node, url, body.value)
      }
      if (res?.ok && !get)
        this.host.broadcast(path.startsWith("/api/jobs/") || path === "/api/tasks/submit" || path === "/api/review" ? pid : undefined)
      if (res && (!res.ok || path !== "/api/control")) return res
      if (!admin) return failure(401)
      return await this.legacy(prefix, path, get, post, body, current)
    } catch (e) {
      if (isBlastoRuntimeError(e)) throw e
      if (e instanceof AuthPause || sso.isBrokerPause(e)) throw e
      if (isRequestEffectPause(e)) throw e
      if (e instanceof RequestEffectChanged) return failure(409, t("invalid_request", lang))
      // The database could not answer, or a part of Core has not moved to it. Never an invalid request.
      if (e instanceof StorageUnavailable || e instanceof Conflict) {
        if (this.host.propagateStorageErrors) throw e
        return storageFailure(e)
      }
      if (e && typeof e === "object" && "response" in e && (e as { response: Response }).response instanceof Response)
        return (e as { response: Response }).response
      if (e instanceof Reject) return e.response(lang)
      if (trust || schedules || intake) {
        if (e instanceof Refused) return Response.json({ ...e.body, ok: false, api_version: "v1", code: "forbidden",
          error: t("trust_forbidden", lang) }, { status: e.status })
        return new Reject().response(lang)
      }
      if (e instanceof Refused && e.body.code === "cloud_seat_limit") e.body.error = t("cloud_seat_limit", lang)
      if (e instanceof Refused) return Response.json(e.body, { status: e.status, headers: { "Cache-Control": "no-store" } })
      if (context && e instanceof ImportError) return contextFailure(e, lang)
      if (context) return contextError(400, "invalid_request", t("invalid_context", lang))
      if (path.startsWith("/api/updates/"))
        return Response.json({ ok: false, api_version: "1", error: {
          code: "invalid_request", message: t("invalid_body", lang) } }, { status: 400 })
      const error = t(path.startsWith("/api/storage/") ? "storage_unavailable" : "invalid_request", lang)
      return contract ? reply({ error }, 400) : failure(400, error)
    } finally {
      const ended = this.host.fleet.ended?.splice(0) ?? []
      if (ended.length) {
        if (this.host.notifyLogout) this.host.notifyLogout(url.origin, ended)
        else this.host.ctx.waitUntil(idp.notifyLogout(this.host.fleet, this.host.env, url.origin, ended))
      }
    }
  }

  private async legacy(prefix: string, path: string, get: boolean, post: boolean, body: any, current: string) {
    const commands = "commands" in this.host ? this.host.commands : undefined
    const enqueue = (worker: string, kind: import("./db/sync_workers").Command["kind"], data: object) =>
      commands ? commands.enqueue(worker, kind, data) : this.host.enqueue(worker, kind, data)
    if (post && path === "/api/control") {
      const { action, max_jobs } = body
      if (decide("storeSyncCommand", { control: true, action: typeof action === "string" ? action : undefined,
        max_jobs: typeof max_jobs === "number" ? max_jobs : undefined }) !== "control")
        return new Response(null, { status: 400 })
      const ids = commands ? await commands.workers() : this.host.sql.exec("SELECT id FROM workers").toArray().map(row => String(row.id))
      for (const id of ids) {
        if (!ownsSyncWorker(id, current)) continue
        const pending = enqueue(id, "control", { action, max_jobs })
        if (commands) await pending
      }
      return Response.json({ ok: true })
    }
    const match = path.match(/^\/api\/jobs\/([\w.-]+)(?:\/(answer|append|pause|resume|stop|delete))?$/)
    if (match && this.host.ready) {
      const id = prefix + match[1]
      const row = commands ? await commands.job(id) : this.host.sql.exec("SELECT * FROM jobs WHERE id=?", id).toArray()[0]
      if (!row) return this.deletedJob(prefix, match[1], match[2], get, current)
      const job = readJob(row.data)
      if (!this.host.fleet.jobAccess(current)(job, prefix.slice(0, -1) || "default")) return failure(404)
      if (get && !match[2]) {
        const events = this.host.sql
          .exec("SELECT data FROM events WHERE job=? ORDER BY id DESC LIMIT 100", id)
          .toArray()
          .reverse()
          .map((e) => JSON.parse(String(e.data)))
        return syncedJobResponse(this.host.fleet, current, id, job, events)
      }
      if (post && ["resume", "answer", "append"].includes(match[2]) &&
          this.host.fleet.trust(job.owner_user_id ?? "owner", "api", policy => policy.paused(job), true))
        throw new Reject("paused")
      if (post && match[2]) {
        const { text, answer } = body
        const command = decide("storeSyncCommand", { action: match[2], status: job.status,
          has_text: typeof text === "string" && !!text.trim(), has_answer: typeof answer === "string" && !!answer.trim() })
        if (command === "conflict") return new Response(null, { status: 409 })
        if (command === "append") await enqueue(String(row.worker), command, { task_id: match[1], text })
        else if (command === "task") {
          const status = transition(match[2], job.status)
          const pending = enqueue(String(row.worker), command, { task_id: match[1], action: match[2] })
          if (commands) await pending
          if (status === "deleted") {
            this.host.fleet.buryJobs(prefix.slice(0, -1) || "default", [job])
            if (commands) commands.remove(id)
            else {
              this.host.sql.exec("DELETE FROM jobs WHERE id=?", id)
              this.host.sql.exec("DELETE FROM events WHERE job=?", id)
            }
          }
        } else if (command === "answer") await enqueue(String(row.worker), command, {
          task_id: match[1],
          answer,
          asked_at: job.human_question?.asked_at,
        })
        else return new Response(null, { status: 400 })
        return Response.json({ ok: true })
      }
    }
    return match ? this.deletedJob(prefix, match[1], match[2], get, current) : new Response(null, { status: 404 })
  }

  /** Answer a client that still polls, or deletes again, a job that was just deleted. */
  private deletedJob(prefix: string, id: string, action: string | undefined, get: boolean, current: string) {
    const deleted = (get ? !action : action === "delete") && this.host.fleet.tombstone(prefix.slice(0, -1) || "default", id, current)
    return deleted ? Response.json(get ? deleted : { ok: true }, { headers: { "Cache-Control": "no-store" } })
      : new Response(null, { status: 404 })
  }

  private objectStore() {
    const access = this.host.fleet.fileAccess()
    const local = "localObjects" in this.host ? this.host.localObjects : undefined
    return { access, storage: new Storage(this.host.env, this.host.ctx.storage, this.host.fleet.get("storage") ?? {},
      access.nodes, access.secrets, Number(this.host.env.LEASE_TTL) || 120, local) }
  }

  private async files(request: Request, path: string, current: string, lang: Language) {
    this.host.initialize()
    const { access, storage } = this.objectStore()
    const key = path.slice("/api/files".length).replace(/^\//, "")
    const scope = await fileScope(current)
    const effect = "objectEffect" in this.host ? this.host.objectEffect : undefined
    const action = () => this.fileRequest(request, storage, key, scope, lang)
    if (!effect) {
      try { return await action() }
      finally { this.host.fleet.saveFileNodes(access.nodes) }
    }
    const servers = Object.values(access.nodes).filter(node => node.role === "file_server")
      .map(node => [node.node_id, node.endpoint_url, !!node.revoked, access.secrets[node.node_id]]).sort()
    const fingerprint = await hash(JSON.stringify([current, key, request.method, storage.config, servers]))
    const result = await effect("files", fingerprint, async () => {
      const answer = await action()
      return { status: answer.status, headers: [...answer.headers],
        body: answer.body ? await answer.arrayBuffer() : null,
        retries: Object.values(access.nodes).flatMap(node => node.retry_at ? [[String(node.node_id), Number(node.retry_at)] as const] : []),
      }
    })
    for (const [id, retry] of result.retries) if (access.nodes[id])
      access.nodes[id].retry_at = Math.max(access.nodes[id].retry_at ?? 0, retry)
    this.host.fleet.saveFileNodes(access.nodes)
    return new Response(result.body, { status: result.status, headers: result.headers })
  }

  private async fileRequest(request: Request, storage: Storage, key: string, scope: string, lang: Language) {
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
        let text = ""
        for (let offset = 0; offset < bytes.length; offset += 30000)
          text += String.fromCharCode(...bytes.subarray(offset, offset + 30000))
        await storage.object(scoped, "PUT", text)
        return Response.json({ ok: true, key })
      }
      if (request.method === "GET") {
        if (!await storage.object(scoped, "HEAD")) return failure(404, t("invalid_request", lang))
        const value = await storage.object(scoped, "GET")
        if (value === undefined) return failure(404, t("invalid_request", lang))
        const text = String(value), bytes = new Uint8Array(text.length)
        for (let index = 0; index < bytes.length; index++) bytes[index] = text.charCodeAt(index)
        return new Response(bytes, {
          headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } })
      }
      if (request.method === "DELETE") {
        await storage.object(scoped, "DELETE")
        return Response.json({ ok: true })
      }
      return failure(405, t("invalid_request", lang))
    } catch (e) {
      // A policy runtime failure is a service failure, not an invalid file request.
      if (isBlastoRuntimeError(e) || e instanceof StorageUnavailable || e instanceof Conflict) throw e
      return failure(400, t("invalid_request", lang))
    }
  }
}
