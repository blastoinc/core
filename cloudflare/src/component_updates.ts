import { VERSION } from "./update"

export const ORDER = ["core", "admin", "bots", "vibe", "pulse", "worker_regular", "worker_ai"]
export const API = { api_version: "2026-12-22", capabilities: [
  "component_auto_updates", "versioned_migrations", "crash_recovery_rollback",
] }
const read = ["health", "status", "updates/components", "recovery/status", "recovery/snapshots"]
const write = ["updates/rollout", "updates/rollback", "recovery/restore", "recovery/snapshots", "recovery/crash-report"]
type Data = Record<string, any>
type Store = { get(key: string): any, put(key: string, value: unknown): void }
const key = "component-updates"
export class Busy extends Error {}
class Timeout extends Error {}

async function adapter(config: Data, action: string, payload: Data, signal: AbortSignal): Promise<Data> {
  const base = config.url.replace(/\/+$/, "")
  if (!base.startsWith("https://")) throw Error()
  const health = action === "health"
  const headers = new Headers({"Content-Type": "application/json"})
  if (config.token) headers.set("Authorization", "Bearer " + config.token)
  const response = await fetch(base + (health ? "/api/health" : "/api/updates/" + action), {
    method: health ? "GET" : "POST", headers, signal, redirect: "error",
    body: health ? undefined : JSON.stringify(payload),
  })
  if (!response.ok) throw Error()
  return response.json()
}

export async function plan(component: Data, migrations: Data[]) {
  let version = component.schema_version
  const pending = []
  for (const m of migrations) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m.script))
    const checksum = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
    if (typeof m.script !== "string" || !Number.isSafeInteger(m.version) || m.version < 1 || checksum !== m.checksum)
      throw Error("migration checksum")
    if (m.version <= version) {
      if (component.checksums[m.version] !== checksum) throw Error("migration drift")
      continue
    }
    if (m.version !== version + 1 || !(m.phase === "expand" ||
        (m.phase === "contract" && m.backward_compatible === true))) throw Error("unsafe migration")
    pending.push(m)
    version = m.version
  }
  return pending
}

export class ComponentUpdates {
  constructor(private store: Store, private configs: Data = {}, private call = adapter,
    private clock = () => Date.now() / 1000, private schedule = (_expires: number) => {},
    private alertHook?: string) {}

  private load(): Data {
    const s = this.store.get(key) ?? { components: {}, snapshots: [], migrations: [], incidents: [], active: null }
    for (const name of ORDER) {
      const cfg = this.configs[name] ?? {}
      const c = s.components[name] ??= {
        current_version: cfg.current_version ?? (name === "core" ? VERSION : "unknown"),
        schema_version: cfg.schema_version ?? 0, checksums: {}, health_status: "unknown",
        crashes: [], safe_mode: false, last_known_good_snapshot_id: null,
      }
      c.update_adapter_configured = !!cfg.url
      c.target_version = cfg.target_version ?? c.current_version
      c.crashes = c.crashes.filter((t: number) => t > this.clock() - 300)
      c.crash_count = c.crashes.length
    }
    return s
  }

  private save(s: Data) {
    // Synchronous Durable Object SQL operations cannot interleave across requests.
    if (this.store.get(key)?.revision !== s.revision) throw new Busy()
    s.revision = crypto.randomUUID()
    this.store.put(key, s)
  }

  private checkpoint(s: Data, component: string | null, timeout: number) {
    Object.assign(s.active, { component, expires: this.clock() + timeout })
    this.save(s)
    this.schedule(s.active.expires)
  }

  async expire() {
    const s = this.load()
    if (s.active) {
      if (s.active.expires <= this.clock()) await this.recover(s, "slot timeout")
      else this.schedule(s.active.expires)
    }
  }

