import { t } from "./i18n"
import type { Language } from "./languages"
import type { Fleet } from "./fleet"
import type { Env } from "./index"

type Data = Record<string, any>

// Keep in step with blasto_node.__version__ (checked by the Python tests).
export const VERSION = "0.2.4"
const UPSTREAM = "blastoinc/core"
const DEPLOY_LIMIT = 20 * 60000 // give up on a deployment after this long
const ROLLOUT_LIMIT = 2 * 60000 // time for a finished deployment to replace this code

interface Release {
  current_version: string
  latest_version: string | null
  update_available: boolean
  release_url: string | null
  method: "workflow" | "deploy_hook" | null
  message?: string
  error?: string
}

interface Job {
  state: "running" | "succeeded" | "failed"
  message: string
  key?: Parameters<typeof t>[0]
  value?: string
  method: Release["method"]
  from: string
  started: number
  after: number | null // newest workflow run before ours, null until dispatched
  run_id?: number
  run_url?: string
}

/** Comparable parts of a plain release version like v1.2.3, else null. */
function parse(version: string) {
  const match = /^v?(\d+(?:\.\d+){0,3})$/.exec(version)
  return match && match[1].split(".").map(Number)
}

function newer(a: string, b: string) {
  const x = parse(a), y = parse(b)
  if (!x || !y) return false
  for (let i = 0; i < 4; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0)
    if (diff) return diff > 0
  }
  return false
}

function github(path: string, token?: string, body?: Data) {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "blasto-node",
  }
  if (token) headers.Authorization = "Bearer " + token
  return fetch("https://api.github.com/repos/" + path, {
    method: body ? "POST" : "GET", redirect: "manual", headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } })

// Keep the English message readable by older deployments sharing this storage.
function notice(key: Parameters<typeof t>[0], value = "") {
  return { key, value, message: t(key, "en", { value, version: value }) }
}

/** Checks for releases and redeploys this Worker. Errors never include the token or hook URL. */
export class Updater {
  private cached?: { expires: number; release: Release }

  constructor(private env: Env, private fleet: Fleet) {}

  async handle(url: URL, method: string, admin: boolean, lang: Language = "en") {
    if (!admin) return json({ error: t("rejected", lang) }, 401)
    if (method === "GET" && url.pathname === "/api/update/check")
      return json(await this.check(url.searchParams.has("refresh"), lang))
    if (method === "GET" && url.pathname === "/api/update/status") return json(await this.status(lang))
    if (method === "POST" && url.pathname === "/api/update") return this.start(lang)
    return json({ error: t("not_found", lang) }, 404)
  }

  private get repo() {
    return this.env.CORE_UPDATE_REPO || this.env.FOREMAN_UPDATE_REPO
  }

  private get hook() {
    return this.env.CORE_DEPLOY_HOOK_URL || this.env.FOREMAN_DEPLOY_HOOK_URL
  }

  private get method(): Release["method"] {
    return this.repo ? "workflow" : this.hook ? "deploy_hook" : null
  }

  private get token(): string | undefined {
    return this.fleet.connections().github("default")?.env.GITHUB_TOKEN
  }

  /** Prefer the dedicated read-only releases secret, then the connected GitHub token. */
  private get releasesToken(): string | undefined {
    const dedicated = this.env.CORE_RELEASES_TOKEN?.trim()
    return dedicated || this.token
  }

  private denied(status: number) {
    return status === 401 || status === 403 || status === 404
  }

  private async check(refresh: boolean, lang: Language = "en") {
    if (!refresh && this.cached && this.cached.expires > Date.now()) return this.localize(this.cached.release, lang)
    const release: Release = {
      current_version: VERSION, latest_version: null, update_available: false, release_url: null, method: this.method,
    }
    try {
      const path = UPSTREAM + "/releases/latest", token = this.releasesToken
      // blastoinc/core is private. An unauthenticated retry hits GitHub's shared
      // Worker rate limit (403) or a private-repo 404, so require a usable token.
      if (!token) release.error = t("release_token_missing")
      else {
        const res = await github(path, token)
        if (res.status === 401 || res.status === 403) release.error = t("release_token_denied")
        else if (res.status === 404) {
          const repo = await github(UPSTREAM, token)
          if (this.denied(repo.status)) release.error = t("release_token_denied")
          else if (!repo.ok) release.error = t("release_error") + " (HTTP " + repo.status + ")"
          else release.message = t("no_releases")
        } else if (!res.ok) release.error = t("release_error") + " (HTTP " + res.status + ")"
        else {
          const tag = String((await res.json<Data>()).tag_name)
          release.latest_version = tag.replace(/^v/, "")
          release.update_available = newer(tag, VERSION)
          release.release_url = "https://github.com/" + UPSTREAM + "/releases/tag/" + encodeURIComponent(tag)
        }
      }
    } catch {
      release.error = t("release_error")
    }
    // Jitter keeps dashboards that started together from checking GitHub together.
    this.cached = { release, expires: Date.now() + (release.error ? 60000 : 3600000) * (1 + Math.random() / 4) }
    return this.localize(release, lang)
  }

