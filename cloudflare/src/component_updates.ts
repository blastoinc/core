import { allows, holds, decide } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { VERSION } from "./update"

export const ORDER = ["core", "admin", "bots", "vibe", "pulse", "worker_regular", "worker_ai"]
export const API = { api_version: "2026-12-22", capabilities: [
  "component_auto_updates", "versioned_migrations", "crash_recovery_rollback",
] }
type Data = Record<string, any>
export type ComponentStore = { get(key: string): any, put?(key: string, value: unknown): void,
  compareAndPut?(key: string, revision: string | undefined, value: Data): Promise<void> }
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
    method: health ? "GET" : "POST", headers, signal, redirect: "manual",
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
    const step = decide("migrationStep", { script: typeof m.script === "string", version: m.version,
      checksum: checksum === m.checksum, current: version, applied: component.checksums[m.version] === checksum,
      phase: m.phase, backward_compatible: m.backward_compatible })
    if (step === "skip") continue
    if (step !== "apply") throw Error(step)
    pending.push(m)
    version = m.version
  }
  return pending
}

export class ComponentUpdates {
  constructor(private store: ComponentStore, private configs: Data = {}, private call = adapter,
    private clock = () => Date.now() / 1000, private schedule = (_expires: number) => {},
    private alertHook?: string) {}

  private async load(): Promise<Data> {
    const s = await this.store.get(key) ?? { components: {}, snapshots: [], migrations: [], incidents: [], active: null }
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

  private async save(s: Data) {
    const previous = s.revision
    s.revision = crypto.randomUUID()
    if (this.store.compareAndPut) await this.store.compareAndPut(key, previous, s)
    else {
      // Synchronous Durable Object SQL operations cannot interleave across requests.
      if (this.store.get(key)?.revision !== previous) throw new Busy()
      this.store.put!(key, s)
    }
  }

  private async checkpoint(s: Data, component: string | null, timeout: number) {
    Object.assign(s.active, { component, expires: this.clock() + timeout })
    await this.save(s)
    this.schedule(s.active.expires)
  }

  async expire() {
    const s = await this.load()
    if (s.active) {
      if (s.active.expires <= this.clock()) await this.recover(s, "slot timeout")
      else this.schedule(s.active.expires)
    }
  }

  private async invoke(a: Data, component: string, action: string, data: Data = {}) {
    if ((await this.store.get(key))?.active?.id !== a.id) throw new Busy()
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
          await this.checkpoint(s, name, 30)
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
    await this.save(s)
    return { ok: false, incident }
  }

  async handle(method: string, path: string, b: Data = {}): Promise<Data> {
    if (!holds("componentRoute", method + " " + path)) throw Error()
    const s = await this.load()
    if (method === "GET") return { ...API, ok: true,
      components: ORDER.map(component => ({component, ...s.components[component]})),
      snapshots: s.snapshots.map(({backups, ...rest}: Data) => rest),
      migrations: s.migrations, incidents: s.incidents, active: s.active,
      watchdog: { threshold: 3, window_seconds: 300 } }
    const name = b.component ?? null
    if (name !== null && !allows("componentName", name)) throw Error()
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
      if (!allows("crashLoop", { crash_count: c.crash_count, safe_mode: c.safe_mode })) {
        await this.save(s)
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
      await this.checkpoint(s, name, 30)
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
      await this.save(s)
      return { ok: true, snapshot_id: sid }
    }

    const timeout = b.timeout_seconds ?? 60
    if (!allows("rolloutTimeout", timeout)) throw Error()
    const names = ORDER.filter(n => s.components[n].update_adapter_configured && (!name || name === n))
    const snap: Data = { id: a.id, component: name, created_at: this.clock(), backups: {}, manifest: {} }
    for (const n of ORDER) {
      const {current_version, schema_version, checksums} = s.components[n]
      snap.manifest[n] = { current_version, schema_version, checksums: {...checksums} }
    }
    a.snapshot_id = snap.id
    await this.checkpoint(s, null, timeout)
    const steps = []
    try {
      for (const n of names) {
        await this.checkpoint(s, n, timeout)
        const backup = await this.invoke(a, n, "snapshot")
        const token = backup.snapshot_id, row = s.components[n]
        const version = backup.version ?? row.current_version
        if (!allows("snapshotManifest", { version, schema_version: backup.schema_version ?? row.schema_version,
          expected_schema: row.schema_version })) throw Error("snapshot manifest mismatch")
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
      await this.save(s)
      if (path === "updates/rollout") {
        for (const n of ORDER) {
          if (!names.includes(n)) {
            steps.push({ component: n, status: "skipped" })
            continue
          }
          await this.checkpoint(s, n, timeout)
          const row = s.components[n], cfg = this.configs[n]
          a.action = "target validation"
          const target = b.targets?.[n] ?? b.target_version ?? row.target_version
          if (!allows("rolloutTarget", target)) throw Error()
          a.action = "migration validation"
          const pending = await plan(row, b.migrations?.[n] ?? cfg.migrations ?? [])
          await this.invoke(a, n, "preflight", { target_version: target })
          for (const migration of pending)
            if ((await this.invoke(a, n, "dry-run", { migration })).backward_compatible !== true) throw Error()
          a.touched.push(n)
          await this.save(s)
          for (const migration of pending) {
            await this.invoke(a, n, "migrate", { migration })
            row.checksums[migration.version] = migration.checksum
            row.schema_version = migration.version
            s.migrations.push({component: n, version: migration.version, checksum: migration.checksum, rollout_id: a.id})
          }
          await this.invoke(a, n, "deploy", { target_version: target })
          const h = await this.invoke(a, n, "health")
          if (!allows("componentHealthy", { version: h.version, target, schema_version: h.schema_version,
            expected_schema: row.schema_version, db_read_write: h.db_read_write, timeout,
            age: typeof h.heartbeat === "number" ? this.clock() - h.heartbeat : null })) throw Error()
          Object.assign(row, { current_version: target, health_status: "healthy", safe_mode: false, crashes: [], crash_count: 0 })
          steps.push({component: n, status: "updated"})
        }
      }
      s.active = null
      await this.save(s)
      return { ok: true, snapshot_id: snap.id, steps }
    } catch (e) {
      if (e instanceof Busy) throw e
      const recovered = await this.recover(s, e instanceof Timeout ? "slot timeout" : "update failed")
      // Recovery and lease cleanup still run, but a policy runtime failure is reported as 503.
      if (isBlastoRuntimeError(e)) throw e
      return recovered
    }
  }
}
