import { seal, unseal } from "./vault"
import type { Language } from "./languages"
import { t } from "./i18n"
import { info } from "./remote_desktop"
import { API } from "./component_updates"
import { autoLearnFromJob } from "./system_context"
import type { Notify } from "./email"
import { tenantRoute } from "./tenants"
import * as updates from "./worker_updates"
import { metadata, failure } from "./contract"
import { heartbeat, recoverOfflineWorkers } from "./health"
import { scopeId } from "./state_sync"
import * as vcs from "./vcs"
import { advertisement, matches, registry } from "./toolchains"
import { WorkspaceManager } from "./workspaces"
import type { Env } from "./index"
import { equal, hash, cookie, session, setCookie, legacyGithub, type Owner } from "./auth"
import { Connections, definition, oauthClient, options, publicCatalog } from "./connections"
import { authorize, continueWithPost, exchange, exchangeGrant } from "./oauth"
import { sessionLoads, versioned } from "./browser"
import { WORK_TYPES, candidates, resolveRoute, isPaid, isRouted, meets, nodeStatus, requirements, selectWorker, workerReport } from "./routing"
import { taskTitle } from "./titles"
import { resolveVoice, updateVoice } from "./voice"
import { ensureReview, updateReviews, type ReviewJob } from "./review"

type Data = Record<string, any>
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
  coordinator: { auto_pr: false, auto_merge: false },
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
  { id, name, repos, primary_repo, tasks_url = null, max_active_tasks = null, provider = null, model = null }: Data,
  created_at = new Date().toISOString(),
) {
  valid(validPick(provider, model))
  valid(max_active_tasks === null || positive(max_active_tasks))
  valid(safe(id) && typeof name === "string" && name.trim() && Array.isArray(repos) && repos.every(repository))
  primary_repo ??= repos[0] ?? null
  valid(repos.includes(primary_repo) || (id === "default" && !repos.length && primary_repo === null))
  if (tasks_url !== null) {
    const url = new URL(tasks_url)
    valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
  }
  return { id, name, repos, primary_repo, tasks_url, max_active_tasks, created_at, provider, model }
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
function validate(c: Data) {
  JSON.stringify(c, (k, v) => {
    if (k === "api_key_env" && typeof v === "string" && /^[A-Za-z_]\w*$/.test(v)) return v
    valid(!/apikey|token|secret|password|authorization|privatekey/i.test(k.replace(/[^a-z]/gi, "")))
    return v
  })
  valid(
    Object.keys(c).every((k) =>
      "allow_paid_fallback providers routes default_providers default_fallback policy max_jobs timeout_s stream_concurrency coordinator planner_provider quota_cooldown_s rate_limit_cooldown_s router voice_models"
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
    Array.isArray(c.routes ?? []) && strings(c.default_fallback ?? []) && strings(c.default_providers ?? []),
  )
  valid(Object.values<number>(c.stream_concurrency ?? {}).every(positive))
  for (const [name, p] of Object.entries<Data>(c.providers)) {
    valid(
      safe(name) &&
        ["codex", "claude", "grok", "gemini_cli", "openrouter", "ollama", "openai_compatible"].includes(p.type ?? name) &&
        ["included", "free", "paid"].includes(p.cost ?? "included") &&
        Number.isInteger(p.priority ?? 0) &&
        (Number.isInteger(p.fallback_order) || (strings(p.fallback_order ?? []) &&
          (p.fallback_order ?? []).every((n: string) => Object.hasOwn(c.providers, n)))) &&
        positive(p.max_concurrency ?? 1) &&
        (p.weight ?? 1) > 0,
    )
    valid(typeof (p.included_only ?? true) === "boolean")
    if ((p.type ?? name) === "openai_compatible") valid(!!p.options?.base_url)
    if (p.options?.base_url !== undefined) {
      const url = new URL(p.options.base_url)
      valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash)
    }
    valid(Object.entries(p.options?.headers ?? {}).every(([k,v]) =>
      typeof v === "string" && !/cookie|authorization|api[-_]?key|token/i.test(k)))
    const chat = ["base_url", "api_key_env", "headers", "timeout"]
    const options: Data = {
      gemini_cli: [], ollama: chat, openrouter: chat, openai_compatible: chat,
      codex: ["stream_json", "reasoning_effort", "service_tier", "sandbox"],
      claude: ["stream_json", "effort", "permission_mode"],
      grok: [],
    }
    valid(
      typeof (p.model ?? "") === "string" &&
        typeof (p.options ?? {}) === "object" &&
        Object.keys(p.options ?? {}).every((k) => k === "tier_models" || options[p.type ?? name].includes(k)),
    )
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
    { providers: c.default_providers ?? Object.keys(c.providers), fallback: c.default_fallback },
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
  if (j.status === "running") j.status = "waiting"
}
async function githubApi(path: string, token: string, body?: Data) {
  const result = await fetch("https://api.github.com/" + path, {
    method: body ? "PUT" : "GET", redirect: "manual",
    headers: { Authorization: "Bearer " + token, "User-Agent": "agent-foreman", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  valid(result.ok)
  return result.json<Data>()
}

export class Fleet {
  constructor(
    private sql: SqlStorage,
    private env: Env,
    private ctx: DurableObjectState,
  ) {
    this.ready = !!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credentials'").toArray().length
  }

  private cached: Connections["accounts"] = []

  async loadConnections() {
    const saved = this.get("connections")
    if (!saved) return
    if (Array.isArray(saved)) this.cached = saved
    else this.cached = await unseal(saved, saved.local ? this.get("local_key") : this.env.BLASTO_CONNECTOR_KEY)
  }

  private ready: boolean

  // Cold GETs (including signIn RPC) must work without creating schema.
  initialize() {
    if (this.ready) return
    this.sql.exec("CREATE TABLE IF NOT EXISTS fleet (part INTEGER PRIMARY KEY, data TEXT)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, data TEXT)")
    this.ready = true
  }

  // Volatile node liveness and live job output stay in memory; SQLite is updated at most once a minute.
  private live = new Map<string, Data>()
  private liveJobs = new Map<string, Data>()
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
  get(id: string) {
    if (!this.ready) return null
    return JSON.parse(
      String(this.sql.exec("SELECT data FROM credentials WHERE id=?", id).toArray()[0]?.data ?? "null"),
    )
  }
  put(id: string, value: unknown) {
    this.sql.exec("INSERT OR REPLACE INTO credentials VALUES (?,?)", id, JSON.stringify(value))
  }

  connections(nodeToken = "") {
    const values = Object.entries(this.env).filter(([name, value]) =>
      typeof value === "string" && (name.endsWith("_SECRET") || name === "FOREMAN_API_TOKEN" || name === "BLASTO_CONNECTOR_KEY")).map(([, value]) => value)
    return new Connections(structuredClone(this.cached), [nodeToken, ...values, this.githubApp()?.secret ?? ""])
  }

  async refreshOAuth(origin: string) {
    const vault = this.connections()
    const before = new Map(vault.accounts.map(a => [a.id, a.oauth?.refresh_token]))
    if (!(await vault.refresh(this.env, origin, this.githubApp()))) return
    // Reload after the network calls so concurrent vault edits survive.
    const latest = this.connections()
    for (const account of latest.accounts) {
      const renewed = vault.accounts.find(a => a.id === account.id)
      if (!renewed?.oauth || account.oauth?.refresh_token !== before.get(account.id)) continue
      const key = definition(account.provider).oauth?.env_var
      if (key) account.env[key] = renewed.oauth.access_token
      account.oauth = renewed.oauth
    }
    await this.saveConnections(latest)
  }

  private async saveConnections(vault: Connections) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const local = !this.env.BLASTO_CONNECTOR_KEY
      if (local && !this.get("local_key")) this.put("local_key",crypto.randomUUID()+crypto.randomUUID())
      const sealed = await seal(vault.accounts, this.env.BLASTO_CONNECTOR_KEY || this.get("local_key"))
      const first = this.get("connections") === null
      this.put("connections", {...sealed, local})
      this.cached = vault.accounts
      // Retire obsolete single-account data on the first successful vault mutation.
      if (first) this.sql.exec("DELETE FROM credentials WHERE id IN ('github','openrouter','oauth','or_flow')")
    })
  }

  private pending(flow: string, url: URL, request: Request) {
    const pending = this.get(flow)
    if (!pending || !url.searchParams.get("code") || pending.expires <= Date.now() ||
        pending.state !== cookie(request, flow) || pending.state !== url.searchParams.get("state")) return
    return pending
  }

  githubApp(): Data | undefined {
    return this.get("gh_app") ?? this.get("owner")?.github
  }

  async connectionRequest(url: URL, request: Request, d: Data, admin: boolean, lang: Language = "en") {
    const fail = reject(lang)
    const { pathname: path, origin } = url, { method } = request
    const oauth = path.match(/^\/api\/connections\/oauth\/(\w+)\/(start|callback)$/)
    if (!admin && oauth?.[2] !== "callback") return fail(401)
    if (oauth) {
      const provider = oauth[1], flow = "connect_" + provider
      const client = oauthClient(this.env, origin, provider, this.githubApp())
      if (!client) return fail(400)
      if (oauth[2] === "start") {
        valid(method === "POST")
        const state = crypto.randomUUID()
        const start = await authorize(client, state)
        const project = url.searchParams.get("project") || d.project || "default"
        valid(safe(project))
        this.put(flow, { state, expires: Date.now() + 600000, verifier: start.verifier, options: options(d), project })
        return Response.json({ url: start.url }, { headers: {
          "Set-Cookie": setCookie(flow, state, 600), "Cache-Control": "no-store",
        } })
      }
      const pending = this.pending(flow, url, request)
      if (!pending) return fail(403)
      if (method === "GET") return continueWithPost()
      valid(method === "POST")
      this.put(flow, null)
      const grant = await exchangeGrant(client, url.searchParams.get("code")!, pending.verifier)
      // Reload after the network call so concurrent account edits survive.
      const vault = this.connections()
      vault.save({ ...pending.options, provider, env: { [client.oauth.env_var]: grant.access_token }, oauth: grant },
        undefined, true)
      await this.saveConnections(vault)
      const project = pending.project === "default" ? "" : "?project=" + encodeURIComponent(pending.project)
      return redirect("/" + project + "#settings", setCookie(flow, "", 0))
    }
    if (method === "GET" && path === "/api/connections/catalog")
      return json({ catalog: publicCatalog(this.env, origin, this.githubApp()) })
    const vault = this.connections()
    if (method === "GET" && path === "/api/connections/context")
      return json(vault.context(url.searchParams.get("project") || "default"))
    const match = path.match(/^\/api\/(connections|secrets)(?:\/([\w-]+))?$/)
    if (!match) return fail(404)
    const id = match[2]
    if (method === "GET" && !id) return json({ [match[1]]: vault.list() })
    if (id && !vault.accounts.some(a => a.id === id)) return fail(404)
    valid(id ? ["PUT", "PATCH", "DELETE"].includes(method) : method === "POST")
    const result = method === "DELETE" ? vault.remove(id) : vault.save(d, id)
    await this.saveConnections(vault)
    return json(result)
  }

  async launch(node: Data, url: URL, token: string) {
    const binding = this.env.FOREMAN_CONTAINER!
    await binding.get(binding.idFromName(node.node_id)).launch({
      FOREMAN_CONTROL_PLANE_URL: url.origin, FOREMAN_WORKER_TOKEN: token, FOREMAN_NODE_ID: node.node_id,
      FOREMAN_LABELS: node.labels.join(","), FOREMAN_PROVIDERS: node.providers.join(","),
      FOREMAN_MAX_JOBS: String(node.max_concurrency), FOREMAN_REPO: node.repo || "",
    })
  }

  private beginLogin(url: URL, id: string) {
    const state = crypto.randomUUID()
    this.put("gh_flow", { state, expires: Date.now() + 600000 })
    const params = new URLSearchParams({ client_id: id, state, redirect_uri: url.origin + "/auth/github/callback" })
    return { target: "https://github.com/login/oauth/authorize?" + params, header: setCookie("gh_flow", state, 600) }
  }

  async vcs(url: URL, method: string, body: Data, pid: string, lang: Language = "en") {
    const fail = reject(lang)
    const project = this.read().s.projects[pid]
    valid(safe(pid) && project)
    const path = url.pathname.slice(9)
    const d: Data = { ...Object.fromEntries(url.searchParams), ...body }
    const key = "vcs:" + pid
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
      bindings[d.product] = target
      this.put(key, bindings)
      return json(bindings)
    }
    const vault = this.connections()
    const account = vault.vcs(pid, target.provider, d.account_id)
    if (!account) return fail(403)
    const token = account.env[target.provider.toUpperCase() + "_TOKEN"]
    return json(vault.redact(await vcs.execute(target.provider, target.repo, token, method, path, d,
      this.env.ORIGIN_API_URL)))
  }

  async github(url: URL, request: Request, d: Data, admin: boolean, notify?: Notify, lang: Language = "en") {
    const fail = reject(lang)
    const owner: Owner | null = this.get("owner")
    const method = request.method
    const browser = url.pathname.startsWith("/auth/")
    const app = browser ? owner?.github : null
    const action = browser
      ? (url.pathname === "/auth/github/login" ? "oauth/start" : "oauth/" + url.pathname.slice(13))
      : url.pathname.slice(12)
    if (browser && (!app || !["oauth/start", "oauth/callback"].includes(action))) return fail(403)
    const flow = browser ? "gh_flow" : "oauth"
    const id: string | undefined = app ? app.id : this.env.GITHUB_CLIENT_ID
    const secret: string | undefined = app ? app.secret : this.env.GITHUB_CLIENT_SECRET
    const oauth_configured = !!(id && secret)
    if (!admin && !browser) return fail(401)
    if (browser) {
      const callback = action === "oauth/callback"
      // GitHub redirects with GET; only the same-origin POST consumes state (keeps GETs read-only).
      if (callback && request.method === "GET") {
        const pending = this.get(flow)
        if (!pending || cookie(request, flow) !== pending.state || pending.expires < Date.now() ||
            !equal(url.searchParams.get("state") ?? "", pending.state)) return fail(403)
        return continueWithPost()
      }
      const redirect_uri = url.origin + (browser ? "/auth/github/callback" : "/api/github/oauth/callback")
      if (action === "oauth/start" && id && secret) {
        if (browser) {
          const { target, header } = this.beginLogin(url, id)
          return redirect(target, header)
        }
        const state =
          crypto.randomUUID() + "." + encodeURIComponent(url.searchParams.get("project") || "default")
        this.put(flow, { state, expires: Date.now() + 600000 })
        return json({
          url:
            "https://github.com/login/oauth/authorize?" +
            new URLSearchParams({ client_id: id, scope: "repo", state, redirect_uri }),
        })
      }
      if (callback || action === "connect") {
        let token = d.token
        if (callback) {
          const pending = this.get(flow)
          if (
            !pending || (browser && cookie(request, flow) !== pending.state) ||
            pending.expires < Date.now() ||
            !equal(url.searchParams.get("state") ?? "", pending.state)
          )
            return fail(403)
          this.put(flow, null)
          const result = await fetch("https://github.com/login/oauth/access_token", {
            method: "POST",
            redirect: "manual",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({
              client_id: id,
              client_secret: secret,
              code: url.searchParams.get("code"),
              redirect_uri,
            }),
          })
          valid(result.ok)
          token = (await result.json<Data>()).access_token
        }
        const { login } = await githubApi("user", token)
        if (browser) {
          if (!owner || !app || login.toLowerCase() !== app.user.toLowerCase() ||
              JSON.stringify(this.get("owner")) !== JSON.stringify(owner)) return fail(403)
          notify?.(owner, "security_alert", "New GitHub login to Blasto Core.")
          return redirect("/", setCookie("foreman", await session(owner), 86400))
        }
      }
      return fail(403)
    }
    valid(method === (action === "pulls/merge" || action === "pulls/link" ? "POST" : "GET"))
    const pid = url.searchParams.get("project") || d.project || "default"
    const { s } = this.read()
    const p = s.projects[pid]
    valid(safe(pid) && p)
    const vault = this.connections()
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
    const link = action === "pulls/link"
    const job = link && s.queues[pid][d.task_id]
    if (link) {
      valid(safe(d.task_id) && job && (job.kind ?? "code") === "code" && ["review", "completed"].includes(job.status))
      if (d.number === null) {
        if (job.pr_url) job.pr_unlinked = true
        for (const k of ["pr", "pr_head", "branch", "pr_title", "merge_status", "merge_commit"]) delete job[k]
        this.write(JSON.stringify(s))
        return json({ ok: true })
      }
    }
    if (!account) return fail(403)
    const token = account.env.GITHUB_TOKEN
    if (action === "repos") {
      const repos = []
      for (let page = 1; page <= 100; page++) {
        const batch = await githubApi("user/repos?per_page=100&page=" + page, token)
        for (const r of batch as any[])
          repos.push({ full_name: r.full_name, private: r.private, html_url: r.html_url })
        if (batch.length < 100) break
      }
      return json(vault.redact(repos))
    }
    const repo = d.repo ?? url.searchParams.get("repo")
    const allowedRepo = (p: Data) => !p.repos.length || p.repos.includes(repo)
    valid(repository(repo) && allowedRepo(p))
    const path = "repos/" + repo + "/pulls"
    if (action === "pulls") return json(vault.redact(await githubApi(path + "?per_page=100", token)))
    valid(positive(d.number))
    const pr = "https://github.com/" + repo + "/pull/" + d.number
    const same = (j: Data) => j.pr?.toLowerCase() === pr.toLowerCase()
    let update: Data, result: Data
    if (link) {
      valid(!job.repo || job.repo === repo)
      if (job.pr && !same(job)) return fail(409)
      const pull = await githubApi(path + "/" + d.number, token)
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
      result = await githubApi(path + "/" + d.number + "/merge", token, { sha: d.sha })
      if (result.merged !== true) return json(vault.redact(result))
      update = { merge_status: "merged", merge_commit: result.sha ?? null, pr_head: d.sha }
    }

    // Other requests can change the queue while GitHub responds.
    const { s: latest } = this.read()
    const jobs = latest.queues[pid]
    if (link) {
      const current = jobs[d.task_id]
      if (!current || !allowedRepo(latest.projects[pid]) || current.pr !== job.pr || current.pr_head !== job.pr_head)
        return fail(409)
      delete current.pr_unlinked
      current.pr = pr
    }
    const linked = Object.values<Data>(jobs).filter(same)
    if (update.merge_status !== "merged" && linked.some(j => j.merge_status === "merged")) return fail(409)
    for (const j of linked) Object.assign(j, update)
    if (linked.length) this.write(JSON.stringify(latest))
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
    const before = !this.ready ? "" : this.sql
      .exec("SELECT data FROM fleet ORDER BY part")
      .toArray()
      .map((x) => x.data)
      .join("")
    const s: Data = before
      ? JSON.parse(before)
      : { nodes: {}, jobs: {}, tokens: {}, config: defaults, config_version: 1, paused: false }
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
    return { before, s }
  }

  snapshot() {
    const { s } = this.read()
    this.restore(s)
    return { state: { projects: s.projects, queues: s.queues }, health: { nodes: s.nodes, events: s.recoveries ?? [] } }
  }

  ownsCheckpoint(token: string, digest: string, scope: string, lease?: string) {
    const { s } = this.read()
    this.restore(s)
    const entry = s.tokens[token.split(".")[0]]
    if (!entry?.node_id || !equal(digest, entry.hash) || s.nodes[entry.node_id]?.revoked) return false
    return Object.values<Data>(s.queues).some(queue => Object.values<Data>(queue).some(j =>
      j.status === "running" && j.node_id === entry.node_id && j.lease_expires_at > Date.now() / 1000 &&
      scopeId(j) === scope && (lease === undefined || j.lease_id === lease)))
  }

  private ttl() {
    return Number(this.env.LEASE_TTL) || 120
  }

  // Online workers, and the worker that last ran each workspace.
  placement() {
    const { s } = this.read()
    this.restore(s)
    const now = Date.now() / 1000
    const nodes = Object.values<Data>(s.nodes).filter((n) => nodeStatus(n, now, this.ttl()) === "online")
    return { nodes, workspaces: (s.workspaceHomes ?? {}) as Record<string, string> }
  }

  projects(): Data {
    return this.read().s.projects
  }

  ensureProject(id: string) {
    valid(safe(id))
    if (id === "default") return
    const { s } = this.read()
    if (!s.projects?.[id]) {
      s.projects[id] = { ...s.projects.default, name: id, id, repos: [], primary_repo: null, tasks_url: null,
        max_active_tasks: null, provider: null, model: null }
      s.queues[id] = {}
      this.write(JSON.stringify(s))
    }
  }

  run(url: URL, method: string, d: Data, admin: boolean, token: string, digest: string, legacy: Data,
    readable: (project: string) => boolean = () => true, current = "owner", ownerName?: string, lang: Language = "en") {
    const { before, s } = this.read()
    this.restore(s)
    const heartbeat = method === "POST" && /^\/api\/nodes\/[\w.-]+\/heartbeat$/.test(url.pathname)
    const name = url.pathname.split("/")[3]
    const updateSnapshot = () => {
      const n = s.nodes[name]
      return JSON.stringify([s.worker_updates, n?.installed_versions, n?.worker_classes, n?.healthy, n?.update_result])
    }
    const previous = heartbeat && updateSnapshot()
    const recovery = s.recoveries?.at(-1)
    const tenant = admin ? tenantRoute(s, method, url.pathname, d, current, ownerName) : undefined
    const response = tenant ?? this.dispatch(s, url, method, d, admin, token, digest, legacy, readable, lang)
    if ((method === "GET" && url.pathname !== "/api/updates/status") || url.pathname === "/api/nodes/secrets") return response
    const changed = heartbeat && previous !== updateSnapshot()
    if (heartbeat && response?.ok && recovery === s.recoveries?.at(-1)) {
      const now = Date.now() / 1000
      const n = s.nodes[name]
      if (n) {
        const { last_heartbeat, provider_metrics, capabilities, telemetry } = n
        const { health, reported, drained, disk_free_pct, ram_pressure_pct, failure_streak } = n
        this.live.set(name, {
          ...advertisement(n), last_heartbeat, provider_metrics, capabilities, telemetry,
          health, reported, drained, disk_free_pct, ram_pressure_pct, failure_streak,
        })
      }
      for (const queue of Object.values<Data>(s.queues ?? {}))
        for (const j of Object.values<Data>(queue))
          if (j.lease_id && j.node_id === name && j.status === "running")
            this.liveJobs.set(j.lease_id, { lease_expires_at: j.lease_expires_at, events: j.events })
      this.flushPending = true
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

  finishCommand(id: string, command: string, result: Data) {
    const { s } = this.read()
    const record = s.workspaces?.[id]?.commands.find((r: Data) => r.id === command)
    if (!record) return
    Object.assign(record, result)
    this.write(JSON.stringify(s))
  }

  private write(after: string) {
    this.sql.exec("DELETE FROM fleet")
    let part = 0
    for (const chunk of after.match(/[\s\S]{1,200000}/gu) ?? [])
      this.sql.exec("INSERT INTO fleet VALUES (?,?)", part++, chunk)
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
  ) {
    const fail = reject(lang)
    const path = url.pathname,
      now = Date.now() / 1000,
      ttl = this.ttl()
    const { nodes, tokens, config: c } = s
    const worker = path.match(/^\/api\/nodes\/([\w.-]+)\/(heartbeat|claim|complete)$/)
    const name = worker?.[1] ?? d.node_id
    const entry = tokens[token.split(".")[0]]
    const register = path === "/api/nodes/register"
    const fetchSecrets = method === "POST" && path === "/api/nodes/secrets"
    if (fetchSecrets || worker || register || (!admin && path === "/api/config" && method === "GET")) {
      if (!entry?.hash || !equal(digest, entry.hash)) return fail(401)
      if (fetchSecrets) {
        const node = nodes[entry.node_id]
        if (!entry.node_id || !node || node.revoked || (name !== undefined && name !== entry.node_id))
          return fail(403)
        // Derive the project from the unique active lease; never trust a caller-supplied project.
        if (!d.task_id && !d.lease_id) return fail(403)
        const projects = Object.entries<Data>(s.queues).flatMap(([project, queue]) =>
          Object.values<Data>(queue).filter(job =>
            job.status === "running" && job.node_id === entry.node_id && job.lease_id && job.lease_expires_at > now &&
            (d.task_id === undefined || d.task_id === job.task_id) &&
            (d.lease_id === undefined || d.lease_id === job.lease_id)).map(() => project))
        if (projects.length !== 1) return fail(403)
        const requested = ["connection_ids", "secret_ids"].filter(k => k in d).map(k => d[k])
        if (!requested.every(strings)) return fail(403)
        const selected = this.connections().selected(projects[0], requested.length ? requested.flat() : undefined)
        if (!selected) return fail(403)
        return json({ env: Object.assign({}, ...selected.map(a => a.env)) })
      }
      if (
        (worker || register) &&
        (!safe(name) || (entry.node_id && entry.node_id !== name) || (worker && !entry.node_id))
      )
        return fail(403)
    } else if (!admin) return fail(401)
    if (admin && /^\/api\/workspaces(\/|$)/.test(path))
      return new WorkspaceManager(s.workspaces ??= {}).handle(url, method, d)
    const { projects, queues } = s
    const vault = this.connections(worker || register ? token : "")
    if (worker || register) d = vault.redact(d, true)
    const visible = (data: unknown) => json(vault.redact(data))
    const pid = url.searchParams.get("project") || d.project || "default"
    const known = (provider: any) => !provider || Object.hasOwn(c.providers, provider)
    if (path === "/api/projects" && method === "POST") {
      const p = project(d)
      valid(known(p.provider))
      if (projects[p.id]) return fail(409)
      projects[p.id] = p
      queues[p.id] = {}
      return json(p)
    }
    const update = path.match(/^\/api\/projects\/([\w.-]+)$/)
    if (update && method === "PUT") {
      const id = update[1]
      valid(safe(id) && projects[id] && Object.keys(d).every(k => ["name","repos","primary_repo","tasks_url","max_active_tasks","provider","model"].includes(k)))
      valid(known(d.provider))
      return json(projects[id] = project({ ...projects[id], ...d }, projects[id].created_at))
    }
    valid(safe(pid) && projects[pid])
    if (path === "/api/projects" && method === "GET")
      return visible({
        projects: Object.values<Data>(projects).filter((p) => readable(p.id)),
        active_project: pid,
        providers: Object.fromEntries(Object.entries<Data>(c.providers).map(([n, p]) =>
          [n, { type: p.type ?? n, model: p.model ?? null }])),
      })
    if (path === "/api/voice-models" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        s.config = { ...c, voice_models: updateVoice(c.voice_models, d) }
        s.config_version++
      }
      return visible(resolveVoice(s.config.voice_models))
    }
    const jobs = queues[pid], scoped = Object.values<Data & ReviewJob>(jobs)
    if (method === "POST" && path === "/api/review") return updateReviews(this.sql, pid, jobs, d)
    const all = Object.values<Data>(queues).flatMap(q => Object.values<Data & ReviewJob>(q))
    const manual = method === "POST" && path.match(/^\/api\/workers\/([\w.-]+)\/recover$/)
    if (manual && (!safe(manual[1]) || !nodes[manual[1]])) return failure(404)
    if (worker?.[2] === "heartbeat") {
      if (now - nodes[name].last_heartbeat >= ttl) recoverOfflineWorkers(s, all, now, ttl, release)
      heartbeat(nodes[name], d, now)
    }
    if (worker?.[2] === "claim") nodes[name].last_heartbeat = now
    const health = recoverOfflineWorkers(s, all, now, ttl, release, manual ? manual[1] : undefined)
    if (manual || (method === "GET" && path === "/api/health/fleet")) return visible({ ...metadata, ...health })
    for (const j of all) {
      // Older completions stored the attempted model in the task's model field.
      if (j.model && !("result_model" in j) && ("result_provider" in j || !j.provider)) {
        j.result_model = j.model
        j.model = null
      }
      j.title ||= taskTitle(j.prompt ?? "", j.task_id)
      if (j.lease_expires_at <= now) release(j)
    }
    const running = all.filter((j) => j.status === "running")
    if (path.startsWith("/api/updates/")) {
      if (method === "GET" && path === "/api/updates/policy" && url.searchParams.get("worker_id"))
        d = { worker_id: url.searchParams.get("worker_id") }
      return updates.api(s, running, now, method, path, d)
    }
    if (path === "/api/config" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        validate(d.config ?? d)
        s.config = d.config ?? d
        s.config_version++
      }
      const { voice_models, ...rest } = s.config
      // Only automatic routing uses voice models, and older workers reject settings they do not know.
      const config = admin || s.config.router?.auto_model_selection ? s.config : rest
      return visible({ config, config_version: s.config_version })
    }
    if (method === "GET" && ["/api/state", "/api/nodes", "/api/workers", "/api/toolchains"].includes(path)) {
      const provider_metrics: Data = { ...legacy.provider_metrics }
      const sessions = sessionLoads(this.get("browser"))
      const listing: Data[] = Object.values<Data>(nodes).map((n) => {
        const age = now - n.last_heartbeat
        for (const [p, m] of Object.entries<Data>(n.provider_metrics ?? {}))
          provider_metrics[n.node_id + "/" + p] = {
            ...m,
            cooldown_remaining_s: Math.max(0, (m.cooldown_remaining_s ?? 0) - age),
          }
        const active_leases = running
          .filter((j) => j.node_id === n.node_id && readable(j.project ?? "default"))
          .map(({ task_id, title, lease_id, lease_expires_at, project = "default" }) =>
            ({ task_id, title: project === pid ? title : undefined, lease_id, lease_expires_at, project }))
        return {
          ...n,
          status: nodeStatus(n, now, ttl),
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
        const synced = legacy.workers.map((w: Data) => ({ ...w, status: nodeStatus(w, now, ttl) }))
        return visible(versioned({ workers: [...listing.map((n) => ({ ...n, worker_id: n.node_id })), ...synced] }))
      }
      const counts: Record<string, number> = { waiting: 0, running: 0, review: 0, needs_human: 0, blocked: 0 }
      const synced = legacy.jobs.filter((j: ReviewJob) => !Object.hasOwn(jobs, j.task_id))
      for (const j of synced) if (Object.hasOwn(counts, j.status)) counts[j.status]++
      for (const j of scoped) {
        ensureReview(j, "fleet/" + pid + "/" + j.task_id)
        counts[j.status] = (counts[j.status] ?? 0) + 1
      }
      return visible({
        ...legacy, ...info, project: pid, counts, capabilities: ["system_context", ...info.capabilities, ...API.capabilities],
        paused: s.paused || legacy.paused,
        nodes: listing,
        provider_metrics,
        max_jobs:
          legacy.max_jobs +
          listing.reduce((a, n) => a + (n.status === "online" ? nodes[n.node_id].max_concurrency : 0), 0),
        jobs: [...synced, ...scoped.map(({ events, patch, report, tasks, ...rest }) =>
          ({ ...rest, resolved: resolved(c, rest) }))],
      })
    }
    const match = path.match(/^\/api\/jobs\/([\w.-]+)(?:\/(answer|append|pause|resume|stop|delete))?$/)
    if (match && Object.hasOwn(jobs, match[1])) {
      const j = jobs[match[1]]
      if (method === "GET") {
        ensureReview(j, "fleet/" + pid + "/" + j.task_id)
        return visible({ ...j, resolved: resolved(c, j) })
      }
      if (method === "POST" && match[2] === "append") {
        const text = d.text.trim()
        valid(text)
        if (j.status !== "waiting") return fail(409)
        j.additions = [...(j.additions ?? []), { text, added_at: new Date().toISOString() }]
        return json({ ok: true })
      }
      valid(method === "POST" && match[2])
      if (match[2] !== "answer") {
        const status = transition(match[2], j.status)
        if (status === "deleted") {
          delete jobs[match[1]]
          return json({ ok: true })
        }
        if (j.status === "needs_human") delete j.human_answer // it was to another question
        release(j) // the worker sees its lease is gone and kills the agent
        Object.assign(j, { status, error: null })
        return json({ ok: true })
      }
      valid(j.status === "needs_human" && d.answer.trim())
      Object.assign(j, { status: "waiting", human_answer: { answer: d.answer } })
      return json({ ok: true })
    }
    if (method !== "POST") return null
    if (path === "/api/control") {
      if (["pause", "resume"].includes(d.action)) s.paused = d.action === "pause"
      return json({ ok: true })
    }
    if (path === "/api/nodes/container") {
      const { name, max_concurrency = 1, labels = [], providers = ["openrouter"] } = d
      valid(safe(name) && positive(max_concurrency) && strings(labels) && strings(providers) && providers.length)
      valid(providers.every((p: string) => safe(p) && ["openrouter", "openai_compatible"].includes(c.providers[p]?.type ?? p)))
      if (nodes[name]) return fail(409)
      const node = nodes[name] = { node_id: name, managed: true, kind: "container", max_concurrency,
        labels, providers, repo: projects[pid].primary_repo, last_heartbeat: 0 }
      if (!this.env.FOREMAN_CONTAINER) return json({ node, status: "setup_required",
        hint: t("container_hint", lang) })
      tokens[d.tid] = { hash: d.hash, node_id: name }
      return json({ node, status: "starting" })
    }
    if (path === "/api/nodes/tokens") {
      tokens[d.tid] = { hash: d.hash }
      const base =
        url.origin +
        (url.searchParams.has("project")
          ? "?project=" + encodeURIComponent(url.searchParams.get("project")!).replaceAll("'", "%27")
          : "")
      return json({
        token_id: d.tid,
        token: d.value,
        join_command: "blasto worker --control-plane '" + base + "' --token " + d.value + " --execute",
      })
    }
    if (path === "/api/tasks/submit") {
      valid(strings(d.labels ?? []) && known(d.provider))
      const { serial = false, depends_on: common = [] } = d
      valid(typeof serial === "boolean" && Array.isArray(common) && common.every(safe))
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
          difficulty = "auto",
          work_type = "auto",
          depends_on: dependencies = [],
        } = raw
        valid(
          safe(id) &&
            prompt.trim() &&
            (raw.title == null || typeof raw.title === "string") &&
            stream.trim() &&
            ["code", "research", "plan"].includes(kind) &&
            ["auto", "low", "medium", "high"].includes(difficulty) &&
            ["auto", ...WORK_TYPES].includes(work_type) &&
            strings(tags) &&
            (role === null || typeof role === "string"),
        )
        const repo = raw.repo ?? (d.repo || projects[pid].primary_repo)
        const { provider, model } = resolvePick(raw, d, projects[pid])
        valid(validPick(provider, model) && known(provider))
        valid((repo === null || repository(repo)) && (!projects[pid].repos.length || projects[pid].repos.includes(repo)))
        valid(Array.isArray(dependencies) && dependencies.every(safe))
        if (jobs[id]) return fail(409)
        const depends_on = new Set([...dependencies, ...common])
        if (serial && task_ids.length) depends_on.add(task_ids[task_ids.length - 1])
        valid(!depends_on.has(id))
        jobs[id] = {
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
          repo, depends_on: [...depends_on], project: pid,
          ...requirements(raw, d),
        }
        task_ids.push(id)
      }
      valid(task_ids.length)
      return json({ task_ids, routes: task_ids.map((task_id) => ({ task_id, ...resolved(c, jobs[task_id]) })) })
    }
    const revoke = path.match(/^\/api\/nodes\/([\w.-]+)\/revoke$/)
    if (revoke) {
      const id = revoke[1]
      valid(Object.hasOwn(nodes, id))
      nodes[id].revoked = true
      for (const k in tokens) if (tokens[k].node_id === id) delete tokens[k]
      for (const j of running) if (j.node_id === id) release(j)
      return json({ ok: true })
    }
    if (worker || register) {
      for (const [key, m] of Object.entries<Data>(d.provider_metrics ?? {}))
        valid(safe(key) && typeof m === "object" && typeof (m.cooldown_remaining_s ?? 0) === "number")
    }
    const report = worker || register ? workerReport(d) : {}
    if (register) {
      if (nodes[name] && !entry.node_id && !nodes[name].revoked) return fail(409)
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
      entry.node_id = name
      if (nodes[name]?.revoked) {
        delete s.worker_updates?.workers[name]
        delete s.worker_updates?.overrides[name]
        delete nodes[name]
      }
      nodes[name] = {
        node_id: name,
        installed_versions: nodes[name]?.installed_versions,
        worker_classes: nodes[name]?.worker_classes,
        healthy: nodes[name]?.healthy,
        update_result: nodes[name]?.update_result,
        managed: nodes[name]?.managed, kind: nodes[name]?.kind,
        hostname,
        version,
        repo,
        labels,
        providers,
        requires_model,
        requires_env,
        max_concurrency,
        provider_metrics,
        ...report,
        ...advertisement(d),
        last_heartbeat: now,
      }
      heartbeat(nodes[name], d, now)
      this.live.delete(name) // buffered heartbeats describe the previous registration
      return json({ ok: true, config_version: s.config_version })
    }
    if (!worker) return null
    const n = nodes[name]
    n.last_heartbeat = now
    Object.assign(n, report)
    if (d.provider_metrics) n.provider_metrics = d.provider_metrics
    const own = running.filter((j) => j.node_id === name)
    if (worker[2] === "heartbeat") {
      Object.assign(n, advertisement(d))
      for (const j of own)
        if ((d.lease_ids ?? [d.lease_id]).includes(j.lease_id)) {
          j.lease_expires_at = now + ttl
          j.events = (d.streams?.[j.lease_id] ?? j.events).slice(-100)
        }
      return json({
        ok: true,
        config_version: s.config_version,
        paused: s.paused,
        revoked: false,
        ttl,
        ...updates.run(s, running, now, "heartbeat", d, name),
        lease_ids: own.map((j) => j.lease_id),
      })
    }
    if (worker[2] === "claim") {
      if (updates.blocked(s, name)) return json({ task: null })
      const voice = voiceSettings(c)
      const full = new Set(Object.values<Data>(projects).filter((p) => p.max_active_tasks &&
        running.filter((j) => (j.project ?? "default") === p.id).length >= p.max_active_tasks).map((p) => p.id))
      const loads = new Map<string, number>()
      for (const j of running) loads.set(j.node_id, (loads.get(j.node_id) ?? 0) + 1)
      const canRun = (n: Data, j: Data) => {
        if (!j.labels.every((l: string) => n.labels.includes(l)) || !meets(n, j)) return false
        if (j.repo && j.repo !== n.repo) return false
        if (Object.keys(j.required_toolchains ?? {}).length &&
            Math.max(loads.get(n.node_id) ?? 0, n.active_workspaces ?? 0) >= (n.workspace_slots ?? n.max_concurrency ?? 1))
          return false
        const { pool } = candidates(c, j)
        return pool.some((name) => {
          const p = c.providers[name]
          if (!p || (n.requires_model?.includes(name) && !(j.provider === name && j.model))) return false
          const needed = n.requires_env?.[name]
          if (needed && !vault.selected(j.project ?? "default")!.some(a => Object.hasOwn(a.env, needed))) return false
          const paid = isPaid(name, p, j, !!c.router?.auto_model_selection, voice)
          return (!paid || (c.allow_paid_fallback && !p.included_only)) &&
            n.providers.includes(name) && !(n.provider_metrics?.[name]?.cooldown_remaining_s > 0)
        })
      }
      if (n.health === "healthy" && !s.paused && own.length < n.max_concurrency)
        for (const j of all) {
          const project = j.project ?? "default"
          if (full.has(project) || j.status !== "waiting") continue
          const queue = queues[project]
          if (j.depends_on?.some((id: string) => !["review", "completed"].includes(queue[id]?.status))) continue
          if (!canRun(n, j)) continue
          const homes = s.workspaceHomes ??= {} // workspace -> the worker that last ran it
          if (isRouted(j)) {
            // Leave the job to a better worker, but not for long in case it is not claiming.
            const ready = Object.values<Data>(nodes).filter((other) =>
              other === n || (nodeStatus(other, now, ttl) === "online" && canRun(other, j)))
            const best = selectWorker(ready, j, loads, homes[j.workspace_affinity])
            if (best !== n && now - (j.deferred_at ??= now) < DEFER_S) continue
          }
          delete j.deferred_at
          if (j.workspace_affinity) homes[j.workspace_affinity] = name
          const lease = { node_id: name, lease_id: crypto.randomUUID(), lease_expires_at: now + ttl }
          Object.assign(j, lease, { status: "running", events: [] })
          const { prompt_snippet } = vault.context(project, true)
          const task = { ...j }
          if (prompt_snippet) task.prompt_snippet = prompt_snippet
          if (this.get("checkpoint:" + scopeId(j))) task.checkpoint_scope = scopeId(j)
          return json({ ...lease, task })
        }
      return json({ task: null })
    }
    const job = own.find((j) => j.lease_id === d.lease_id)
    if (!job) return fail(409)
    valid(["review", "needs_human", "blocked", "waiting", "completed"].includes(d.status))
    if (d.status === "needs_human") {
      const q = d.human_question ?? d.needs_human
      d.human_question = typeof q === "string" ? { question: q } : q
      valid(d.human_question.question.trim() && strings(d.human_question.options ?? []))
    }
    if ("pr_url" in d)
      valid(typeof d.pr_url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(d.pr_url))
    for (const k of "status patch pr_url branch pr_error report tasks human_question error events attempts duration_s routing_reason".split(
      " ",
    ))
      if (k in d) job[k] = d[k]
    // What ran, kept apart from the job's own pick so that a retry still honors the pick.
    job.result_provider = d.provider
    job.result_model = d.model ?? null
    if (job.pr_url && !job.pr && !job.pr_unlinked) Object.assign(job, { pr: job.pr_url, merge_status: job.merge_status ?? "open" })
    job.resolved = d.resolved && typeof d.resolved === "object" ? Object.fromEntries(
      ["provider", "model", "family", "speed", "work_type"].filter((k) => k in d.resolved)
        .map((k) => [k, String(d.resolved[k]).slice(0, 200)])) : null
    ensureReview(job)
    autoLearnFromJob(this, job)
    release(job)
    return json({ ok: true })
  }
}