  private localize(release: Release, lang: Language) {
    if (release.message) return { ...release, message: t("no_releases", lang) }
    if (release.error) {
      for (const key of ["release_token_missing", "release_token_denied", "release_error"] as const) {
        const english = t(key)
        if (release.error === english || release.error.startsWith(english))
          return { ...release, error: release.error.replace(english, t(key, lang)) }
      }
    }
    return release
  }

  private save(job: Job, change: Partial<Job> = {}) {
    this.fleet.put("update", Object.assign(job, change))
  }

  private async start(lang: Language) {
    const { update_available, method } = await this.check(true)
    if (!method) return json({ error: t("deploy_config", lang) }, 400)
    await this.status() // settles a finished or abandoned deployment
    // No await between this check and the save, so concurrent requests cannot both deploy.
    if (!update_available || this.fleet.get("update")?.state === "running")
      return json({ error: t("already_up_to_date_or", lang) }, 409)
    const job: Job = {
      state: "running", ...notice("deploy_start"), method, from: VERSION, started: Date.now(), after: null,
    }
    this.save(job)
    try {
      this.save(job, method === "workflow" ? await this.dispatch() : await this.callHook())
    } catch {
      this.save(job, { state: "failed", ...notice("deploy_error") })
    }
    return json(this.report(job, lang))
  }

  private workflow() {
    const repo = this.repo ?? ""
    const file = this.env.CORE_UPDATE_WORKFLOW || this.env.FOREMAN_UPDATE_WORKFLOW || "deploy-cloudflare.yml"
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes("..") || !/^[\w-][\w.-]*$/.test(file)) throw Error("invalid")
    return { repo, path: repo + "/actions/workflows/" + file }
  }

  private async runs(): Promise<Data[]> {
    const res = await github(this.workflow().path + "/runs?event=workflow_dispatch&per_page=20", this.token)
    if (!res.ok) throw Error("runs")
    return (await res.json<Data>()).workflow_runs
  }

  private async dispatch(): Promise<Partial<Job>> {
    if (!this.token) return { state: "failed", ...notice("deploy_connect") }
    const after = Math.max(0, ...(await this.runs()).map((run) => run.id))
    const ref = this.env.CORE_UPDATE_REF || this.env.FOREMAN_UPDATE_REF || "main"
    const res = await github(this.workflow().path + "/dispatches", this.token, { ref })
    return res.ok
      ? { after, ...notice("deploy_wait") }
      : { state: "failed", ...notice("deploy_rejected", String(res.status)) }
  }

  private async callHook(): Promise<Partial<Job>> {
    const url = new URL(this.hook!)
    if (url.protocol !== "https:") throw Error("invalid")
    const res = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000) })
    return res.ok
      ? { ...notice("deploy_build") }
      : { state: "failed", ...notice("deploy_hook", String(res.status)) }
  }

  private report({ state, message, key, value = "", run_url }: Job, lang: Language) {
    if (key) message = t(key, lang, { value, version: value })
    return { state, message, run_url: run_url ?? null, current_version: VERSION }
  }

  private async status(lang: Language = "en") {
    const job: Job | null = this.fleet.get("update")
    if (!job) return { state: "idle", message: "", run_url: null, current_version: VERSION }
    if (job.state === "running") {
      if (VERSION !== job.from) this.save(job, { state: "succeeded", ...notice("now_running", VERSION) })
      else if (Date.now() - job.started > DEPLOY_LIMIT)
        this.save(job, { state: "failed", ...notice("deploy_timeout", VERSION) })
      else if (job.method === "workflow" && job.after !== null) await this.poll(job)
    }
    return this.report(job, lang)
  }

  /** Follow the workflow run we dispatched: the first one newer than those seen before. */
  private async poll(job: Job) {
    let run: Data | undefined
    try {
      const found = (await this.runs()).filter((r) => (job.run_id ? r.id === job.run_id : r.id > job.after!))
      run = found.sort((a, b) => a.id - b.id)[0]
    } catch {
      return // try again on the next poll
    }
    if (!run) return
    if (!job.run_id)
      this.save(job, {
        run_id: run.id, run_url: "https://github.com/" + this.workflow().repo + "/actions/runs/" + run.id,
      })
    if (run.status !== "completed") Object.assign(job, notice("deploy_status", String(run.status).replaceAll("_", " ")))
    else if (run.conclusion !== "success")
      this.save(job, { state: "failed", ...notice("deploy_end", String(run.conclusion).replaceAll("_", " ")) })
    else if (Date.now() - Date.parse(run.updated_at) > ROLLOUT_LIMIT)
      this.save(job, { state: "failed", ...notice("deploy_old", VERSION) })
    else Object.assign(job, notice("deploy_rollout"))
  }
}
