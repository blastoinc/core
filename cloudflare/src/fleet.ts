import { type Env, configured, allowed, cookie, session, setCookie } from "./index"
import { taskTitle } from "./titles"
import { ensureReview, updateReviews, type ReviewJob } from "./review"

type Data = Record<string, any>
export const equal = (a: string, b: string) => {
  let diff = a.length ^ b.length
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
export async function hash(token: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("")
}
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
function project(
  { id, name, repos, primary_repo, tasks_url = null, max_active_tasks = null }: Data,
  created_at = new Date().toISOString(),
) {
  valid(max_active_tasks === null || positive(max_active_tasks))
  valid(safe(id) && typeof name === "string" && name.trim() && Array.isArray(repos) && repos.every(repository))
  primary_repo ??= repos[0] ?? null
  valid(repos.includes(primary_repo) || (id === "default" && !repos.length && primary_repo === null))
  if (tasks_url !== null) {
    const url = new URL(tasks_url)
    valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
  }
  return { id, name, repos, primary_repo, tasks_url, max_active_tasks, created_at }
}
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const strings = (a: any) => Array.isArray(a) && a.every((v) => typeof v === "string")
const valid = (condition: unknown) => {
  if (!condition) throw Error("invalid")
}
const fail = (status: number) => Response.json({ error: "Request rejected" }, { status })
const json = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } })
const apiProviders = ["openrouter", "openai_compatible", "workers_ai", "model_server"]
const modelId = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9@_][a-zA-Z0-9@_+./:-]{0,255}$/.test(v) && !v.includes("..")
const accountId = (v: unknown) => typeof v === "string" && /^[\w-]{1,128}$/.test(v)
function permitted(c: Data, name: string, model?: string) {
  const p = c.providers[name]
  if (!p) return false
  const type = p.type ?? name
  const paid = p.cost ? p.cost === "paid" : ["openai_compatible", "workers_ai"].includes(type) ||
    (type === "openrouter" && !p.model?.endsWith(":free"))
  const paidOverride = type === "openrouter" && model && model !== p.model && !model.endsWith(":free")
  return (!paid && !paidOverride) || (c.allow_paid_fallback && !p.included_only)
}

