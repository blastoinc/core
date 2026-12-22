import type { Fleet } from "./fleet"
import type { Env } from "./index"

type Data = Record<string, any>

// Keep in step with agent_foreman.__version__ (checked by the Python tests).
export const VERSION = "0.2.4"
const UPSTREAM = "blasto333/agent-foreman"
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
    Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "agent-foreman",
  }
  if (token) headers.Authorization = "Bearer " + token
  return fetch("https://api.github.com/repos/" + path, {
    method: body ? "POST" : "GET", redirect: "manual", headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } })

/** Checks for releases and redeploys this Worker. Errors never include the token or hook URL. */
export class Updater {
  private cached?: { expires: number; release: Release }

  constructor(private env: Env, private fleet: Fleet) {}

  async handle(url: URL, method: string, admin: boolean) {
    if (!admin) return json({ error: "Request rejected" }, 401)
    if (method === "GET" && url.pathname === "/api/update/check")
      return json(await this.check(url.searchParams.has("refresh")))
    if (method === "GET" && url.pathname === "/api/update/status") return json(await this.status())
    if (method === "POST" && url.pathname === "/api/update") return this.start()
    return json({ error: "Not found" }, 404)
  }

  private get method(): Release["method"] {
    return this.env.FOREMAN_UPDATE_REPO ? "workflow" : this.env.FOREMAN_DEPLOY_HOOK_URL ? "deploy_hook" : null
  }

  private get token(): string | undefined {
    return this.fleet.connections().github("default")?.env.GITHUB_TOKEN
  }

  private async check(refresh: boolean) {
    if (!refresh && this.cached && this.cached.expires > Date.now()) return this.cached.release
    const release: Release = {
      current_version: VERSION, latest_version: null, update_available: false, release_url: null, method: this.method,
    }
    try {
      const path = UPSTREAM + "/releases/latest", token = this.token
      // Anonymous requests share a rate limit with other Workers, so prefer the connected account.
      let res = await github(path, token)
      if (token && [401, 403].includes(res.status)) res = await github(path)
      if (res.status === 404) release.message = "No releases published yet"
      else if (!res.ok) release.error = "Could not check GitHub for releases (HTTP " + res.status + ")"
      else {
        const tag = String((await res.json<Data>()).tag_name)
        release.latest_version = tag.replace(/^v/, "")
        release.update_available = newer(tag, VERSION)
        release.release_url = "https://github.com/" + UPSTREAM + "/releases/tag/" + encodeURIComponent(tag)
      }
    } catch {
      release.error = "Could not check GitHub for releases"
    }
    this.cached = { release, expires: Date.now() + (release.error ? 60000 : 3600000) }
    return release
  }

  private save(job: Job, change: Partial<Job> = {}) {
    this.fleet.put("update", Object.assign(job, change))
  }

  private async start() {
    const { update_available, method } = await this.check(true)
    if (!method) return json({ error: "Set FOREMAN_UPDATE_REPO or FOREMAN_DEPLOY_HOOK_URL first" }, 400)
    await this.status() // settles a finished or abandoned deployment
    // No await between this check and the save, so concurrent requests cannot both deploy.
    if (!update_available || this.fleet.get("update")?.state === "running")
      return json({ error: "Already up to date, or an update is running" }, 409)
    const job: Job = {
      state: "running", message: "Starting deployment", method, from: VERSION, started: Date.now(), after: null,
    }
    this.save(job)
    try {
      this.save(job, method === "workflow" ? await this.dispatch() : await this.callHook())
    } catch {
      this.save(job, { state: "failed", message: "Could not start the deployment. Check the update settings." })
    }
    return json(this.report(job))
  }

  private workflow() {
    const repo = this.env.FOREMAN_UPDATE_REPO ?? "", file = this.env.FOREMAN_UPDATE_WORKFLOW || "deploy-cloudflare.yml"
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes("..") || !/^[\w-][\w.-]*$/.test(file)) throw Error("invalid")
    return { repo, path: repo + "/actions/workflows/" + file }
  }

  private async runs(): Promise<Data[]> {
    const res = await github(this.workflow().path + "/runs?event=workflow_dispatch&per_page=20", this.token)
    if (!res.ok) throw Error("runs")
    return (await res.json<Data>()).workflow_runs
  }

  private async dispatch(): Promise<Partial<Job>> {
    if (!this.token) return { state: "failed", message: "Connect GitHub in Settings first" }
    const after = Math.max(0, ...(await this.runs()).map((run) => run.id))
    const ref = this.env.FOREMAN_UPDATE_REF || "main"
    const res = await github(this.workflow().path + "/dispatches", this.token, { ref })
    return res.ok
      ? { after, message: "Waiting for GitHub Actions" }
      : { state: "failed", message: "GitHub rejected the deployment (HTTP " + res.status +
          "). The connected token needs write access to Actions." }
  }

  private async callHook(): Promise<Partial<Job>> {
    const url = new URL(this.env.FOREMAN_DEPLOY_HOOK_URL!)
    if (url.protocol !== "https:") throw Error("invalid")
    const res = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000) })
    return res.ok
      ? { message: "Cloudflare is building the new version" }
      : { state: "failed", message: "The deploy hook was rejected (HTTP " + res.status + ")" }
  }

  private report({ state, message, run_url }: Pick<Job, "state" | "message" | "run_url">) {
    return { state, message, run_url: run_url ?? null, current_version: VERSION }
  }

  private async status() {
    const job: Job | null = this.fleet.get("update")
    if (!job) return { state: "idle", message: "", run_url: null, current_version: VERSION }
    if (job.state === "running") {
      if (VERSION !== job.from) this.save(job, { state: "succeeded", message: "Now running " + VERSION })
      else if (Date.now() - job.started > DEPLOY_LIMIT)
        this.save(job, { state: "failed", message: "Still running " + VERSION +
          " after 20 minutes. Check the deployment, and that its repository contains the new release." })
      else if (job.method === "workflow" && job.after !== null) await this.poll(job)
    }
    return this.report(job)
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
    if (run.status !== "completed") job.message = "Deployment " + String(run.status).replaceAll("_", " ")
    else if (run.conclusion !== "success")
      this.save(job, { state: "failed", message: "Deployment ended with " + String(run.conclusion).replaceAll("_", " ") })
    else if (Date.now() - Date.parse(run.updated_at) > ROLLOUT_LIMIT)
      this.save(job, { state: "failed", message: "Deployed, but still running " + VERSION +
        ". Sync the deployment repository with the new release and try again." })
    else job.message = "Deployed, waiting for the new version"
  }
}
