// Decisions use fleet state, live leases and UTC epoch seconds, as in worker_updates.py.
type Data = Record<string, any>
const classes = ["regular", "ai"]
const defaults: Data = {
  mode: "manual", channel: "stable", worker_classes: classes, max_concurrent_updates: 1,
  drain_timeout_seconds: 600, health_check_timeout_seconds: 300, rollback_on_failure: true,
  pinned_versions: {}, maintenance_window: null,
}
const capabilities = ["", ".ai", ".regular", ".rolling", ".rollback", ".dry_run"].map(x => "worker_updates" + x)
const object = (x: any) => !!x && typeof x === "object" && !Array.isArray(x)
const string = (x: any) => typeof x === "string" && !!x.trim()
const only = (x: Data, keys: string[]) => object(x) && Object.keys(x).every(k => keys.includes(k))

function check(valid: unknown, field: string) {
  if (!valid) throw new Error("Invalid " + field)
}

function versions(values: Data, manifest = false) {
  check(object(values), "versions")
  for (const [name, value] of Object.entries(values)) {
    check(string(name), "component")
    if (manifest && object(value))
      check(only(value, ["version", "checksum", "signature"]) && string(value.version) &&
        Object.values(value).every(string), "release")
    else check(string(value), "version")
  }
}

function validateClasses(value: string[]) {
  check(Array.isArray(value) && value.every(x => classes.includes(x)) &&
    new Set(value).size === value.length, "worker_classes")
}

export function validatePolicy(fields: Data) {
  check(only(fields, Object.keys(defaults)), "policy")
  const p: Data = { ...defaults, ...fields }
  check(["auto", "manual", "pinned"].includes(p.mode), "mode")
  check(["stable", "beta", "pinned"].includes(p.channel), "channel")
  validateClasses(p.worker_classes)
  for (const k of ["max_concurrent_updates", "drain_timeout_seconds", "health_check_timeout_seconds"])
    check(Number.isSafeInteger(p[k]) && p[k] >= 1, k)
  check(typeof p.rollback_on_failure === "boolean", "rollback_on_failure")
  versions(p.pinned_versions)
  const w = p.maintenance_window
  if (w !== null)
    check(only(w, ["days", "start_hour", "end_hour"]) && Array.isArray(w.days) && w.days.length &&
      w.days.every((d: number) => Number.isInteger(d) && d >= 0 && d <= 6) &&
      Number.isInteger(w.start_hour) && w.start_hour >= 0 && w.start_hour <= 23 &&
      Number.isInteger(w.end_hour) && w.end_hour >= 1 && w.end_hour <= 24 &&
      w.start_hour !== w.end_hour, "maintenance_window")
  return p
}

export function inWindow(w: Data | null, now: number) {
  if (!w) return true
  const dt = new Date(now * 1000), day = (dt.getUTCDay() + 6) % 7, hour = dt.getUTCHours()
  const { start_hour: start, end_hour: end } = w
  if (start > end && hour < end) return w.days.includes((day + 6) % 7)
  return w.days.includes(day) && hour >= start && (start > end || hour < end)
}

export function componentClass(name: string) {
  return name.startsWith("ai:") || ["claude_cli", "codex_cli", "grok_cli", "blasto_cli"].includes(name) ? "ai" : "regular"
}

function newer(current: string | null, target: string) {
  const pattern = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([\w.-]+))?(?:\+[\w.-]+)?$/
  const a = current?.match(pattern), b = target.match(pattern)
  if (!a || !b) return current !== target
  for (let i = 1; i <= 3; i++) {
    const x = BigInt(a[i] || 0), y = BigInt(b[i] || 0)
    if (x !== y) return x < y
  }
  if (!a[4] || !b[4]) return !!a[4]
  const left = a[4].split("."), right = b[4].split(".")
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i], y = right[i]
    if (x === y) continue
    const numeric = /^\d+$/
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x)
    return numeric.test(x) ? BigInt(x) < BigInt(y) : x < y
  }
  return left.length < right.length
}

export function diff(node: Data, p: Data, manifest: Data) {
  const installed = node.installed_versions ?? {}
  const inferred = classes.filter(c => Object.keys(installed).some(k => componentClass(k) === c))
  const kinds = node.worker_classes ?? (inferred.length ? inferred : ["regular"])
  const pinned = p.mode === "pinned" || p.channel === "pinned"
  const releases = pinned ? p.pinned_versions : manifest[p.channel] ?? {}
  const targets: Data = Object.create(null), pending: Data[] = []
  for (const [name, value] of Object.entries<any>(releases)) {
    const kind = componentClass(name)
    if (!kinds.includes(kind) || !p.worker_classes.includes(kind)) continue
    const { version, ...metadata } = typeof value === "string" ? { version: value } : value
    targets[name] = version
    const current = Object.hasOwn(installed, name) ? installed[name] : null
    if (current !== version && (pinned || newer(current, version)))
      pending.push({ name, class: kind, from: current, to: version, ...metadata })
  }
  pending.sort((a, b) => classes.indexOf(a.class) - classes.indexOf(b.class))
  return { installed_versions: installed, worker_classes: kinds, target_versions: targets, pending }
}

