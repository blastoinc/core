import { durableState, type AuthFlowKind, type FleetState, type OidcGrantKind } from "./fleet_state"
import { intakePlan, intakeReply, intakeUploads, writeUploads, type IntakeBatch, type IntakeUpload } from "./intake-bridge"
import * as schedules from "./schedules"
import { hasPermission, Refused, usersOf, type User } from "./rbac"
import { Trust, Reject, context, surface, control, prepare } from "./trust"
import { scrub } from "./redaction"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { boundAttachments, contextOptions, enforceContext, jobAttachments } from "./context_limit"
import { aiFailure, aiMessages, aiReply, type Plan } from "./ai_route"
import { fetchChat, type ModelEffects, type ModelMetering, type WorkerModelScope, type ChatAnswer, type ChatResult } from "./ai_provider"
import { seal, unseal } from "./vault"
import type { Language } from "./languages"
import { t } from "./i18n"
import { userPreferences } from "./access"
import { info } from "./remote_desktop"
import { API } from "./component_updates"
import { autoLearnFromJob, contextCapabilities } from "./system_context"
import { cleanState } from "./cleanup"
import type { Notify } from "./email"
import { migratedPick, tenantRoute, userKey } from "./tenants"
import * as updates from "./worker_updates"
import { metadata, failure } from "./contract"
import { heartbeat, recoverLeases, recoverOfflineWorkers } from "./health"
import { invoke } from "./blasto-runtime"
import { allows, decide, holds, verdict } from "./blasto-policy"

const verdictLimit = (license: Data, usage: { daily: number, burst: number[] }, concurrent: number, adding: number) =>
  verdict<{ allow: boolean, code?: string }>("freePremiumLimit", {
    plan: license.plan, entitlements: license.entitlements, daily: usage.daily, burst: usage.burst.length,
    concurrent, adding,
  })
import { checkpointKey, scopeId } from "./state_sync"
import * as vcs from "./vcs"
import { fetchGitHubRepositories, type GitHubRepoConnection, type GitHubRepoHooks, type GitHubRepoPaging } from "./github_repos"
import { advertisement, matches, registry } from "./toolchains"
import { WorkspaceManager } from "./workspaces"
import type { Env } from "./index"
import { equal, hash, cookie, setCookie, startSession, legacyGithub, type Owner, type Session } from "./auth"
import { Connections, definition, githubAppId, oauthClient, options, publicCatalog, secretValues } from "./connections"
import { AIKeys, keyId, keyProvider } from "./ai_keys"
import { authorize, continueWithPost, exchange, exchangeGrant, type ConnectionOAuthEffects, type PendingConnection } from "./oauth"
import { sessionLoads, versioned } from "./browser"
import { WORK_TYPES, defaultTiers, effective, candidates, resolveRoute, isPaid, isRouted, meets, nodeStatus, requirements, selectWorker, wantsRepo, workerReport,
  automatic, inferProvider, modelCatalog, offered, smartRouting, canonicalModel, migrateConfig,
  canonicalPick, speedMode, SPEED_MODES, MODEL_ALIASES } from "./routing"
import { taskTitle } from "./titles"
import { resolveVoice, updateVoice } from "./voice"
import { ensureReview, updateReviews, type ReviewJob } from "./review"
import { launchWorkerContainer } from "./container_launch"
import type { BrokerEffects } from "./sso"

type Data = Record<string, any>
export interface GithubBrowserFlow { state: string; expires: number }
export interface GithubBrowserEffects {
  run: BrokerEffects["run"]
  takeFlow(matches: (flow: GithubBrowserFlow) => boolean): Promise<boolean>
  tookFlow(): boolean
}

type IntakeSubmission = { existing: Set<string>, active: number }

type GitHubPullRequest = { project: string; path: string; sha?: string;
  link?: { task: string; pr?: string; head?: string; unlinked?: boolean } }
export interface GitHubPullHooks {
  renew(): Promise<void>
  request(connection: GitHubRepoConnection, request: GitHubPullRequest, send: () => Promise<Data>): Promise<Data>
}

export interface IntakeOptions {
  jobs: (linked: string[]) => Promise<Data[]>
  submission: (ids: string[], countActive: boolean) => Promise<IntakeSubmission>
  accepted?: (batch: IntakeBatch) => Promise<void>
  uploads?: (uploads: IntakeUpload[]) => Promise<void>
}
const DEFER_S = 30 // how long a job waits for a better worker to claim it
function redirect(location: string, header: string) {
  return new Response(null, { status: 302, headers: {
    Location: location, "Set-Cookie": header, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  } })
}

const defaults = {
  providers: {
    codex: { options: { stream_json: true } },
    claude: { options: { stream_json: true } },
    grok: {},
  },
  max_jobs: 4,
  coordinator: { auto_pr: true, auto_merge: false },
}
function userConfig(s: Data, current: string): Data {
  if (current !== "owner" && !Object.hasOwn(s.user_configs ?? {}, current))
    s.user_configs = { ...s.user_configs, [current]: structuredClone(defaults) }
  const configs = current === "owner" ? s : s.user_configs
  const key = current === "owner" ? "config" : current
  const migrated = migrateConfig(configs[key])
  if (JSON.stringify(migrated) !== JSON.stringify(configs[key])) {
    configs[key] = migrated
    s.config_version++
  }
  return configs[key]
}

function workerConfig(c: Data, supportsModes: boolean) {
  if (supportsModes) return c
  const legacy = structuredClone(c)
  for (const p of Object.values<Data>(legacy.providers)) delete p.options?.speed_mode
  return legacy
}

const safe = (x: unknown) =>
  typeof x === "string" && /^[a-zA-Z0-9][\w.-]*$/.test(x) && !(x in Object.prototype)
const repository = (v: unknown) => typeof v === "string" && /^[\w.-]+\/[\w.-]+$/.test(v) &&
  !v.includes("..") && !v.split("/").includes(".")
// A model name only means something to one provider. No leading dash, so a CLI cannot read it as an option.
const validPick = (provider: unknown, model: unknown) =>
  (provider === null || safe(provider)) &&
  (model === null || (provider !== null && typeof model === "string" && model.length <= 200 && /^[^\s-]\S*$/.test(model)))
// The most specific level that names a provider wins. A more specific level may name only a model.
function resolvePick(...levels: Data[]) {
  let model: string | null = null
  for (const level of levels) {
    model ||= level.model || null
    if (level.provider) return { provider: level.provider, model }
  }
  return { provider: null, model }
}
function project(
  { id, name, repos, primary_repo, tasks_url = null, max_active_tasks = null, provider = null, model = null, speed_mode = null }: Data,
  created_at = new Date().toISOString(),
) {
  valid(validPick(provider, model))
  speedMode(speed_mode)
  valid(max_active_tasks === null || positive(max_active_tasks))
  valid(safe(id) && typeof name === "string" && name.trim() && Array.isArray(repos) && repos.every(repository))
  primary_repo ??= repos[0] ?? null
  valid(repos.includes(primary_repo) || (id === "default" && !repos.length && primary_repo === null))
  if (tasks_url !== null) {
    const url = new URL(tasks_url)
    valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
  }
  return { id, name, repos, primary_repo, tasks_url, max_active_tasks, created_at, provider, model, speed_mode }
}
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const strings = (a: any) => Array.isArray(a) && a.every((v) => typeof v === "string")
const valid = (condition: unknown) => {
  if (!condition) throw Error("invalid")
}
// Per-task controls: statuses each action applies to, and the result. Keep in sync with models.py.
const actions: Record<string, { from: string[]; to: string }> = {
  pause: { from: ["waiting", "running"], to: "paused" },
  resume: { from: ["paused", "stopped"], to: "waiting" },
  stop: { from: ["waiting", "running", "paused", "needs_human"], to: "stopped" },
}
export function transition(action: string, status: string) {
  if (action === "delete") return "deleted"
  valid(actions[action].from.includes(status))
  return actions[action].to
}
const reject = (lang: Language) => (status: number) => Response.json({ ok: false, error: t("rejected", lang) }, { status })
const json = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } })
let dependencyStatuses: string[] | undefined
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10)
function usageWindow(record: Data | undefined, now: number) {
  const day = utcDay(now)
  const daily = Number(decide("freePremiumDaily", { day, saved_day: record?.day, daily: record?.daily }))
  const burst = (Array.isArray(record?.burst) ? record.burst : []).filter((stamp: unknown) =>
    typeof stamp === "number" && holds("freePremiumLive", now + " " + stamp))
  return { day, daily, burst }
}
function concurrentJobs(queues: Data) {
  let count = 0
  for (const queue of Object.values<Data>(queues ?? {}))
    for (const job of Object.values<Data>(queue ?? {}))
      if (holds("freePremiumActive", String(job?.status ?? ""))) count++
  return count
}
const apiProviders = ["openrouter", "openai_compatible", "workers_ai", "model_server"]
const modelId = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9@_][a-zA-Z0-9@_+./:-]{0,255}$/.test(v) && !v.includes("..")
const accountId = (v: unknown) => typeof v === "string" && /^[\w-]{1,128}$/.test(v)
function permitted(c: Data, name: string, model?: string) {
  const p = c.providers[name]
  if (!p) return false
  return !isPaid(name, p, { provider: name, model }, false) || (c.allow_paid_fallback && !p.included_only)
}

function validate(c: Data) {
  JSON.stringify(c, (k, v) => {
    if (k === "api_key_env" && typeof v === "string" && /^[A-Za-z_]\w*$/.test(v)) return v
    if (k === "max_context_tokens" && positive(v)) return v
    valid(!/apikey|token|secret|password|authorization|privatekey/i.test(k.replace(/[^a-z]/gi, "")))
    return v
  })
  valid(
    Object.keys(c).every((k) =>
      "allow_paid_fallback providers routes default_fallback max_jobs timeout_s stream_concurrency coordinator planner_provider quota_cooldown_s rate_limit_cooldown_s router voice_models"
        .split(" ")
        .includes(k),
    ),
  )
  resolveVoice(c.voice_models)
  valid(typeof (c.allow_paid_fallback ?? false) === "boolean")
  const router = c.router === undefined ? {} : c.router
  valid(router !== null && typeof router === "object" && !Array.isArray(router) &&
    Object.keys(router).every((k) => ["auto_model_selection", "quota_reserve_pct"].includes(k)))
  valid(router.auto_model_selection === undefined || typeof router.auto_model_selection === "boolean")
  const reserve = router.quota_reserve_pct === undefined ? 10 : router.quota_reserve_pct
  valid(typeof reserve === "number" && reserve >= 0 && reserve <= 100)
  valid(positive(c.max_jobs ?? 4) && Object.keys(c.providers).length && (c.timeout_s ?? 1) > 0)
  valid(!Array.isArray(c.stream_concurrency) && typeof (c.stream_concurrency ?? {}) === "object")
  valid(
    Array.isArray(c.routes ?? []) && strings(c.default_fallback ?? []),
  )
  valid(Object.values<number>(c.stream_concurrency ?? {}).every(positive))
  for (const [name, p] of Object.entries<Data>(c.providers)) {
    valid(
      safe(name) &&
        ["codex", "claude", "grok", "gemini_cli", "ollama", ...apiProviders].includes(p.type ?? name) &&
        ["included", "free", "paid"].includes(p.cost ?? "included") &&
        Number.isInteger(p.priority ?? 0) &&
        (Number.isInteger(p.fallback_order) || (strings(p.fallback_order ?? []) &&
          (p.fallback_order ?? []).every((n: string) => Object.hasOwn(c.providers, n)))) &&
        positive(p.max_concurrency ?? 1) &&
        (p.weight ?? 1) > 0,
    )
    valid(typeof (p.included_only ?? true) === "boolean")
    if ((p.type ?? name) === "openai_compatible") valid(!!p.options?.base_url)
    if (["workers_ai", "model_server"].includes(p.type ?? name)) {
      valid(modelId(p.model))
      if (p.options?.timeout !== undefined) valid(Number.isFinite(p.options.timeout) && p.options.timeout > 0)
    }
    if (p.options?.base_url !== undefined) {
      const url = new URL(p.options.base_url)
      valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash)
    }
    valid(Object.entries(p.options?.headers ?? {}).every(([k,v]) =>
      typeof v === "string" && !/cookie|authorization|api[-_]?key|token/i.test(k)))
    const chat = ["base_url", "api_key_env", "headers", "timeout"]
    const options: Data = {
      gemini_cli: [], ollama: chat, openrouter: chat, openai_compatible: chat,
      workers_ai: ["timeout"], model_server: ["timeout"],
      codex: ["stream_json", "reasoning_effort", "service_tier", "sandbox"],
      claude: ["stream_json", "effort", "permission_mode"],
      grok: [],
    }
    valid(
      typeof (p.model ?? "") === "string" &&
        typeof (p.options ?? {}) === "object" &&
        Object.keys(p.options ?? {}).every((k) => ["tier_models", "speed_mode", ...contextOptions].includes(k) || options[p.type ?? name].includes(k)),
    )
    speedMode(p.options?.speed_mode)
    valid(contextOptions.every(k => p.options?.[k] === undefined || positive(p.options[k])))
    const tiers = p.options?.tier_models === undefined ? {} : p.options.tier_models
    valid(tiers !== null && typeof tiers === "object" && !Array.isArray(tiers) && Object.entries(tiers).every(([k, v]) =>
      ["low", "medium", "high"].includes(k) && typeof v === "string" && v.trim()))
    valid(
      Object.keys(p).every((k) =>
        "cost priority fallback_order type model options included_only proxy_passthrough max_concurrency weight".split(" ").includes(k),
      ),
    )
  }
  for (const r of [
    ...(c.routes ?? []),
    { providers: Object.keys(c.providers), fallback: c.default_fallback },
  ]) {
    valid(Object.keys(r).every((k) => "providers stream role tags fallback policy".split(" ").includes(k)))
    valid(strings(r.tags ?? []) && strings(r.fallback ?? []))
    valid(
      Array.isArray(r.providers) &&
        r.providers.length &&
        [...r.providers, ...(r.fallback ?? [])].every((n) => Object.hasOwn(c.providers, n)),
    )
    valid(["least_busy", "weighted", "round_robin"].includes(r.policy ?? c.policy ?? "round_robin"))
  }
  const co = c.coordinator ?? {}
  valid(
    Object.keys(co).every((k) =>
      "reviewer_provider test_command base_branch branch_prefix auto_pr auto_merge merge_method publish_command fix_on_ci_failure"
        .split(" ")
        .includes(k),
    ),
  )
  valid(["squash", "merge", "rebase"].includes(co.merge_method ?? "squash"))
  for (const key of ["auto_pr", "auto_merge", "fix_on_ci_failure"])
    valid(co[key] === undefined || typeof co[key] === "boolean")
  for (const n of [c.planner_provider, co.reviewer_provider]) valid(!n || Object.hasOwn(c.providers, n))
}
const voiceSettings = (c: Data) => c.voice_models ? resolveVoice(c.voice_models) : null
// The model, family and speed that ran or would run. Null for jobs whose provider is no longer configured.
const resolved = (c: Data, j: Data) => {
  try {
    return resolveRoute(c, j, voiceSettings(c))
  } catch {
    return null
  }
}
function release(j: Data) {
  delete j.lease_id
  delete j.lease_expires_at
  delete j.node_id
  delete j.lost_lease
  if (j.status === "running") j.status = "waiting"
}
// Remember a lease that ran out on its own, so that the worker can still deliver a finished result.
function expire(j: Data, now: number) {
  const { status, lease_id, node_id, lease_expires_at: expires } = j
  const { keep, at } = verdict<{ keep: boolean, at: number }>("lostLease", { status, lease_id, expires, now })
  release(j)
  if (keep) j.lost_lease = { lease_id, node_id, at }
}
function normalizeJob(s: Data, j: Data, now: number) {
  // Older completions stored the attempted model in the task's model field.
  if (j.model && !("result_model" in j) && ("result_provider" in j || !j.provider)) {
    j.result_model = j.model
    j.model = null
  }
  j.title ||= taskTitle(j.prompt ?? "", j.task_id)
  if (leaseExpired(j.lease_expires_at, now)) expire(j, now)
  if (j.model && ["waiting", "paused", "stopped", "needs_human"].includes(j.status)) {
    const uid = j.owner_user_id ?? "owner"
    const config = uid === "owner" ? s.config : Object.hasOwn(s.user_configs ?? {}, uid) ? s.user_configs[uid] : defaults
    j.model = canonicalPick(config, j.provider, j.model)
  }
}
export function jobTombstone(pid: string, id: string, row: Data) {
  if (!allows("tombstoneLive", { expires: row.expires, now: Date.now() })) return
  return { task_id: id, project: pid, status: "deleted", deleted: true, cancelled: row.cancelled,
    previous_status: row.previous_status, events: [],
    deleted_at: new Date(row.deleted).toISOString(), expires_at: new Date(row.expires).toISOString() }
}
const acceptsLate = (j: Data, node: string, d: Data, now: number) => !!j.lost_lease && allows("lateCompletion", {
  status: j.status, current: j.lease_id, lost: j.lost_lease, lease_id: d.lease_id, node_id: node, now,
})

