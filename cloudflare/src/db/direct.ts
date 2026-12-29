// Core's request handler on the database: one request, its own state, one write at the end.
import { Access } from "../access"
import { allows, ask, decide, holds, verdict } from "../blasto-policy"
import { cookie, hash, type Session } from "../auth"
import { BrowserSessions, browserFrames } from "../browser"
import { ComponentUpdates } from "../component_updates"
import { Hub, type HubOAuthPending, type HubProviderEffects, type HubProviderTarget } from "../connectors"
import { CoreService, syncedJobResponse, type Heartbeat, type Host, type Job, type WorkspaceExecution } from "../core_service"
import { failure } from "../contract"
import { notifier, type MailState, type Notify } from "../email"
import { jobTombstone, type Fleet, type GitHubPullHooks } from "../fleet"
import type { Env } from "../index"
import { Licensing } from "../licensing"
import { stageContainer, stageContainerStop } from "./containers"
import { resolveLanguage, type Language } from "../languages"
import { authEffects } from "./auth_effects"
import { dashboard } from "./dashboard"
import { changeMarkers, projectEvents } from "./dashboard_events"
import { projectExists } from "./dashboard_rows"
import { databaseGithubBrowser } from "./github_browser"
import { introspectFromStore } from "./identity"
import { readJobDetail } from "./job_detail"
import { DirectJobWaits } from "./job_waits"
import { outboxFor, renewFirst, type Effect } from "./outbox"
import { licenseKeys } from "./license_keys"
import { carriesUpdateReport } from "../worker_updates"
import { publishOutbox, type QueuedOutbox } from "./outbox_queue"
import { workOn } from "./request"
import { storeQueue } from "./store_queue"
import { withDirectActivity } from "./reverse_freeze"
import { reverseSource } from "./reverse_source"
import { databaseSso } from "./sso"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, storageFailure, upsert, type Statement, type Store } from "./store"
import { commandStore } from "./sync_workers"
import { syncHeartbeat } from "./sync_service"
import { openLocalObjects } from "./objects"
import { authorizeCheckpoint } from "./checkpoints"
import { admitTelemetry, intakeJobs, intakeSubmission, processedTelemetry } from "./telemetry"
import { stageIntakeUpload } from "./intake_uploads"
import { intakeBody, type IntakeUpload } from "../intake-bridge"
import { NotLoaded } from "./unit"
import type { OAuthExchangeEffects, PendingConnection } from "../oauth"
import { Remote } from "../remote_desktop"
import type { VcsRequestEffect } from "../vcs"
import { githubRepoCacheKey, githubRepoOwnerInvalidation, readGitHubRepoCache } from "./github_cache"
import { loadGitHubRepos, refreshGitHubRepos, repositoryCreated } from "./github_repos"
import { withHubProvider } from "./hub_provider"
import { isRequestEffectPause, requestEffects, RequestEffectChanged } from "./request_effects"
import { databaseModelCalls } from "./model_calls"
import type { GitHubRepoConnection, GitHubRepoHooks } from "../github_repos"
import { StackUpdates } from "../stack_updates"
import { Updater } from "../update"
import { databaseComponents, databaseComponentStore } from "./component_updates"
import { remoteFrames } from "./remote_frames"
import { remoteFrameObjects } from "./remote_frame_objects"
import { MOVED, serves } from "./serve"
import { stopSynced } from "./trust_stops"
import { finishWorkspaceExecution } from "./workspace_execution"

type Refusal = { error?: StorageUnavailable }
const jobWaits = new DirectJobWaits(poll => Number(decide("dashboardTiming", { route: "job", poll })))
const CONNECTION_LIST_SECTIONS = ["cred:owner", "cred:users", "cred:user_preferences", "cred:preferred_language",
  "cred:mfa_sessions", "cred:mfa_policy", "cred:gh_app"]
// Parallel claims on a cold isolate should read the common sections together. Unit still
// discovers optional provider and per-user keys on demand and checks every write revision.
const LEASE_SECTIONS = ["cred:owner", "cred:users", "cred:preferred_language", "doc:config", "doc:projects",
  "doc:tokens", "doc:nodes", "doc:queues", "doc:worker_updates", "doc:recoveries", "doc:workspaces", "doc:trust"]
// Parallel claims on the same isolate would otherwise all read the same queue head.
const leaseWrite = storeQueue()