function validate(c: Data) {
  JSON.stringify(c, (k, v) => {
    if (k === "api_key_env" && typeof v === "string" && /^[A-Za-z_]\w*$/.test(v)) return v
    valid(!/apikey|token|secret|password|authorization|privatekey/i.test(k.replace(/[^a-z]/gi, "")))
    return v
  })
  valid(
    Object.keys(c).every((k) =>
      "allow_paid_fallback providers routes default_providers default_fallback policy max_jobs timeout_s stream_concurrency coordinator planner_provider quota_cooldown_s rate_limit_cooldown_s"
        .split(" ")
        .includes(k),
    ),
  )
  valid(typeof (c.allow_paid_fallback ?? false) === "boolean")
  valid(positive(c.max_jobs ?? 4) && Object.keys(c.providers).length && (c.timeout_s ?? 1) > 0)
  valid(!Array.isArray(c.stream_concurrency) && typeof (c.stream_concurrency ?? {}) === "object")
  valid(
    Array.isArray(c.routes ?? []) && strings(c.default_fallback ?? []) && strings(c.default_providers ?? []),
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
        Object.keys(p.options ?? {}).every((k) => options[p.type ?? name].includes(k)),
    )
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
function release(j: Data) {
  delete j.lease_id
  delete j.lease_expires_at
  delete j.node_id
  if (j.status === "running") j.status = "waiting"
}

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

function status(n: Data, now: number, ttl: number) {
  if (n.revoked || n.retry_at > now || (n.role === "model_server" && !n.models.length)) return "offline"
  const age = n.external ? 0 : now - n.last_heartbeat
  return age >= ttl ? "offline" : age > ttl / 2 ? "stale" : "online"
}

// Reserve before a worker contacts the server. The heartbeat may already count these requests.
function modelPool(s: Data, now: number, ttl: number) {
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
    .filter(n => n.role === "model_server" && status(n, now, ttl) === "online" && load(n) < 1)
    .sort((a, b) => load(a) - load(b) || (a.node_id < b.node_id ? -1 : 1))
  return { active, select: (model: string, exclude: string[] = []) =>
    available.find(n => n.models.includes(model) && !exclude.includes(n.node_id)) }
}

function serveModel(s: Data, node: Data, path: string, d: Data, now: number, ttl: number) {
  const { nodes, config: c } = s
  if (path === "/api/nodes/model-release") {
    const r = s.reservations?.[d.reservation_id]
    if (!r || r.worker !== node.node_id) return fail(403)
    if (d.failed) nodes[r.server].retry_at = now + 30
    delete s.reservations[d.reservation_id]
    return json({ ok: true })
  }
  const chat = path === "/api/nodes/workers-ai"
  const type = chat ? "workers_ai" : "model_server"
  if (!node.providers.some((p: string) => Object.hasOwn(c.providers, p) &&
    (c.providers[p].type ?? p) === type && permitted(c, p))) return fail(403)
  valid(modelId(d.model))
  if (chat) {
    valid(Array.isArray(d.messages) && d.messages.length)
    return json({ ok: true })
  }
  valid(strings(d.exclude ?? []))
  const n = modelPool(s, now, ttl).select(d.model, d.exclude ?? [])
  if (!n) return json({ server: null })
  const reservation_id = crypto.randomUUID()
  s.reservations ??= {}
  s.reservations[reservation_id] = { server: n.node_id, worker: node.node_id, started: now, expires: now + 180 }
  const { node_id, endpoint_url, backend } = n
  return json({ server: { node_id, endpoint_url, backend }, reservation_id })
}

export class Fleet {
  constructor(
    private sql: SqlStorage,
    private env: Env,
  ) {
    try {
      if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credentials'").toArray().length) return
      sql.exec("CREATE TABLE IF NOT EXISTS fleet (part INTEGER PRIMARY KEY, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, data TEXT)")
    } catch (e) {
      console.error("fleet schema", String(e))
    }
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
    this.flushed = Date.now() / 1000
    this.live.clear()
    this.liveJobs.clear()
    this.flushPending = false
  }
  private get(id: string) {
    return JSON.parse(
      String(this.sql.exec("SELECT data FROM credentials WHERE id=?", id).toArray()[0]?.data ?? "null"),
    )
  }
  private put(id: string, value: unknown) {
    this.sql.exec("INSERT OR REPLACE INTO credentials VALUES (?,?)", id, JSON.stringify(value))
  }
  private aiCredentials() {
    const { account_id, token } = this.get("workers_ai") ?? {
      account_id: this.env.CLOUDFLARE_ACCOUNT_ID, token: this.env.CLOUDFLARE_API_TOKEN,
    }
    return accountId(account_id) && token ? { account_id, token } : null
  }

  private workersAISettings(s: Data, path: string, method: string, d: Data) {
    if (method === "GET" && path === "/api/workers-ai/status") {
      const ai = this.aiCredentials()
      return json({ connected: !!ai, account_id: ai?.account_id ?? "", token_masked: ai ? "****" : null })
    }
    valid(method === "POST")
    if (path === "/api/workers-ai/connect") {
      const account_id = d.account_id.trim(), token = d.token.trim()
      valid(accountId(account_id) && token && !/\p{C}/u.test(token))
      this.put("workers_ai", { account_id, token })
    } else {
      valid(path === "/api/workers-ai/disconnect")
      this.put("workers_ai", null)
    }
    s.config_version++
    return json({ ok: true })
  }

  // Called after worker authorization, outside the fleet storage transaction.
  async workersAI({ model, messages }: Data) {
    const ai = this.aiCredentials()
    if (!ai) return fail(503)
    const url = "https://api.cloudflare.com/client/v4/accounts/" + ai.account_id + "/ai/v1/chat/completions"
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + ai.token },
        body: JSON.stringify({ model, messages }),
      })
      if (!response.ok) return fail(response.status)
      const result = await response.json<Data>()
      const message = result.choices?.[0]?.message
      if (typeof message?.content !== "string" || JSON.stringify(message).includes(ai.token)) return fail(502)
      return json({ choices: [{ message }] })
    } catch {
      return fail(502)
    }
  }

  async openrouter(url: URL, request: Request, admin: boolean) {
    const action = url.pathname.slice("/api/openrouter/".length)
    const get = request.method === "GET"
    if (action === "oauth/callback" && get) {
      const pending = this.get("or_flow")
      const code = url.searchParams.get("code")
      if (!pending || !code || pending.expires <= Date.now() || pending.state !== cookie(request, "or_flow") ||
        pending.state !== url.searchParams.get("state")) return fail(403)
      this.put("or_flow", null)
      const result = await fetch("https://openrouter.ai/api/v1/auth/keys", {
        method: "POST", redirect: "manual", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, code_verifier: pending.verifier, code_challenge_method: "S256" }),
      })
      const { key } = await result.json<Data>()
      valid(result.ok && typeof key === "string" && key)
      this.put("openrouter", key)
      return redirect("/#settings", setCookie("or_flow", "", 0))
    }
    if (!admin) return fail(401)
    if (action === "status" && get) {
      const connected = !!this.get("openrouter")
      return json({ connected, key_masked: connected ? "sk-or-****" : null })
    }
    if (action === "disconnect" && request.method === "POST") {
      this.put("openrouter", null)
      this.put("or_flow", null)
      return json({ ok: true })
    }
    valid(action === "oauth/start" && get)
    const state = crypto.randomUUID(), verifier = crypto.randomUUID() + crypto.randomUUID()
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    this.put("or_flow", { state, verifier, expires: Date.now() + 600000 })
    const target = "https://openrouter.ai/auth?" + new URLSearchParams({
      callback_url: url.origin + "/api/openrouter/oauth/callback?state=" + state,
      code_challenge: challenge, code_challenge_method: "S256",
    })
    const header = setCookie("or_flow", state, 600)
    return url.searchParams.has("json")
      ? Response.json({ url: target }, { headers: { "Set-Cookie": header, "Cache-Control": "no-store" } })
      : redirect(target, header)
  }

  async launch(node: Data, url: URL, token: string) {
    const binding = this.env.FOREMAN_CONTAINER!
    await binding.get(binding.idFromName(node.node_id)).launch({
      FOREMAN_CONTROL_PLANE_URL: url.origin, FOREMAN_WORKER_TOKEN: token, FOREMAN_NODE_ID: node.node_id,
      FOREMAN_LABELS: node.labels.join(","), FOREMAN_PROVIDERS: node.providers.join(","),
      FOREMAN_MAX_JOBS: String(node.max_concurrency), FOREMAN_REPO: node.repo || "",
      OPENROUTER_API_KEY: this.get("openrouter") || this.env.OPENROUTER_API_KEY || "",
      OPENAI_API_KEY: this.env.OPENAI_API_KEY || "",
    })
  }

  signIn(): { ready: boolean; users: string[] } {
    return { ready: !!this.get("gh_app"), users: Object.values<string>(this.get("gh_users") ?? {}) }
  }

  private beginLogin(url: URL, id: string, link: boolean) {
    const state = crypto.randomUUID()
    this.put("gh_flow", { state, link, expires: Date.now() + 600000 })
    const params = new URLSearchParams({ client_id: id, state, redirect_uri: url.origin + "/auth/github/callback" })
    if (configured(this.env)) params.set("scope", "repo")
    return { target: "https://github.com/login/oauth/authorize?" + params, header: setCookie("gh_flow", state, 600) }
  }

  // Registers a sign-in only GitHub App, links accounts to it, or removes it.
  private async setup(url: URL, request: Request) {
    const action = url.pathname.slice("/auth/github/".length)
    if (action === "app") {
      const pending = this.get("gh_setup"), code = url.searchParams.get("code")
      if (configured(this.env) || request.method !== "GET" || !pending || !code || pending.expires <= Date.now() ||
        pending.state !== cookie(request, "gh_setup") || pending.state !== url.searchParams.get("state")) return fail(403)
      this.put("gh_setup", null)
      const result = await fetch("https://api.github.com/app-manifests/" + encodeURIComponent(code) + "/conversions", {
        method: "POST", redirect: "manual", headers: { Accept: "application/json", "User-Agent": "agent-foreman" },
      })
      valid(result.ok)
      const { client_id, client_secret } = await result.json<Data>()
      valid(client_id && client_secret)
      this.put("gh_app", { id: client_id, secret: client_secret })
      const { target, header } = this.beginLogin(url, client_id, true)
      return redirect(target, header)
    }
    // A browser session cannot add or remove administrators.
    const key = this.env.FOREMAN_API_TOKEN
    if (!key || !equal(request.headers.get("Authorization") ?? "", "Bearer " + key)) return fail(401)
    valid(request.method === "POST" && !configured(this.env))
    if (action === "reset") {
      for (const id of ["gh_app", "gh_users", "gh_setup", "gh_flow"]) this.put(id, null)
      return json({ ok: true })
    }
    const reply = (data: Data, header: string) =>
      Response.json(data, { headers: { "Set-Cookie": header, "Cache-Control": "no-store" } })
    const app = this.get("gh_app")
    if (app) {
      const { target, header } = this.beginLogin(url, app.id, true)
      return reply({ url: target }, header)
    }
    const state = crypto.randomUUID()
    this.put("gh_setup", { state, expires: Date.now() + 600000 })
    return reply({
      action: "https://github.com/settings/apps/new?state=" + state,
      manifest: {
        name: "agent-foreman-" + state.slice(0, 8),
        url: url.origin,
        hook_attributes: { url: url.origin + "/auth/github/hook", active: false },
        redirect_url: url.origin + "/auth/github/app",
        callback_urls: [url.origin + "/auth/github/callback"],
        public: true, // lets teammates authorize it, access still requires linking
        default_permissions: {},
        default_events: [],
      },
    }, setCookie("gh_setup", state, 600))
  }

  async github(url: URL, request: Request, d: Data, admin: boolean) {
    if (["/auth/github/setup", "/auth/github/reset", "/auth/github/app"].includes(url.pathname))
      return this.setup(url, request)
    const method = request.method
    const browser = url.pathname.startsWith("/auth/")
    const app = browser && !configured(this.env) ? this.get("gh_app") : null
    const action = browser
      ? (url.pathname === "/auth/github/login" ? "oauth/start" : "oauth/" + url.pathname.slice(13))
      : url.pathname.slice(12)
    if (browser && (!(configured(this.env) || app) || !["oauth/start", "oauth/callback"].includes(action))) return fail(403)
    const flow = browser ? "gh_flow" : "oauth"
    const id: string | undefined = app ? app.id : this.env.GITHUB_CLIENT_ID
    const secret: string | undefined = app ? app.secret : this.env.GITHUB_CLIENT_SECRET
    const oauth_configured = !!(id && secret)
    const callback = action === "oauth/callback" && oauth_configured
    if (!admin && !callback && !browser) return fail(401)
    valid(method === (["connect", "disconnect", "pulls/merge"].includes(action) ? "POST" : "GET"))
    const stored = this.get("github")
    const api = async (path: string, token: string, body?: Data) => {
      valid(token)
      const res = await fetch("https://api.github.com/" + path, {
        method: body ? "PUT" : "GET",
        redirect: "manual",
        headers: {
          Authorization: "Bearer " + token,
          "User-Agent": "agent-foreman",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      })
      valid(res.ok)
      return res.json<Data>()
    }
    if (action === "status")
      return json({
        connected: !!stored,
        login: stored?.login ?? "",
        auth_mode: stored?.mode ?? null,
        token_masked: stored ? (stored.mode === "oauth" ? "gho_****" : "ghp_****") : null,
        oauth_configured,
        browser_login: configured(this.env),
      })
    if (action === "disconnect") {
      this.put("github", null)
      this.put("oauth", null)
      return json({ ok: true })
    }
    const redirect_uri = url.origin + (browser ? "/auth/github/callback" : "/api/github/oauth/callback")
    if (action === "oauth/start" && id && secret) {
      if (browser) {
        const { target, header } = this.beginLogin(url, id, false)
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
      let token = d.token, link = false
      if (callback) {
        const pending = this.get(flow)
        if (
          !pending || (browser && cookie(request, flow) !== pending.state) ||
          pending.expires < Date.now() ||
          !equal(url.searchParams.get("state") ?? "", pending.state)
        )
          return fail(403)
        this.put(flow, null)
        link = !!pending.link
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
      const { login, id: uid } = await api("user", token)
      if (app) {
        // Match on the numeric ID: a released username can be claimed by someone else.
        const users: Data = this.get("gh_users") ?? {}
        valid(login && uid)
        if (link || Object.hasOwn(users, uid)) this.put("gh_users", { ...users, [uid]: login })
        else if (!allowed(this.env, login)) return redirect("/#unlinked", setCookie(flow, "", 0))
        return redirect("/", setCookie("foreman", await session(this.env, login), 86400))
      }
      if (browser && !allowed(this.env, login)) return fail(403)
      this.put("github", { token, login, mode: callback ? "oauth" : "pat" })
      if (browser) return redirect("/", setCookie("foreman", await session(this.env, login), 86400))
      return callback
        ? Response.redirect(
            url.origin + "/?project=" + encodeURIComponent(url.searchParams.get("project") || "default"),
          )
        : json({ ok: true })
    }
    if (action === "repos") {
      const repos = []
      for (let page = 1; page <= 100; page++) {
        const batch = await api("user/repos?per_page=100&page=" + page, stored.token)
        for (const r of batch as any[])
          repos.push({ full_name: r.full_name, private: r.private, html_url: r.html_url })
        if (batch.length < 100) break
      }
      return json(repos)
    }
    const repo = d.repo ?? url.searchParams.get("repo")
    valid(repository(repo))
    const pid = url.searchParams.get("project") || d.project || "default"
    const p = this.read().s.projects?.[pid]
    valid(safe(pid) && p && (!p.repos.length || p.repos.includes(repo)))
    const path = "repos/" + repo + "/pulls"
    if (action === "pulls") return json(await api(path + "?per_page=100", stored.token))
    valid(action === "pulls/merge" && positive(d.number) && d.sha)
    return json(await api(path + "/" + d.number + "/merge", stored.token, { sha: d.sha }))
  }

  private read() {
    const before = this.sql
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
    return { before, s }
  }

  ensureProject(id: string) {
    valid(safe(id))
    if (id === "default") return
    const { s } = this.read()
    if (!s.projects?.[id]) {
      s.projects[id] = { ...s.projects.default, name: id, id, repos: [], primary_repo: null, tasks_url: null,
        max_active_tasks: null }
      s.queues[id] = {}
      this.write(JSON.stringify(s))
    }
  }

  run(url: URL, method: string, d: Data, admin: boolean, token: string, digest: string, legacy: Data) {
    const { before, s } = this.read()
    this.restore(s)
    const heartbeat = method === "POST" && /^\/api\/nodes\/[\w.-]+\/heartbeat$/.test(url.pathname)
    const response = this.dispatch(s, url, method, d, admin, token, digest, legacy)
    if (heartbeat && response?.ok) {
      const now = Date.now() / 1000
      const name = url.pathname.split("/")[3]
      const n = s.nodes[name]
      if (n) this.live.set(name, { last_heartbeat: n.last_heartbeat, provider_metrics: n.provider_metrics,
        models: n.models, active_requests: n.active_requests })
      for (const queue of Object.values<Data>(s.queues ?? {}))
        for (const j of Object.values<Data>(queue))
          if (j.lease_id && j.node_id === name && j.status === "running")
            this.liveJobs.set(j.lease_id, { lease_expires_at: j.lease_expires_at, events: j.events })
      this.flushPending = true
      if (now - this.flushed < 60) return response
    }
    const flushing = this.flushPending
    // Liveness was restored before dispatch. Applying it again would undo a re-registration.
    const after = JSON.stringify(s)
    if (response?.ok && (before !== after || flushing)) {
      try {
        this.write(after)
        if (flushing) this.flushedOk()
      } catch (e) {
        // Read-only requests still answer when the daily rows-written quota is exhausted.
        if (method !== "GET" && !heartbeat) throw e
        console.error("state write skipped", String(e))
      }
    }
    return response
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
  ) {
    const path = url.pathname,
      now = Date.now() / 1000,
      ttl = Number(this.env.LEASE_TTL) || 120
    const { nodes, tokens, config: c } = s
    const worker = path.match(/^\/api\/nodes\/([\w.-]+)\/(heartbeat|claim|complete)$/)
    const name = worker?.[1] ?? d.node_id
    const entry = tokens[token.split(".")[0]]
    const register = path === "/api/nodes/register"
    const githubToken = path === "/api/nodes/github-token" && method === "GET"
    const modelRequest = method === "POST" &&
      ["/api/nodes/model-route", "/api/nodes/model-release", "/api/nodes/workers-ai"].includes(path)
    const config = !admin && path === "/api/config" && method === "GET"
    if (githubToken || modelRequest || worker || register || config) {
      if (!entry?.hash || !equal(digest, entry.hash)) return fail(401)
      const node = nodes[entry.node_id]
      if (config && (entry.role === "model_server" || node?.role === "model_server")) return fail(403)
      if (githubToken || modelRequest) {
        if (!entry.node_id || !node || node.role === "model_server" || node.revoked || now - node.last_heartbeat >= ttl)
          return fail(403)
        if (modelRequest) return serveModel(s, node, path, d, now, ttl)
        const token = this.get("github")?.token
        return token ? json({ token }) : Response.json({ error: "GitHub is not connected" }, { status: 404 })
      }
      if (
        (worker || register) &&
        (!safe(name) || (entry.node_id && entry.node_id !== name) || (worker && !entry.node_id))
      )
        return fail(403)
    } else if (!admin) return fail(401)
    if (path.startsWith("/api/workers-ai/")) return this.workersAISettings(s, path, method, d)
    const { projects, queues } = s
    const pid = url.searchParams.get("project") || d.project || "default"
    if (path === "/api/projects" && method === "POST") {
      const p = project(d)
      if (projects[p.id]) return fail(409)
      projects[p.id] = p
      queues[p.id] = {}
      return json(p)
    }
    const update = path.match(/^\/api\/projects\/([\w.-]+)$/)
    if (update && method === "PUT") {
      const id = update[1]
      valid(safe(id) && projects[id] && Object.keys(d).every(k =>
        ["name","repos","primary_repo","tasks_url","max_active_tasks"].includes(k)))
      return json(projects[id] = project({ ...projects[id], ...d }, projects[id].created_at))
    }
    valid(safe(pid) && projects[pid])
    if (path === "/api/projects" && method === "GET")
      return json({ projects: Object.values(projects), active_project: pid })
    const jobs = queues[pid], scoped = Object.values<Data & ReviewJob>(jobs)
    if (method === "POST" && path === "/api/review") return updateReviews(this.sql, pid, jobs, d)
    const all = Object.values<Data>(queues).flatMap(q => Object.values<Data & ReviewJob>(q))
    for (const j of all) {
      j.title ||= taskTitle(j.prompt ?? "", j.task_id)
      if (j.lease_expires_at <= now) release(j)
    }
    const running = all.filter((j) => j.status === "running")
    if (path === "/api/config" && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        validate(d.config ?? d)
        s.config = d.config ?? d
        s.config_version++
      }
      return json({ config: s.config, config_version: s.config_version, workers_ai_connected: !!this.aiCredentials() })
    }
    if (method === "GET" && ["/api/state", "/api/nodes"].includes(path)) {
      const provider_metrics: Data = { ...legacy.provider_metrics }
      const models = modelPool(s, now, ttl)
      const listing: Data[] = Object.values<Data>(nodes).map((n) => {
        const age = now - n.last_heartbeat
        for (const [p, m] of Object.entries<Data>(n.provider_metrics ?? {}))
          provider_metrics[n.node_id + "/" + p] = {
            ...m,
            cooldown_remaining_s: Math.max(0, (m.cooldown_remaining_s ?? 0) - age),
          }
        return {
          ...n,
          role: n.role ?? "worker",
          status: status(n, now, ttl),
          active_requests: n.role === "model_server" ? models.active(n) : undefined,
          active_leases: running
            .filter((j) => j.node_id === n.node_id)
            .map(({ task_id, title, lease_id, lease_expires_at, project = "default" }) =>
              ({ task_id, title: project === pid ? title : undefined, lease_id, lease_expires_at, project })),
        }
      })
      if (path === "/api/nodes") return json({ nodes: listing })
      const counts: Record<string, number> = { waiting: 0, running: 0, review: 0, needs_human: 0, blocked: 0 }
      const synced = legacy.jobs.filter((j: ReviewJob) => !Object.hasOwn(jobs, j.task_id))
      for (const j of synced) if (Object.hasOwn(counts, j.status)) counts[j.status]++
      for (const j of scoped) {
        ensureReview(j, "fleet/" + pid + "/" + j.task_id)
        counts[j.status] = (counts[j.status] ?? 0) + 1
      }
      return json({
        ...legacy, project: pid, counts,
        paused: s.paused || legacy.paused,
        nodes: listing,
        provider_metrics,
        max_jobs:
          legacy.max_jobs +
          listing.reduce((a, n) => a + (n.role === "worker" && n.status === "online" ? nodes[n.node_id].max_concurrency : 0), 0),
        jobs: [...synced, ...scoped.map(({ events, patch, report, tasks, ...rest }) => rest)],
      })
    }
    const match = path.match(/^\/api\/jobs\/([\w.-]+)(\/answer|\/append)?$/)
    if (match && Object.hasOwn(jobs, match[1])) {
      const j = jobs[match[1]]
      if (method === "GET") {
        ensureReview(j, "fleet/" + pid + "/" + j.task_id)
        return json(j)
      }
      if (method === "POST" && match[2] === "/append") {
        const text = d.text.trim()
        valid(text)
        if (j.status !== "waiting") return fail(409)
        j.additions = [...(j.additions ?? []), { text, added_at: new Date().toISOString() }]
        return json({ ok: true })
      }
      valid(method === "POST" && match[2] && j.status === "needs_human" && d.answer.trim())
      Object.assign(j, { status: "waiting", human_answer: { answer: d.answer } })
      return json({ ok: true })
    }
    if (method !== "POST") return null
    if (path === "/api/control") {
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
        labels, providers, repo: projects[pid].primary_repo, last_heartbeat: 0 }
      if (!this.env.FOREMAN_CONTAINER) return json({ node, status: "setup_required",
        hint: "Enable the FOREMAN_CONTAINER binding in Cloudflare to launch this worker." })
      tokens[d.tid] = { hash: d.hash, node_id: name }
      return json({ node, status: "starting" })
    }
    if (path === "/api/nodes/tokens") {
      valid(d.role === undefined || ["worker", "model_server"].includes(d.role))
      tokens[d.tid] = { hash: d.hash, role: d.role }
      const base =
        url.origin +
        (url.searchParams.has("project")
          ? "?project=" + encodeURIComponent(url.searchParams.get("project")!).replaceAll("'", "%27")
          : "")
      return json({
        token_id: d.tid,
        token: d.value,
        control_plane: base,
        join_command: d.role === "model_server" ? undefined :
          "agent-foreman worker --control-plane '" + base + "' --token " + d.value + " --execute",
      })
    }
    if (path === "/api/tasks/submit") {
      valid(strings(d.labels ?? []) && (!d.provider || Object.hasOwn(c.providers, d.provider)))
      const { serial = false, depends_on: common = [] } = d
      valid(typeof serial === "boolean" && Array.isArray(common) && common.every(safe))
      if (d.model != null) valid(d.provider && modelId(d.model) && permitted(c, d.provider, d.model))
      const task_ids: string[] = []
      for (const raw of d.tasks ?? [{ id: d.id, prompt: d.spec || d.spec_url || d.prompt, title: d.title, kind: d.kind }]) {
        const {
          id = crypto.randomUUID(),
          prompt,
          kind = "code",
          stream = "DEFAULT",
          tags = [],
          role = null,
          depends_on: dependencies = [],
        } = raw
        valid(
          safe(id) &&
            prompt.trim() &&
            (raw.title == null || typeof raw.title === "string") &&
            stream.trim() &&
            ["code", "research", "plan"].includes(kind) &&
            strings(tags) &&
            (role === null || typeof role === "string"),
        )
        const repo = raw.repo ?? (d.repo || projects[pid].primary_repo)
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
          status: "waiting",
          events: [],
          labels: d.labels ?? [],
          provider: d.provider,
          requested_model: d.model,
          repo, depends_on: [...depends_on], project: pid,
        }
        task_ids.push(id)
      }
      valid(task_ids.length)
      return json({ task_ids })
    }
    const revoke = path.match(/^\/api\/nodes\/([\w.-]+)\/revoke$/)
    if (revoke) {
      const id = revoke[1]
      valid(Object.hasOwn(nodes, id))
      nodes[id].revoked = true
      for (const [k, r] of Object.entries<Data>(s.reservations ?? {}))
        if (r.worker === id || r.server === id) delete s.reservations[k]
      for (const k in tokens) if (tokens[k].node_id === id) delete tokens[k]
      for (const j of running) if (j.node_id === id) release(j)
      return json({ ok: true })
    }
    if (worker || register) {
      for (const [key, m] of Object.entries<Data>(d.provider_metrics ?? {}))
        valid(safe(key) && typeof m === "object" && typeof (m.cooldown_remaining_s ?? 0) === "number")
    }
    if (register) {
      if (nodes[name] && !entry.node_id && !nodes[name].revoked) return fail(409)
      const { role = "worker" } = d
      valid(["worker", "model_server"].includes(role))
      if ((entry.role && entry.role !== role) || (entry.node_id && (nodes[name].role ?? "worker") !== role))
        return fail(403)
      entry.node_id = name
      entry.role = role
      if (role === "model_server") {
        nodes[name] = modelServer(d, now, false)
        return json({ ok: true, config_version: s.config_version })
      }
      const {
        hostname,
        version,
        repo,
        labels = [],
        providers,
        max_concurrency = 1,
        provider_metrics = {},
      } = d
      valid(strings(providers) && strings(labels) && positive(max_concurrency))
      nodes[name] = {
        node_id: name,
        role,
        managed: nodes[name]?.managed, kind: nodes[name]?.kind,
        hostname,
        version,
        repo,
        labels,
        providers,
        max_concurrency,
        provider_metrics,
        last_heartbeat: now,
      }
      return json({ ok: true, config_version: s.config_version })
    }
    if (!worker) return null
    const n = nodes[name]
    if (n.role === "model_server") {
      if (worker[2] === "claim") return json({ task: null })
      if (worker[2] !== "heartbeat") return fail(403)
      Object.assign(n, modelState({ ...n, ...d }), { last_heartbeat: now })
      return json({ ok: true, config_version: s.config_version, paused: s.paused, revoked: false, ttl, lease_ids: [] })
    }
    n.last_heartbeat = now
    if (d.provider_metrics) n.provider_metrics = d.provider_metrics
    const own = running.filter((j) => j.node_id === name)
    if (worker[2] === "heartbeat") {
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
        lease_ids: own.map((j) => j.lease_id),
      })
    }
    if (worker[2] === "claim") {
      const models = modelPool(s, now, ttl)
      const full = new Set(Object.values<Data>(projects).filter((p) => p.max_active_tasks &&
        running.filter((j) => (j.project ?? "default") === p.id).length >= p.max_active_tasks).map((p) => p.id))
      if (!s.paused && own.length < n.max_concurrency)
        for (const j of all) {
          if (full.has(j.project ?? "default")) continue
          if (j.status !== "waiting" || !j.labels.every((l: string) => n.labels.includes(l))) continue
          const queue = queues[j.project ?? "default"]
          if (j.depends_on?.some((id: string) => !["review", "completed"].includes(queue[id]?.status))) continue
          if (j.repo && j.repo !== n.repo) continue
          const rule = c.routes?.find(
            (r: Data) =>
              (!r.stream || r.stream === j.stream) &&
              (!r.role || r.role === j.role) &&
              (!r.tags?.length || r.tags.some((t: string) => j.tags.includes(t))),
          )
          const planner = j.kind === "plan" && c.planner_provider
          const primary = j.provider || planner
            ? [j.provider || planner]
            : rule?.providers ?? c.default_providers ?? Object.keys(c.providers)
          const pool = [...primary]
          if (!j.provider) {
            if (!planner) pool.push(...(rule ? rule.fallback ?? [] : c.default_fallback ?? []))
            for (const name of primary) {
              const order = c.providers[name].fallback_order
              if (Array.isArray(order)) pool.push(...order)
            }
          }
          if (!pool.some((name) => {
            const p = c.providers[name]
            return permitted(c, name, j.requested_model) && n.providers.includes(name) &&
              !(n.provider_metrics?.[name]?.cooldown_remaining_s > 0) &&
              ((p.type ?? name) !== "model_server" || models.select(j.requested_model ?? p.model))
          }))
            continue
          const lease = { node_id: name, lease_id: crypto.randomUUID(), lease_expires_at: now + ttl }
          Object.assign(j, lease, { status: "running", events: [] })
          return json({ ...lease, task: j })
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
    for (const k of "status patch pr_url branch pr_error report tasks human_question error events attempts duration_s model".split(
      " ",
    ))
      if (k in d) job[k] = d[k]
    job.result_provider = d.provider
    ensureReview(job)
    release(job)
    return json({ ok: true })
  }
}