export function blocked(s: Data, name: string) {
  return ["draining", "updating", "verifying", "rolling_back"].includes(s.worker_updates?.workers[name]?.state)
}

function transition(u: Data, name: string, w: Data, state: string, now: number) {
  Object.assign(w, { state, since: now, deferred: false })
  ;(w.timestamps ??= {})[state] = now
  u.history.push({ worker_id: name, state, timestamp: now, failure: w.failure ?? null })
  if (u.history.length > 100) u.history.shift()
}

function issue(u: Data, name: string, w: Data, now: number) {
  const rollback = w.action === "rollback"
  const components = rollback ? w.components.map((c: Data) =>
    ({ name: c.name, class: c.class, from: c.to, to: c.from })) : w.components
  w.directive = { id: String(++u.sequence), action: w.action, components, drain: true }
  transition(u, name, w, rollback ? "rolling_back" : "updating", now)
}

function advance(u: Data, name: string, w: Data, p: Data, node: Data, busy: boolean, now: number, report?: Data) {
  const elapsed = now - w.since
  if (w.state === "draining") {
    if (!busy) issue(u, name, w, now)
    else if (elapsed >= p.drain_timeout_seconds && !w.force) w.deferred = true
    return
  }
  if (w.state === "verifying") {
    if (elapsed >= p.health_check_timeout_seconds)
      w.failure = { code: "health_timeout", message: "Health verification timed out" }
    else if (report?.installed_versions && node.healthy !== false && node.healthy !== "unhealthy" &&
      w.components.every((c: Data) => node.installed_versions[c.name] === c.to)) {
      w.previous = w.components
      transition(u, name, w, "healthy", now)
      return
    } else return
  } else {
    const result = report?.update_result
    if (!result || result.id !== w.directive.id) return
    if (result.status === "applied") {
      if (w.state === "rolling_back") delete w.previous
      transition(u, name, w, w.state === "updating" ? "verifying" : "rolled_back", now)
      return
    }
    w.failure = { code: w.action + "_failed", message: result.error || "Installation failed" }
  }
  if (p.rollback_on_failure && w.state !== "rolling_back") {
    w.action = "rollback"
    issue(u, name, w, now)
  } else transition(u, name, w, "failed", now)
}

function record(s: Data, name: string, report: Data) {
  const node = s.nodes[name], result = report.update_result
  if ("healthy" in report)
    check([true, false, "healthy", "unhealthy"].includes(report.healthy), "healthy")
  if ("worker_classes" in report) validateClasses(report.worker_classes)
  if ("update_result" in report) {
    check(object(result) && string(result.id) && ["applied", "failed"].includes(result.status) &&
      (!("error" in result) || typeof result.error === "string"), "update_result")
    if ("versions" in result) {
      versions(result.versions)
      const w = s.worker_updates.workers[name]
      if (["updating", "rolling_back"].includes(w?.state) && result.id === w.directive.id)
        node.installed_versions = result.versions
    }
  }
  if ("installed_versions" in report) versions(report.installed_versions)
  for (const k of ["worker_classes", "installed_versions", "update_result", "healthy"])
    if (k in report) node[k] = report[k]
}