// Keep short requests from opening a connection each while a hot project
// revision is contended. Separate readers from writers so a retrying write
// cannot hold up the next read. Never queue waits, streams or provider calls.
const reads = storeQueue(4), heartbeats = storeQueue(4)
// Telemetry can submit jobs to the same default project for unrelated users.
// Order those writes locally without blocking worker lease renewals.
const telemetryWrites = storeQueue()

// Only static sections. Caller-specific records must be discovered from the
// authenticated identity for this transaction, never from another request.
const READ_SECTIONS: Partial<Record<string, string[]>> = {
  claim: LEASE_SECTIONS,
  complete: LEASE_SECTIONS,
  job: [...CONNECTION_LIST_SECTIONS, "doc:config"],
  heartbeat: ["cred:owner", "cred:users", "cred:user_preferences", "cred:preferred_language", "cred:gh_app",
    "cred:storage", "doc:trust", "doc:recoveries", "doc:tokens", "doc:config", "doc:projects", "doc:queues",
    "doc:config_version", "doc:paused"],
  telemetry: ["cred:owner", "cred:users", "cred:user_preferences", "cred:mfa_sessions", "cred:mfa_policy",
    "cred:gh_app", "doc:trust_global", "doc:user_configs", "doc:queues", "cred:storage"],
}
type OAuthReceipt<Pending> = { key: string; pending: Pending }
type DeferredRequest = {
  effects: ReturnType<typeof requestEffects>
  frames?: ReturnType<typeof remoteFrameObjects>
  licensing?: Licensing
  admitted?: boolean
  connection?: OAuthReceipt<PendingConnection>
  hubOAuth?: OAuthReceipt<HubOAuthPending>
  hubProvider?: HubProviderTarget & { current?: string }
}

// The text an agent is writing lives in core_job_live between a worker's heartbeat and the next read of its job.
// It is no part of the job: it is replaced with every heartbeat and gone when the lease is.

/** Keep what the heartbeat of the worker named in `path` reported, in place of what its last one did. */
async function keepLiveText(store: Store, path: string, fleet: Fleet) {
  const node = path.split("/")[3] ?? "", heard = fleet.heard(node)
  if (!heard) return
  const jobs = await store.query("SELECT project_id, task_id, lease_id FROM core_jobs WHERE node_id=? AND status='running'", [node])
  const now = Date.now(), statements = jobs.map(({ project_id, task_id, lease_id }): Statement => {
    const partial = heard[String(lease_id)]
    if (!partial) return { sql: "DELETE FROM core_job_live WHERE project_id=? AND task_id=? AND lease_id=?", params: [project_id, task_id, lease_id] }
    const insert = "INSERT INTO core_job_live (project_id,task_id,lease_id,partial,updated_at) VALUES (?,?,?,?,?)"
    const sql = store.dialect === "mysql"
      ? insert + " AS incoming ON DUPLICATE KEY UPDATE " +
        "revision=core_job_live.revision+(core_job_live.lease_id<>incoming.lease_id OR core_job_live.partial<>incoming.partial)," +
        "updated_at=incoming.updated_at,lease_id=incoming.lease_id,partial=incoming.partial"
      : insert + " ON CONFLICT(project_id,task_id) DO UPDATE SET " +
        "revision=core_job_live.revision+(core_job_live.lease_id<>excluded.lease_id OR core_job_live.partial<>excluded.partial)," +
        "updated_at=excluded.updated_at,lease_id=excluded.lease_id,partial=excluded.partial"
    return { sql, params: [project_id, task_id, lease_id, partial, now] }
  })
  if (statements.length) await store.atomic(statements)
}

/** An object that refuses every member it was not given. A part of Core that has not moved fails closed. */
function only<T extends object>(given: object, later: (what: string) => never, what: string): T {
  return new Proxy(given as T, {
    get: (target, name, receiver) => typeof name === "symbol" || name in target ? Reflect.get(target, name, receiver) : later(what + "." + name),
    set: (target, name, value, receiver) => typeof name !== "symbol" && name in target ? Reflect.set(target, name, value, receiver) : later(what + "." + String(name)),
  })
}

/** A worker gets tokens that still work. The providers are asked before the request, so that a second run of it does not ask again. */
async function renewSecrets(request: Request, env: Env, body?: ArrayBuffer) {
  const auth = request.headers.get("Authorization") ?? "", token = auth.startsWith("Bearer ") ? auth.slice(7) : ""
  let asked: unknown
  // The handler answers a body it cannot read.
  try { asked = JSON.parse(new TextDecoder().decode(body)) } catch { return }
  if (!token || !asked || typeof asked !== "object") return
  const digest = await hash(token)
  await renewFirst(env, new URL(request.url).origin, fleet => fleet.claimOwner(token, digest, asked))
}

