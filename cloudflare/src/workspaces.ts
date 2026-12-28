import { allows, ask, holds, verdict, wellFormed } from "./blasto-policy"
import { invoke } from "./blasto-runtime"
import { registry } from "./toolchains"
import { scrub } from "./redaction"

type Data = Record<string, any>

/** Send a command exactly once. Persist its result separately from the executor call. */
export async function executeWorkspaceCommand(record: Data, executor: Fetcher) {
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
  return { ...scrub(result), duration_ms: Date.now() - start }
}
export interface Workspace {
  owner_user_id?: string
  workspace_id: string
  worker_id: string
  project_id: string
  repo_url: string
  branch: string
  path: string
  status: "active" | "archived"
  toolchains: string[]
  env_allowlist: string[]
  backend: "local" | "container" | "cloudflare_sandbox"
  sandbox: { image: string, mount_workspace: boolean, network_mode: string, cpu: number, memory: string }
  ttl_seconds: number
  created_at: number
  last_used_at: number
  commands: Data[]
  snapshot?: Data[]
}

export function sanitizeEnv(env: Record<string, string>, allowlist: string[] = []) {
  const names = Object.keys(env).filter(k => typeof env[k] === "string"), kept: string[] = []
  for (let i = 0; i < names.length; i += 200)
    kept.push(...verdict<string[]>("workspaceEnv", { names: names.slice(i, i + 200), allowed: allowlist }))
  return Object.fromEntries(kept.map(k => [k, env[k]]))
}

// The executor must also resolve symlinks under its own mount before opening paths.
function relative(path: string) {
  if (typeof path !== "string" || !holds("workspacePath", path.replaceAll("\0", "\\"))) throw Error("Invalid workspace path")
  return path
}

/** Judge every argument. Text that is not a string climbs out of the workspace as far as the policy is concerned. */
function judge(args: unknown[]) {
  const list = JSON.stringify(args.map(arg => typeof arg === "string" ? wellFormed(arg).replaceAll("\0", "\\") : ".."))
  if (args.length > 1000 || list.length > 900_000) throw Error("Invalid command")
  const fault = invoke("workspaceArguments", list)
  if (fault) throw Error(fault)
}

export class WorkspaceManager {
  constructor(private items: Record<string, Workspace> = {}, private current = "owner") {}

  create(data: Data) {
    const { workspace_id = crypto.randomUUID(), worker_id = "local", project_id = "default",
      repo_url = "", branch = "", path = workspace_id, toolchains = [], env_allowlist = [],
      backend = "local", ttl_seconds = 3600 } = data
    const taken = Object.hasOwn(this.items, workspace_id) || Object.values(this.items).some(w => w.path === path)
    if (!allows("workspaceCreate", { workspace_id, worker_id, project_id, path, repo_url, branch, toolchains, env_allowlist,
      backend, ttl_seconds, taken })) throw Error("Invalid workspace")
    const fallback = registry.fallbackImage(toolchains)
    if (backend !== "local" && toolchains.length && !fallback && !data.sandbox?.image)
      throw Error("No image provides all required toolchains")
    const { image = fallback ?? "python:3.12", mount_workspace = true,
      network_mode = "none", cpu = 1, memory = "1g" } = data.sandbox ?? {}
    if (!allows("workspaceSandbox", { image, mount_workspace, network_mode, cpu, memory })) throw Error("Invalid sandbox")
    const now = Date.now() / 1000
    const workspace: Workspace = { owner_user_id: this.current, workspace_id, worker_id, project_id, repo_url, branch, path, toolchains,
      env_allowlist, backend, ttl_seconds, sandbox: { image, mount_workspace, network_mode, cpu, memory },
      created_at: now, last_used_at: now, status: "active", commands: [] }
    this.items[workspace_id] = workspace
    return workspace
  }

  get(id: string) {
    return Object.hasOwn(this.items, id) && (this.items[id].owner_user_id ?? "owner") === this.current ? this.items[id] : undefined
  }

  list(filters = new URLSearchParams()) {
    const keys = ["worker_id", "project_id", "status"] as const
    return Object.values(this.items).filter(w => (w.owner_user_id ?? "owner") === this.current &&
      keys.every(k => !filters.has(k) || filters.get(k) === w[k]))
  }

  destroy(id: string) {
    if (this.get(id)) delete this.items[id]
  }

  sweep(now = Date.now() / 1000) {
    const expired = this.list().filter(w => w.ttl_seconds && w.last_used_at + w.ttl_seconds <= now)
    for (const w of expired) this.destroy(w.workspace_id)
    return expired.map(w => w.workspace_id)
  }

  snapshot(w: Workspace) {
    w.snapshot = structuredClone(w.commands)
    w.last_used_at = Date.now() / 1000
  }

  archive(w: Workspace) {
    this.snapshot(w)
    w.status = "archived"
  }

  reset(w: Workspace) {
    w.commands = structuredClone(w.snapshot ?? [])
    w.status = "active"
    w.last_used_at = Date.now() / 1000
  }

  exec(w: Workspace, data: Data) {
    const { command, cwd = ".", target, timeout = 60 } = data
    const args = typeof command === "string" ? command.trim().split(/\s+/) : command
    if (!Array.isArray(args) || !allows("workspaceRun", { status: w.status, program: !!args[0], timeout })) throw Error("Invalid command")
    judge(args)
    if (target !== undefined) relative(target)
    const record = { id: crypto.randomUUID(), workspace_id: w.workspace_id, worker_id: w.worker_id,
      path: w.path, backend: w.backend, sandbox: w.sandbox, command: args, cwd: relative(cwd), target, timeout,
      status: "queued", exit_code: null, stdout: "", stderr: "", duration_ms: null }
    w.last_used_at = Date.now() / 1000
    w.commands = [...w.commands.slice(-99), record]
    return { ...record, env: sanitizeEnv(data.env ?? {}, w.env_allowlist) }
  }

  handle(url: URL, method: string, data: Data) {
    this.sweep()
    const { action, id } = JSON.parse(ask("workspaceRoute", method + " " + url.pathname))
    if (action === "list") return Response.json({ workspaces: this.list(url.searchParams) })
    if (action === "create") return Response.json(this.create(data))
    const w = action && this.get(id)
    if (w && action === "read") return Response.json(w)
    if (w && action === "destroy") {
      this.destroy(id)
      return Response.json({ ok: true })
    }
    if (w && action === "exec") return Response.json(this.exec(w, data))
    if (w && action === "reset") {
      if (data.snapshot) this.snapshot(w)
      else this.reset(w)
      return Response.json(w)
    }
    return Response.json({}, { status: 404 })
  }
}