export function run(s: Data, running: Data[], now: number, route = "status", data: Data = {}, worker?: string): Data {
  const nodes = Object.fromEntries(Object.entries<Data>(s.nodes).filter(([, n]) => n.role !== "model_server" && n.role !== "file_server"))
  if (worker && !s.worker_updates && !["worker_classes", "installed_versions", "healthy", "update_result"].some(k => k in data))
    return {}
  if (!s.worker_updates && route === "rollout" && data.dry_run) s = { ...s }
  const u = s.worker_updates ??= { policy: { ...defaults }, overrides: {}, manifest: { stable: {}, beta: {} },
    workers: {}, history: [], sequence: 0 }
  const ok = { ok: true, api_version: "1" }
  if (worker) record(s, worker, data)
  function known(name: string) {
    check(string(name), "worker_id")
    if (!Object.hasOwn(nodes, name) || nodes[name].revoked) throw new RangeError("Unknown worker")
  }
  if (route === "policy" || route === "check") {
    const { manifest = u.manifest, ...fields } = data
    check(only(manifest, ["stable", "beta"]), "manifest")
    for (const values of Object.values<Data>(manifest)) versions(values, true)
    u.manifest = { stable: {}, beta: {}, ...manifest }
    if (route === "policy") {
      let policy
      if ("worker_id" in fields) {
        const { worker_id: name, ...changes } = fields
        known(name)
        const override = { ...u.overrides[name], ...changes }
        policy = validatePolicy({ ...u.policy, ...override })
        u.overrides[name] = override
      } else policy = u.policy = validatePolicy({ ...u.policy, ...fields })
      return { ...ok, policy, manifest: u.manifest }
    }
    check(!Object.keys(fields).length, "check")
  }
  const { scope = "all", worker_ids: ids = Object.keys(nodes) } = data
  const dry = route === "rollout" && data.dry_run
  if (route === "rollout") {
    check(["all", ...classes].includes(scope) && Array.isArray(ids) &&
      ["force", "dry_run"].every(k => !(k in data) || typeof data[k] === "boolean") &&
      only(data, ["scope", "worker_ids", "dry_run", "force"]), "rollout")
    if (data.worker_ids) ids.forEach(known)
  }
  const workers = u.workers
  if (route === "rollback") {
    const name = data.worker_id
    known(name)
    const w = workers[name]
    check(w?.previous && !blocked(s, name), "rollback")
    w.queue = { components: w.previous, action: "rollback", force: false }
  }
  const busy = new Set(running.map(j => j.node_id))
  const rows: Data[] = [], plan: Data[] = [], policies: Data = Object.create(null)
  for (const [name, node] of Object.entries<Data>(nodes)) {
    const p = policies[name] = { ...u.policy, ...u.overrides[name] }
    const row = { worker_id: name, last_heartbeat: node.last_heartbeat, ...diff(node, p, u.manifest) }
    rows.push(row)
    const w = workers[name] ?? { state: "idle" }
    if (node.revoked || !node.installed_versions) continue
    if (route === "rollout" && ids.includes(name) && !blocked(s, name)) {
      const parts = row.pending.filter(c => scope === "all" || c.class === scope)
      if (parts.length) {
        plan.push({ worker_id: name, components: parts })
        if (!dry) w.queue = { components: parts, action: "update", force: data.force ?? false }
      }
    }
    if (dry) continue
    workers[name] = w
    // Recheck waiting batches against the latest inventory and policy before admission.
    if (w.queue?.action === "update") {
      const requested = new Map(w.queue.components.map((c: Data) => [c.name, c.to]))
      const remaining = row.pending.filter(c => requested.get(c.name) === c.to)
      if (remaining.length) w.queue.components = remaining
      else delete w.queue
    }
    if (blocked(s, name))
      advance(u, name, w, p, node, busy.has(name), now, worker === name ? data : undefined)
    else if (w.state === "healthy" && worker !== name && !row.pending.length) continue
    else if (["idle", "update_available", "healthy"].includes(w.state) ||
      JSON.stringify(w.targets) !== JSON.stringify(row.target_versions)) {
      const state = row.pending.length ? "update_available" : "idle"
      if (state !== w.state) transition(u, name, w, state, now)
    }
  }
  if (dry) return { ...ok, plan, dry_run: true }

  const active = Object.keys(nodes).filter(name => blocked(s, name) && !nodes[name].revoked)
  // Admit queued requests before automatic candidates, after releasing completed slots.
  for (const queued of [true, false]) {
    for (const row of rows) {
      const name = row.worker_id, w = workers[name], p = policies[name]
      if (!w || nodes[name].revoked || blocked(s, name) || !!w.queue !== queued) continue
      if (active.length >= Math.min(u.policy.max_concurrent_updates, p.max_concurrent_updates)) continue
      if (!queued && !(["status", "heartbeat"].includes(route) && p.mode === "auto" &&
        p.channel !== "pinned" && w.state === "update_available" && inWindow(p.maintenance_window, now))) continue
      Object.assign(w, w.queue ?? { components: row.pending, action: "update", force: false },
        { targets: row.target_versions, failure: null, timestamps: {} })
      delete w.queue
      transition(u, name, w, "draining", now)
      active.push(name)
      if (!busy.has(name)) issue(u, name, w, now)
    }
  }
  if (worker) {
    if (!blocked(s, worker)) return {}
    const w = workers[worker]
    return ["updating", "rolling_back"].includes(w.state) ?
      { draining: true, pending_update: w.directive } : { draining: true }
  }
  for (const row of rows) {
    const w = workers[row.worker_id] ?? {}
    Object.assign(row, { state: w.state ?? "idle", deferred: w.deferred ?? false, failure: w.failure ?? null,
      timestamps: w.timestamps ?? {}, queued: !!w.queue, can_rollback: !!w.previous })
  }
  return { ...ok, capabilities, policy: u.policy, manifest: u.manifest, workers: rows,
    active_rollouts: active, history: u.history, plan }
}

export function api(s: Data, running: Data[], now: number, method: string, path: string, data: Data) {
  let route = path.slice("/api/updates/".length)
  try {
    const match = route.match(/^workers\/([\w.-]+)\/rollback$/)
    if (match && method === "POST") {
      route = "rollback"
      data = { worker_id: match[1] }
    } else if (!["GET status", "GET policy", "PUT policy", "POST check", "POST rollout"].includes(method + " " + route))
      throw new RangeError("Unknown endpoint")
    check(object(data), "request")
    return Response.json(run(s, running, now, route, data), { headers: { "Cache-Control": "no-store" } })
  } catch (e) {
    const missing = e instanceof RangeError
    return Response.json({ ok: false, api_version: "1", error: {
      code: missing ? "not_found" : "invalid_request", message: (e as Error).message,
    } }, { status: missing ? 404 : 400 })
  }
}