// Distinguish an interrupted upload from an I/O failure during a database write.
class InterruptedUpload extends Error {}
async function readBody(request: Request) {
  try { return await request.arrayBuffer() }
  catch (cause) { throw new InterruptedUpload("request body unavailable", { cause }) }
}

/**
 * Answer one request from the database. `kind` is the route, as the storeRoute rule names it.
 *
 * The handler runs as one piece of work on the request's own state. If it reaches for state that
 * was not loaded, or loses a race at the write, it runs again, so everything it does besides
 * changing that state must be safe to repeat. That holds for the routes storeRoute lets through:
 * the license is checked once for the request, the machine a worker registers on is written with
 * the registration, and what reaches outside Core (an email, a renewal of OAuth tokens) is queued
 * in the outbox with the change and done after it. A part of Core that has not moved refuses its first use, the request
 * answers 503 and nothing is written.
 */
async function respond(request: Request, env: Env, exec: ExecutionContext, kind: string,
    reader: { user: string, store?: Store } = { user: "" }, deferred?: DeferredRequest, acceptWorkspace?: (execution: WorkspaceExecution) => void): Promise<Response> {
  const body = kind !== "telemetry" && request.body ? await readBody(request) : undefined
  let telemetryBody: Promise<ArrayBuffer | undefined> | undefined
  const withBody = (bytes?: ArrayBuffer) => new Request(request.url, {
    method: request.method, headers: request.headers, body: bytes?.slice(0),
  })
  if (kind === "secrets") await renewSecrets(request, env, body)
  const store = reader.store ?? await openStore(env)
  const auth = authEffects(store)
  const broker = kind === "sso" || kind === "github-browser" ? databaseSso(store) : undefined
  const githubBrowser = kind === "github-browser" && broker ? databaseGithubBrowser(store, broker.effects) : undefined
  try {
    const refusal: Refusal = {}
    const later = (what: string): never => {
      throw refusal.error ??= new StorageUnavailable(what + " is not answered from the database yet")
    }
    const keys = licenseKeys(store, env.LICENSE_TENANT_ID?.trim() || "owner", later), path = new URL(request.url).pathname
    const heartbeat = kind === "heartbeat" ? heartbeatScope(path, request.headers.get("Authorization"), body) : undefined
    const storage = only<DurableObjectStorage>({ get: (key: string) => keys.get(key), put: (key: string, value: unknown) => keys.put(key, value) }, later, "storage")
    // One for the whole request, and one verdict: a second run does not ask Blasto Admin again.
    const licensing = deferred?.licensing ?? new Licensing(env, storage, true)
    if (deferred) deferred.licensing = licensing
    const effects = deferred?.effects
    const providerAdmission = effects && holds("storeProviderAdmission", kind)
    if (kind === "introspect") {
      const lang = resolveLanguage(cookie(request, "blasto_language"), request.headers.get("Accept-Language"))
      return await licensing.gate(lang) ?? await introspectFromStore(withBody(body), env, store)
    }
    const outbox = outboxFor(env, store)
    let last: Fleet | undefined, queue: QueuedOutbox[] = [], subscription: string | undefined
    // Existing remote records without an explicit master key were sealed using the Durable Object ID.
    const mark = ["remote", "onepassword-read"].includes(kind) ? (await store.query("SELECT v FROM core_meta WHERE k=?", [MOVED]))[0] : undefined
    const remoteId = mark ? String(JSON.parse(String(mark.v)).object_id ?? "") : ""
    const github = { refresh: undefined as (() => Promise<unknown>) | undefined }
    const workspace = { execution: undefined as WorkspaceExecution | undefined }
    const scheduleId = kind === "schedule" ? JSON.parse(ask("scheduleRoute", request.method + " " + path)).id || undefined : undefined
    const ticket = crypto.randomUUID()
    const signIn = holds("storeAuthRuntime", kind)
    const connectorSettings = kind === "connector-local"
    // The list reads the same caller and GitHub settings on a cold Worker. Load them in one pass.
    const connectionList = connectorSettings && request.method === "GET" && path === "/api/connections"
    const stateKind = connectionList ? "route:connections-list" : "route:" + kind
    const modelCalls = kind === "ai-app" || kind === "ai-worker" ? databaseModelCalls(store, env, request.signal) : undefined
    const run = () => workOn(store, env, stateKind, async (fleet, unit) => {
      refusal.error = undefined
      github.refresh = undefined
      workspace.execution = undefined
      const projects = new Set<string>(), staged = new Map<string, unknown>(), waiting: QueuedOutbox[] = []
      const outboxEffects: { effect: Effect, key: string }[] = []
      let subscribed: string | undefined
      let admission = false, providerPause: unknown
      const admitProvider = (reserve: () => void) => {
        if (deferred?.admitted) return
        reserve()
        admission = true
      }
      const runProvider = async <T>(step: string, fingerprint: string, perform: () => Promise<T>): Promise<T> => {
        try { return await effects!.run(step, fingerprint, perform) }
        catch (error) {
          if (isRequestEffectPause(error)) providerPause = error
          throw error
        }
      }
      const telemetry = { permit: undefined as Awaited<ReturnType<typeof admitTelemetry>> | undefined }
      // Work for the outbox. Its row is written with what this run changes, and a run that is thrown away queues nothing.
      const afterwards = (effect: Effect, key: string) => {
        outboxEffects.push({ effect, key })
      }
      let checkpoint: Statement | undefined
      const open = () => openStore(env)
      const repoScope = async (userId: string, connection: GitHubRepoConnection) => {
        const connectionKey = await githubRepoCacheKey(JSON.stringify([connection.source, connection.id, connection.updatedAt, connection.token]))
        return { userId, connectionKey }
      }
      const repos = (userId: string): GitHubRepoHooks => ({
        async list(connection, load, timing) {
          const scope = await repoScope(userId, connection)
          const cached = await readGitHubRepoCache(store, scope)
          if (cached.state === "fresh") return cached.repos
          if (cached.state === "stale") {
            github.refresh = () => refreshGitHubRepos(open, scope, load)
            return cached.repos
          }
          // Reauthorizing the request after the refresh also reselects the connection.
          await effects!.run("github-repos", userId + "/" + scope.connectionKey, async () => {
            await loadGitHubRepos(open, scope, load, timing, request.signal)
          })
          const refreshed = await readGitHubRepoCache(store, scope)
          if (refreshed.state === "cold") throw new Conflict("revision")
          return refreshed.repos
        },
        async create(connection, create) {
          const scope = await repoScope(userId, connection)
          return effects!.run("github-create", userId + "/" + scope.connectionKey,
            () => repositoryCreated(open, scope, create))
        },
      })
      const pulls = (user: string): GitHubPullHooks => ({
        renew: () => effects!.run("github-pull-renew", user, () => renewFirst(env, new URL(request.url).origin, () => user)),
        async request(connection, target, perform) {
          const scope = await repoScope(user, connection)
          return runProvider("github-pull-provider", await hash(JSON.stringify([scope, target])), perform)
        },
      })
      const vcsDispatch: VcsRequestEffect = async (scope, providerRequest, perform) =>
        runProvider("vcs-provider", await hash(JSON.stringify([scope, providerRequest])), perform)
      const oauth = <Pending>(read: () => OAuthReceipt<Pending> | undefined,
          remember: (receipt: OAuthReceipt<Pending>) => void): OAuthExchangeEffects<Pending> => ({
        pending(key) {
          const receipt = read()
          return receipt?.key === key ? receipt.pending : undefined
        },
        async exchange(key, pending, fingerprint, consume, perform) {
          if (!deferred?.admitted) {
            await consume()
            admission = true
          }
          return runProvider("oauth-code", fingerprint, () => {
            // Only the request whose deletion committed can distinguish its spent state from a replay.
            remember({ key, pending })
            return perform()
          })
        },
        saved: user => unit.beside(githubRepoOwnerInvalidation(user)),
      })
      const connectionOAuth = oauth(() => deferred?.connection, receipt => { deferred!.connection = receipt })
      const hubOAuth = kind === "hub-oauth" ? oauth(() => deferred?.hubOAuth, receipt => { deferred!.hubOAuth = receipt }) : undefined
      const hubProvider: HubProviderEffects | undefined = kind === "hub-provider" ? {
        async run(target, evidence, work, check) {
          const { user, kind, id, version } = target, receipt = deferred!.hubProvider
          // A refresh during this request changed the expected credential generation. Other edits are conflicts.
          const original = receipt?.user === user && receipt.kind === kind && receipt.id === id && receipt.current === version ? receipt.version : version
          const fingerprint = await hash(JSON.stringify([user, kind, id, original, evidence]))
          return runProvider("hub-provider", fingerprint, () => {
            const admitted = { ...target, current: version as string | undefined }
            deferred!.hubProvider = admitted
            return withHubProvider(env, target, work, updated => { admitted.current = updated }, check)
          })
        },
        async admit(record) {
          if (deferred!.admitted) return
          await record()
          admission = true
        },
        removed(user, id) {
          const receipt = deferred!.hubProvider
          return receipt?.user === user && receipt.kind === "accounts" && receipt.id === id && receipt.current === undefined
        },
        changed: user => unit.beside(githubRepoOwnerInvalidation(user)),
      } : undefined
      const hub = connectorSettings || hubOAuth || hubProvider || ["secrets", "github-repos", "github-pulls"].includes(kind) ?
        new Hub(fleet, env, "owner", hubOAuth, hubProvider) : undefined
      const host = only<Host>({
        env, fleet, licensing, access: new Access(fleet), databaseChecked: true, claimingOwner: false, ready: true,
        guard: signIn ? auth.guard : undefined, verifyAccess: auth.verifyAccess,
        redeemInvite: auth.redeem, propagateStorageErrors: true,
        ssoEffects: kind === "sso" ? broker?.effects : undefined, githubBrowser,
        selectedDatabase: store.dialect === "mysql" ? { database: "hyperdrive", dialect: "mysql" } : { database: "d1" },
        ...(kind === "storage-io" ? {
          localObjects: openLocalObjects(() => openStore(env)), objectEffect: effects!.run,
          checkpointOwner: async (token: string, digest: string, scope: string, lease?: string) => {
            const access = await authorizeCheckpoint(store, token, digest, scope, lease)
            checkpoint = access?.guard
            return access?.owner
          },
          guardCheckpoint: () => {
            if (!checkpoint) throw new Conflict("revision")
            unit.beside([checkpoint])
          },
        } : {}),
        ...(kind === "telemetry" ? {
          readIntake: async () => {
            telemetryBody ??= request.body ? readBody(request) : Promise.resolve(undefined)
            return intakeBody(withBody(await telemetryBody))
          },
          admitTelemetry: async (current: string) => {
            telemetry.permit = await admitTelemetry(store, current)
            if (!telemetry.permit.allowed) return telemetry.permit.retryAfter
            unit.beside(telemetry.permit.statements)
            return 0
          },
        } : {}),
        ...(kind === "telemetry" || kind === "intake" ? {
          telemetryIntake: (current: string) => ({
            jobs: (linked: string[]) => intakeJobs(store, current, linked),
            submission: (ids: string[], countActive: boolean) => intakeSubmission(store, ids, countActive),
            ...(kind === "telemetry" ? { accepted: async (batch: Parameters<typeof processedTelemetry>[2]) => {
              if (!telemetry.permit?.allowed || telemetry.permit.owner !== current) throw new Conflict("revision")
              unit.beside(await processedTelemetry(store, telemetry.permit, batch, ticket))
            } } : {}),
            uploads: async (uploads: IntakeUpload[]) => {
              for (const upload of uploads) {
                unit.beside(await stageIntakeUpload(store, upload))
                afterwards({ topic: "intake-upload", payload: { key: upload.info.key, contentType: upload.info.type } }, "intake-upload:" + upload.info.key)
              }
            },
          }),
        } : {}),
        ...(kind === "remote" ? { remote: new Remote(fleet, env, remoteId, remoteFrames(store, unit, deferred?.frames), effects!.run) } : {}),
        ...(["browser", "browser-stream"].includes(kind) ? { browser: new BrowserSessions(fleet) } : {}),
        ...(kind === "stack-update" ? { stack: new StackUpdates(fleet) } : {}),
        ...(kind === "update-read" ? { updater: new Updater(env, fleet, effects!.run) } : {}),
        ...(kind === "update-write" ? { startUpdate: async (current: string, lang: Language) => {
          const token = fleet.connections().github("default")?.env.GITHUB_TOKEN
          const fingerprint = await hash(JSON.stringify([current, token, lang]))
          const result = await runProvider("update-start", fingerprint, async () => {
            const storage = databaseComponentStore(env, () => new Conflict("revision"))
            const response = await new Updater(env, fleet, undefined, storage, () => token).handle(new URL(request.url), "POST", true, lang)
            return { status: response.status, body: await response.json() }
          })
          return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } })
        } } : {}),
        ...(kind === "component-read" ? { componentUpdates: () => new ComponentUpdates(fleet, JSON.parse(env.BLASTO_UPDATE_ADAPTERS || "{}")) } : {}),
        ...(kind === "component-write" ? { componentOperation: async (path: string, body: Record<string, unknown>, current: string) => {
          const fingerprint = await hash(JSON.stringify([current, path, body]))
          return runProvider("component-update", fingerprint, () => databaseComponents(env).handle("POST", path, body))
        } } : {}),
        ...(kind === "trust" ? { stopSynced: (owner: string, stop: Record<string, string>) => stopSynced(store, unit, owner, stop) } : {}),
        ...(acceptWorkspace ? { deferWorkspace: (execution: WorkspaceExecution) => {
          const { record, current } = execution
          if (!fleet.finishCommand(record.workspace_id, record.id, { status: "running" }, current))
            throw refusal.error ??= new StorageUnavailable("workspace command could not start")
          workspace.execution = execution
        } } : {}),
        ctx: only<DurableObjectState>({
          waitUntil: (promise: Promise<unknown>) => exec.waitUntil(promise),
          // What the handler saves here is written with the state it changed, or not at all.
          storage: only<DurableObjectStorage>({
            get: async (key: string) => staged.has(key) ? staged.get(key) : keys.get(key),
            put: async (key: string, value: unknown) => { unit.beside(keys.saving(key, value)); staged.set(key, value) },
            transactionSync: <T>(change: () => T) => unit.atomic(change),
          }, later, "storage"),
        }, later, "ctx"),
        initialize: () => fleet.initialize(),
        // The cron does what the alarm did, so nothing is scheduled from here.
        scheduleAlarm: async () => {},
        wakeSchedules: async () => {},
        broadcast: (project?: string) => { projects.add(project ?? "*") },
        subscribe: (project: string) => { subscribed = project; return new Response(null) },
        dashboard: (url: URL, project: string, current: string, lang: string, readable: (project: string) => boolean, settings: boolean) =>
          dashboard(store, fleet, url, project, current, lang, readable, settings),
        ...(kind === "control" || kind === "job-command" ? { commands: commandStore(store, unit) } : {}),
        sync: (body: Heartbeat, owner: MailState, notify: Notify, current: string, lang?: Language) =>
          syncHeartbeat(store, unit, fleet, body, owner, notify, current, lang),
        async jobDetail(project: string, id: string, current: string) {
          fleet.requireProject(project, await projectExists(store, project))
          const detail = await readJobDetail(store, project, id, fleet.jobAccess(current))
          if (!detail) return failure(404)
          if (detail.source === "tombstone") {
            const job = jobTombstone(project, id, detail.tombstone)
            return job ? Response.json(job, { headers: { "Cache-Control": "no-store" } }) : failure(404)
          }
          if (detail.source === "sync") return syncedJobResponse(fleet, current, detail.id, detail.job as Job, detail.job.events)
          if (detail.partial) fleet.hear(detail.partial.node_id, { [detail.partial.lease_id]: detail.partial.text })
          return fleet.indexedJob(project, current, detail.job as Job, detail.node)
        },
        notify: notifier(env, () => {}, undefined, async (to, kind, message) =>
          (afterwards({ topic: "email", payload: { to, kind, message } }, "email:" + ticket + ":" + outboxEffects.length), true)),
        notifyLogout: (origin: string, ended: Session[]) => {
          const sessions = ended.map(({ sid, user_id }) => ({ sid, user_id }))
          afterwards({ topic: "logout", payload: { origin, sessions } }, "logout:" + ticket)
        },
        // Read saved accounts here; any provider call is outside the Unit.
        ...(hub ? { hub: only<Hub>({ github: (user: string) => hub.github(user),
          ...(connectorSettings || hubOAuth || hubProvider ? { handle: hub.handle.bind(hub) } : {}),
        }, later, "hub") } : {}),
        ...(kind === "github-repos" ? { githubRepos: repos } : {}),
        ...(kind === "github-pulls" ? { githubPulls: pulls } : {}),
        ...(kind === "vcs" ? { vcsDispatch } : {}),
        ...(kind === "connections-oauth" ? { connectionOAuth } : {}),
        ...(kind === "onepassword-read" ? { remote: new Remote(fleet, env, remoteId, undefined, effects!.run) } : {}),
        ...(modelCalls ? { modelEffects: modelCalls.on(unit) } : {}),
        ...(providerAdmission ? { admitProvider } : {}),
        renewOAuth: (origin: string, user: string) => {
          if (kind === "github-repos") return effects!.run("github-renew", user, () => renewFirst(env, origin, () => user))
          if (kind === "vcs") return effects!.run("vcs-renew", user, () => renewFirst(env, origin, () => user))
          if (kind !== "secrets" && !connectorSettings)
            afterwards({ topic: "oauth", payload: { origin, user } }, "oauth:" + user)
        },
        launchContainer: async (node: Record<string, unknown>, owner: string, origin: string, token: string) => {
          const id = String(node.node_id)
          unit.beside(await stageContainer(store, env, id, owner, origin, token))
          afterwards({ topic: "container-launch", payload: { node: id } }, "container-launch:" + id)
        },
        stopContainer: async (node: string) => {
          const change = await stageContainerStop(store, node, !!fleet.containerBinding)
          if (!change.length) return
          unit.beside(change)
          afterwards({ topic: "container-stop", payload: { node } }, "container-stop:" + node)
        },
      }, later, "host")
      let answer: Response
      try {
        answer = await new CoreService(host).respond(withBody(body), reader)
      } catch (error) {
        // A provider admission commits before dispatch. Earlier pauses, such as OAuth renewal, discard the attempt.
        const admitted = admission && providerPause === error
        if ((admitted || modelCalls) && isRequestEffectPause(error) && !refusal.error) return { pause: error, admitted }
        throw error
      }
      // The handler turned the refusal into an answer. What it changed before that is not kept.
      if (refusal.error) throw refusal.error
      if (unit.missing.length) return answer
      if (answer.ok && reader.user && connectorSettings && allows("storeGitHubCacheChange", { method: request.method, path }))
        unit.beside(githubRepoOwnerInvalidation(reader.user))
      auth.finish(unit, answer)
      broker?.finish(unit, answer)
      for (const { effect, key } of outboxEffects) {
        const { id, statement } = await outbox.queue(effect, key)
        unit.beside([statement])
        waiting.push({ id, topic: effect.topic })
      }
      unit.beside(changeMarkers(store.dialect, projects))
      queue = waiting
      subscription = subscribed
      last = fleet
      return answer
    }, { scheduleId, heartbeat, intake: kind === "telemetry" || kind === "intake" }, signIn ? ["sso"] : [], !signIn,
      connectionList ? CONNECTION_LIST_SECTIONS : kind === "heartbeat" && !heartbeat ? [] : READ_SECTIONS[kind])
    const attempt = async () => {
      const answer = kind === "claim" || kind === "complete" ? await leaseWrite(env, run) : await run()
      if (!(answer instanceof Response)) {
        if (answer.admitted) deferred!.admitted = true
        throw answer.pause
      }
      return answer
    }
    const execute = () => modelCalls ? modelCalls.respond(attempt) : attempt()
    const response = await auth.respond(() => broker ? broker.respond(execute) : execute())
    // Start on the queued work now. What does not get done here is found by the clock.
    if (queue.length) exec.waitUntil(publishOutbox(env, queue).catch(() => console.error("outbox could not start")))
    if (response.ok && github.refresh) exec.waitUntil(github.refresh().catch(() => {
      console.error("GitHub repository cache refresh failed")
    }))
    if (response.ok && workspace.execution) acceptWorkspace?.(workspace.execution)
    // A heartbeat that is lost costs one update of the text, not the lease it renewed.
    if (kind === "heartbeat" && last) await keepLiveText(store, path, last).catch(error => console.error("live text", String(error)))
    if (subscription !== undefined) return projectEvents(() => openStore(env), subscription,
      verdict<{ pollMs: number; closeMs: number }>("dashboardTiming", { route: "events" }), request.signal,
      poll => withDirectActivity(() => openStore(env), "request", exec, poll))
    return response
  } finally {
    await auth.release().catch(() => console.error("cannot release owner setup claim"))
    await broker?.release().catch(() => console.error("cannot release broker policy claim"))
    if (!reader.store) await store.close()
  }
}

