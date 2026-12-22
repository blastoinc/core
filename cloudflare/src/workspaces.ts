import { registry } from "./toolchains"

type Data = Record<string, any>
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

const baseline = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR", "SYSTEMROOT"]
export function sanitizeEnv(env: Record<string, string>, allowlist: string[] = []) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) =>
    typeof v === "string" && (baseline.includes(k) || allowlist.includes(k))))
}

function name(v: unknown) {
  return typeof v === "string" && /^[a-z0-9][\w.-]*$/i.test(v) && !(v in Object.prototype)
}

// The executor must also resolve symlinks under its own mount before opening paths.
function relative(path: string) {
  if (typeof path !== "string" || /^(\/|[a-z]:)|[\\\0]/i.test(path) || path.split("/").includes(".."))
    throw Error("Invalid workspace path")
  return path
}

export class WorkspaceManager {
  constructor(private items: Record<string, Workspace> = {}, private current = "owner") {}

  create(data: Data) {
    const { workspace_id = crypto.randomUUID(), worker_id = "local", project_id = "default",
      repo_url = "", branch = "", path = workspace_id, toolchains = [], env_allowlist = [],
      backend = "local", ttl_seconds = 3600 } = data
    if (![workspace_id, worker_id, project_id, path].every(name) || this.items[workspace_id] ||
        Object.values(this.items).some(w => w.path === path) ||
        typeof repo_url !== "string" || typeof branch !== "string" ||
        !Array.isArray(toolchains) || !toolchains.every(name) ||
        !Array.isArray(env_allowlist) || !env_allowlist.every(k => typeof k === "string" && /^[a-z_]\w*$/i.test(k)) ||
        !["local", "container", "cloudflare_sandbox"].includes(backend) ||
        !Number.isSafeInteger(ttl_seconds) || ttl_seconds < 0) throw Error("Invalid workspace")
    const fallback = registry.fallbackImage(toolchains)
    if (backend !== "local" && toolchains.length && !fallback && !data.sandbox?.image)
      throw Error("No image provides all required toolchains")
    const { image = fallback ?? "python:3.12", mount_workspace = true,
      network_mode = "none", cpu = 1, memory = "1g" } = data.sandbox ?? {}
    if (typeof image !== "string" || !/^[\w][\w./:@-]*$/.test(image) || typeof mount_workspace !== "boolean" ||
        !["none", "bridge"].includes(network_mode) || !Number.isFinite(cpu) || cpu <= 0 ||
        typeof memory !== "string" || !/^[1-9]\d*[kmg]?$/i.test(memory)) throw Error("Invalid sandbox")
    const now = Date.now() / 1000
    const workspace: Workspace = { owner_user_id: this.current, workspace_id, worker_id, project_id, repo_url, branch, path, toolchains,
      env_allowlist, backend, ttl_seconds, sandbox: { image, mount_workspace, network_mode, cpu, memory },
      created_at: now, last_used_at: now, status: "active", commands: [] }
    this.items[workspace_id] = workspace
    return workspace
  }

  get(id: string) {
    return name(id) && (this.items[id]?.owner_user_id ?? "owner") === this.current ? this.items[id] : undefined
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
    if (w.status !== "active" || !Array.isArray(args) || !args[0] || !Number.isFinite(timeout) ||
        timeout <= 0 || timeout > 3600) throw Error("Invalid command")
    for (const arg of args) {
      if (typeof arg !== "string" || /(?:^|[\s'"/=])\.\.(?:$|[\s'"/])/.test(arg)) throw Error("Invalid command path")
      relative(arg.replace(/^-[^=]*=/, ""))
    }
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
    const parts = url.pathname.split("/").slice(3)
    if (!parts.length) {
      if (method === "GET") return Response.json({ workspaces: this.list(url.searchParams) })
      if (method === "POST") return Response.json(this.create(data))
    }
    const [id, action] = parts
    const w = this.get(id)
    if (w && parts.length === 1) {
      if (method === "GET") return Response.json(w)
      if (method === "DELETE") {
        this.destroy(id)
        return Response.json({ ok: true })
      }
    }
    if (w && parts.length === 2 && method === "POST") {
      if (action === "exec") return Response.json(this.exec(w, data))
      if (action === "reset") {
        if (data.snapshot) this.snapshot(w)
        else this.reset(w)
        return Response.json(w)
      }
    }
    return Response.json({}, { status: 404 })
  }
}
