// Decisions use fleet state, live leases and UTC epoch seconds, as in worker_updates.py.
type Data = Record<string, any>
const classes = ["regular", "ai"]
const defaults: Data = {
  mode: "manual", channel: "stable", worker_classes: classes, max_concurrent_updates: 1,
  drain_timeout_seconds: 600, health_check_timeout_seconds: 300, rollback_on_failure: true,
  pinned_versions: {}, maintenance_window: null,
  // Waves and start jitter pace automatic updates once staged_rollout is on.
  rollout_paused: false, staged_rollout: false, rollout_waves: [1, 10, 25, 50, 100],
  wave_interval_seconds: 3600, start_jitter_seconds: 300, rollout_ring: null,
  max_update_starts: null, update_start_window_seconds: 600,
  circuit_breaker: true, breaker_min_samples: 5, breaker_failure_percent: 25, breaker_health_percent: 25,
  breaker_rollback_percent: 25, breaker_server_error_percent: 10, breaker_server_load_percent: 90,
  breaker_check_in_seconds: null, check_in_interval_seconds: null, check_in_jitter_seconds: 5,
}
// A worker override can change any other field.
const fleetOnly = ["rollout_paused", "staged_rollout", "rollout_waves", "wave_interval_seconds", "max_update_starts",
  "update_start_window_seconds", "circuit_breaker", ...Object.keys(defaults).filter(k => k.startsWith("breaker_"))]
const channels = ["stable", "beta"]
const signalKeys = ["server_error_percent", "server_load_percent"]
const maxSamples = 100
const maxSeconds = 30 * 86400
const capabilities = ["", ".ai", ".regular", ".rolling", ".rollback", ".dry_run", ".staged", ".rate_limit",
  ".circuit_breaker", ".check_in"].map(x => "worker_updates" + x)
const object = (x: any) => !!x && typeof x === "object" && !Array.isArray(x)
const string = (x: any) => typeof x === "string" && !!x.trim()
const integer = (x: any, low: number, high = Number.MAX_SAFE_INTEGER) => Number.isInteger(x) && x >= low && x <= high
// Objects compare by content, whatever their key order.
const canonical = (x: any) => JSON.stringify(x, (_, v) => object(v) ? Object.fromEntries(Object.entries(v).sort()) : v)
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
    check(integer(p[k], 1), k)
  for (const k of ["rollback_on_failure", "rollout_paused", "staged_rollout", "circuit_breaker"])
    check(typeof p[k] === "boolean", k)
  for (const k of ["wave_interval_seconds", "update_start_window_seconds"]) check(integer(p[k], 1, maxSeconds), k)
  for (const k of Object.keys(p))
    if (k === "breaker_min_samples" || k.startsWith("breaker_") && k.endsWith("_percent")) check(integer(p[k], 1, 100), k)
  check(integer(p.start_jitter_seconds, 0, maxSeconds), "start_jitter_seconds")
  check(integer(p.check_in_jitter_seconds, 0, 3600), "check_in_jitter_seconds")
  for (const [k, high] of [["rollout_ring", 20], ["max_update_starts", 10000],
    ["check_in_interval_seconds", 3600], ["breaker_check_in_seconds", 3600]] as const)
    check(p[k] === null || integer(p[k], 1, high), k)
  const waves = p.rollout_waves
  check(Array.isArray(waves) && waves.length >= 1 && waves.length <= 20 &&
    waves.every((x, i) => integer(x, 1, 100) && (!i || waves[i - 1] < x)) && waves.at(-1) === 100, "rollout_waves")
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

const decisions = new Map<string, boolean>()
/** Cached, because every heartbeat and status call repeats the same few comparisons. */
function newer(current: string | null, target: string) {
  const key = JSON.stringify([current, target])
  let result = decisions.get(key)
  if (result === undefined) {
    if (decisions.size >= 4096) decisions.clear()
    decisions.set(key, result = compare(current, target))
  }
  return result
}

const digests = new Map<string, number>()
/** FNV-1a with a murmur3 finalizer. Must match worker_updates.py, so cohorts agree across runtimes. */
export function digest(text: string) {
  let h = digests.get(text)
  if (h !== undefined) return h
  h = 2166136261
  for (const byte of new TextEncoder().encode(text)) h = Math.imul(h ^ byte, 16777619)
  h = Math.imul(h ^ h >>> 16, 0x85ebca6b)
  h = Math.imul(h ^ h >>> 13, 0xc2b2ae35)
  h = (h ^ h >>> 16) >>> 0
  if (digests.size >= 65536) digests.clear()
  digests.set(text, h)
  return h
}