function heartbeatScope(path: string, authorization: string | null, body?: ArrayBuffer) {
  let report: unknown
  try { report = JSON.parse(new TextDecoder().decode(body) || "{}") } catch { return }
  if (!report || typeof report !== "object" || Array.isArray(report) || carriesUpdateReport(report)) return
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).split(".")[0] : ""
  return { node: path.split("/")[3] ?? "", token }
}

/**
 * Answer a request while the database holds Core's data. `object` reaches the Durable Object while
 * it still exists: only the steps of the move go there, also when the database cannot be served
 * (`down`), since they are the way back. A route that has not moved answers 503.
 */
export async function direct(request: Request, env: Env, exec: ExecutionContext, object?: (request: Request) => Promise<Response>,
                             down?: StorageUnavailable): Promise<Response> {
  const url = new URL(request.url)
  const kind = decide("storeRoute", { method: request.method, path: url.pathname,
    waits: url.searchParams.has("wait") || url.searchParams.has("after") })
  if (kind === "move" && object) return object(request)
  if (down) return storageFailure(down)
  if (kind === "later" || kind === "move") return storageFailure(new StorageUnavailable(request.method + " " + url.pathname + " is not answered from the database yet"))
  try {
    if (kind === "reverse-source") return await reverseSource(request, env)
    // Keep admission, the handler and release alive on a dropped client. Without
    // waitUntil the runtime can cancel the request after the ticket was committed.
    const queue = kind === "introspect" || kind === "job" ? reads :
      kind === "heartbeat" ? heartbeats : kind === "telemetry" ? telemetryWrites : undefined
    const run = () => directRequest(request, env, exec, kind, url, !!queue)
    const work = queue ? queue(env, run) : run()
    exec.waitUntil(work.then(() => {}, () => {}))
    return await work
  } catch (error) {
    return directFailure(error)
  }
}