function modelState({ models, active_requests = 0 }: Data) {
  valid(Array.isArray(models) && models.every(modelId))
  valid(Number.isSafeInteger(active_requests) && active_requests >= 0)
  return { models, active_requests }
}

function modelServer(d: Data, now: number, external: boolean) {
  const { node_id, endpoint_url, backend, labels = [], max_concurrency = 1 } = d
  valid(safe(node_id) && strings(labels) && positive(max_concurrency))
  valid(["ollama", "vllm", "llamacpp", "openai_compatible"].includes(backend))
  valid(typeof endpoint_url === "string" && /^https?:\/\/[^/]/i.test(endpoint_url) && !/[\\@?#\s\x00-\x1f\x7f]/.test(endpoint_url))
  const url = new URL(endpoint_url)
  valid(url.hostname && url.port !== "0" && !url.username && !url.password)
  const state = modelState(d)
  valid(!external || state.models.length)
  return { node_id, role: "model_server", endpoint_url: endpoint_url.replace(/\/+$/, ""), backend, labels, max_concurrency, ...state,
    providers: [], last_heartbeat: now, external }
}

const ask = (op: string, value: string) => invoke(op, value)
const flag = (op: string, value: string) => ask(op, value) === "true"
const nodeView = (n: Data) => ({
  id: String(n.node_id ?? ""), health: String(n.health ?? ""), reported: String(n.reported ?? ""), paused: n.paused === true,
})
const heldFlags = (nodes: Data) => JSON.parse(ask("heldFlags", JSON.stringify({
  fleet_paused: false, nodes: Object.values<Data>(nodes).map(nodeView),
}))) as Record<string, boolean>
const keepPaused = (n: Data) => flag("keepPausedFlag", JSON.stringify({ revoked: n?.revoked === true, paused: n?.paused === true }))
const nodePaused = (s: Data, n: Data) => flag("nodePausedFlag", JSON.stringify({ fleet: s.paused === true, node: n.paused === true }))
const mayClaim = (s: Data, n: Data) => flag("mayClaimNode", JSON.stringify({
  fleet_paused: s.paused === true, health: String(n.health ?? ""), reported: String(n.reported ?? ""), paused: n.paused === true,
}))
const claimableIds = (nodes: Data) => new Set(JSON.parse(ask("claimableIds", JSON.stringify({
  fleet_paused: false, nodes: Object.values<Data>(nodes).map(nodeView),
}))) as string[])
// Every request asks this for every job. Most are finished and hold no lease, so there is nothing to ask.
const leaseExpired = (expires: unknown, now: number) =>
  expires != null && allows("leaseExpiredFlag", { expires, now })

function status(n: Data, now: number, ttl: number) {
  if (n.revoked || n.retry_at > now || (n.role === "model_server" && !n.models.length)) return "offline"
  if (n.role === "file_server" && !n.endpoint_url) return "offline"
  if (n.role !== "model_server" && n.role !== "file_server") return nodeStatus(n, now, ttl)
  const age = n.external ? 0 : now - n.last_heartbeat
  return age >= ttl ? "offline" : age > ttl / 2 ? "stale" : "online"
}

// Reserve before a worker contacts the server. The heartbeat may already count these requests.
function nodeAllowed(user: Data | undefined, node: string) {
  return allows("nodeAccess", { grant: user?.node_access, active: user?.active, node })
}

function modelPool(s: Data, now: number, ttl: number, user?: Data) {
  const counts = new Map<string, number>()
  const sinceHeartbeat = new Map<string, number>()
  for (const [id, r] of Object.entries<Data>(s.reservations ?? {})) {
    if (r.expires <= now) delete s.reservations[id]
    else {
      counts.set(r.server, (counts.get(r.server) ?? 0) + 1)
      if (r.started >= s.nodes[r.server].last_heartbeat)
        sinceHeartbeat.set(r.server, (sinceHeartbeat.get(r.server) ?? 0) + 1)
    }
  }
  const active = (n: Data) => Math.max(n.active_requests + (sinceHeartbeat.get(n.node_id) ?? 0), counts.get(n.node_id) ?? 0)
  const load = (n: Data) => active(n) / n.max_concurrency
  const available = Object.values<Data>(s.nodes)
    .filter(n => n.role === "model_server" && nodeAllowed(user, n.node_id) && status(n, now, ttl) === "online" && load(n) < 1)
    .sort((a, b) => load(a) - load(b) || (a.node_id < b.node_id ? -1 : 1))
  return { active, select: (model: string, exclude: string[] = []) =>
    available.find(n => n.models.includes(model) && !exclude.includes(n.node_id)) }
}

function liveClaim(s: Data, node: string, d: Data, now: number) {
  const jobs = Object.entries<Data>(s.queues).flatMap(([project, queue]) =>
    Object.entries<Data>(queue).filter(([, job]) => job.status === "running" && job.node_id === node &&
      job.lease_id && job.lease_expires_at > now &&
      (d.task_id === undefined || d.task_id === job.task_id) &&
      (d.lease_id === undefined || d.lease_id === job.lease_id)).map(([task, job]) => ({ project, task, job })))
  return jobs.length === 1 ? jobs[0] : undefined
}

function serveModel(s: Data, node: Data, path: string, d: Data, now: number, ttl: number, lang: Language, current: string, user?: Data,
    hold?: (server: string) => void) {
  const fail = reject(lang)
  const { nodes } = s
  const c = userConfig(s, current)
  if (path === "/api/nodes/model-release") {
    const r = s.reservations?.[d.reservation_id]
    if (!r || r.worker !== node.node_id) return fail(403)
    hold?.(r.server)
    if (d.failed) nodes[r.server].retry_at = now + 30
    delete s.reservations[d.reservation_id]
    return json({ ok: true })
  }
  const chat = path === "/api/nodes/workers-ai"
  const type = chat ? "workers_ai" : "model_server"
  const eligible = Object.entries<Data>(c.providers).filter(([name, p]) =>
    node.providers.includes(name) && (p.type ?? name) === type && permitted(c, name))
  if (!eligible.length) return fail(403)
  valid(modelId(d.model))
  if (chat) {
    valid(Array.isArray(d.messages) && d.messages.length)
    return json({ ok: true })
  }
  valid(strings(d.exclude ?? []))
  const n = modelPool(s, now, ttl, user).select(d.model, d.exclude ?? [])
  if (!n) return json({ server: null })
  const timeout = d.timeout ?? Math.max(...eligible.map(([, p]) => p.options?.timeout ?? 120))
  valid(Number.isFinite(timeout) && timeout > 0)
  hold?.(n.node_id)
  const reservation_id = crypto.randomUUID()
  s.reservations ??= {}
  s.reservations[reservation_id] = { server: n.node_id, worker: node.node_id, started: now, expires: now + Math.max(180, timeout + 60) }
  const { node_id, endpoint_url, backend } = n
  return json({ server: { node_id, endpoint_url, backend }, reservation_id })
}

async function githubApi(path: string, token: string, body?: Data, method?: string) {
  const result = await fetch("https://api.github.com/" + path, {
    method: method ?? (body ? "PUT" : "GET"), redirect: "manual",
    headers: { Authorization: "Bearer " + token, Accept: "application/json",
      "User-Agent": "blasto-node", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  })
  valid(result.ok)
  return result.json<Data>()
}

/** The files on the default branch of a repository. */
async function githubTree(repo: string, token: string): Promise<Data> {
  const { tree, truncated } = await githubApi("repos/" + repo + "/git/trees/HEAD?recursive=1", token)
  valid(Array.isArray(tree))
  return { files: tree.filter((row: Data) => row.type === "blob").map(({ path, sha, size }: Data) => ({ path, sha, size })),
    truncated: truncated !== false }
}

/** The text of some files in one GitHub request. A missing, binary or cut file has none. */
async function githubTexts(repo: string, shas: string[], token: string): Promise<Data> {
  const [owner, name] = repo.split("/")
  const query = "query($owner:String!,$name:String!," + shas.map((_, i) => `$s${i}:GitObjectID!`).join(",") +
    "){repository(owner:$owner,name:$name){" +
    shas.map((_, i) => `f${i}:object(oid:$s${i}){...on Blob{text isTruncated}}`).join(" ") + "}}"
  const { data } = await githubApi("graphql", token, { query,
    variables: { owner, name, ...Object.fromEntries(shas.map((sha, i) => ["s" + i, sha])) } }, "POST")
  valid(data?.repository)
  return { files: shas.map((sha, i) => {
    const blob = data.repository["f" + i]
    return { sha, text: blob?.isTruncated === false ? blob.text ?? null : null }
  }) }
}

function githubRepoView(repo: Data) {
  const owner = typeof repo.owner === "string" ? repo.owner : repo.owner?.login ?? ""
  return {
    full_name: repo.full_name, name: repo.name, owner, private: repo.private,
    html_url: repo.html_url, default_branch: repo.default_branch ?? null,
  }
}

async function githubCreateRepo(token: string, payload: Data, lang: Language) {
  const path = payload.org ? "orgs/" + encodeURIComponent(payload.org) + "/repos" : "user/repos"
  const body: Data = { name: payload.name, private: payload.private, auto_init: payload.auto_init }
  if (payload.description) body.description = payload.description
  const result = await fetch("https://api.github.com/" + path, {
    method: "POST", redirect: "manual",
    headers: { Authorization: "Bearer " + token, Accept: "application/json",
      "User-Agent": "blasto-node", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = await result.json<Data>().catch(() => ({} as Data))
  if (!result.ok) {
    const detail = typeof data.message === "string" && data.message ? data.message : t("github_create_failed", lang)
    throw new Refused(detail, Number(ask("githubCreateStatus", String(result.status))))
  }
  return data
}

/** The document of a fleet that has stored nothing yet. */
export const fresh = (): Data => ({
  nodes: {}, tokens: {}, config: structuredClone(defaults), config_version: 1, paused: false,
  projects: { default: project({ id: "default", name: "Default", repos: [] }) }, queues: { default: {} },
})

export class Fleet {
  /** `state` is where everything is kept. Left out, it is the Durable Object's SQLite. */
  constructor(
    private sql: SqlStorage,
    private env: Env,
    ctx: DurableObjectState,
    private state: FleetState = durableState(sql, () => ctx),
  ) {
    this.ready = state.exists()
    this.aiKeys = new AIKeys(env)
  }

  /** The fleet logic on state that is not the Durable Object's SQLite, such as one request's state from the database. */
  static on(env: Env, state: FleetState) {
    // Only what goes with the Durable Object reads the two that are left out here.
    return new Fleet(undefined as never, env, undefined as never, state)
  }

  private cached: Connections["accounts"] = []
  private refreshing = new Map<string, Promise<void>>()

  private aiTokens = new Map<string, string>()
  // Connected GitHub credentials. Tasks can receive them, so worker reports are redacted with them.
  private githubTokens = new Set<string>()
  private aiKeys: AIKeys
  license: Data | undefined

  private async encrypt(value: unknown) {
    const local = !this.env.BLASTO_CONNECTOR_KEY
    if (local && !this.get("local_key")) this.put("local_key", crypto.randomUUID() + crypto.randomUUID())
    return { ...await seal(value, this.env.BLASTO_CONNECTOR_KEY || this.get("local_key")), local }
  }

  private decrypt(saved: { iv: string, data: string, local?: boolean }) {
    return unseal(saved, saved.local ? this.get("local_key") : this.env.BLASTO_CONNECTOR_KEY)
  }

  rememberGithub(accounts: Data[]) {
    for (const { provider, credentials } of accounts) if (provider === "github")
      for (const key of ["access_token", "token", "api_key", "GITHUB_TOKEN", "refresh_token"])
        if (typeof credentials[key] === "string" && credentials[key]) this.githubTokens.add(credentials[key])
  }

  async loadConnections() {
    if (this.ready) {
      for (const row of this.state.list("connectors", true))
        try {
          const { accounts } = await unseal(JSON.parse(row.data), this.env.BLASTO_CONNECTOR_KEY)
          this.rememberGithub(Object.values(accounts))
        } catch { /* Tasks cannot receive accounts that this key does not open. */ }
      this.aiKeys.saved.clear()
      for (const { id, data } of this.state.list("ai_key")) {
        if (id.startsWith("ai_key:intake:")) {
          this.clearKey(id)
          continue
        }
        this.aiKeys.saved.set(id, await this.decrypt(JSON.parse(data)))
      }
      for (const { id, data } of this.state.list("workers_ai", true)) {
        const ai = JSON.parse(data)
        if (ai) this.aiTokens.set(id, ai.sealed ? await this.decrypt(ai.sealed) : ai.token)
      }
    }
    const saved = this.get("connections")
    if (!saved) return
    if (Array.isArray(saved)) this.cached = saved
    else this.cached = await this.decrypt(saved)
  }

  private ready: boolean
  ended?: Session[] // signed out during this request, for back-channel logout
  onJobs = () => {} // called whenever a job may have changed

  // Cold GETs (including signIn RPC) must work without creating schema.
  initialize() {
    if (!this.ready) {
      this.state.create()
      this.ready = true
    }
    // Old intake keys are cleared as part of bringing an old installation up to date.
    if (!this.state.partial) for (const { id } of this.state.list("ai_key:intake")) this.clearKey(id)
  }

  // Volatile node liveness and live job output stay in memory; SQLite is updated at most once a minute.
  private live = new Map<string, Data>()
  private liveJobs = new Map<string, Data>()
  // Messages in progress by node and lease. They never reach SQLite.
  private partials = new Map<string, Record<string, string>>()
  private flushed = 0
  private flushPending = false

  private restore(s: Data) {
    for (const [id, v] of this.live) if (s.nodes?.[id]) Object.assign(s.nodes[id], v)
    if (!this.liveJobs.size) return
    for (const queue of Object.values<Data>(s.queues ?? {}))
      for (const j of Object.values<Data>(queue)) {
        const v = j.lease_id && this.liveJobs.get(j.lease_id)
        if (v && j.status === "running") Object.assign(j, v)
      }
  }

  private flushedOk() {
    this.live.clear()
    this.liveJobs.clear()
    this.flushPending = false
  }

  /**
   * For the move to the database: save what heartbeats left in memory, and answer everything the
   * move needs from here. Call it inside a storage transaction. It goes with the Durable Object.
   */
  settle() {
    const { before, s } = this.read()
    this.restore(s)
    const after = JSON.stringify(s)
    if (after !== before) this.write(after)
    this.flushedOk()
    const credentials = Object.fromEntries(this.sql.exec("SELECT id, data FROM credentials").toArray()
      .map(row => [String(row.id), JSON.parse(String(row.data))])) // the move reads the Durable Object itself
    return {
      doc: s, credentials, partials: Object.fromEntries(this.partials),
      seal: (value: unknown) => this.encrypt(value), open: (saved: any) => this.decrypt(saved),
    }
  }
  get(id: string) {
    if (!this.ready) return null
    return this.state.get(id)
  }
  put(id: string, value: unknown) {
    this.state.put(id, value)
  }
  spendOidcGrant(kind: OidcGrantKind, digest: string, grants: Data) {
    delete grants[digest]
    this.put(kind === "code" ? "idp_codes" : "idp_refresh", grants)
    this.state.guardOidcGrant?.(kind, digest)
  }
  guardAuthFlow(kind: AuthFlowKind, id: string) {
    this.state.guardAuthFlow?.(kind, id)
  }

  get contextSecret() { return this.env.BLASTO_CONNECTOR_KEY }

  expireContextPreviews() {
    return this.state.expire("memory_import_preview", new Date().toISOString())
  }

  commitContext(writes: Map<string, Data>, actor: string, action: string, ids: string[], consume?: string) {
    this.state.atomic(() => {
      for (const [key, value] of writes) this.put(key, value)
      if (consume) this.clearKey(consume)
      if (action) this.trust(actor, "api", policy =>
        policy.audit("context.global." + action, "completed", {}, { ids }))
    })
  }

  private clearKey(id: string) {
    this.state.remove([id])
    this.aiKeys.saved.delete(id)
  }

  clearAIKeys(user: string) {
    const { s } = this.read()
    if (s.intake?.[userKey("intake", user)]) {
      delete s.intake[userKey("intake", user)]
      this.write(JSON.stringify(s))
    }
    for (const id of this.aiKeys.intakeIds(user)) this.clearKey(id)
    for (const id of this.aiKeys.overrideIds(user)) this.clearKey(id)
  }

  async keySettings(method: string, name: string, body: Data, project: string, user?: string) {
    const provider = keyProvider(name)
    if (!provider || !safe(project)) throw Error()
    const id = keyId(provider, user)
    if (method === "PUT") {
      const value = typeof body.api_key === "string" ? body.api_key.trim() : ""
      valid(value && value.length <= 16384 && Array.from(value).length <= 8192 &&
        !/[\p{C}\p{Z}]/u.test(body.api_key.replaceAll(" ", "")))
      await this.state.alone(async () => {
        this.put(id, await this.encrypt(value))
        this.aiKeys.saved.set(id, value)
      })
    } else if (method === "DELETE") this.clearKey(id)
    else valid(method === "GET")
    const accounts = user === undefined ? [] : this.connections("", user).selected(project)
    return json(this.aiKeys.status(provider, user, accounts))
  }

  private aiCredentials(current = "owner") {
    const key = userKey("workers_ai", current)
    const saved = this.get(key)
    const fallback = current === "owner" ? this.env : undefined
    const account_id = saved ? saved.account_id : fallback?.CLOUDFLARE_ACCOUNT_ID
    const token = saved?.sealed ? this.aiTokens.get(key) : saved ? saved.token : fallback?.CLOUDFLARE_API_TOKEN
    return accountId(account_id) && token ? { account_id, token } : null
  }

  // Web Crypto must finish before the synchronous fleet transaction.
  async prepareWorkersAI(d: Data) {
    const account_id = d.account_id.trim(), token = d.token.trim()
    valid(accountId(account_id) && token && !/\p{C}/u.test(token))
    return { account_id, token, sealed: await this.encrypt(token) }
  }

  private workersAISettings(s: Data, path: string, method: string, d: Data, current: string) {
    if (method === "GET" && path === "/api/workers-ai/status") {
      const ai = this.aiCredentials(current)
      return json({ connected: !!ai, account_id: ai?.account_id ?? "", token_masked: ai ? "****" : null })
    }
    valid(method === "POST")
    const key = userKey("workers_ai", current)
    if (path === "/api/workers-ai/connect") {
      this.put(key, { account_id: d.account_id, sealed: d.sealed })
      this.aiTokens.set(key, d.token)
    } else {
      valid(path === "/api/workers-ai/disconnect")
      this.put(key, null)
      this.aiTokens.delete(key)
    }
    s.config_version++
    return json({ ok: true })
  }

  // Called after worker authorization, outside the fleet storage transaction.
  async workersAI({ model, messages, metering }: Data, lang: Language, current = "owner", effects?: ModelEffects) {
    const ai = this.aiCredentials(current)
    const url = ai && "https://api.cloudflare.com/client/v4/accounts/" + ai.account_id + "/ai/v1/chat/completions"
    return this.postChat(url ?? undefined, ai?.token ?? "", { model, messages }, metering, lang, current, "standard", effects)
  }

  async providerChat({ model, messages, metering, proxy, owner_user_id }: Data, lang: Language, effects?: ModelEffects) {
    const accounts = this.connections("", owner_user_id).selected(proxy.project) ?? []
    const target = this.aiKeys.proxy(proxy.name, proxy.spec, owner_user_id, accounts)
    const payload: Data = { model, messages }
    if (target?.provider.id === "openai" && ["fast", "speed"].includes(proxy.speed_mode))
      payload.service_tier = "priority"
    return this.postChat(target?.url, target?.key ?? "", payload, metering, lang, owner_user_id, proxy.speed_mode, effects)
  }

  private async postChat(url: string | undefined, token: string, payload: Data, metering: Data, lang: Language,
    current: string, mode = "standard", effects?: ModelEffects) {
    let result: ChatAnswer
    if (effects) {
      const vault = this.connections("", current), signal = effects.signal()
      const fingerprint = await hash(JSON.stringify([current, url, token, mode, payload, metering.worker]))
      result = await effects.call("worker", fingerprint, current, metering as ModelMetering, async () =>
        url ? fetchChat(url, token, payload, mode, message => scrub(vault.redact(message)), signal) : 503)
    } else {
      result = url ? await this.exchangeChat(url, token, payload, metering, current, mode) : 503
    }
    return typeof result === "number" ? reject(lang)(result) : json({ choices: [{ message: result.message }] })
  }

  /** Answer an app's AI request with the first provider that has a key and replies in the expected shape. */
  async routeAI(body: Data, plan: Plan, current: string, source: string, lang: Language, effects?: ModelEffects) {
    const vault = this.connections("", current)
    const accounts = vault.selected("default") ?? []
    const targets = plan.providers.flatMap(id => {
      const { base_url } = keyProvider(id)!
      const target = this.aiKeys.proxy(id, { type: "openai_compatible", options: { base_url } }, current, accounts)
      return target ? [{ ...target, id, model: defaultTiers[new URL(base_url).hostname][plan.tier] }] : []
    })
    if (!targets.length) return aiFailure(undefined, lang)
    const messages = aiMessages(body)
    const signal = effects ? effects.signal(plan.timeout_ms) : AbortSignal.timeout(plan.timeout_ms)
    for (const { id, model } of targets) enforceContext(messages.map(m => m.content).join("\n"), model, id)
    const fingerprint = effects ? await hash(JSON.stringify([current, source, plan, body.task, messages,
      targets.map(({ id, model, url, key }) => [id, model, url, key])])) : ""
    let status = 502
    for (const [index, { id, model, url, key }] of targets.entries()) {
      // Every attempt can be billed, so each one needs its own reservation.
      const reserve = () => this.trust(current, source, policy =>
        policy.reserveRun({}, "model.infer", { task: body.task }, this.env as unknown as Data))
      const payload = { model, messages, max_completion_tokens: plan.max_tokens,
        ...(id === "openai" && { reasoning_effort: plan.effort, response_format: { type: "json_object" } }) }
      const result = effects
        ? await effects.call(String(index), fingerprint, current, { job: {}, reserve },
          () => fetchChat(url, key, payload, "standard", message => scrub(vault.redact(message)), signal))
        : await this.exchangeChat(url, key, payload, { job: {}, reserved: reserve() }, current, "standard", signal)
      const reply = typeof result === "number" ? null : aiReply(body.task, String(result.message.content))
      if (reply && typeof result !== "number") {
        const { prompt_tokens = 0, completion_tokens = 0, prompt_tokens_details } = result.usage ?? {}
        return json({ ok: true, api_version: "1", task: body.task, provider: id, model,
          ...(body.model_id && { model_id: body.model_id }), ...reply, input_tokens: prompt_tokens,
          cached_tokens: prompt_tokens_details?.cached_tokens ?? 0, output_tokens: completion_tokens })
      }
      // The log names the provider and status only, never the request, the reply or the key.
      status = typeof result === "number" ? result : 502
      if (!effects || effects.reportFailure(String(index))) console.warn("ai route failed", body.task, id, status)
      if (signal.aborted) break
    }
    return aiFailure(status, lang)
  }

  modelResult(current: string, job: Data, reserved: Data, result: ChatResult) {
    this.trust(current, "worker", policy => policy.modelResult(job, reserved, result.usage ?? {}, result.message))
  }

  private async exchangeChat(url: string, token: string, payload: Data, metering: Data, current: string, mode: string,
    signal?: AbortSignal): Promise<ChatAnswer> {
    try {
      const result = await fetchChat(url, token, payload, mode, message => scrub(this.connections("", current).redact(message)), signal)
      if (typeof result !== "number") this.modelResult(current, metering.job, metering.reserved, result)
      return result
    } catch (e) {
      // A policy runtime failure is a service failure, not an upstream AI failure.
      if (isBlastoRuntimeError(e)) throw e
      return 502
    }
  }

  connections(nodeToken = "", current = "owner") {
    const values = Object.entries(this.env).filter(([name, value]) =>
      typeof value === "string" && (name.endsWith("_SECRET") || [
        "CORE_API_TOKEN", "FOREMAN_API_TOKEN", "CORE_SECRET_KEY", "FOREMAN_SECRET_KEY", "BLASTO_CONNECTOR_KEY",
        "CORE_DEPLOY_HOOK_URL", "FOREMAN_DEPLOY_HOOK_URL", "CORE_RELEASES_TOKEN",
      ].includes(name))).map(([, value]) => value)
    // Worker reports can contain output from concurrent leases across users.
    if (nodeToken) {
      for (const account of this.cached) values.push(...secretValues(account))
      values.push(...this.githubTokens, ...this.aiTokens.values(), this.env.CLOUDFLARE_API_TOKEN ?? "")
    }
    return new Connections(this.cached,
      [nodeToken, ...values, ...this.aiKeys.redactions(current, !!nodeToken),
        this.githubApp()?.secret ?? "", this.aiCredentials(current)?.token ?? ""], current)
  }

  /** Parallel requests share one renewal, because a refresh token can work only once. */
  refreshOAuth(origin: string, current = "owner") {
    const running = this.refreshing.get(current) ??
      this.renewOAuth(origin, current).finally(() => this.refreshing.delete(current))
    this.refreshing.set(current, running)
    return running
  }

  private async renewOAuth(origin: string, current: string) {
    const due = this.oauthDue(current)
    if (await due.refresh(origin)) await this.oauthRenewed(due, current)
  }

  /**
   * The first half of a renewal: the accounts of `current` as they are saved now, and the call to
   * the providers. `refresh` reads and saves no state, so it may run after this instance is gone.
   */
  oauthDue(current: string) {
    const vault = this.connections("", current), app = this.githubApp(), env = this.env
    return {
      vault, waits: (origin: string) => vault.due(env, origin, app).length > 0, before: new Map(vault.accounts.map(a => [a.id, a.oauth?.refresh_token])),
      refresh: (origin: string, failed?: (status: number) => void) => vault.refresh(env, origin, app, failed),
    }
  }

  /** The second half: save what the providers answered, for the accounts that did not change in the meantime. */
  async oauthRenewed({ vault, before }: Pick<ReturnType<Fleet["oauthDue"]>, "vault" | "before">, current: string) {
    // Reload after the network calls so concurrent vault edits survive.
    const latest = this.connections("", current)
    for (const account of latest.accounts) {
      const renewed = vault.accounts.find(a => a.id === account.id)
      if (!renewed?.oauth || decide("connectorRenewed", { saved: true, same: account.oauth?.refresh_token === before.get(account.id) }) !== "replace") continue
      const key = definition(account.provider).oauth?.env_var
      if (key) account.env[key] = renewed.oauth.access_token
      account.oauth = renewed.oauth
    }
    await this.saveConnections(latest)
  }

  private async saveConnections(vault: Connections) {
    await this.state.alone(async () => {
      const accounts = this.cached.filter(a => (a.owner_user_id ?? "owner") !== vault.current).concat(vault.accounts)
      const sealed = await this.encrypt(accounts)
      const first = this.get("connections") === null
      this.put("connections", sealed)
      this.cached = accounts
      // Retire obsolete single-account data on the first successful vault mutation.
      if (first) this.state.remove(["github", "openrouter", "oauth", "or_flow"])
    })
  }

  private pending(flow: string, url: URL, request: Request, admitted?: PendingConnection): PendingConnection | undefined {
    const pending: PendingConnection | null = admitted ?? this.get(flow)
    if (!pending || pending.expires <= Date.now() ||
        pending.state !== cookie(request, flow) || pending.state !== url.searchParams.get("state")) return
    return pending
  }

  githubApp(): Data | undefined {
    return this.get("gh_app") ?? this.get("owner")?.github
  }

  async connectionRequest(url: URL, request: Request, d: Data, admin: boolean, lang: Language = "en", current = "owner",
      hub: Data[] = [], effects?: ConnectionOAuthEffects) {
    const fail = reject(lang)
    const { pathname: path, origin } = url, { method } = request
    const oauth = path.match(/^\/api\/connections\/oauth\/(\w+)\/(start|callback)$/)
    if (!admin && oauth?.[2] !== "callback") return fail(401)
    if (oauth) {
      const provider = oauth[1], prefix = "connect_" + provider
      let flow = prefix + (current === "owner" ? "" : "." + await hash(current))
      const client = oauthClient(this.env, origin, provider, this.githubApp())
      if (!client) return fail(400)
      const clientDigest = effects ? await hash(JSON.stringify(client)) : undefined
      if (oauth[2] === "start") {
        valid(method === "POST")
        const state = crypto.randomUUID()
        const start = await authorize(client, state)
        const project = url.searchParams.get("project") || d.project || "default"
        valid(safe(project))
        const sealed = start.verifier ? await this.encrypt(start.verifier) : undefined
        this.put(flow, { state, owner_user_id: current, expires: Date.now() + 600000, sealed, options: options(d), project,
          client_digest: clientDigest })
        return Response.json({ url: start.url }, { headers: {
          "Set-Cookie": setCookie(flow, state, 600), "Cache-Control": "no-store",
        } })
      }
      if (!admin) {
        // The state cookie identifies the pending flow when the browser returns without a bearer.
        const state = url.searchParams.get("state")
        for (const pair of request.headers.get("Cookie")?.split(/; */) ?? []) {
          const [name, value] = pair.split("=")
          if (value === state && name.startsWith(prefix + ".") && /^[a-f0-9]{64}$/.test(name.slice(prefix.length + 1))) {
            flow = name
            break
          }
        }
      }
      const pending = this.pending(flow, url, request, effects?.pending(flow))
      if (!pending || (admin && (pending.owner_user_id ?? "owner") !== current)) return fail(403)
      current = pending.owner_user_id ?? "owner"
      if (effects) {
        const users = usersOf(this)
        if (!allows("connectionCallback", { active: Object.hasOwn(users, current) && users[current].active,
          same_client: pending.client_digest === undefined || pending.client_digest === clientDigest })) return fail(403)
      }
      const project = pending.project === "default" ? "" : "?project=" + encodeURIComponent(pending.project)
      const code = url.searchParams.get("code")
      if (url.searchParams.get("error") || !code)
        return redirect("/" + project + (project ? "&" : "?") + "oauth=connect#settings", setCookie(flow, "", 0))
      if (method === "GET") return continueWithPost()
      valid(method === "POST")
      const consume = () => this.put(flow, null)
      if (!effects) consume()
      const verifier = pending.sealed ? await this.decrypt(pending.sealed) : pending.verifier
      const perform = () => exchangeGrant(client, code, verifier)
      const grant = effects ? await effects.exchange(flow, pending, await hash(JSON.stringify([flow, pending.state, current,
        clientDigest, code])), consume, perform) : await perform()
      // Reload after the network call so concurrent account edits survive.
      const vault = this.connections("", current)
      vault.save({ ...pending.options, provider, env: { [client.oauth.env_var]: grant.access_token }, oauth: grant },
        undefined, true)
      await this.saveConnections(vault)
      effects?.saved(current)
      return redirect("/" + project + "#settings", setCookie(flow, "", 0))
    }
    if (method === "GET" && path === "/api/connections/catalog")
      return json({ catalog: publicCatalog(this.env, origin, this.githubApp()) })
    const vault = this.connections("", current)
    if (method === "GET" && path === "/api/connections/context")
      return json(vault.context(url.searchParams.get("project") || "default"))
    const match = path.match(/^\/api\/(connections|secrets)(?:\/([\w-]+))?$/)
    if (!match) return fail(404)
    const id = match[2]
    if (method === "GET" && !id) return json({ [match[1]]: vault.link(hub).list() })
    if (id && !vault.accounts.some(a => a.id === id)) return fail(404)
    valid(id ? ["PUT", "PATCH", "DELETE"].includes(method) : method === "POST")
    const result = method === "DELETE" ? vault.remove(id) : vault.save(d, id)
    await this.saveConnections(vault)
    return json(result)
  }

  get containerBinding() { return this.env.CORE_CONTAINER ?? this.env.FOREMAN_CONTAINER }

  async launch(node: Data, url: URL, token: string) {
    await launchWorkerContainer(this.env, node, url.origin, token)
  }

  private beginLogin(url: URL, id: string) {
    const state = crypto.randomUUID()
    this.put("gh_flow", { state, expires: Date.now() + 600000 })
    const params = new URLSearchParams({ client_id: id, state, redirect_uri: url.origin + "/auth/github/callback" })
    return { target: "https://github.com/login/oauth/authorize?" + params, header: setCookie("gh_flow", state, 600) }
  }

  async vcs(url: URL, method: string, body: Data, pid: string, lang: Language = "en", current = "owner", effect?: vcs.VcsRequestEffect) {
    const fail = reject(lang)
    const project = this.read().s.projects[pid]
    valid(safe(pid) && project)
    const path = url.pathname.slice(9)
    const d: Data = { ...Object.fromEntries(url.searchParams), ...body }
    const key = userKey("vcs:" + pid, current)
    const bindings = this.get(key) ?? {}
    if (path === "providers" && method === "GET")
      return json({
        providers: vcs.providers, products: vcs.products, api_version: "2026-12",
        capabilities: {
          vcs_providers: vcs.providers, actions: true, pulls: true, reviews: true,
          merge_management: true, cross_product_bindings: true,
        },
      })
    if (d.product !== undefined) valid(vcs.products.includes(d.product))
    if (path === "bindings") {
      if (method === "GET") return json(bindings)
      valid(d.product && ["POST", "DELETE"].includes(method))
      if (method === "DELETE") {
        delete bindings[d.product]
        this.put(key, bindings)
        return json(bindings)
      }
    }
    const target = d.repo === undefined ? bindings[d.product] : vcs.repository(d.repo, d.provider)
    valid(target && (!project.repos.length || project.repos.includes(target.repo)))
    if (path === "bindings") {
      this.state.hold?.(pid)
      bindings[d.product] = target
      this.put(key, bindings)
      return json(bindings)
    }
    const vault = this.connections("", current)
    const account = vault.vcs(pid, target.provider, d.account_id)
    if (!account) return fail(403)
    const token = account.env[target.provider.toUpperCase() + "_TOKEN"]
    if (effect && method === "POST") this.state.hold?.(pid)
    return json(vault.redact(await vcs.execute(target.provider, target.repo, token, method, path, d, this.env.ORIGIN_API_URL,
      effect && ((request, send) => effect({ user: current, project: pid, account: account.id }, request, send)))))
  }

  async github(url: URL, request: Request, d: Data, admin: boolean, notify?: Notify, lang: Language = "en", current = "owner",
      hub: Data[] = [], repoHooks?: GitHubRepoHooks, pullHooks?: GitHubPullHooks, effects?: GithubBrowserEffects) {
    const fail = reject(lang)
    const owner: Owner | null = this.get("owner")
    const method = request.method
    const browser = url.pathname.startsWith("/auth/")
    const app = browser ? owner?.github : null
    const action = browser
      ? (url.pathname === "/auth/github/login" ? "oauth/start" : "oauth/" + url.pathname.slice(13))
      : url.pathname.slice(12)
    const id: string | undefined = app ? app.id : this.env.GITHUB_CLIENT_ID
    const secret: string | undefined = app ? app.secret : this.env.GITHUB_CLIENT_SECRET
    const oauth_configured = !!(id && secret)
    if (!admin && !browser) return fail(401)
    if (browser) {
      const deny = () => new Response(null, { status: 302, headers: {
        Location: "/?oauth=error", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      } })
      if (!owner || !app) return effects?.tookFlow() ? deny() : fail(403)
      if (action === "oauth/start" && id && secret) {
        const { target, header } = this.beginLogin(url, id)
        return redirect(target, header)
      }
      if (action !== "oauth/callback") return fail(403)
      const state = url.searchParams.get("state") ?? "", bound = cookie(request, "gh_flow")
      const code = url.searchParams.get("code"), error = url.searchParams.get("error")
      const matches = (pending?: GithubBrowserFlow | null) => decide("githubBrowser", { step: "flow",
        cookie_match: typeof pending?.state === "string" && bound === pending.state,
        state_match: typeof pending?.state === "string" && equal(state, pending.state),
        expires: pending?.expires, now: Date.now(),
      }) === "ok"
      // GitHub redirects with GET; only the same-origin POST consumes state (keeps GETs read-only).
      if (method === "GET") return matches(this.get("gh_flow")) && code && !error ? continueWithPost() : deny()
      const before = JSON.stringify(owner)
      if (effects) {
        const ownerDigest = await hash(before)
        // Keep the owner check across the fresh database reads after each effect.
        const taken = await effects.run("github-flow", null, async () => ({ ownerDigest, ok: await effects.takeFlow(matches) }))
        if (decide("githubBrowser", { step: "consumed", taken: taken.ok,
          owner_current: taken.ownerDigest === ownerDigest }) !== "ok") return deny()
      } else {
        if (!matches(this.get("gh_flow"))) return deny()
        this.put("gh_flow", null)
      }
      if (!code || error) return deny()
      const fetchLogin = async () => {
        const result = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST", redirect: "manual",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: id, client_secret: secret, code, redirect_uri: url.origin + "/auth/github/callback" }),
        })
        valid(result.ok)
        const { access_token } = await result.json<Data>()
        return (await githubApi("user", access_token)).login
      }
      const login = effects ? await effects.run("github-user", null, fetchLogin) : await fetchLogin()
      if (decide("githubBrowser", { step: "account", login, expected: app.user,
        owner_current: JSON.stringify(this.get("owner")) === before,
      }) !== "ok") return deny()
      notify?.(owner, "security_alert", "New GitHub login to Blasto Core.")
      return redirect("/", (await startSession(this, "owner", ["fed"])).cookie)
    }
    const route = decide("githubRoute", { method, action })
    valid(route)
    if (route === "app") {
      // Only the public ID leaves Core, never the app's secret.
      const client_id = githubAppId(this.env, this.githubApp())
      return client_id ? json({ client_id }) : fail(400)
    }
    const pid = url.searchParams.get("project") || d.project || "default"
    const { s } = this.read()
    const p = s.projects[pid]
    valid(safe(pid) && p)
    const link = action === "pulls/link", unlink = link && d.number === null
    if (pullHooks && !unlink) await pullHooks.renew()
    const vault = this.connections("", current).link(hub)
    const accountId = url.searchParams.get("account_id") || d.account_id
    const account = vault.github(pid, accountId)
    if (accountId && !account) return fail(403)
    if (action === "status")
      return json(vault.redact({
        connected: !!account, login: account?.account_label ?? "", auth_mode: account?.auth_mode ?? null,
        token_masked: account ? "****" : null,
        oauth_configured: !!oauthClient(this.env, url.origin, "github", this.githubApp()),
        browser_login: legacyGithub(this.env),
      }))
    const job = link && s.queues[pid][d.task_id]
    if (job && !this.jobAccess(current, s)(job, pid)) return fail(404)
    if (link) {
      valid(safe(d.task_id) && job && (job.kind ?? "code") === "code" && ["review", "completed"].includes(job.status))
      if (unlink) {
        if (job.pr_url) job.pr_unlinked = true
        for (const k of ["pr", "pr_head", "branch", "pr_title", "merge_status", "merge_commit"]) delete job[k]
        this.state.hold?.(pid)
        this.write(JSON.stringify(s))
        return json({ ok: true })
      }
    }
    if (!account) {
      if (method === "POST" && action === "repos") throw new Refused(t("github_not_connected", lang), 403)
      return fail(403)
    }
    const token = account.env.GITHUB_TOKEN
    const connection = { id: account.id, source: account.source, updatedAt: account.updated_at, token }
    if (action === "repos" && method === "GET") {
      const q = url.searchParams.get("q") ?? ""
      if (!holds("githubQuery", q)) throw new Refused(t("github_invalid_query", lang), 400)
      if (repoHooks) {
        const timing = verdict<GitHubRepoPaging>("githubRepoPaging", {})
        const decode = async () => vault.redact(await fetchGitHubRepositories(token, timing))
        const repos = await repoHooks.list(connection, decode, timing)
        return json(vault.redact(repos.filter(repo => allows("githubMatch", { full_name: repo.full_name, q }))))
      }
      const repos = []
      for (let page = 1; page <= 100; page++) {
        const batch = await githubApi("user/repos?per_page=100&page=" + page, token)
        for (const r of batch as any[]) {
          if (!allows("githubMatch", { full_name: r.full_name ?? "", q })) continue
          repos.push({
            full_name: r.full_name, private: r.private, html_url: r.html_url,
            name: r.name, owner: typeof r.owner === "string" ? r.owner : r.owner?.login, default_branch: r.default_branch,
          })
        }
        if (batch.length < 100) break
      }
      return json(vault.redact(repos))
    }
    if (action === "repos" && method === "POST") {
      const plan = verdict<{ ok: boolean, error?: string, name: string, org: string, description: string,
        private: boolean, auto_init: boolean }>("githubCreate", d)
      if (!plan.ok) {
        const key = plan.error === "org" ? "github_invalid_org" : plan.error === "description" ? "github_invalid_description"
          : plan.error === "private" || plan.error === "auto_init" ? "invalid_request" : "github_invalid_name"
        throw new Refused(t(key, lang), 400)
      }
      const create = async () => vault.redact(await githubCreateRepo(token, plan, lang))
      const created = repoHooks ? await repoHooks.create(connection, create) : await create()
      const repo = githubRepoView(created)
      return Response.json({ repo, full_name: repo.full_name, private: repo.private, html_url: repo.html_url },
        { status: 201, headers: { "Cache-Control": "no-store" } })
    }
    const repo = d.repo ?? url.searchParams.get("repo")
    const allowedRepo = (p: Data | undefined) => !!p && (!p.repos.length || p.repos.includes(repo))
    valid(repository(repo) && allowedRepo(p))
    if (route === "files") {
      const plan = verdict<{ shas: string[] } | null>("githubFiles", { listed: p!.repos.includes(repo), sha: url.searchParams.get("sha") || null })
      if (!plan) return fail(400)
      const { shas } = plan
      const send = () => shas.length ? githubTexts(repo, shas, token) : githubTree(repo, token)
      return json(vault.redact(await (pullHooks
        ? pullHooks.request(connection, { project: pid, path: "repos/" + repo + "/files", sha: shas.join() }, send) : send())))
    }
    const path = "repos/" + repo + "/pulls"
    const sendPull = (endpoint: string, sha?: string) => {
      const send = () => githubApi(endpoint, token, sha === undefined ? undefined : { sha })
      return pullHooks ? pullHooks.request(connection, { project: pid, path: endpoint, sha,
        ...(link && { link: { task: d.task_id, pr: job.pr, head: job.pr_head, unlinked: job.pr_unlinked } }),
      }, send) : send()
    }
    if (action === "pulls") return json(vault.redact(await sendPull(path + "?per_page=100")))
    valid(positive(d.number))
    const pr = "https://github.com/" + repo + "/pull/" + d.number
    const same = (j: Data) => j.pr?.toLowerCase() === pr.toLowerCase()
    let update: Data, result: Data
    if (link) {
      valid(!job.repo || job.repo === repo)
      if (job.pr && !same(job)) return fail(409)
      const pull = await sendPull(path + "/" + d.number)
      valid(pull.number === d.number && ["open", "closed"].includes(pull.state) &&
        typeof pull.merged === "boolean" && typeof pull.head?.sha === "string" && pull.head.sha)
      update = {
        pr_head: pull.head.sha,
        branch: typeof pull.head.ref === "string" ? pull.head.ref : null,
        pr_title: typeof pull.title === "string" ? vault.redact(pull.title) : null,
        merge_status: pull.merged ? "merged" : pull.state,
        merge_commit: pull.merged ? pull.merge_commit_sha ?? null : null,
      }
      result = { ok: true }
    } else {
      valid(action === "pulls/merge" && typeof d.sha === "string" && d.sha)
      if (pullHooks) this.state.hold?.(pid)
      result = await sendPull(path + "/" + d.number + "/merge", d.sha)
      if (result.merged !== true) return json(vault.redact(result))
      update = { merge_status: "merged", merge_commit: result.sha ?? null, pr_head: d.sha }
    }

    // Other requests can change the queue while GitHub responds.
    const { s: latest } = this.read()
    const jobs = latest.queues[pid]
    if (!jobs || !allowedRepo(latest.projects[pid])) return fail(409)
    const allowed = this.jobAccess(current, latest)
    if (link) {
      const updated = jobs[d.task_id]
      if (!allows("githubPullLinkAccept", { present: !!updated, authorized: !!updated && allowed(updated, pid),
        same_pull: updated?.pr === job.pr, same_head: updated?.pr_head === job.pr_head,
        same_unlinked: updated?.pr_unlinked === job.pr_unlinked })) return fail(409)
      delete updated.pr_unlinked
      updated.pr = pr
    }
    const linked = Object.values<Data>(jobs).filter(j => allowed(j, pid) && same(j))
    if (update.merge_status !== "merged" && linked.some(j => j.merge_status === "merged")) return fail(409)
    for (const j of linked) Object.assign(j, update)
    if (linked.length) {
      this.state.hold?.(pid)
      this.write(JSON.stringify(latest))
    }
    return json(vault.redact(result))
  }

  get storageReady() { return this.ready }

  connected() {
    const { s } = this.read()
    this.restore(s)
    return Object.values<Data>(s.nodes).some(n => !n.revoked &&
      Date.now() / 1000 - n.last_heartbeat < (Number(this.env.LEASE_TTL) || 120))
  }

  private read() {
    const before = !this.ready ? "" : this.state.document()
    if (this.state.partial) return { before, s: this.state.partial(JSON.parse(before)) as Data }
    const s: Data = before ? JSON.parse(before) : fresh()
    if (!s.projects) {
      s.projects = { default: project({ id: "default", name: "Default", repos: [] }) }
      s.queues = { default: s.jobs }
      delete s.jobs
    }
    // Earlier workers stored affinity IDs under the same key as workspace records.
    for (const [id, value] of Object.entries(s.workspaces ?? {})) {
      if (typeof value === "string") {
        s.workspaceHomes ??= {}
        s.workspaceHomes[id] = value
        delete s.workspaces[id]
      }
    }
    // GitHub requests read the queues directly, outside the normal task dispatch.
    for (const queue of Object.values<Data>(s.queues))
      for (const j of Object.values<Data>(queue))
        if (j.pr_url && !j.pr && !j.pr_unlinked) Object.assign(j, { pr: j.pr_url, merge_status: j.merge_status ?? "open" })
    if (this.ready && cleanState(s)) {
      const after = JSON.stringify(s)
      this.write(after)
      return { before: after, s }
    }
    return { before, s }
  }

  connectorLease(digest: string, command?: Data): string {
    if (!command || command.action === "data.delete") throw new Reject("invalid_lease")
    const { s } = this.read()
    for (const db of Object.values<Data>(s.trust ?? {}))
      for (const lease of db.leases ?? []) {
        if (!equal(lease.digest, digest)) continue
        for (const [key, value] of Object.entries(context(lease))) {
          if (key in command && command[key] !== value) throw new Reject("invalid_lease")
          command[key] = value
        }
        return lease.user
      }
    throw new Reject("invalid_lease")
  }

  // Never await between loading a policy and committing both the policy and the live queue.
  trust<T>(user: string, origin: string, run: (policy: Trust) => T, readOnly = false) {
    if (!readOnly) this.initialize()
    const execute = () => {
      const { before, s } = this.read()
      this.restore(s)
      const vault = this.connections("", user)
      const policy = new Trust(s, user, Date.now() / 1000, origin, v => scrub(vault.redact(v, true)))
      let result: T | Reject
      try { result = run(policy) }
      catch (e) {
        if (!(e instanceof Reject)) throw e
        result = e
      }
      if (!readOnly) {
        const after = JSON.stringify(s)
        if (after !== before) this.write(after)
      }
      return result
    }
    const value = readOnly ? execute() : this.state.atomic(execute)
    if (value instanceof Reject) throw value
    return value
  }

  snapshot() {
    const { s } = this.read()
    this.restore(s)
    const { projects, queues, schedules, schedule_runs, intake } = s
    return { state: { projects, queues, schedules, schedule_runs, intake }, health: { nodes: s.nodes, events: s.recoveries ?? [] } }
  }

  async intake(url: URL, method: string, data: Data, uid: string, user: User, bearer: boolean, lang: Language,
      options?: IntakeOptions) {
    const key = userKey("intake", uid)
    const vault = this.connections("", uid)
    const endpoint = new URL("/api/tasks/submit", url)
    const execute = async () => {
      if (options) await this.state.useIntake?.(uid)
      const { s } = this.read()
      this.restore(s)
      const saved = s.intake?.[key] ?? {}
      const jobs = options ? await options.jobs((saved.store?.rows ?? []).map((row: Data) => row.task_id).filter(Boolean))
        : Object.values<Data>(s.queues.default).filter(j => (j.owner_user_id ?? "owner") === uid)
      const { attachments, ...rest } = data
      const body = vault.redact(rest, true)
      if (attachments !== undefined) body.attachments = attachments
      const plan = await intakePlan(url, method, body, uid, user.core_role, this.env.BLASTO_INTAKE_DEV === "true",
        bearer, lang, saved.settings ?? {}, saved.store ?? { rows: [], tasks: [], triage: [], hits: [] }, jobs)
      if (method === "GET" || (!plan.store && !plan.settings)) return intakeReply(plan, lang)
      const commands = await Promise.all((plan.tasks ?? []).map(async ({ body, meta }: Data) => {
        const command = control(endpoint, "POST", body)!
        return { body, meta, command, prepared: await prepare(command) }
      }))
      if (options && commands.length) this.state.useIntakeTrust?.(uid)
      const submission = commands.length && options ? await options.submission(commands.map(({ body }) => body.id),
        !!this.license && allows("freePremium", this.license)) : undefined
      const bucket = this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET, uploads = options?.uploads ? intakeUploads(plan) : []
      const cleanup = options?.uploads ? undefined : await writeUploads(plan, bucket)
      if (cleanup === null || (uploads.length && !bucket)) return intakeReply({ status: 503, code: "storage_unavailable" }, lang)
      try {
        this.state.atomic(() => {
          if (commands.length) this.state.hold?.("default")
          for (const { body, meta, command, prepared } of commands) {
            new Trust(s, uid, Date.now() / 1000, "api", v => scrub(vault.redact(v, true))).gate(command, prepared)
            const res = this.dispatch(s, endpoint, "POST", body, true, "", "", {}, () => true, lang, uid, "",
              false, undefined, false, submission)
            if (res?.status === 402) throw Object.assign(new Error("FREE_PREMIUM_LIMIT"), { response: res })
            if (!res?.ok) throw new Reject()
            Object.assign(s.queues.default[body.id], meta)
          }
          if (plan.settings) for (const id of this.aiKeys.intakeIds(uid)) this.clearKey(id)
          ;(s.intake ??= {})[key] = { settings: plan.settings ?? saved.settings, store: plan.store ?? saved.store }
          this.write(JSON.stringify(s))
        })
      } catch (error) {
        await cleanup?.()
        throw error
      }
      if (uploads.length) await options?.uploads?.(uploads)
      if (plan.batch && (plan.status ?? 200) < 400) await options?.accepted?.(plan.batch)
      return intakeReply(plan, lang)
    }
    // Hold the DO input gate across WebCrypto and R2 awaits. Propagate failures
    // outside the gate so client validation errors cannot reset the object.
    if (method === "GET") return execute()
    const result = await this.state.alone(() => execute().catch(error => ({ error })))
    if ("error" in result) throw result.error
    return result
  }

  /** The stored state with the live values of workers, to read several things from one load. */
  current() {
    const { s } = this.read()
    this.restore(s)
    return s
  }

  schedules(s = this.read().s) {
    return Object.values<Data>(s.schedules ?? {})
  }

  async schedule(url: URL, method: string, data: Data, current: string, user?: User, blocked = false, due?: number) {
    const automatic = !user
    const id = url.pathname.split("/")[4]
    const prior: Data | undefined = method === "POST" && url.pathname.endsWith("/run")
      ? this.read().s.schedules?.[id] : undefined
    const endpoint = new URL("/api/tasks/submit", url)
    const body = prior && schedules.submission(prior)
    const command = body && control(endpoint, "POST", body)
    const prepared = command && await prepare(command)
    const slot = due === undefined ? undefined : { due, id: await hash(JSON.stringify(["schedule-run", id, due])) }
    // Reload after hashing. Never submit a stale task or overwrite intervening queue changes.
    const execute = () => {
      const { s } = this.read()
      this.restore(s)
      const now = Date.now(), users = this.get("users") ?? {}
      const submit = (record: Data) => {
        const uid = record.owner_user_id
        const owner = Object.hasOwn(users, uid) ? users[uid] : undefined
        if (blocked) return null
        if ((owner?.created_at ?? null) !== record.owner_created_at || uid !== "owner" && owner &&
            (!hasPermission(owner, "tasks:write") || !hasPermission(owner, "project:write", record.project)))
          throw new Reject("forbidden")
        if (!prior || !body || !command || !prepared || JSON.stringify(record.task) !== JSON.stringify(prior.task))
          throw new Reject()
        const vault = this.connections("", uid)
        new Trust(s, uid, now / 1000, "api", v => scrub(vault.redact(v, true))).gate(command, prepared)
        const jobId = body.tasks[0].id
        try {
          const result = this.dispatch(s, endpoint, "POST", body, true, "", "", {}, () => true, "en", uid, "")
          if (result?.status === 402) throw Object.assign(new Error("FREE_PREMIUM_LIMIT"), { code: "FREE_PREMIUM_LIMIT" })
          if (!result?.ok) throw new Reject()
          return jobId
        } catch (error) {
          delete s.queues[record.project][jobId]
          throw error
        }
      }
      if (automatic) {
        const run = schedules.fire(s, s.schedules?.[id], now, false, submit, slot)
        if (run) this.write(JSON.stringify(s))
        return Response.json({ run })
      }
      const response = schedules.route(s, user, current, Object.hasOwn(users, current) ? users[current].created_at : null,
        method, url, data, now, submit)
      if (method !== "GET") this.write(JSON.stringify(s))
      return response
    }
    return method === "GET" ? execute() : this.state.atomic(execute)
  }

  tenantEmail(current: string) {
    const tenants = this.read().s.tenant_users ?? {}
    const users = this.get("users") ?? {}
    return Object.hasOwn(tenants, current) ? tenants[current].email :
      Object.hasOwn(users, current) ? users[current].email : undefined
  }

  claimOwner(token: string, digest: string, d: Data) {
    const { s } = this.read()
    this.restore(s)
    const entry = s.tokens[token.split(".")[0]]
    if (!entry?.node_id || !equal(digest, entry.hash) || s.nodes[entry.node_id]?.revoked) return
    const claim = liveClaim(s, entry.node_id, d, Date.now() / 1000)
    if (claim) return claim.job.owner_user_id ?? "owner"
  }

  completionOwner(token: string, digest: string, d: Data) {
    const owner = this.claimOwner(token, digest, d)
    if (owner) return owner
    const { s } = this.read()
    this.restore(s)
    const entry = s.tokens[token.split(".")[0]]
    if (!entry?.node_id || !equal(digest, entry.hash) || s.nodes[entry.node_id]?.revoked) return
    const now = Date.now() / 1000
    for (const queue of Object.values<Data>(s.queues ?? {})) for (const j of Object.values<Data>(queue)) {
      const job = { ...j }
      if (leaseExpired(job.lease_expires_at, now)) expire(job, now)
      if (acceptsLate(job, entry.node_id, d, now)) return j.owner_user_id ?? "owner"
    }
  }

  // Deleted jobs leave a short record, so that a poll in flight gets an answer instead of a 404.
  private bury(s: Data, pid: string, job: Data, id: string = job.task_id) {
    const now = Date.now()
    const { cancelled, expires, keep } = verdict<{ cancelled: boolean, expires: number, keep: number }>("jobTombstone",
      { status: job.status, now })
    const live = Object.entries<Data>(s.tombstones ?? {})
      .filter(([key, row]) => key !== pid + "/" + id && allows("tombstoneLive", { expires: row.expires, now }))
    s.tombstones = Object.fromEntries([...live, [pid + "/" + id, { owner_user_id: job.owner_user_id ?? "owner",
      previous_status: job.status, cancelled, deleted: now, expires }]].slice(-keep))
  }

  buryJobs(pid: string, jobs: Data[]) {
    const { s } = this.read()
    for (const job of jobs) this.bury(s, pid, job)
    this.write(JSON.stringify(s))
  }

  tombstone(pid: string, id: string, current: string) {
    const { s } = this.read()
    const key = pid + "/" + id
    const row: Data | undefined = Object.hasOwn(s.tombstones ?? {}, key) ? s.tombstones[key] : undefined
    if (!row || !this.jobAccess(current, s)(row, pid)) return
    return jobTombstone(pid, id, row)
  }

  /** Render a single authorized database job using the same view as the queue. */
  indexedJob(pid: string, current: string, job: Data & ReviewJob, node?: Data) {
    const { s } = this.read()
    const now = Date.now() / 1000, config = userConfig(s, current)
    if (node && job.node_id)
      recoverOfflineWorkers({ nodes: { [job.node_id]: node } }, [job], now, this.ttl(), expire, release)
    normalizeJob(s, job, now)
    return json(this.connections("", current).redact(this.jobView(pid, job, config)))
  }

  private jobView(pid: string, j: Data & ReviewJob, config: Data) {
    ensureReview(j, "fleet/" + pid + "/" + j.task_id)
    const { lost_lease, ...job } = j
    return { ...job, ...this.partial(j), resolved: resolved(config, j) }
  }

  requireProject(pid: string, exists: boolean) {
    valid(safe(pid) && exists)
  }

  sharedJobs(current: string, s = this.read().s) {
    const users = this.get("users") ?? {}
    const projects = Object.hasOwn(users, current) ? users[current].projects : {}
    return (pid: string) => Object.hasOwn(s.project_shares?.[pid] ?? {}, current) || Object.hasOwn(projects ?? {}, pid)
  }

  jobAccess(current: string, s = this.read().s) {
    const shared = this.sharedJobs(current, s)
    return (job: Data, pid: string) => (job.owner_user_id ?? "owner") === current || shared(pid)
  }

  checkpointOwner(token: string, digest: string, scope: string, lease?: string): string | undefined {
    const { s } = this.read()
    this.restore(s)
    const entry = s.tokens[token.split(".")[0]]
    if (!entry?.node_id || ["model_server", "file_server"].includes(entry.role) || !equal(digest, entry.hash) || s.nodes[entry.node_id]?.revoked) return
    const job = Object.values<Data>(s.queues).flatMap(queue => Object.values<Data>(queue)).find(j =>
      j.status === "running" && j.node_id === entry.node_id && j.lease_expires_at > Date.now() / 1000 &&
      scopeId(j) === scope && (lease === undefined || j.lease_id === lease))
    if (job) return job.owner_user_id ?? "owner"
  }

  private ttl() {
    return Number(this.env.LEASE_TTL) || 120
  }

  nextLeaseExpiry(s = this.current()) {
    const jobs = Object.values<Data>(s.queues ?? {}).flatMap(queue => Object.values<Data>(queue))
      .filter(j => j.lease_expires_at != null) // a rule sees at most 256 entries, and finished jobs would fill them
      .map(j => ({ status: j.status, expires: j.lease_expires_at }))
    const raw = decide("leaseAlarmDeadline", { jobs })
    const deadline = raw === "" ? Infinity : Number(raw)
    return Number.isFinite(deadline) ? deadline : Infinity
  }

  expireStaleLeases(unfinished: string[] = []) {
    this.initialize()
    const execute = () => {
      const { before, s } = this.read()
      this.restore(s)
      const now = Date.now() / 1000
      const ttl = this.ttl()
      const all = Object.values<Data>(s.queues ?? {}).flatMap(queue => Object.values<Data>(queue))
      const previous = Object.entries<Data>(s.nodes).map(([id, node]) =>
        ({ node, drained: node.drained, more: unfinished.includes(id) }))
      recoverOfflineWorkers(s, all, now, ttl, expire, release)
      // A bounded pass can leave leases for the next page. Keep the worker offline and eligible
      // for another pass until its last lease has been considered.
      for (const { node, drained, more } of previous)
        if (allows("recoveryContinues", { more, revoked: !!node.revoked })) node.drained = drained
      for (const j of all) if (leaseExpired(j.lease_expires_at, now)) expire(j, now)
      const after = JSON.stringify(s)
      if (after !== before) this.write(after)
    }
    this.state.atomic(execute)
  }

  // Online workers, and the worker that last ran each workspace.
  placement(current = "owner") {
    const { s } = this.read()
    this.restore(s)
    const now = Date.now() / 1000
    const user = this.get("users")?.[current]
    const nodes = Object.values<Data>(s.nodes).filter((n) => nodeAllowed(user, n.node_id) && !["model_server", "file_server"].includes(n.role) && nodeStatus(n, now, this.ttl()) === "online")
    return { nodes, workspaces: (s.workspaceHomes ?? {}) as Record<string, string> }
  }

  ssoTenants() {
    const { s } = this.read()
    this.restore(s)
    return { users: s.tenant_users ?? {}, shares: s.project_shares ?? {}, provision: (data: Data) => {
      const response = tenantRoute(s, "POST", "/api/tenants/provision", data, data.user_id)
      if (!response?.ok) throw Error()
      this.write(JSON.stringify(s))
    } }
  }

  projects(): Data {
    return this.read().s.projects
  }

  ensureProject(id: string, indexed = false) {
    valid(safe(id))
    if (id === "default") return
    const { s } = this.read()
    if (!s.projects?.[id]) {
      s.projects[id] = { ...s.projects.default, name: id, id, repos: [], primary_repo: null, tasks_url: null,
        max_active_tasks: null, provider: null, model: null, speed_mode: null }
      // The database derives an empty queue from its project row when it next loads that queue.
      if (!indexed) s.queues[id] = {}
      this.write(JSON.stringify(s))
      if (indexed) return true
    }
  }

  run(url: URL, method: string, d: Data, admin: boolean, token: string, digest: string, legacy: Data,
    readable: (project: string) => boolean = () => true, current = "owner", ownerName?: string, lang: Language = "en",
    origin = "", readSettings = false, github?: { owner: string; accounts: Data[] }, deferModelUsage = false) {
    const { before, s } = this.read()
    this.restore(s)
    const heartbeat = method === "POST" && /^\/api\/nodes\/[\w.-]+\/heartbeat$/.test(url.pathname)
    const name = url.pathname.split("/")[3]
    const updateSnapshot = () => {
      const n = s.nodes[name]
      const audits = Object.values<Data>(s.trust ?? {}).map(db => db.audit?.length)
      return JSON.stringify([audits, s.worker_updates, n?.installed_versions, n?.worker_classes, n?.healthy, n?.update_result])
    }
    const previous = heartbeat && updateSnapshot()
    const recovery = s.recoveries?.at(-1)
    const tenant = admin ? tenantRoute(s, method, url.pathname, d, current, ownerName) : undefined
    const response = tenant ?? this.dispatch(s, url, method, d, admin, token, digest, legacy, readable, lang, current, origin, readSettings, github, deferModelUsage)
    if ((method === "GET" && url.pathname !== "/api/updates/status") || url.pathname === "/api/nodes/secrets") return response
    const changed = heartbeat && previous !== updateSnapshot()
    if (heartbeat && response?.ok && recovery === s.recoveries?.at(-1)) {
      const now = Date.now() / 1000
      const n = s.nodes[name]
      if (n) {
        const { last_heartbeat, provider_metrics, capabilities, telemetry } = n
        const { health, reported, drained, disk_free_pct, ram_pressure_pct, failure_streak } = n
        this.live.set(name, {
          ...advertisement(n), models: n.models, active_requests: n.active_requests, last_heartbeat, provider_metrics, capabilities, telemetry,
          health, reported, drained, disk_free_pct, ram_pressure_pct, failure_streak,
        })
      }
      for (const queue of Object.values<Data>(s.queues ?? {}))
        for (const j of Object.values<Data>(queue))
          if (j.lease_id && j.node_id === name && j.status === "running")
            this.liveJobs.set(j.lease_id, { lease_expires_at: j.lease_expires_at, events: j.events })
      this.flushPending = true
      this.onJobs()
      if (!changed && now - this.flushed < 60) return response
    }
    const flushing = this.flushPending
    if (flushing) this.flushed = Date.now() / 1000
    const after = JSON.stringify(s)
    if (response?.ok && (before !== after || flushing)) {
      try {
        this.write(after)
        if (flushing) this.flushedOk()
      } catch (e) {
        if (!heartbeat || changed) throw e
        console.error("state write skipped", String(e))
      }
    }
    return response
  }

  finishCommand(id: string, command: string, result: Data, current?: string) {
    const { s } = this.read()
    const workspace = s.workspaces?.[id]
    const record = workspace?.commands.find((r: Data) => r.id === command)
    if (!record) return false
    if (current !== undefined && !allows("workspaceCommandUpdate", { current, owner: workspace.owner_user_id,
      before: record.status, after: result.status })) return false
    Object.assign(record, result)
    this.write(JSON.stringify(s))
    return true
  }

  private write(after: string) {
    this.state.replace(after)
    this.onJobs()
  }

  /** What one worker's agents were writing at its last heartbeat, by lease. Nothing if this instance heard none. */
  heard(node: string) {
    return this.partials.get(node)
  }

  /** Take over what another instance of Core heard from a worker. */
  hear(node: string, partials: Record<string, string>) {
    this.partials.set(node, partials)
  }

  /** The message the agent of a running job is writing now. */
  private partial(job: Data) {
    const text = job.lease_id && this.partials.get(job.node_id)?.[job.lease_id]
    return text ? { partial: text } : {}
  }

  /** One reading of the state for the readers that wait. A heartbeat only renews the lease, so leave that out. */
  jobMarks() {
    const { s } = this.read()
    this.restore(s)
    return (project: string, id: string) => {
      const job = s.queues?.[project]?.[id]
      return job && JSON.stringify([s.config_version, { ...job, ...this.partial(job), lease_expires_at: undefined }])
    }
  }

  fileAccess() {
    const { s } = this.read()
    this.restore(s)
    return { nodes: (s.nodes ?? {}) as Record<string, Data>, secrets: (s.file_secrets ?? {}) as Record<string, string> }
  }

  saveFileNodes(nodes: Record<string, Data>) {
    this.state.atomic(() => {
      const { s } = this.read()
      for (const [id, node] of Object.entries(nodes))
        if (s.nodes?.[id]) s.nodes[id].retry_at = node.retry_at ?? 0
      this.write(JSON.stringify(s))
    })
  }

  /** Tell which providers a live worker can run for this user right now. */
  private servedProviders(s: Data, c: Data, current: string, pid: string, now: number, ttl: number) {
    const issuers = new Map(Object.values<Data>(s.tokens).filter(token => token.node_id)
      .map(token => [token.node_id, token.owner_user_id ?? "owner"]))
    const viewer = this.get("users")?.[current]
    const live = Object.values<Data>(s.nodes).filter(n => nodeAllowed(viewer, n.node_id) && !["model_server", "file_server"].includes(n.role) && nodeStatus(n, now, ttl) !== "offline" &&
      ["owner", current].includes(issuers.get(n.node_id) ?? "owner"))
    const models = modelPool(s, now, ttl, viewer), accounts = this.connections("", current).selected(pid) ?? []
    return (name: string, model?: string) => {
      const p = c.providers[name], type = p.type ?? name
      if (type === "workers_ai" && !this.aiCredentials(current)) return false
      if (type === "model_server" && !(model ? models.select(model) :
          [...offered(name, p).keys()].some(id => models.select(id)))) return false
      return live.some(n => n.providers.includes(name) && !(n.provider_metrics?.[name]?.cooldown_remaining_s > 0) &&
        this.aiKeys.available(n, name, p, current, accounts))
    }
  }

  private leaseProviders(s: Data, node: Data, project: string, job: Data, announce = false) {
    const user = job.owner_user_id ?? "owner", config = userConfig(s, user)
    const accounts = this.connections("", user).selected(project) ?? []
    const proxies = new Map<string, Data>()
    if (job.provider && !Object.hasOwn(config.providers, job.provider)) return proxies
    for (const name of candidates(config, job).pool) {
      const spec = config.providers[name]
      if (!spec || !node.providers.includes(name)) continue
      const target = this.aiKeys.proxy(name, spec, user, accounts)
      if (!target) continue
      // Workers already receive selected project connections on ordinary leases.
      if (announce && !job.bot_id && target.connection &&
          (spec.options?.api_key_env || (spec.type ?? name) === "openrouter")) continue
      const auto = automatic(config, job, node)
      const pick = effective(name, spec, job, auto, voiceSettings(config))
      if (!pick.model) continue
      const models = new Set([pick.model])
      // A worker may have rated the downloaded spec differently from the submitted URL.
      if (auto && !(job.provider === name && job.model))
        for (const [model, tiers] of offered(name, spec)) if (tiers.length) models.add(model)
      if (!config.allow_paid_fallback || spec.included_only)
        for (const model of models) if (target.provider.id !== "openrouter" || !model.endsWith(":free")) models.delete(model)
      if (models.size) proxies.set(name, { name, spec, project, models, speed_mode: pick.options.speed_mode })
    }
    return proxies
  }

  private tenantId() {
    return this.env.LICENSE_TENANT_ID?.trim() || "owner"
  }

  private freeLimit(s: Data, adding: number, lang: Language, concurrentOnly = false, alreadyActive = 0) {
    if (!this.license || !allows("freePremium", this.license)) return
    const tenant = this.tenantId(), now = Date.now()
    const usage = usageWindow(s.free_premium_usage?.[tenant], now)
    const verdict = verdictLimit(this.license, concurrentOnly ? { day: usage.day, daily: 0, burst: [] } : usage,
      alreadyActive + concurrentJobs(s.queues), adding)
    if (verdict.allow) return
    return Response.json({ ok: false, code: "FREE_PREMIUM_LIMIT", error: t("free_premium_limit", lang) },
      { status: 402, headers: { "Cache-Control": "no-store" } })
  }

  private recordFreeUsage(s: Data, adding: number) {
    if (!this.license || !allows("freePremium", this.license)) return
    const tenant = this.tenantId(), now = Date.now()
    const usage = usageWindow(s.free_premium_usage?.[tenant], now)
    usage.daily = Number(decide("freePremiumAdd", { daily: usage.daily, adding }))
    usage.burst = verdict<number[]>("freePremiumBurst", { now, adding, burst: usage.burst })
    s.free_premium_usage = { ...(s.free_premium_usage ?? {}), [tenant]: usage }
  }

  private dashboardView(s: Data, url: URL, view: {
    pid: string, current: string, legacy: Data, readable: (project: string) => boolean,
    allowed: (job: Data, project: string) => boolean, scoped: (Data & ReviewJob)[], running: Data[],
    fleetHas: (id: string) => boolean, config: Data, providers: () => Data, now: number, ttl: number,
  }) {
    const { pid, current, legacy, readable, allowed, scoped, running, fleetHas, config, providers, now, ttl } = view
    const nodes = s.nodes, path = url.pathname
    const vault = this.connections("", current)
    const visible = (data: unknown) => json(vault.redact(data))
    const provider_metrics: Data = { ...legacy.provider_metrics }
    const models = modelPool(s, now, ttl)
    const sessions = sessionLoads(this.get("browser"), current)
    const pausedFlags = heldFlags(nodes)
    const viewer = this.get("users")?.[current]
    const listing: Data[] = Object.values<Data>(nodes).filter(n => nodeAllowed(viewer, n.node_id)).map((n) => {
      const age = now - n.last_heartbeat
      for (const [p, m] of Object.entries<Data>(n.provider_metrics ?? {}))
        provider_metrics[n.node_id + "/" + p] = {
          ...m,
          cooldown_remaining_s: Math.max(0, (m.cooldown_remaining_s ?? 0) - age),
        }
      const active_leases = running
        .filter((j) => j.node_id === n.node_id && allowed(j, j.project ?? "default") && readable(j.project ?? "default"))
        .map(({ task_id, title, lease_id, lease_expires_at, project = "default" }) =>
          ({ task_id, title: project === pid ? title : undefined, lease_id, lease_expires_at, project }))
      return {
        ...n,
        paused: pausedFlags[n.node_id] === true,
        role: n.role ?? "worker",
        status: status(n, now, ttl),
        active_requests: n.role === "model_server" ? models.active(n) : undefined,
        active_leases,
        capabilities: { toolchains: {}, features: [], ...n.capabilities,
          max_concurrency: n.max_concurrency, active_jobs: active_leases.length },
        telemetry: { ...n.telemetry, active_browser_sessions: sessions.get(n.node_id) ?? 0 },
      }
    })
    if (path === "/api/toolchains") {
      const required = (url.searchParams.get("required") ?? "").split(",").map(v => v.trim()).filter(Boolean)
      const capable = listing.filter(n => matches(n, required))
      return visible({ toolchains: [...registry.profiles.values()], workers: listing, matches: capable,
        fallback_image: capable.length ? null : registry.fallbackImage(required) ?? null })
    }
    if (path === "/api/nodes") return visible({ nodes: listing })
    if (path === "/api/workers") {
      const synced = legacy.workers.filter((w: Data) => nodeAllowed(viewer, w.worker_id)).map((w: Data) => ({ ...w, status: nodeStatus(w, now, ttl) }))
      return visible(versioned({ workers: [...listing.map((n) => ({ ...n, worker_id: n.node_id })), ...synced] }))
    }
    const counts: Record<string, number> = { waiting: 0, running: 0, review: 0, needs_human: 0, blocked: 0 }
    const synced = legacy.jobs.filter((j: ReviewJob) => allowed(j, pid) && !fleetHas(j.task_id))
    for (const j of synced) if (Object.hasOwn(counts, j.status)) counts[j.status]++
    for (const j of scoped) {
      ensureReview(j, "fleet/" + pid + "/" + j.task_id)
      counts[j.status] = (counts[j.status] ?? 0) + 1
    }
    return visible({
      ...legacy, ...info, project: pid, counts, capabilities: [...contextCapabilities, ...info.capabilities, ...API.capabilities],
      paused: s.paused || legacy.paused,
      nodes: listing,
      providers: { ...legacy.providers, ...providers() },
      provider_metrics,
      max_jobs:
        legacy.max_jobs +
        listing.reduce((a, n) => a + (n.role === "worker" && n.status === "online" ? nodes[n.node_id].max_concurrency : 0), 0),
      jobs: [...synced, ...scoped.map(({ events, patch, report, tasks, attachments, lost_lease, ...rest }) =>
        ({ ...rest, resolved: resolved(config, rest) }))],
    })
  }

  /** The database supplies just the dashboard rows the caller may read. */
  indexedDashboard(url: URL, pid: string, current: string, readable: (project: string) => boolean, readSettings: boolean,
    nodes: Record<string, Data>, reservations: Data, jobs: (Data & ReviewJob)[], leases: Data[], legacy: Data, tokens: Data = {}) {
    const { s } = this.read()
    const now = Date.now() / 1000, ttl = this.ttl()
    const state = { nodes, config: s.config, user_configs: s.user_configs, config_version: s.config_version,
      tokens, reservations, paused: s.paused }
    const config = userConfig(state, current)
    const all = [...jobs, ...leases]
    recoverOfflineWorkers({ nodes }, all, now, ttl, expire, release)
    for (const job of all) normalizeJob(state, job, now)
    const providers = () => readSettings ? Object.fromEntries(
      modelCatalog(config, this.servedProviders(state, config, current, pid, now, ttl)).map(p => [p.provider, p])) : {}
    return this.dashboardView(state, url, { pid, current, legacy, readable, allowed: this.jobAccess(current),
      scoped: jobs, running: leases.filter(job => job.status === "running"), fleetHas: () => false,
      config, providers, now, ttl })
  }

  private dispatch(
    s: Data,
    url: URL,
    method: string,
    d: Data,
    admin: boolean,
    token: string,
    digest: string,
    legacy: Data,
    readable: (project: string) => boolean,
    lang: Language,
    current: string,
    origin: string,
    readSettings = false,
    github?: { owner: string; accounts: Data[] },
    deferModelUsage = false,
    submission?: IntakeSubmission,
  ) {
    const fail = reject(lang)
    const path = url.pathname,
      now = Date.now() / 1000,
      ttl = this.ttl()
    const nodes = submission ? {} : s.nodes, tokens = submission ? {} : s.tokens
    const worker = path.match(/^\/api\/nodes\/([\w.-]+)\/(heartbeat|claim|complete)$/)
    const name = worker?.[1] ?? d.node_id
    const tokenId = token.split(".")[0], entry = tokens[tokenId]
    const register = path === "/api/nodes/register"
    const fetchSecrets = method === "POST" && path === "/api/nodes/secrets"
    const chat = path === "/api/nodes/ai-chat"
    const modelRequest = method === "POST" &&
      (chat || ["/api/nodes/model-route", "/api/nodes/model-release", "/api/nodes/workers-ai"].includes(path))
    const config = !admin && path === "/api/config" && method === "GET"
    if (fetchSecrets || modelRequest || worker || register || config) {
      if (!entry?.hash || !equal(digest, entry.hash)) return fail(401)
      current = entry.owner_user_id ?? "owner"
      const node = nodes[entry.node_id]
      if ((config || fetchSecrets) && (["model_server", "file_server"].includes(entry.role) || ["model_server", "file_server"].includes(node?.role))) return fail(403)
      if (modelRequest) {
        if (!entry.node_id || !node || ["model_server", "file_server"].includes(node.role) || node.revoked || now - node.last_heartbeat >= ttl)
          return fail(403)
        if (chat && (!d.lease_id || nodeStatus(node, now, ttl) === "offline")) return fail(403)
        let uid = current, job: Data = {}, held: WorkerModelScope["claim"]
        if (path !== "/api/nodes/model-release" && ("lease_id" in d || "task_id" in d ||
            Object.values<Data>(s.queues).some(q => Object.values<Data>(q).some(j =>
              j.node_id === entry.node_id && j.status === "running")))) {
          const claim = liveClaim(s, entry.node_id, d, now)
          if (!claim) return fail(403)
          job = claim.job
          held = { project: claim.project, task: claim.task, lease: job.lease_id }
          uid = job.owner_user_id ?? "owner"
          if (chat) {
            valid(modelId(d.model) && Array.isArray(d.messages) && d.messages.length)
            const proxy = this.leaseProviders(s, node, claim.project, job).get(d.provider)
            if (!proxy) return fail(403)
            d.model = canonicalModel(d.model, proxy.spec.type ?? d.provider, proxy.spec.options?.base_url)
            if (!proxy.models.has(d.model)) return fail(403)
            d.proxy = proxy
          }
        }
        if (path !== "/api/nodes/model-release") {
          const vault = this.connections(token, uid)
          const policy = new Trust(s, uid, now, "worker", v => scrub(vault.redact(v, true)))
          const reserve = () => policy.reserveRun(job, "model.infer", { model: d.model, messages: d.messages }, this.env)
          d.metering = deferModelUsage ? {
            job: context(job), worker: { node: entry.node_id, token: tokenId, claim: held },
            reserve: () => {
              const usage = reserve()
              this.write(JSON.stringify(s))
              return usage
            },
          } satisfies ModelMetering : { job: context(job), reserved: reserve() }
        }
        d.owner_user_id = uid
        if (chat) return json({ ok: true })
        return serveModel(s, node, path, d, now, ttl, lang, uid, this.get("users")?.[uid], server => {
          this.state.holdModelWorker?.({ node: entry.node_id, token: tokenId, claim: held })
          this.state.holdNode?.(server)
        })
      }
      if (fetchSecrets) {
        const node = nodes[entry.node_id]
        if (!entry.node_id || !node || node.revoked || (name !== undefined && name !== entry.node_id))
          return fail(403)
        // Derive the project from the unique active lease; never trust a caller-supplied project.
        if (!d.task_id && !d.lease_id) return fail(403)
        const claim = liveClaim(s, entry.node_id, d, now)
        if (!claim) return fail(403)
        const providers = [...this.leaseProviders(s, node, claim.project, claim.job, true).keys()]
        const uid = claim.job.owner_user_id ?? "owner"
        const language = decide("jobLanguage", { owner: uid === "owner",
          saved: userPreferences(this, uid).preferred_language, legacy: this.get("preferred_language") })
        const proxy = { ...(providers.length && { ai_providers: providers }), ...(language && { language }) }
        if (claim.job.bot_id) return json({ env: {}, ...proxy })
        const requested = ["connection_ids", "secret_ids"].filter(k => k in d).map(k => d[k])
        if (!requested.every(strings)) return fail(403)
        const vault = this.connections("", uid)
        const selected = vault.selected(claim.project, requested.length ? requested.flat() : undefined)
        if (!selected) return fail(403)
        const env: Data = Object.assign({}, ...selected.map(a => a.env))
        if (github && github.owner === uid && allows("taskGithub", { repo: claim.job.repo, bot: !!claim.job.bot_id,
          requested: requested.length > 0, saved: !!(env.GITHUB_TOKEN || env.GH_TOKEN) }))
          Object.assign(env, vault.link(github.accounts).github(claim.project)?.env)
        return json({ env, ...proxy })
      }
      if (
        (worker || register) &&
        (!safe(name) || (entry.node_id && entry.node_id !== name) || (worker && !entry.node_id))
      )
        return fail(403)
    } else if (!admin) return fail(401)
    if (path.startsWith("/api/workers-ai/")) return this.workersAISettings(s, path, method, d, current)
    if (admin && /^\/api\/workspaces(\/|$)/.test(path))
      return new WorkspaceManager(s.workspaces ??= {}, current).handle(url, method, d)
    let c = userConfig(s, current)
    const { projects } = s
    const vault = this.connections(worker || register ? token : "", current)
    if (worker || register) d = scrub(vault.redact(d, true))
    const visible = (data: unknown) => json(vault.redact(data))
    const pid = url.searchParams.get("project") || d.project || "default"
    const known = (provider: any) => !provider || Object.hasOwn(c.providers, provider)
    const migratedProject = (p: Data) => migratedPick(s, current, p)
    const catalog = () => modelCatalog(c, this.servedProviders(s, c, current, pid, now, ttl))
    const providers = () => readSettings ? Object.fromEntries(catalog().map(p => [p.provider, p])) : {}
    if (path === "/api/projects" && method === "POST") {
      const p = project(migratedProject(d))
      valid(known(p.provider))
      if (projects[p.id]) return fail(409)
      projects[p.id] = p
      s.queues[p.id] = {}
      return json(p)
    }
    const update = path.match(/^\/api\/projects\/([\w.-]+)$/)
    if (update && method === "PUT") {
      const id = update[1]
      valid(safe(id) && projects[id] && Object.keys(d).every(k => ["name","repos","primary_repo","tasks_url","max_active_tasks","provider","model","speed_mode"].includes(k)))
      valid(known(d.provider))
      return json(projects[id] = project(migratedProject({ ...projects[id], ...d }), projects[id].created_at))
    }
    valid(safe(pid) && projects[pid])
    if (path === "/api/projects" && method === "GET") {
      const available: Data = providers()
      return visible({
        projects: Object.values<Data>(projects).filter((p) => readable(p.id)).map(migratedProject),
        active_project: pid,
        providers: Object.fromEntries(Object.entries<Data>(c.providers).map(([n, p]) =>
          [n, { type: p.type ?? n, model: p.model ?? null, ...available[n] }])),
      })
    }
    if (path === "/api/voice-models" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        c.voice_models = updateVoice(c.voice_models, d)
        s.config_version++
      }
      return visible(resolveVoice(c.voice_models))
    }
    const allowed = this.jobAccess(current, s)
    const { queues } = s
    const jobs = queues[pid], scoped = Object.values<Data & ReviewJob>(jobs).filter(j => allowed(j, pid))
    if (method === "POST" && path === "/api/review") return updateReviews(this.state, pid, jobs, d, j => allowed(j, pid))
    const all = Object.values<Data>(queues).flatMap(q => Object.values<Data & ReviewJob>(q))
    const manual = method === "POST" && path.match(/^\/api\/workers\/([\w.-]+)\/recover$/)
    if (manual && (!safe(manual[1]) || !nodes[manual[1]])) return failure(404)
    if (worker?.[2] === "heartbeat") {
      if (now - nodes[name].last_heartbeat >= ttl) recoverOfflineWorkers(s, all, now, ttl, expire, release)
      heartbeat(nodes[name], d, now)
    }
    if (worker?.[2] === "claim") nodes[name].last_heartbeat = now
    const maintain = method !== "POST" || path !== "/api/tasks/submit" ||
      holds("submissionMaintenance", this.state.partial ? "database" : "durable-object")
    const health = maintain ? recoverOfflineWorkers(s, all, now, ttl, expire, release, manual ? manual[1] : undefined) : undefined
    if (health && (manual || (method === "GET" && path === "/api/health/fleet"))) {
      const scopes = new Set(all.filter(j => allowed(j, j.project ?? "default")).map(scopeId))
      const events = health.events.map((event: Data) => ({
        ...event, scopes: event.scopes.filter((scope: string) => scopes.has(scope)),
      }))
      return visible({ ...metadata, ...health, events, providers: providers() })
    }
    if (maintain) for (const j of all) normalizeJob(s, j, now)
    const running = all.filter((j) => j.status === "running")
    if (path.startsWith("/api/updates/")) {
      if (method === "GET" && path === "/api/updates/policy" && url.searchParams.get("worker_id"))
        d = { worker_id: url.searchParams.get("worker_id") }
      return updates.api(s, running, now, method, path, d)
    }
    const modelSettings = () => ({
      auto_model_selection: !!c.router?.auto_model_selection,
      speed_modes: SPEED_MODES, model_aliases: MODEL_ALIASES, providers: catalog(),
    })
    if (path === "/api/ai/models" && method === "GET") {
      const provider = url.searchParams.get("provider"), model = url.searchParams.get("model")
      valid(known(provider) && validPick(provider || "auto", model))
      return visible({ ...modelSettings(), ...(model != null && { canonical_model: canonicalPick(c, provider, model) }) })
    }
    if (path === "/api/config" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        validate(d.config ?? d)
        c = migrateConfig(d.config ?? d)
        if (current === "owner") s.config = c
        else s.user_configs[current] = c
        s.config_version++
      }
      const { voice_models, ...rest } = c
      // Only automatic routing uses voice models, and older workers reject settings they do not know.
      const config = admin || c.router?.auto_model_selection ? c : rest
      const extra: Data = admin ? { model_catalog: modelSettings() } :
        config === rest && voice_models ? { voice_models } : {} // for tasks that select a model on their own
      return visible({ config: admin ? config : workerConfig(config, url.searchParams.get("speed_modes") === "1"),
        config_version: s.config_version, workers_ai_connected: !!this.aiCredentials(current), ...extra })
    }
    if (method === "GET" && ["/api/state", "/api/nodes", "/api/workers", "/api/toolchains"].includes(path))
      return this.dashboardView(s, url, { pid, current, legacy, readable, allowed, scoped, running,
        fleetHas: id => Object.hasOwn(jobs, id), config: c, providers, now, ttl })
    const match = path.match(/^\/api\/jobs\/([\w.-]+)(?:\/(answer|append|pause|resume|stop|delete))?$/)
    if (match && Object.hasOwn(jobs, match[1])) {
      const j = jobs[match[1]]
      if (!allowed(j, pid)) return fail(404)
      if (method === "GET") return visible(this.jobView(pid, j, c))
      if (method === "POST" && ["resume", "answer"].includes(match[2]) &&
          new Trust(s, j.owner_user_id ?? "owner", now).paused(j)) throw new Reject("paused")
      if (method === "POST" && match[2] === "append") {
        const text = d.text.trim()
        valid(text)
        if (j.status !== "waiting") return fail(409)
        delete j.lost_lease // an older result would miss these instructions
        j.additions = [...(j.additions ?? []), { text, added_at: new Date().toISOString() }]
        return json({ ok: true })
      }
      valid(method === "POST" && match[2])
      if (match[2] !== "answer") {
        const note = typeof d.text === "string" ? d.text.trim() : ""
        const adds = decide("controlText", { action: match[2], ...((d.text ?? null) !== null && { text: note.length }) })
        valid(adds !== "invalid")
        const status = transition(match[2], j.status)
        if (status === "deleted") {
          this.bury(s, pid, j, match[1])
          delete jobs[match[1]] // a worker that runs it sees its lease is gone and stops
          return json({ ok: true })
        }
        if (j.status === "needs_human") delete j.human_answer // it was to another question
        if (status === "waiting") {
          const blocked = this.freeLimit(s, 1, lang, true)
          if (blocked) return blocked
        }
        release(j) // the worker sees its lease is gone and kills the agent
        Object.assign(j, { status, error: null })
        if (adds !== "add") return json({ ok: true })
        j.additions = [...(j.additions ?? []), { text: note, added_at: new Date().toISOString() }]
        return json({ ok: true, appended: true })
      }
      valid(j.status === "needs_human" && d.answer.trim())
      const blocked = this.freeLimit(s, 1, lang, true)
      if (blocked) return blocked
      Object.assign(j, { status: "waiting", human_answer: { answer: d.answer } })
      return json({ ok: true })
    }
    const nodeAction = (method === "DELETE" || method === "POST") && path.startsWith("/api/nodes/")
      && !/\/(heartbeat|claim|complete)$/.test(path) && path !== "/api/nodes/register"
      ? ask("nodeRoute", method + " " + path) : ""
    if (nodeAction) {
      const id = path.split("/")[3]
      const exists = Boolean(safe(id) && nodes[id])
      const decision = JSON.parse(ask("nodeAction", JSON.stringify({
        action: nodeAction, exists, revoked: exists && nodes[id].revoked === true,
      })))
      if (decision.status === 404) return failure(404)
      if (decision.status === 409) return failure(409, t("revoke_machine_first", lang))
      if (decision.remove) {
        delete nodes[id]
        this.live.delete(id)
        delete s.worker_updates?.workers[id]
        delete s.worker_updates?.overrides[id]
        for (const [k, r] of Object.entries<Data>(s.reservations ?? {}))
          if (r.worker === id || r.server === id) delete s.reservations[k]
        for (const k in tokens) if (tokens[k].node_id === id) delete tokens[k]
        if (s.file_secrets) delete s.file_secrets[id]
        recoverLeases("manual", id, all, now, expire, release)
        return json({ ok: true })
      }
      nodes[id].paused = decision.paused === true
      return json({ ok: true })
    }
    if (method !== "POST") return null
    if (path === "/api/control") {
      if (d.action === "resume" && new Trust(s, current, now).paused({})) throw new Reject("paused")
      if (["pause", "resume"].includes(d.action)) s.paused = d.action === "pause"
      return json({ ok: true })
    }
    if (path === "/api/nodes/model-server") {
      const n = modelServer(d, now, true)
      if (nodes[n.node_id] && !nodes[n.node_id].revoked) return fail(409)
      nodes[n.node_id] = n
      return json({ ok: true })
    }
    if (path === "/api/nodes/container") {
      const { name, max_concurrency = 1, labels = [], providers = ["openrouter"] } = d
      valid(safe(name) && positive(max_concurrency) && strings(labels) && strings(providers) && providers.length)
      valid(providers.every((p: string) => safe(p) && apiProviders.includes(c.providers[p]?.type ?? p)))
      if (nodes[name]) return fail(409)
      const node = nodes[name] = { node_id: name, role: "worker", managed: true, kind: "container", max_concurrency,
        labels, providers, repo: projects[pid].primary_repo, last_heartbeat: 0, paused: false }
      if (!this.containerBinding) return json({ node, status: "setup_required",
        hint: t("container_hint", lang) })
      tokens[d.tid] = { owner_user_id: current, hash: d.hash, node_id: name }
      return json({ node, status: "starting" })
    }
    if (path === "/api/nodes/tokens") {
      valid(d.role === undefined || ["worker", "model_server", "file_server"].includes(d.role))
      tokens[d.tid] = { owner_user_id: current, hash: d.hash, role: d.role }
      const base =
        url.origin +
        (url.searchParams.has("project")
          ? "?project=" + encodeURIComponent(url.searchParams.get("project")!).replaceAll("'", "%27")
          : "")
      return json({
        token_id: d.tid,
        token: d.value,
        control_plane: base,
        join_command: ["model_server", "file_server"].includes(d.role) ? undefined :
          "blasto-node worker --control-plane '" + base + "' --token " + d.value + " --execute",
      })
    }
    if (path === "/api/tasks/submit") {
      valid(strings(d.labels ?? []) && known(d.provider))
      const { serial = false, depends_on: common = [] } = d
      valid(typeof serial === "boolean" && Array.isArray(common) && common.every(safe))
      for (const item of [d, ...(d.tasks ?? [])]) boundAttachments(item)
      const adding = (d.tasks ?? [d]).length
      const blocked = this.freeLimit(s, adding, lang, false, submission?.active)
      if (blocked) return blocked
      const task_ids: string[] = []
      for (const raw of d.tasks ?? [{ id: d.id, prompt: d.spec || d.spec_url || d.prompt, title: d.title, kind: d.kind, difficulty: d.difficulty,
        work_type: d.work_type }]) {
        const {
          id = crypto.randomUUID(),
          prompt,
          kind = "code",
          stream = "DEFAULT",
          tags = [],
          role = null,
          difficulty = d.difficulty ?? "auto",
          work_type = "auto",
          depends_on: dependencies = [],
        } = raw
        valid(
          safe(id) && holds("taskIdWidth", id) &&
            prompt.trim() &&
            (raw.title == null || typeof raw.title === "string") &&
            stream.trim() &&
            ["code", "research", "plan"].includes(kind) &&
            ["auto", "low", "medium", "high"].includes(difficulty) &&
            ["auto", ...WORK_TYPES].includes(work_type) &&
            strings(tags) &&
            (role === null || typeof role === "string"),
        )
        // A repo beside "tasks" is a default for the batch, not a choice for each task.
        const repo = raw.repo ?? ((!d.tasks && d.repo) ||
          (wantsRepo({ bot_id: d.bot_id, kind, work_type }) ? d.repo || projects[pid].primary_repo : null))
        const pick = resolvePick(raw, d, projects[pid])
        const provider = pick.provider ?? (pick.model && inferProvider(c, pick.model))
        const model = canonicalPick(c, provider, pick.model)
        const mode = raw.speed_mode ?? d.speed_mode ?? projects[pid].speed_mode
        const auto_model_selection = smartRouting(raw, d, origin)
        valid(validPick(provider, model) && known(provider))
        if (model && ["openrouter", "workers_ai", "model_server"].includes(c.providers[provider].type ?? provider))
          valid(permitted(c, provider, model))
        valid(repo === null || (repository(repo) && (!projects[pid].repos.length || projects[pid].repos.includes(repo))))
        valid(Array.isArray(dependencies) && dependencies.every(safe))
        if (!allows("submissionIdAvailable", { queued: Boolean(jobs[id]), stored: submission?.existing.has(id) ?? false })) return fail(409)
        const depends_on = new Set([...dependencies, ...common])
        if (serial && task_ids.length) depends_on.add(task_ids[task_ids.length - 1])
        valid(!depends_on.has(id))
        jobs[id] = {
          ...context(d),
          owner_user_id: current,
          id,
          task_id: id,
          prompt,
          title: taskTitle(prompt, id, raw.title),
          kind,
          stream,
          tags,
          role,
          difficulty,
          work_type,
          status: "waiting",
          events: [],
          labels: d.labels ?? [],
          provider, model,
          ...(mode != null && { speed_mode: speedMode(mode) }),
          ...(auto_model_selection !== null && { auto_model_selection }),
          repo, depends_on: [...depends_on], project: pid,
          ...requirements(raw, d),
          ...jobAttachments(raw, d),
        }
        const route = resolved(c, jobs[id]), name = route?.provider ?? provider
        const spec = name ? c.providers[name] : undefined
        enforceContext(prompt, route?.model ?? model, spec ? spec.type ?? name : "", spec?.options)
        task_ids.push(id)
      }
      valid(task_ids.length)
      new Trust(s, current, now, surface(d.surface)).queued(pid, task_ids.map(id => jobs[id]), d)
      this.recordFreeUsage(s, task_ids.length)
      return json({ task_ids, routes: task_ids.map((task_id) => ({ task_id, ...resolved(c, jobs[task_id]) })) })
    }
    const revoke = path.match(/^\/api\/nodes\/([\w.-]+)\/revoke$/)
    if (revoke) {
      const id = revoke[1]
      valid(Object.hasOwn(nodes, id))
      nodes[id].revoked = true
      for (const [k, r] of Object.entries<Data>(s.reservations ?? {}))
        if (r.worker === id || r.server === id) delete s.reservations[k]
      for (const k in tokens) if (tokens[k].node_id === id) delete tokens[k]
      if (s.file_secrets) delete s.file_secrets[id]
      recoverLeases("manual", id, all, now, expire, release)
      return json({ ok: true })
    }
    if (worker || register) {
      for (const [key, m] of Object.entries<Data>(d.provider_metrics ?? {}))
        valid(safe(key) && typeof m === "object" && typeof (m.cooldown_remaining_s ?? 0) === "number")
    }
    const report = worker || register ? workerReport(d) : {}
    if (register) {
      if (nodes[name] && !entry.node_id && !nodes[name].revoked) return fail(409)
      const { role = "worker" } = d
      valid(["worker", "model_server", "file_server"].includes(role))
      if (d.machine_hash != null) valid(typeof d.machine_hash === "string" && holds("machineHash", d.machine_hash))
      if ((entry.role && entry.role !== role) || (entry.node_id && (nodes[name].role ?? "worker") !== role))
        return fail(403)
      entry.node_id = name
      entry.role = role
      if (role === "model_server") {
        this.live.delete(name)
        nodes[name] = { ...modelServer(d, now, false), paused: keepPaused(nodes[name] ?? {}) }
        if (typeof d.machine_hash === "string") nodes[name].machine_hash = d.machine_hash
        return json({ ok: true, config_version: s.config_version })
      }
      if (role === "file_server") {
        this.live.delete(name)
        valid(typeof d.endpoint_url === "string" && /^https?:\/\/[^/]/i.test(d.endpoint_url) && !/[\\@?#\s\x00-\x1f\x7f]/.test(d.endpoint_url))
        valid(strings(d.labels ?? []))
        nodes[name] = { node_id: name, role: "file_server", endpoint_url: String(d.endpoint_url).replace(/\/+$/, ""),
          labels: d.labels ?? [], providers: [], last_heartbeat: now, retry_at: 0,
          paused: keepPaused(nodes[name] ?? {}) }
        if (typeof d.machine_hash === "string") nodes[name].machine_hash = d.machine_hash
        s.file_secrets = { ...(s.file_secrets ?? {}), [name]: token }
        return json({ ok: true, config_version: s.config_version })
      }
      const {
        hostname,
        version,
        repo,
        labels = [],
        providers,
        requires_model = [],
        requires_env = {},
        max_concurrency = d.capabilities?.max_concurrency ?? 1,
        provider_metrics = {},
      } = d
      valid(strings(providers) && strings(requires_model) && strings(labels) && positive(max_concurrency))
      valid(typeof requires_env === "object" && !Array.isArray(requires_env) &&
        Object.entries(requires_env).every(([p, key]) => safe(p) && typeof key === "string" && /^[A-Za-z_]\w*$/.test(key)))
      const previousHash = nodes[name]?.revoked ? undefined : nodes[name]?.machine_hash
      if (nodes[name]?.revoked) {
        delete s.worker_updates?.workers[name]
        delete s.worker_updates?.overrides[name]
        delete nodes[name]
      }
      nodes[name] = {
        node_id: name, role,
        installed_versions: nodes[name]?.installed_versions,
        worker_classes: nodes[name]?.worker_classes,
        healthy: nodes[name]?.healthy,
        update_result: nodes[name]?.update_result,
        managed: nodes[name]?.managed, kind: nodes[name]?.kind,
        paused: keepPaused(nodes[name] ?? {}),
        hostname,
        version,
        repo,
        labels,
        providers,
        requires_model,
        requires_env,
        ai_proxy: d.ai_proxy === true || undefined,
        task_routing: d.task_routing === true || undefined, // honors auto_model_selection on a task
        speed_modes: d.speed_modes === true || undefined,
        max_concurrency,
        provider_metrics,
        ...report,
        ...advertisement(d),
        last_heartbeat: now,
      }
      if (typeof d.machine_hash === "string") nodes[name].machine_hash = d.machine_hash
      else if (typeof previousHash === "string") nodes[name].machine_hash = previousHash
      heartbeat(nodes[name], d, now)
      this.live.delete(name) // buffered heartbeats describe the previous registration
      return json({ ok: true, config_version: s.config_version })
    }
    if (!worker) return null
    const n = nodes[name]
    if (n.role === "model_server") {
      if (worker[2] === "claim") return json({ task: null })
      if (worker[2] !== "heartbeat") return fail(403)
      Object.assign(n, modelState({ ...n, ...d }), { last_heartbeat: now })
      return json({ ok: true, config_version: s.config_version, paused: nodePaused(s, n), revoked: false, ttl, lease_ids: [] })
    }
    if (n.role === "file_server") {
      if (worker[2] === "claim") return json({ task: null })
      if (worker[2] !== "heartbeat") return fail(403)
      n.last_heartbeat = now
      return json({ ok: true, config_version: s.config_version, paused: nodePaused(s, n), revoked: false, ttl, lease_ids: [],
        catch_up: true })
    }
    n.last_heartbeat = now
    Object.assign(n, report)
    if (d.provider_metrics) n.provider_metrics = d.provider_metrics
    const own = running.filter((j) => j.node_id === name)
    if (worker[2] === "heartbeat") {
      Object.assign(n, advertisement(d))
      const partials: Record<string, string> = {}
      this.partials.set(name, partials)
      for (const j of own)
        if ((d.lease_ids ?? [d.lease_id]).includes(j.lease_id)) {
          j.lease_expires_at = now + ttl
          const events = (d.streams?.[j.lease_id] ?? j.events).slice(-100)
          const policy = new Trust(s, j.owner_user_id ?? "owner", now, "worker")
          if (policy.reportTools(j, events, j.events)) {
            Object.assign(j, { status: "stopped", error: "cap_exceeded" })
            release(j)
            policy.finishRun(j, j)
          }
          j.events = events
          const text = d.partials?.[j.lease_id]
          const kept = text == null ? 0 : Number(decide("partialText", { type: typeof text, length: text.length }))
          if (kept) partials[j.lease_id] = text.slice(-kept)
        }
      return json({
        ok: true,
        config_version: s.config_version,
        paused: nodePaused(s, n),
        revoked: false,
        ttl,
        partials: true, // this Core takes the text an agent is writing
        ...updates.run(s, running, now, "heartbeat", d, name),
        lease_ids: own.filter(j => j.lease_id).map(j => j.lease_id),
      })
    }
    if (worker[2] === "claim") {
      const users = this.get("users") ?? {}
      const models = new Map<string, ReturnType<typeof modelPool>>()
      if (updates.blocked(s, name)) return json({ task: null })
      const full = new Set(Object.values<Data>(projects).filter((p) => p.max_active_tasks &&
        running.filter((j) => (j.project ?? "default") === p.id).length >= p.max_active_tasks).map((p) => p.id))
      const loads = new Map<string, number>()
      for (const j of running) loads.set(j.node_id, (loads.get(j.node_id) ?? 0) + 1)
      // Use token bindings even for workers registered before tenant-scoped scheduling.
      const issuers = new Map<string, string>()
      for (const token of Object.values<Data>(tokens))
        if (token.node_id) issuers.set(token.node_id, token.owner_user_id ?? "owner")
      const configs = new Map<string, Data>([[current, c]])
      const canRun = (n: Data, j: Data, issuer = issuers.get(n.node_id) ?? n.owner_user_id ?? "owner") => {
        if (issuer !== "owner" && issuer !== (j.owner_user_id ?? "owner")) return false
        if (!j.labels.every((l: string) => n.labels.includes(l)) || !meets(n, j)) return false
        // A worker without a repo is not bound to one checkout and clones what a job selects.
        if (j.repo && n.repo && j.repo !== n.repo) return false
        if (Object.keys(j.required_toolchains ?? {}).length &&
            Math.max(loads.get(n.node_id) ?? 0, n.active_workspaces ?? 0) >= (n.workspace_slots ?? n.max_concurrency ?? 1))
          return false
        const user = j.owner_user_id ?? "owner"
        const access = users[user]
        if (!nodeAllowed(access, n.node_id)) return false
        if (!configs.has(user)) configs.set(user, userConfig(s, user))
        const c = configs.get(user)!
        const voice = voiceSettings(c)
        const { pool } = candidates(c, j)
        let accounts: Connections["accounts"] | undefined
        return pool.some((name) => {
          const p = c.providers[name]
          if (!p) return false
          const auto = automatic(c, j, n), needsModel = n.requires_model?.includes(name)
          if (n.task_routing && typeof j.auto_model_selection === "boolean") {
            // requires_model reflects the saved settings, which this job overrides.
            if (!effective(name, p, j, auto, voice).model &&
                (needsModel || (!auto && ["openrouter", "openai_compatible", "ollama"].includes(p.type ?? name)))) return false
          } else if (needsModel && !(j.provider === name && j.model)) return false
          if ((p.type ?? name) === "model_server") {
            const { model } = effective(name, p, j, auto, voice)
            if (!models.has(user)) models.set(user, modelPool(s, now, ttl, access))
            if (!model || !models.get(user)!.select(model)) return false
          }
          if (n.requires_env?.[name] || ["openai_compatible", "openrouter"].includes(p.type ?? name)) {
            accounts ??= this.connections("", user).selected(j.project ?? "default") ?? []
            if (!this.aiKeys.available(n, name, p, user, accounts, !!j.bot_id)) return false
          }
          const paid = isPaid(name, p, j, auto, voice)
          return (!paid || (c.allow_paid_fallback && !p.included_only)) &&
            n.providers.includes(name) && !(n.provider_metrics?.[name]?.cooldown_remaining_s > 0)
        })
      }
      if (mayClaim(s, n) && own.length < n.max_concurrency)
        for (const j of all) {
          const project = j.project ?? "default"
          if (full.has(project) || j.status !== "waiting") continue
          const queue = queues[project]
          if (j.depends_on?.length) {
            const ready = dependencyStatuses ??= ask("jobDependencyStatuses", "").split(" ").filter(Boolean)
            if (j.depends_on.some((id: string) => !ready.includes(queue[id]?.status ?? this.state.archivedDependency?.(project, id) ?? ""))) continue
          }
          if (!canRun(n, j, current)) continue
          const homes = s.workspaceHomes ??= {} // workspace -> the worker that last ran it
          const routed = isRouted(j)
          // Healthy workers first, then those already in a checkout of the job's repo.
          const tier = (n: Data) => (n.health === "healthy" ? 0 : 2) + (j.repo && n.repo !== j.repo ? 1 : 0)
          if (routed || tier(n)) {
            // Leave the job to a better worker, but not for long in case it is not claiming.
            const readyIds = claimableIds(nodes)
            const ready = Object.values<Data>(nodes).filter((other) => other === n || (readyIds.has(other.node_id) &&
              !updates.blocked(s, other.node_id) && nodeStatus(other, now, ttl) === "online" && canRun(other, j)))
            const pick = (level: number) =>
              selectWorker(ready.filter((other) => tier(other) === level), j, loads, homes[j.workspace_affinity])
            const best = pick(0) ?? pick(1) ?? pick(2) ?? pick(3) ?? n
            // Only a routed job is particular about workers of the same tier.
            if ((routed || tier(best) !== tier(n)) && best !== n && now - (j.deferred_at ??= now) < DEFER_S) continue
          }
          const policy = new Trust(s, j.owner_user_id ?? "owner", now, "worker", v => scrub(vault.redact(v, true)))
          try { policy.reserveRun(j, "jobs.run", { prompt: j.prompt }, this.env) }
          catch (e) {
            if (e instanceof Reject) continue
            throw e
          }
          delete j.submission_id
          delete j.lost_lease
          delete j.deferred_at
          if (j.workspace_affinity) homes[j.workspace_affinity] = name
          const lease = { node_id: name, lease_id: crypto.randomUUID(), lease_expires_at: now + ttl }
          Object.assign(j, lease, { status: "running", events: [] })
          this.state.holdNode?.(name)
          if (projects[project]?.max_active_tasks) this.state.hold?.(project)
          const uid = j.owner_user_id ?? "owner"
          const { prompt_snippet } = this.connections("", uid).context(project, true)
          const task: Data = { ...j }
          if (uid !== "owner") task.job_config = workerConfig(userConfig(s, uid), !!n.speed_modes)
          if (!j.bot_id && prompt_snippet) task.prompt_snippet = prompt_snippet
          if (this.get(checkpointKey(uid, scopeId(j)))) task.checkpoint_scope = scopeId(j)
          return json({ ...lease, task })
        }
      return json({ task: null })
    }
    const job = own.find((j) => j.lease_id === d.lease_id) ?? all.find((j) => acceptsLate(j, name, d, now))
    if (!job) return fail(409)
    valid(["review", "needs_human", "blocked", "waiting", "completed"].includes(d.status))
    if (d.status === "needs_human") {
      const q = d.human_question ?? d.needs_human
      d.human_question = typeof q === "string" ? { question: q } : q
      valid(d.human_question.question.trim() && strings(d.human_question.options ?? []))
    }
    if ("pr_url" in d)
      valid(typeof d.pr_url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(d.pr_url))
    const policy = new Trust(s, job.owner_user_id ?? "owner", now, "worker")
    policy.reportTools(job, d.events, job.events)
    for (const k of "status patch pr_url branch pr_error report tasks human_question error events attempts duration_s routing_reason".split(
      " ",
    ))
      if (k in d) job[k] = d[k]
    // What ran, kept apart from the job's own pick so that a retry still honors the pick.
    job.result_provider = d.provider
    job.result_model = d.model ?? null
    if (job.pr_url && !job.pr && !job.pr_unlinked) Object.assign(job, { pr: job.pr_url, merge_status: job.merge_status ?? "open" })
    job.resolved = d.resolved && typeof d.resolved === "object" ? Object.fromEntries(
      ["provider", "model", "family", "speed", "speed_mode", "work_type"].filter((k) => k in d.resolved)
        .map((k) => [k, String(d.resolved[k]).slice(0, 200)])) : null
    ensureReview(job)
    policy.finishRun(job, d)
    autoLearnFromJob(this, job)
    release(job)
    return json({ ok: true })
  }
}
