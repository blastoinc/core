import { checkWorkerStoragePolicy } from "./storage_policy"

type Data = Record<string, any>

export function heartbeat(node: Data, data: Data, now: number) {
  const report = typeof data.health === "string" ? { status: data.health } : data.health ?? {}
  const status = report.status ?? "healthy"
  if (typeof report !== "object" || Array.isArray(report) ||
      !["healthy", "degraded", "unhealthy", "offline", "recovering"].includes(status)) throw Error("invalid health")
  for (const key of ["disk_free_pct", "ram_pressure_pct", "failure_streak"]) {
    const value = report[key] ?? data[key] ?? node[key] ?? (key === "disk_free_pct" ? 100 : 0)
    if (!Number.isFinite(value) || value < 0 || (key === "failure_streak" && !Number.isInteger(value)) ||
        value > (key === "failure_streak" ? 2 ** 31 : 100))
      throw Error("invalid health metric")
    node[key] = value
  }
  Object.assign(node, { last_heartbeat: now, reported: status })
  if (!["unhealthy", "offline"].includes(evaluateHealth({ ...node, drained: false }, now))) node.drained = false
}

export type Health = "healthy" | "degraded" | "unhealthy" | "offline" | "recovering"

export function evaluateHealth(node: Data, now: number, ttl = 120): Health {
  const age = now - (node.last_heartbeat ?? -Infinity)
  const status = node.reported ?? "healthy"
  if (node.revoked || node.drained || age >= ttl || status === "offline") return "offline"
  const disk = checkWorkerStoragePolicy("scratch_tmp", 0, node.disk_free_pct)
  if (!disk.allowed || node.ram_pressure_pct >= 95 || node.failure_streak >= 3 || status === "unhealthy")
    return "unhealthy"
  if (age > ttl / 2 || disk.warn || node.ram_pressure_pct >= 85 || node.failure_streak) return "degraded"
  return status
}

/** Tell whether a worker may take jobs. Resource pressure can hide a reported recovery behind degraded. */
export const claimable = (node: Data) =>
  ["healthy", "degraded"].includes(node.health) && node.reported !== "recovering" && node.paused !== true

export function evaluateFleetHealth(nodes: Data, now: number, ttl = 120) {
  return Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, evaluateHealth(n, now, ttl)]))
}

export function recoverOfflineWorkers(state: Data, jobs: Data[], now: number, ttl: number,
  expire: (job: Data, now: number) => void, release: (job: Data) => void, force?: string) {
  const { nodes } = state
  const events = state.recoveries ??= []
  for (const [id, health] of Object.entries(evaluateFleetHealth(nodes, now, ttl))) {
    const node = nodes[id]
    if (node.role === "model_server" || node.role === "file_server") continue
    node.health = health
    if (id !== force && !["unhealthy", "offline"].includes(health)) continue
    if (!node.drained && !node.revoked) {
      const scopes = []
      for (const job of jobs)
        if (job.node_id === id && job.status === "running") {
          scopes.push((job.project ?? "default") + ":" + job.task_id)
          if (id === force) release(job)
          else expire(job, now)
        }
      events.push({ node_id: id, at: now, reason: id === force ? "manual" : health, scopes })
      if (events.length > 100) events.shift()
    }
    node.drained = true
    node.health = "offline"
  }
  return { workers: Object.values(nodes), events }
}