async function directRequest(request: Request, env: Env, exec: ExecutionContext, kind: string, url: URL, short: boolean) {
  // Short operations can use one connection for admission, work and release.
  // A wait or stream must not hold a database connection between polls.
  const shared = short ? await openStore(env) : undefined
  try {
    return await withDirectActivity(() => openStore(env), "request", exec, async (tracked, uncertain, cancelled) => {
      try {
        if (request.signal.aborted) {
          cancelled()
          request.signal.throwIfAborted()
        }
        return await admittedRequest(request, env, tracked, kind, url, cancelled, shared)
      } catch (error) {
        if (error instanceof InterruptedUpload) {
          cancelled()
          throw error.cause
        }
        if (error instanceof StorageUnavailable && error.cause !== undefined) uncertain()
        return directFailure(error)
      }
    }, undefined, shared)
  } finally {
    await shared?.close()
  }
}

async function admittedRequest(request: Request, env: Env, exec: ExecutionContext, kind: string, url: URL, cancelled: () => void, store?: Store) {
  if (kind === "job" || kind === "job-wait") {
    const task = url.pathname.split("/")[3] ?? ""
    return await jobWaits.answer(url.searchParams, task, () => openStore(env), async () => {
      const reader = { user: "", store }
      const response = await respond(request, env, exec, "job", reader)
      return { response, user: reader.user }
    }, request.signal, cancelled)
  }
  if (["github-repos", "github-pulls", "vcs", "connections-oauth", "hub-oauth", "hub-provider", "onepassword-read", "storage-io", "update-read", "update-write", "component-write", "remote"].includes(kind)) {
    const deferred: DeferredRequest = { effects: requestEffects() }
    if (kind === "remote" && env.STORAGE_BUCKET) deferred.frames = remoteFrameObjects(env.STORAGE_BUCKET, deferred.effects.run)
    return await deferred.effects.respond(() => respond(request.clone(), env, exec, kind, undefined, deferred))
  }
  if (kind === "browser-stream" && url.searchParams.get("format") === "sse") {
    url.searchParams.delete("format")
    const read = () => respond(new Request(url, { headers: request.headers, signal: request.signal }), env, exec, kind)
    const first = await read()
    if (!first.ok) return first
    let buffered: Response | undefined = first
    return browserFrames(async () => {
      if (request.signal.aborted) return null
      if (await serves(env) !== "database") return null
      const frame = buffered ?? await withDirectActivity(() => openStore(env), "request", exec, read)
      buffered = undefined
      return frame.ok ? frame.json<Record<string, unknown>>() : null
    })
  }
  if (kind === "workspaces") {
    const accepted = { execution: undefined as WorkspaceExecution | undefined }
    const response = await respond(request, env, exec, kind, undefined, undefined, execution => { accepted.execution = execution })
    return accepted.execution ? await finishWorkspaceExecution(env, accepted.execution) : response
  }
  return respond(request, env, exec, kind, { user: "", store })
}

function directFailure(error: unknown) {
  if (error instanceof RequestEffectChanged) return storageFailure(new Conflict("revision"))
  if (error instanceof Conflict || error instanceof StorageUnavailable) return storageFailure(error)
  // State the request could not be given: the rule that widens what is loaded said stop.
  if (error instanceof NotLoaded) return storageFailure(new StorageUnavailable(error.message, error))
  throw error
}