function compare(current: string | null, target: string) {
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
  const result = rollback && u.results.findLast((r: Data) => r.worker_id === name)
  if (result) result.rolled_back = true
  w.delivered = false
  w.directive = { id: String(++u.sequence), action: w.action, components, drain: true }
  transition(u, name, w, rollback ? "rolling_back" : "updating", now)
}

function sample(u: Data, name: string, outcome: string) {
  u.results.push({ worker_id: name, outcome, rolled_back: false })
  if (u.results.length > maxSamples) u.results.shift()
}

function advance(u: Data, name: string, w: Data, p: Data, node: Data, busy: boolean, now: number, report?: Data) {
  const elapsed = now - w.since
  if (w.state === "draining") {
    if (!busy) issue(u, name, w, now)
    else if (elapsed >= p.drain_timeout_seconds && !w.force) w.deferred = true
    return
  }
  if (w.state === "verifying") {
    if (elapsed >= p.health_check_timeout_seconds) {
      w.failure = { code: "health_timeout", message: "Health verification timed out" }
      sample(u, name, "health_timeout")
    } else if (report?.installed_versions && node.healthy !== false && node.healthy !== "unhealthy" &&
      w.components.every((c: Data) => node.installed_versions[c.name] === c.to)) {
      w.previous = w.components
      sample(u, name, "healthy")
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
    if (w.state === "updating") sample(u, name, "update_failed")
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

const breakerOpen = (u: Data) => u.policy.circuit_breaker && !!u.breaker
const halted = (u: Data): boolean => u.policy.rollout_paused || breakerOpen(u)

function metrics(u: Data) {
  const count = (outcome: string) => u.results.filter((r: Data) => r.outcome === outcome).length
  return { samples: u.results.length, failures: count("update_failed"), health_failures: count("health_timeout"),
    rollbacks: u.results.filter((r: Data) => r.rolled_back).length }
}

function trip(u: Data, now: number) {
  const p = u.policy, m = metrics(u), signals = u.signals ?? {}
  if (!p.circuit_breaker || u.breaker) return
  const over = (count: number, key: string) =>
    m.samples >= p.breaker_min_samples && count * 100 >= p[`breaker_${key}_percent`] * m.samples
  const reason = over(m.failures, "failure") ? "failure_rate"
    : over(m.health_failures, "health") ? "health_failure_rate"
    : over(m.rollbacks, "rollback") ? "rollback_rate"
    : signalKeys.find(k => (signals[k] ?? -1) >= p["breaker_" + k])?.replace(/_percent$/, "")
  if (reason) u.breaker = { reason, opened_at: now }
}

/** An update the worker has not received yet. */
const recallable = (w?: Data) =>
  w?.action === "update" && (w.state === "draining" || w.state === "updating" && w.delivered === false)

function recall(u: Data, name: string, w: Data, now: number) {
  if (w.requested) w.queue = { components: w.components, action: "update", force: w.force }
  transition(u, name, w, "update_available", now)
}

/** Map each automatic worker to its wave. An empty first wave takes the lowest bucket, so there is always a canary. */
function cohorts(autos: [string, Data][], waves: number[]) {
  const result = new Map<string, number>(autos.map(([name, p]) => [name, p.rollout_ring
    ? Math.min(p.rollout_ring, waves.length) : waves.findIndex(x => digest(name) % 100 < x) + 1]))
  for (const channel of channels) {
    const members = autos.filter(([, p]) => p.channel === channel)
    const hashed = members.filter(([, p]) => !p.rollout_ring).map(([name]) => name)
    if (hashed.length && members.every(([name]) => result.get(name)! > 1))
      result.set(hashed.reduce((a, b) =>
        (digest(b) % 100 - digest(a) % 100 || digest(b) - digest(a)) < 0 ? b : a), 1)
  }
  return result
}

/** Open at most one wave per interval. Time held by a pause or the breaker does not count. */
function clock(u: Data, autos: [string, Data][], now: number) {
  const p = u.policy, rollouts = u.rollouts
  const live = channels.filter(c => p.staged_rollout && Object.keys(u.manifest[c]).length &&
    autos.some(([, q]) => q.channel === c))
  for (const channel of channels) if (!live.includes(channel)) delete rollouts[channel]
  if (halted(u)) {
    u.held_at ??= now
    return
  }
  const held = now - (u.held_at ?? now)
  delete u.held_at
  for (const r of Object.values<Data>(rollouts)) r.opened_at += held
  if (!inWindow(p.maintenance_window, now)) return
  for (const channel of live) {
    const r = rollouts[channel] ??= { wave: 1, after: 0, opened_at: now }
    if (r.wave < p.rollout_waves.length && now - r.opened_at >= p.wave_interval_seconds)
      Object.assign(r, { wave: r.wave + 1, after: r.wave, opened_at: now })
  }
}

/** Whether a worker's wave is open and its start offset has passed. Waves up to r.after opened earlier. */
function admits(u: Data, name: string, p: Data, node: Data, wave: number | undefined, now: number) {
  if (!u.policy.staged_rollout) return true
  const r = u.rollouts[p.channel]
  if (!r || !wave || wave > r.wave || node.health === "offline") return false
  const spread = Math.min(p.start_jitter_seconds, u.policy.wave_interval_seconds)
  return wave <= r.after || now - r.opened_at >= digest(name + ":start") % (spread + 1)
}

/** Store a manifest. A changed channel restarts its waves, and older results stop counting. */
function publish(u: Data, manifest: Data) {
  for (const channel of channels)
    if (canonical(manifest[channel]) !== canonical(u.manifest[channel])) {
      delete u.rollouts[channel]
      if (!u.breaker) u.results = []
    }
  u.manifest = manifest
}

function control(u: Data, route: string, data: Data, now: number) {
  const p = u.policy
  if (route === "override") {
    const { channel = p.channel, wave } = data
    check(only(data, ["channel", "wave"]) && p.staged_rollout && channels.includes(channel) &&
      integer(wave, 1, p.rollout_waves.length), "override")
    u.rollouts[channel] = { wave, after: Math.min(u.rollouts[channel]?.wave ?? 0, wave), opened_at: u.held_at ?? now }
  } else if (route === "signals") {
    check(only(data, signalKeys) && Object.keys(data).length &&
      Object.values(data).every(x => typeof x === "number" && x >= 0 && x <= 100), "signals")
    u.signals = { ...data, reported_at: now }
  } else {
    check(!Object.keys(data).length, route)
    u.policy = { ...p, rollout_paused: route === "pause" }
    if (route === "resume") Object.assign(u, { breaker: null, signals: null, results: [] })
  }
}

function checkIn(u: Data, p: Data) {
  let interval = p.check_in_interval_seconds ?? 0
  if (breakerOpen(u)) interval = Math.max(interval, u.policy.breaker_check_in_seconds ?? 0)
  return interval ? { check_in: { interval_seconds: interval, jitter_seconds: p.check_in_jitter_seconds } } : {}
}

function overview(u: Data, rows: Data[], active: string[], starts: number[]) {
  const p = u.policy, breaker = u.breaker ?? {}, waves = p.rollout_waves, counts: Data = {}, open: Data = {}
  for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1
  for (const [channel, r] of Object.entries<Data>(u.rollouts)) {
    const wave = Math.min(r.wave, waves.length)
    open[channel] = { wave, percent: waves[wave - 1], opened_at: r.opened_at,
      next_wave_at: halted(u) || wave === waves.length ? null : r.opened_at + p.wave_interval_seconds }
  }
  const state = p.rollout_paused ? "paused" : breakerOpen(u) ? "halted" : active.length ? "rolling"
    : rows.some(row => row.pending.length) ? "waiting" : "idle"
  return {
    rollout: { state, staged: p.staged_rollout, wave: open[p.channel]?.wave ?? null, wave_count: waves.length,
      channels: open, counts, recent_starts: starts.length },
    breaker: { enabled: p.circuit_breaker, state: u.breaker ? "open" : "closed", reason: breaker.reason ?? null,
      opened_at: breaker.opened_at ?? null, signals: u.signals ?? null, ...metrics(u) },
  }
}

export function run(s: Data, running: Data[], now: number, route = "status", data: Data = {}, worker?: string): Data {
  const nodes = Object.fromEntries(Object.entries<Data>(s.nodes).filter(([, n]) => n.role !== "model_server" && n.role !== "file_server"))
  if (worker && !s.worker_updates && !["worker_classes", "installed_versions", "healthy", "update_result"].some(k => k in data))
    return {}
  if (!s.worker_updates && route === "rollout" && data.dry_run) s = { ...s }
  const u = s.worker_updates ??= { policy: { ...defaults }, overrides: {}, manifest: { stable: {}, beta: {} },
    workers: {}, history: [], sequence: 0 }
  // State saved before staged rollouts lacks these fields.
  u.policy = { ...defaults, ...u.policy }
  u.rollouts ??= {}
  u.results ??= []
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
    const releases = { stable: {}, beta: {}, ...manifest }
    if (route === "policy") {
      let policy
      if ("worker_id" in fields) {
        const { worker_id: name, ...changes } = fields
        known(name)
        check(!fleetOnly.some(k => k in changes), "worker policy")
        const override = { ...u.overrides[name], ...changes }
        policy = validatePolicy({ ...u.policy, ...override })
        u.overrides[name] = override
      } else policy = u.policy = validatePolicy({ ...u.policy, ...fields })
      publish(u, releases)
      return { ...ok, policy, manifest: u.manifest }
    }
    check(!Object.keys(fields).length, "check")
    publish(u, releases)
  }
  if (["pause", "resume", "override", "signals"].includes(route)) control(u, route, data, now)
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
  let held = halted(u)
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
    if (blocked(s, name)) {
      if (!(held && recallable(w)))
        advance(u, name, w, p, node, busy.has(name), now, worker === name ? data : undefined)
    } else if (w.state === "healthy" && worker !== name && !row.pending.length) continue
    else if (["idle", "update_available", "healthy"].includes(w.state) ||
      JSON.stringify(w.targets) !== JSON.stringify(row.target_versions)) {
      const state = row.pending.length ? "update_available" : "idle"
      if (state !== w.state) transition(u, name, w, state, now)
    }
  }
  if (dry) return { ...ok, plan, dry_run: true }

  trip(u, now)
  held = halted(u)
  if (held)
    for (const name of Object.keys(nodes))
      if (recallable(workers[name])) recall(u, name, workers[name], now)
  const autos = Object.entries<Data>(policies).filter(([name, p]) => p.mode === "auto" && channels.includes(p.channel) &&
    nodes[name].installed_versions && !nodes[name].revoked)
  clock(u, autos, now)
  const waves = u.policy.staged_rollout ? cohorts(autos, u.policy.rollout_waves) : new Map<string, number>()
  const limit = u.policy.max_update_starts
  const starts: number[] = u.starts = (u.starts ?? []).filter((at: number) =>
    limit && now - at < u.policy.update_start_window_seconds)
  const active = Object.keys(nodes).filter(name => blocked(s, name) && !nodes[name].revoked)
  // Admit queued requests before automatic candidates, after releasing completed slots.
  for (const queued of [true, false]) {
    for (const row of rows) {
      const name = row.worker_id, w = workers[name], p = policies[name]
      if (!w || nodes[name].revoked || blocked(s, name) || !!w.queue !== queued) continue
      if (active.length >= Math.min(u.policy.max_concurrent_updates, p.max_concurrent_updates)) continue
      if (!queued && !(["status", "heartbeat"].includes(route) && p.mode === "auto" &&
        p.channel !== "pinned" && w.state === "update_available" && inWindow(p.maintenance_window, now) &&
        admits(u, name, p, nodes[name], waves.get(name), now))) continue
      // Rollbacks restore a known release, so a hold or the start cap never delays them.
      if (!queued || w.queue.action === "update") {
        if (held || limit && starts.length >= limit) continue
        if (limit) starts.push(now)
      }
      Object.assign(w, w.queue ?? { components: row.pending, action: "update", force: false },
        { requested: queued, targets: row.target_versions, failure: null, timestamps: {} })
      delete w.queue
      transition(u, name, w, "draining", now)
      active.push(name)
      if (!busy.has(name)) issue(u, name, w, now)
    }
  }
  if (worker) {
    if (!blocked(s, worker)) return checkIn(u, policies[worker])
    const w = workers[worker]
    if (!["updating", "rolling_back"].includes(w.state)) return { draining: true }
    w.delivered = true
    return { draining: true, pending_update: w.directive }
  }
  for (const row of rows) {
    const w = workers[row.worker_id] ?? {}
    Object.assign(row, { state: w.state ?? "idle", deferred: w.deferred ?? false, failure: w.failure ?? null,
      timestamps: w.timestamps ?? {}, queued: !!w.queue, can_rollback: !!w.previous,
      wave: waves.get(row.worker_id) ?? null })
  }
  return { ...ok, capabilities, policy: u.policy, manifest: u.manifest, workers: rows,
    active_rollouts: active, history: u.history, plan, ...overview(u, rows, active, starts) }
}

export function api(s: Data, running: Data[], now: number, method: string, path: string, data: Data) {
  let route = path.slice("/api/updates/".length)
  try {
    const match = route.match(/^workers\/([\w.-]+)\/rollback$/)
    if (match && method === "POST") {
      route = "rollback"
      data = { worker_id: match[1] }
    } else if (!["GET status", "GET policy", "PUT policy", "POST check", "POST rollout",
      "POST pause", "POST resume", "POST override", "POST signals"].includes(method + " " + route))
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