  private async invoke(a: Data, component: string, action: string, data: Data = {}) {
    if (this.store.get(key)?.active?.id !== a.id) throw new Busy()
    a.action = action
    const remaining = (a.expires - this.clock()) * 1000
    if (remaining <= 0) throw new Timeout()
    const controller = new AbortController()
    let timer: number | null = null
    try {
      const result = await Promise.race([
        this.call(this.configs[component], action, { component, lease: a.id, expires: a.expires, ...data }, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new Timeout()); controller.abort() }, remaining)
        }),
      ])
      if (this.clock() >= a.expires) throw new Timeout()
      if (result.ok !== true) throw Error(action)
      return result
    } finally { clearTimeout(timer) }
  }

  private async restore(s: Data, snap: Data, names: string[], safe: boolean) {
    s.active.restoring = true
    const failed = []
    for (const name of [...names].reverse()) {
      const c = s.components[name], old = snap.manifest[name]
      try {
        if (snap.backups[name]) {
          this.checkpoint(s, name, 30)
          await this.invoke(s.active, name, "restore", { snapshot_id: snap.backups[name], safe_mode: safe,
            target_version: old.current_version, schema_version: old.schema_version })
        } else if (safe || c.current_version !== old.current_version || c.update_adapter_configured) throw Error()
        else continue
        Object.assign(c, structuredClone(old), { safe_mode: safe, health_status: "recovered",
          last_known_good_snapshot_id: snap.id })
        if (!safe) Object.assign(c, { crashes: [], crash_count: 0 })
      } catch (e) {
        if (e instanceof Busy) throw e
        failed.push(name)
        Object.assign(c, { safe_mode: true, health_status: "restore_failed" })
      }
    }
    return failed
  }

  private async recover(s: Data, reason: string) {
    const a = s.active
    const incident: Data = { action: a.action ?? null, restore_failed: a.restore_failed ?? [], time: this.clock(), component: a.component, reason,
      rollout_id: a.id, snapshot_id: a.snapshot_id, alert_hook: this.alertHook ?? null }
    s.incidents.push(incident)
    if (a.touched.length) {
      const snap = s.snapshots.find((x: Data) => x.id === a.snapshot_id)
      a.id = crypto.randomUUID()
      incident.restore_failed = await this.restore(s, snap, a.touched, true)
    }
    s.active = null
    this.save(s)
    return { ok: false, incident }
  }

  async handle(method: string, path: string, b: Data = {}): Promise<Data> {
    if (!(method === "GET" ? read : method === "POST" ? write : []).includes(path)) throw Error()
    const s = this.load()
    if (method === "GET") return { ...API, ok: true,
      components: ORDER.map(component => ({component, ...s.components[component]})),
      snapshots: s.snapshots.map(({backups, ...rest}: Data) => rest),
      migrations: s.migrations, incidents: s.incidents, active: s.active,
      watchdog: { threshold: 3, window_seconds: 300 } }
    const name = b.component ?? null
    if (name !== null && !ORDER.includes(name)) throw Error()
    const crash = path === "recovery/crash-report"
    if (crash && !name) throw Error()
    if (s.active) {
      if (crash && s.active.touched.includes(name) && !s.active.restoring) {
        s.components[name].crashes.push(this.clock())
        s.active.component = name
        return this.recover(s, "startup crash")
      }
      if (s.active.expires <= this.clock()) return this.recover(s, "slot timeout")
      throw new Busy()
    }
    const c = s.components[name]
    if (crash) {
      if (!c) throw Error()
      c.crashes.push(this.clock())
      Object.assign(c, { crash_count: c.crashes.length, health_status: "crashed" })
      if (c.crash_count < 3 || c.safe_mode) {
        this.save(s)
        return { ok: true, ...c }
      }
      c.safe_mode = true
    }
    const a: Data = s.active = { id: crypto.randomUUID(), touched: [], component: name }
    if (["updates/rollback", "recovery/restore"].includes(path) || crash) {
      const sid = (!crash && b.snapshot_id) || (c ? c.last_known_good_snapshot_id : s.snapshots.at(-1)?.id)
      const snap = s.snapshots.find((x: Data) => x.id === sid)
      if (!snap && !crash) throw Error()
      if (snap?.component && name && name !== snap.component) throw Error()
      const scope = name ?? snap?.component
      a.snapshot_id = sid ?? null
      a.touched = snap ? (scope ? [scope] : [...ORDER]) : []
      this.checkpoint(s, name, 30)
      if (crash) {
        const result = await this.recover(s, "crash loop")
        return { ...result, ok: !!snap && !result.incident.restore_failed.length, ...c }
      }
      const failed = await this.restore(s, snap, a.touched, false)
      if (failed.length) {
        a.touched = []
        a.restore_failed = failed
        return this.recover(s, "restore failed")
      }
      s.active = null
      this.save(s)
      return { ok: true, snapshot_id: sid }
    }

    const timeout = b.timeout_seconds ?? 60
    if (!(typeof timeout === "number" && timeout > 0 && timeout <= 900)) throw Error()
    const names = ORDER.filter(n => s.components[n].update_adapter_configured && (!name || name === n))
    const snap: Data = { id: a.id, component: name, created_at: this.clock(), backups: {}, manifest: {} }
    for (const n of ORDER) {
      const {current_version, schema_version, checksums} = s.components[n]
      snap.manifest[n] = { current_version, schema_version, checksums: {...checksums} }
    }
    a.snapshot_id = snap.id
    this.checkpoint(s, null, timeout)
    const steps = []
    try {
      for (const n of names) {
        this.checkpoint(s, n, timeout)
        const backup = await this.invoke(a, n, "snapshot")
        const token = backup.snapshot_id, row = s.components[n]
        const version = backup.version ?? row.current_version
        if (!version || typeof version !== "string" || version === "unknown" ||
            (backup.schema_version ?? row.schema_version) !== row.schema_version) throw Error("snapshot manifest mismatch")
        row.current_version = snap.manifest[n].current_version = version
        if (!token || typeof token !== "string") throw Error()
        snap.backups[n] = token
      }
      s.snapshots.push(snap)
      for (const n of ORDER) {
        const row = s.components[n]
        if (names.includes(n) && !row.safe_mode && row.health_status !== "crashed")
          row.last_known_good_snapshot_id = snap.id
      }
      this.save(s)
      if (path === "updates/rollout") {
        for (const n of ORDER) {
          if (!names.includes(n)) {
            steps.push({ component: n, status: "skipped" })
            continue
          }
          this.checkpoint(s, n, timeout)
          const row = s.components[n], cfg = this.configs[n]
          a.action = "target validation"
          const target = b.targets?.[n] ?? b.target_version ?? row.target_version
          if (typeof target !== "string" || !target || target === "unknown") throw Error()
          a.action = "migration validation"
          const pending = await plan(row, b.migrations?.[n] ?? cfg.migrations ?? [])
          await this.invoke(a, n, "preflight", { target_version: target })
          for (const migration of pending)
            if ((await this.invoke(a, n, "dry-run", { migration })).backward_compatible !== true) throw Error()
          a.touched.push(n)
          this.save(s)
          for (const migration of pending) {
            await this.invoke(a, n, "migrate", { migration })
            row.checksums[migration.version] = migration.checksum
            row.schema_version = migration.version
            s.migrations.push({component: n, version: migration.version, checksum: migration.checksum, rollout_id: a.id})
          }
          await this.invoke(a, n, "deploy", { target_version: target })
          const h = await this.invoke(a, n, "health")
          const age = this.clock() - h.heartbeat
          if (h.version !== target || h.schema_version !== row.schema_version || h.db_read_write !== true ||
              typeof h.heartbeat !== "number" || !(age >= 0 && age <= timeout)) throw Error()
          Object.assign(row, { current_version: target, health_status: "healthy", safe_mode: false, crashes: [], crash_count: 0 })
          steps.push({component: n, status: "updated"})
        }
      }
      s.active = null
      this.save(s)
      return { ok: true, snapshot_id: snap.id, steps }
    } catch (e) {
      if (e instanceof Busy) throw e
      return this.recover(s, e instanceof Timeout ? "slot timeout" : "update failed")
    }
  }
}
