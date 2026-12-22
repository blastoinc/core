type Data = Record<string, any>

const TIERS = ["low", "medium", "high"]

/** Tell whether job j would be billed on provider p, going by the model that would run. */
export function isPaid(name: string, p: Data, j: Data, auto: boolean): boolean {
  const type = p.type ?? name
  const billed = (m: string) => !m.endsWith(":free")
  const tiers: Data = p.options?.tier_models ?? {}
  if (type === "openrouter") {
    if (j.provider === name && j.model) return billed(j.model)
    if (auto && Object.keys(tiers).length) {
      const known = TIERS.includes(j.difficulty) ? j.difficulty : j.kind === "plan" ? "high" : null
      // Only workers rate difficulty, so an unrated job may get any tier.
      if (!known) return Object.values<string>(tiers).some(billed)
      // Same order as pick_tier in auto.py: exact, else next stronger, else next weaker.
      const want = TIERS.indexOf(known)
      const tier = [...TIERS.slice(want), ...TIERS.slice(0, want).reverse()].find((t) => t in tiers)!
      return billed(tiers[tier])
    }
  }
  if (p.cost) return p.cost === "paid"
  return type === "openai_compatible" ||
    (type === "openrouter" && [p.model ?? "", ...Object.values<string>(tiers)].some(billed))
}

const valid = (condition: unknown) => {
  if (!condition) throw Error("invalid")
}
const name = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9][\w.-]*$/.test(v) && !(v in Object.prototype)
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string")
const object = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v)

/** Return what a job needs from a worker, from the most specific level that sets each field. Same as models.py. */
export function requirements(...levels: Data[]) {
  const pick = (key: string, fallback: unknown) => levels.find((level) => level[key] !== undefined)?.[key] ?? fallback
  const needs = {
    required_capabilities: pick("required_capabilities", []),
    required_features: pick("required_features", []),
    required_toolchains: pick("required_toolchains", []),
    needs_browser: pick("needs_browser", false),
    preferred_worker_id: pick("preferred_worker_id", null),
    workspace_affinity: pick("workspace_affinity", null),
    min_disk_free_bytes: pick("min_disk_free_bytes", null),
  }
  const tools = needs.required_toolchains, floor = needs.min_disk_free_bytes
  valid(!object(tools) || Object.values(tools).every((v) => typeof v === "string" && /^\d+(\.\d+)*$/.test(v)))
  for (const list of [needs.required_capabilities, needs.required_features, object(tools) ? Object.keys(tools) : tools])
    valid(texts(list) && list.every(Boolean))
  valid(typeof needs.needs_browser === "boolean")
  valid([needs.preferred_worker_id, needs.workspace_affinity].every((v) => v === null || name(v)))
  valid(floor === null || (Number.isSafeInteger(floor) && floor >= 0))
  return needs
}

/** Tell whether a job has any requirement, so that its choice of worker matters. */
export const isRouted = (j: Data) => !!(j.required_capabilities?.length || j.required_features?.length ||
  Object.keys(j.required_toolchains ?? {}).length || j.needs_browser || j.preferred_worker_id ||
  j.workspace_affinity || j.min_disk_free_bytes)

const METRICS = ["disk_total_bytes", "disk_used_bytes", "disk_free_bytes", "disk_free_pct", "mem_total_bytes",
  "mem_free_bytes", "cpu_count", "uptime_seconds", "active_workspaces", "active_browser_sessions"]

/** Return the capabilities and telemetry in a worker's request, keeping only valid known fields. */
export function workerReport(d: Data) {
  const report: { capabilities?: Data; telemetry?: Data } = {}
  const number = (v: unknown) => v == null || typeof v === "number"
  if (d.capabilities != null) {
    valid(object(d.capabilities))
    const { os, arch, toolchains = {}, features = [] } = d.capabilities
    const tools = texts(toolchains) ? Object.fromEntries(toolchains.map((t) => [t, ""])) : toolchains
    valid(object(tools) && texts(Object.values(tools)) && texts(features) && texts([os || "", arch || ""]))
    report.capabilities = { os: os || "", arch: arch || "", toolchains: tools, features }
  }
  if (d.telemetry != null) {
    valid(object(d.telemetry))
    const { load_avg = null, hostname, collected_at } = d.telemetry
    valid(load_avg === null || (Array.isArray(load_avg) && load_avg.every(number)))
    valid(METRICS.every((k) => number(d.telemetry[k])) && texts([hostname || "", collected_at || ""]))
    report.telemetry = { ...Object.fromEntries(METRICS.map((k) => [k, d.telemetry[k] ?? null])),
      load_avg, hostname: hostname || "", collected_at: collected_at || "" }
  }
  return report
}

export function nodeStatus(n: Data, now: number, ttl: number) {
  const age = now - n.last_heartbeat
  return n.revoked || age >= ttl ? "offline" : age > ttl / 2 ? "stale" : "online"
}

const version = (text: string) => (text.match(/\d+/g) ?? []).map(Number)
function atLeast(installed: string, minimum: string) {
  const have = version(installed), need = version(minimum)
  const i = need.findIndex((part, at) => part !== have[at])
  return i < 0 || (have[i] ?? -1) > need[i]
}

/** Tell whether a worker has what a job requires. Keep in sync with fleet.py. */
export function meets(n: Data, needs: Data) {
  const { os, arch, toolchains = {}, features = [] } = n.capabilities ?? {}
  const known = [os, arch, ...features, ...Object.keys(toolchains), ...(n.labels ?? [])]
  const tools = needs.required_toolchains ?? []
  const minimums: [string, string][] = Array.isArray(tools) ? tools.map((t) => [t, ""]) : Object.entries(tools)
  return (needs.required_capabilities ?? []).every((c: string) => known.includes(c)) &&
    (needs.required_features ?? []).every((f: string) => features.includes(f)) &&
    (!needs.needs_browser || features.includes("browser")) &&
    minimums.every(([tool, least]) => Object.hasOwn(toolchains, tool) && atLeast(toolchains[tool], least)) &&
    (n.telemetry?.disk_free_bytes ?? 0) >= (needs.min_disk_free_bytes ?? 0)
}

/**
 * Pick a capable worker with a free slot: the preferred one, then home, then the least busy.
 * loads maps node IDs to occupied slots, and home is the worker that already holds the workspace.
 */
export function selectWorker(nodes: Data[], needs: Data, loads: Map<string, number>, home?: string): Data | undefined {
  const load = (n: Data) => loads.get(n.node_id) ?? 0
  const free = nodes.filter((n) => meets(n, needs) && load(n) < (n.max_concurrency ?? 1))
  const rank = (n: Data) => [load(n) / (n.max_concurrency ?? 1),
    (n.telemetry?.load_avg?.[0] ?? 0) / (n.telemetry?.cpu_count || 1), -(n.telemetry?.disk_free_bytes ?? 0)]
  const compare = (a: Data, b: Data) => {
    const x = rank(a), y = rank(b), i = x.findIndex((v, at) => v !== y[at])
    return i < 0 ? (a.node_id < b.node_id ? -1 : 1) : x[i] - y[i]
  }
  return free.find((n) => n.node_id === needs.preferred_worker_id) ?? free.find((n) => n.node_id === home) ??
    free.sort(compare)[0]
}
