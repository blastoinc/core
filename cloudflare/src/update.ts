import { allows, ask, decide, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import type { ComponentStore } from "./component_updates"
import { hash } from "./auth"
import { isRequestEffectPause, RequestEffectChanged } from "./db/request_effects"
import { Conflict, StorageUnavailable } from "./db/store"
import { t } from "./i18n"
import type { Language } from "./languages"
import type { Fleet } from "./fleet"
import type { Env } from "./index"

type Data = Record<string, any>
export type UpdateRead = <T>(step: string, digest: string, perform: () => Promise<T>) => Promise<T>

// Keep in step with blasto_node.__version__ (checked by the Python tests).
export const VERSION = "0.2.5"
const UPSTREAM = "blastoinc/core"

interface Release {
  current_version: string
  latest_version: string | null
  update_available: boolean
  release_url: string | null
  method: "workflow" | "deploy_hook" | null
  message?: string
  error?: string
}

type CachedRelease = { release: Release; expires: number }
// A database request only keeps its Updater for one attempt. Share completed release lookups
// within its deployment and check the current credential before reusing them.
const deploymentReleases = new WeakMap<Env, CachedRelease & { key: string }>()

interface Job {
  revision?: string
  deployment_id?: string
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
type DispatchReply = { status?: number; after?: number; no_token?: true }
type DispatchChange = Partial<Pick<Job, "state" | "after" | "value">> & { key: Parameters<typeof t>[0] }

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
  private cached?: CachedRelease

  constructor(private env: Env, private fleet: Fleet, private read?: UpdateRead,
    private storage?: ComponentStore, private connectedToken?: () => string | undefined) {}

  private async observe<T>(step: string, inputs: unknown[], perform: () => Promise<T>) {
    return this.read ? this.read("update-" + step, await hash(JSON.stringify(inputs)), perform) : perform()
  }

  async handle(url: URL, method: string, admin: boolean, lang: Language = "en") {
    if (!admin) return json({ error: t("rejected", lang) }, 401)
    const route = ask("updateRoute", method + " " + url.pathname)
    if (route === "check")
      return json(await this.check(url.searchParams.has("refresh"), lang))
    if (route === "status") return json(await this.status(lang))
    if (route === "start") return this.start(lang)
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
    return this.connectedToken ? this.connectedToken() : this.fleet.connections().github("default")?.env.GITHUB_TOKEN
  }

  /** Prefer the dedicated read-only releases secret, then the connected GitHub token. */
  private get releasesToken(): string | undefined {
    const dedicated = this.env.CORE_RELEASES_TOKEN?.trim()
    return dedicated || this.token
  }

  private async check(refresh: boolean, lang: Language = "en") {
    if (!refresh && this.cached && this.cached.expires > Date.now()) return this.localize(this.cached.release, lang)
    const release: Release = {
      current_version: VERSION, latest_version: null, update_available: false, release_url: null, method: this.method,
    }
    let cacheKey: string | undefined
    try {
      const path = UPSTREAM + "/releases/latest", token = this.releasesToken
      if (this.read) {
        cacheKey = await hash(JSON.stringify([release.method, token]))
        const cached = deploymentReleases.get(this.env)
        if (!refresh && cached?.key === cacheKey && cached.expires > Date.now()) return this.localize(cached.release, lang)
      }
      // blastoinc/core is private. An unauthenticated retry hits GitHub's shared
      // Worker rate limit (403) or a private-repo 404, so require a usable token.
      if (!token) release.error = t("release_token_missing")
      else {
        const { status, tag } = await this.observe("release", [path, token], async () => {
          const result = await github(path, token)
          const found = decide("releaseReply", { status: result.status }) === "found"
          return { status: result.status, tag: found ? String((await result.json<Data>()).tag_name) : "" }
        })
        let reported = status, reply = decide("releaseReply", { status })
        if (reply === "look") {
          reported = await this.observe("repository", [UPSTREAM, token], async () => (await github(UPSTREAM, token)).status)
          reply = decide("releaseReply", { status, repo_status: reported })
        }
        if (reply === "denied") release.error = t("release_token_denied")
        else if (reply === "none") release.message = t("no_releases")
        else if (reply !== "found") release.error = t("release_error") + " (HTTP " + reported + ")"
        else {
          release.latest_version = tag.replace(/^v/, "")
          release.update_available = allows("releaseNewer", { latest: tag, current: VERSION })
          release.release_url = "https://github.com/" + UPSTREAM + "/releases/tag/" + encodeURIComponent(tag)
        }
      }
    } catch (e) {
      // A policy runtime failure is a service failure, not a release lookup error.
      if (isBlastoRuntimeError(e) || isRequestEffectPause(e) || e instanceof RequestEffectChanged) throw e
      release.error = t("release_error")
    }
    // Jitter keeps dashboards that started together from checking GitHub together.
    const cached = { release, expires: Date.now() + (release.error ? 60000 : 3600000) * (1 + Math.random() / 4) }
    if (!this.read) this.cached = cached
    else if (cacheKey !== undefined) deploymentReleases.set(this.env, { ...cached, key: cacheKey })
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

  private async save(job: Job, change: Partial<Job> = {}) {
    if (this.storage?.compareAndPut) {
      const next = { ...job, ...change, revision: crypto.randomUUID() }
      await this.storage.compareAndPut("update", job.revision, next)
      Object.assign(job, next)
    } else {
      Object.assign(job, change)
      if (job.revision) job.revision = crypto.randomUUID()
      this.fleet.put("update", job)
    }
  }

  private async start(lang: Language) {
    const { update_available, method } = await this.check(true)
    if (!method) return json({ error: t("deploy_config", lang) }, 400)
    await this.status() // settles a finished or abandoned deployment
    const previous: Job | null = this.storage ? await this.storage.get("update") : this.fleet.get("update")
    // The Durable Object checks and saves synchronously. The database guards the saved revision.
    if (!update_available || previous?.state === "running")
      return json({ error: t("already_up_to_date_or", lang) }, 409)
    const job: Job = {
      revision: previous?.revision, state: "running", ...notice("deploy_start"), method, from: VERSION, started: Date.now(), after: null,
      ...(this.storage && { deployment_id: crypto.randomUUID() }),
    }
    await this.save(job)
    let reply: DispatchReply | undefined
    try {
      reply = method === "workflow" ? await this.dispatch(job) : await this.callHook()
    } catch (e) {
      if (isBlastoRuntimeError(e) || e instanceof Conflict || e instanceof StorageUnavailable) throw e
    }
    const result = verdict<DispatchChange | null>("deployDispatchOutcome", { method, database: !!this.storage, prepared: !!reply, ...reply })
    const change = result ? { ...result, ...notice(result.key, result.value) } : undefined
    return json(this.report(await this.acknowledge(job, change), lang))
  }

  private async acknowledge(job: Job, change?: Partial<Job>) {
    let conflict: Conflict | undefined
    if (change) {
      try {
        await this.save(job, change)
        return job
      } catch (error) {
        if (!this.storage || !(error instanceof Conflict)) throw error
        conflict = error
      }
    }
    // Workflow progress is saved before dispatch. A poll can already have attached a run or settled it.
    const latest: Job | undefined = await this.storage?.get("update")
    const outcome = decide("deployAcknowledgment", { conflict: !!conflict, same_revision: latest?.revision === job.revision,
      same_deployment: !!latest && latest.deployment_id === job.deployment_id })
    if (outcome === "conflict") throw conflict ?? new Conflict("revision")
    return outcome === "latest" && latest ? latest : job
  }

  private workflow() {
    const repo = this.repo ?? ""
    const file = this.env.CORE_UPDATE_WORKFLOW || this.env.FOREMAN_UPDATE_WORKFLOW || "deploy-cloudflare.yml"
    if (!allows("updateWorkflow", { repo, file })) throw Error("invalid")
    return { repo, path: repo + "/actions/workflows/" + file }
  }

  private async runs(): Promise<Data[]> {
    const res = await github(this.workflow().path + "/runs?event=workflow_dispatch&per_page=20", this.token)
    if (!res.ok) throw Error("runs")
    return (await res.json<Data>()).workflow_runs
  }

  private async sendDeployment(perform: () => Promise<Response>) {
    try { return (await perform()).status }
    catch { return undefined }
  }

  private async dispatch(job: Job): Promise<DispatchReply> {
    if (!this.token) return { no_token: true }
    const path = this.workflow().path + "/dispatches"
    const after = Math.max(0, ...(await this.runs()).map((run) => run.id))
    const ref = this.env.CORE_UPDATE_REF || this.env.FOREMAN_UPDATE_REF || "main"
    if (this.storage) await this.save(job, { after, ...notice("deploy_wait") })
    const token = this.token
    return { after, status: await this.sendDeployment(() => github(path, token, { ref })) }
  }

  private async callHook(): Promise<DispatchReply> {
    const url = new URL(this.hook!)
    if (url.protocol !== "https:") throw Error("invalid")
    return { status: await this.sendDeployment(() => fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000) })) }
  }

  private report({ state, message, key, value = "", run_url }: Job, lang: Language) {
    if (key) message = t(key, lang, { value, version: value })
    return { state, message, run_url: run_url ?? null, current_version: VERSION }
  }

  private async status(lang: Language = "en") {
    const job: Job | null = this.storage ? await this.storage.get("update") : this.fleet.get("update")
    if (!job) return { state: "idle", message: "", run_url: null, current_version: VERSION }
    if (job.state === "running") {
      const state = decide("deployState", { version: VERSION, from: job.from, age: Date.now() - job.started,
        method: job.method, dispatched: job.after !== null })
      if (state === "succeeded") await this.save(job, { state: "succeeded", ...notice("now_running", VERSION) })
      else if (state === "timeout")
        await this.save(job, { state: "failed", ...notice("deploy_timeout", VERSION) })
      else if (state === "poll") await this.poll(job)
    }
    return this.report(job, lang)
  }

  /** Follow the workflow run we dispatched: the first one newer than those seen before. */
  private async poll(job: Job) {
    let run: Data | undefined
    try {
      const runs = await this.observe("workflow", [this.workflow().path, this.token, job.started, job.after, job.run_id], async () =>
        (await this.runs()).map(({ id, status, conclusion, updated_at }) => ({ id, status, conclusion, updated_at })))
      const found = runs.filter((r) => (job.run_id ? r.id === job.run_id : r.id > job.after!))
      run = found.sort((a, b) => a.id - b.id)[0]
    } catch (e) {
      if (isBlastoRuntimeError(e) || isRequestEffectPause(e) || e instanceof RequestEffectChanged) throw e
      return // try again on the next poll
    }
    if (!run) return
    if (!job.run_id)
      await this.save(job, {
        run_id: run.id, run_url: "https://github.com/" + this.workflow().repo + "/actions/runs/" + run.id,
      })
    const state = decide("deployRun", { status: run.status, conclusion: run.conclusion, age: Date.now() - Date.parse(run.updated_at) })
    if (state === "running") Object.assign(job, notice("deploy_status", String(run.status).replaceAll("_", " ")))
    else if (state === "failed")
      await this.save(job, { state: "failed", ...notice("deploy_end", String(run.conclusion).replaceAll("_", " ")) })
    else if (state === "stale")
      await this.save(job, { state: "failed", ...notice("deploy_old", VERSION) })
    else Object.assign(job, notice("deploy_rollout"))
  }
}
