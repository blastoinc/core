// Policy mutations run synchronously with the durable fleet state. Hash before entering the transaction.
import { movedRows } from "./archive"
import registry from "../../blasto_node/trust.json"
import { equal, hash } from "./auth"
import { allows, ask, decide, holds, verdict } from "./blasto-policy"
import { t } from "./i18n"
import type { Language } from "./languages"
import { scrub } from "./redaction"

type Data = Record<string, any>
const scopes = new Set(Object.values(registry.actions).flat().map(a => a.replace(".", ":")))
const columns = "id at tenant actor surface bot_id task_id action risk_tier decision inputs outputs undo".split(" ")
const status = { invalid_request: 400, forbidden: 403, carplay_forbidden: 403, invalid_lease: 403, not_found: 404,
  approval_required: 409, approval_invalid: 409, paused: 409, breaker_open: 409, undo_unavailable: 409,
  CONTEXT_LIMIT_EXCEEDED: 413, cap_exceeded: 429 }
type Code = keyof typeof status
export class Reject extends Error {
  constructor(public code: Code = "invalid_request", public details: Data = {}) { super(code) }
  response(lang: Language) {
    return Response.json({ ok: false, api_version: "v1", code: this.code, error: t(`trust_${this.code}`, lang), ...this.details },
      { status: status[this.code], headers: { "Cache-Control": "no-store" } })
  }
}
function check(ok: unknown, code: Code = "invalid_request"): asserts ok {
  if (!ok) throw new Reject(code)
}
function identifier(value: unknown) {
  check(typeof value === "string" && holds("trustName", value))
  return value
}
export function context(data: Data): Data {
  const found = Object.fromEntries(registry.context.filter(k => k in data).map(k => [k, data[k] ?? null]))
  check(!Object.keys(found).length || allows("trustContext", found))
  return found
}
export const surface = (...values: unknown[]) => decide("trustSurface", values)
export function tier(action: string, requested?: string) {
  const risk = decide("trustTier", { requested, floor: Object.entries(registry.actions).find(([, actions]) => actions.includes(action))?.[0] })
  check(risk)
  return risk
}
const uid = () => crypto.randomUUID()
const find = (rows: Data[], id: string) => rows.find(r => r.id === id)
const scale = (key: string) => key === "spend_usd" ? 1000000 : 1
function metrics(data: Data): Data {
  check(data && typeof data === "object" && (!Object.keys(data).length && !Array.isArray(data) || allows("trustMetrics", data)))
  return data
}
function matches(stop: Data, item: Data) {
  return ["tenant", "user", "global"].includes(stop.scope) || item[stop.scope + "_id"] === stop.scope_id
}
function project({ digest, binding, hits, ...rest }: Data) { return rest }
function csvCell(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return '"' + (/^\s*[=+@-]/.test(text) ? "'" : "") + text.replaceAll('"', '""') + '"'
}
export function control(url: URL, method: string, data: Data): Data | undefined {
  const action = registry.routes.find(([m, p]) =>
    m.split("|").includes(method) && new RegExp("^/api/" + p + "$").test(url.pathname))?.[2]
  if (!action) return
  check(!url.searchParams.has("lease_token"), "invalid_lease")
  check(!url.searchParams.has("project") || !("project" in data) || url.searchParams.get("project") === data.project)
  if (method !== "GET")
    check(registry.context.every(k => !url.searchParams.has(k) || url.searchParams.get(k) === data[k]))
  const args = { ...Object.fromEntries(url.searchParams), ...data }
  const meta = new Set([...registry.context, "risk_tier", "approval_id", "lease_token", "surface", "usage"])
  const body = Object.fromEntries(Object.entries(args).filter(([k]) => !meta.has(k)))
  return { ...Object.fromEntries(Object.entries(args).filter(([k]) => meta.has(k))),
    action, payload: { method, path: url.pathname, body } }
}

function canonical(data: unknown) {
  return JSON.stringify(data, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item)
}
export async function prepare(data: Data, issue = false) {
  const token = issue ? "bt_" + uid() + uid() : data.lease_token
  const digest = typeof token === "string" && token ? await hash(token) : ""
  const binding = await hash(canonical([data.action, context(data), data.payload ?? {}, data.usage ?? {}]))
  return { token, digest, binding }
}
type Prepared = Awaited<ReturnType<typeof prepare>>

export class Trust {
  private db: Data
  private at: string
  constructor(private state: Data, private user: string, private now = Date.now() / 1000,
    public origin = "api", private clean: (v: any) => any = scrub,
    private archived?: (rows: number) => Iterable<string>) {
    this.db = state.trust?.["u:" + user] ?? {}
    this.at = new Date(now * 1000).toISOString()
  }

  private rows(key: string): Data[] { return this.db[key] ?? [] }
  private save() { (this.state.trust ??= {})["u:" + this.user] = this.db }
  private append(key: string, row: Data): Data {
    this.save()
    const rows = this.db[key] ??= []
    rows.push(row)
    return row
  }
  audit(action: string, decision: string, ctx: Data, inputs: unknown = null, outputs: unknown = null,
    risk_tier = "write_reversible", undo?: Data): string {
    return this.append("audit", this.clean({ id: uid(), at: this.at, actor: this.user, tenant: this.user,
      surface: this.origin, action, risk_tier, decision, inputs, outputs, ...context(ctx), ...(undo && { undo }) })).id
  }
  paused(ctx: Data) {
    return !!this.state.trust_global || this.rows("stops").some(s => matches(s, ctx))
  }
  /** When everything of this user was stopped last, in seconds. It stays known after the stop has ended. */
  stoppedAt(): number { return Math.max(this.state.trust_stopped_at ?? 0, this.db.stopped_at ?? 0) }
  usage(ctx: Data, delta?: Data, record = false, observed = false): { headroom: Data[], alerts: Data[], frozen: boolean } {
    const change = metrics(delta ?? {}), headroom: Data[] = [], alerts: Data[] = [], updates: Data = {}
    const caps: { row: Data, factor: number, used: number, next: number, ceiling: number }[] = []
    let frozen = false, exceeded = false
    for (const scope of ["tenant", "user", "bot"]) {
      if (scope === "bot" && !ctx.bot_id) continue
      const key = scope + (scope === "bot" ? ":" + ctx.bot_id : "")
      const policy = find(this.rows("policies"), key)
      for (const period of ["daily", "monthly"]) {
        const date = this.at.slice(0, period === "daily" ? 10 : 7)
        const bucket = key + "/" + period, old = this.db.counts?.[bucket]
        const counts = old?.date === date ? old.counts : {}, next: Data = {}
        for (const metric of registry.metrics) {
          const factor = scale(metric), used = counts[metric] ?? 0
          const amount = used + Math.round((change[metric] ?? 0) * factor)
          check(Number.isSafeInteger(amount))
          next[metric] = amount
          const limit = policy?.[period]?.[metric] ?? null
          const row: Data = { scope, period, date, metric, used: used / factor, limit, remaining: null }
          if (scope === "bot") row.bot_id = ctx.bot_id
          if (limit !== null) caps.push({ row, factor, used, next: amount, ceiling: Math.round(limit * factor) })
          headroom.push(row)
        }
        updates[bucket] = { date, counts: next }
      }
    }
    const judged = caps.length ? verdict<[number, boolean, boolean, boolean, boolean][]>("trustCaps",
      caps.map(({ used, next, ceiling }) => ({ used, next, ceiling }))) : []
    judged.forEach(([left, spent, over, most, nearly], i) => {
      const { row, factor } = caps[i]
      row.remaining = left / factor
      frozen ||= spent
      exceeded ||= over
      if (most) alerts.push({ ...row, threshold: 75 })
      if (nearly) alerts.push({ ...row, threshold: 90 })
    })
    if (delta && (frozen || exceeded) && !observed) throw new Reject("cap_exceeded", { headroom, alerts, frozen })
    if (record) {
      this.save()
      Object.assign(this.db.counts ??= {}, updates)
      return this.usage(ctx)
    }
    return { headroom, alerts, frozen }
  }

  reserveRun(job: Data, action: string, inputs: Data, env: Data) {
    check(!this.paused(job), "paused")
    const usage: Data = { tool_calls: 1 }
    for (const { metric, limit } of this.usage(job).headroom) {
      if (["tokens", "spend_usd"].includes(metric) && limit !== null) {
        const bound = env["BLASTO_AI_MAX_" + metric.toUpperCase()]
        if (!bound || !/^[0-9]+(?:\.[0-9]+)?$/.test(bound) || Number(bound) <= 0)
          throw new Reject("cap_exceeded", { metric })
        usage[metric] = Number(bound)
      }
    }
    this.usage(job, usage, true)
    this.audit(action, "allow", job, inputs, usage, tier(action))
    return usage
  }
  modelResult(job: Data, reserved: Data, usage: Data, message: Data) {
    const extra: Data = {}
    for (const [key, field] of [["tokens", "total_tokens"], ["spend_usd", "spend_usd"]]) {
      const value = usage?.[field]
      if (typeof value === "number" && value > 0 && value < 1e9) {
        const units = Math.round(value * scale(key)) - Math.round((reserved[key] ?? 0) * scale(key))
        if (units > 0) extra[key] = units / scale(key)
      }
    }
    if (Object.keys(extra).length) this.usage(job, extra, true, true)
    this.audit("model.infer", "completed", job, null, { message, additional_usage: extra }, "read")
  }
  finishRun(job: Data, data: Data) {
    const fields = ["report", "patch", "error", "model", "provider", "duration_s"]
    this.audit("jobs.run", job.status, job, null, Object.fromEntries(fields.filter(k => k in data).map(k => [k, data[k]])))
  }

  // Heartbeats and completions contain overlapping windows of the same stream.
  reportTools(job: Data, events?: Data[], previous: Data[] = []) {
    if (!Array.isArray(events)) return false
    const old = previous.map(event => JSON.stringify(event)), next = events.map(event => JSON.stringify(event))
    let overlap = Math.min(old.length, next.length)
    while (overlap && !old.slice(-overlap).every((value, i) => value === next[i])) overlap--
    const calls = events.slice(overlap).filter(event => event?.type === "tool_call")
    if (!calls.length) return false
    for (const event of calls) this.audit("tool.call", "reported", job, event, null, "high_risk")
    return this.usage(job, { tool_calls: calls.length }, true, true).frozen
  }

  private lease(digest: string, ctx: Data, required: string[]) {
    const lease = this.rows("leases").find(r => equal(r.digest, digest))
    check(lease && !lease.revoked && lease.expires_at > this.now &&
      registry.context.every(k => ctx[k] === lease[k]) && required.every(k => lease.scopes.includes(k)), "invalid_lease")
    check(!this.paused(ctx), "paused")
    return lease
  }

  action(data: Data, mode: string, prepared: Prepared, direct = false) {
    const ctx = context(data), action = identifier(data.action), risk = tier(action, data.risk_tier)
    const payload = data.payload === undefined ? {} : data.payload
    check(payload && typeof payload === "object" && !Array.isArray(payload))
    const delta = { ...metrics(data.usage === undefined ? {} : data.usage) }
    delta.tool_calls = Math.max(action === "jobs.submit" ? 0 : 1, delta.tool_calls ?? 0)
    const external = risk === "high_risk" || ["calendar.write", "tasks.write", "email.draft"].includes(action)
    if (external) delta.outbound_actions = Math.max(1, delta.outbound_actions ?? 0)
    const preview = this.clean(payload), commit = mode === "commit"
    if (["browser.action", "remote.input"].includes(action) && preview.body && typeof preview.body === "object")
      for (const key of ["text", "value", "key", "keys"])
        if (key in preview.body) preview.body[key] = "[REDACTED]"
    const result: Data = { action, risk_tier: risk, decision: "allow", preview,
      side_effects: external ? ["external_action"] : risk === "read" ? [] : ["write"], headroom: this.usage(ctx).headroom }
    let approval: Data | undefined
    try {
      check(!this.paused(ctx), "paused")
      if (["model.infer", "jobs.run"].includes(action))
        for (const { metric, limit } of result.headroom)
          if (["tokens", "spend_usd"].includes(metric) && limit !== null && !delta[metric])
            throw new Reject("cap_exceeded", { metric })
      this.usage(ctx, delta)
      if (data.lease_token != null || (commit && ctx.bot_id && !direct)) {
        const lease = this.lease(prepared.digest, ctx, [action.replace(".", ":")])
        this.origin = surface(this.origin, lease.surface)
      }
      approval = find(this.rows("approvals"), data.approval_id)
      if (data.approval_id != null) {
        check(approval && approval.status === "approved" && approval.binding === prepared.binding &&
          approval.risk_tier === risk, "approval_invalid")
        this.origin = surface(this.origin, approval.surface, approval.decision_surface)
      }
      if (risk === "high_risk") {
        if (this.origin === "carplay")
          check(registry.spoken_carplay.includes(action) && (!approval || approval.spoken_confirmation), "carplay_forbidden")
        // Once queued, a tenant's action cannot opt back into inline consent by dropping fields.
        direct = direct && commit && this.origin !== "carplay" && registry.actions.high_risk.includes(action)
          && !this.rows("approvals").some(r => r.action === action && !r.direct_consent)
        if (direct && !approval) {
          approval = this.append("approvals", { id: uid(), user: this.user, actor: this.user, action, risk_tier: risk,
            status: "approved", surface: this.origin, decision_surface: this.origin, created_at: this.at, decided_at: this.at,
            binding: prepared.binding, preview, direct_consent: true, spoken_confirmation: false, ...ctx })
          this.audit(action, "approved", ctx, { approval_id: approval.id }, project(approval), risk)
        }
        if (!approval) {
          Object.assign(result, { decision: "approval_required", code: "approval_required" })
          if (mode !== "dry-run")
            result.approval = project(this.append("approvals", { id: uid(), user: this.user, action, risk_tier: risk,
              status: "pending", surface: this.origin, created_at: this.at, binding: prepared.binding, preview, ...ctx }))
          if (commit) throw new Reject("approval_required", { approval: result.approval })
        }
      }
      if (commit) {
        this.usage(ctx, delta, true)
        if (approval) {
          approval.status = "consumed"
          result.approval = project(approval)
        }
      }
    } catch (e) {
      if (!(e instanceof Reject)) throw e
      Object.assign(result, { decision: "deny", code: e.code })
      if (mode !== "dry-run") {
        this.audit(action, e.code, ctx, preview, { code: e.code }, risk)
        throw e
      }
    }
    if (mode !== "dry-run")
      result.audit_id = this.audit(action, result.decision, ctx, preview,
        { usage: delta, approval_id: approval?.id ?? null, committed: commit,
          direct_consent: direct && risk === "high_risk" }, risk)
    return result
  }

  gate(data: Data, prepared: Prepared, sessionBot?: string) {
    const direct = this.origin === "api" &&
      !["bot_id", "store_id", "org_id", "surface", "usage", "lease_token", "approval_id", "risk_tier"].some(k => k in data)
    if (sessionBot) {
      check(!("bot_id" in data) || data.bot_id === sessionBot, "invalid_lease")
      data = { ...data, bot_id: sessionBot }
    }
    if (data.action === "jobs.submit") {
      for (const task of data.payload.body.tasks ?? [])
        check(task && typeof task === "object" &&
          !["bot_id", "store_id", "org_id", "lease_token", "risk_tier", "approval_id"].some(k => k in task))
    }
    if (data.action === "jobs.submit" && data.bot_id) {
      const body = data.payload.body
      check(!("tasks" in body) && body.id === data.task_id, "invalid_lease")
    }
    return this.action(data, "commit", prepared, direct)
  }

  queued(project: string, jobs: Data[], data: Data) {
    const revision = uid(), task_ids = jobs.map(j => j.task_id)
    for (const job of jobs) job.submission_id = revision
    const risk = tier("jobs.submit", data.risk_tier)
    const hook = { kind: "cancel_queued", project, task_ids, revision }
    this.audit("jobs.submit", "queued", data, null, { task_ids }, risk, risk === "write_reversible" ? hook : undefined)
  }

  private pause(stop: Data) {
    const drained = { jobs: 0, approvals: 0, leases: 0 }, global = stop.scope === "global"
    if (global) this.state.trust_stopped_at = this.now
    else if (stop.scope !== "bot") this.db.stopped_at = this.now
    if (global) this.state.trust_global = stop
    else if (!find(this.rows("stops"), stop.id)) this.append("stops", stop)
    for (const [key, db] of Object.entries<Data>(this.state.trust ?? {})) {
      if (!global && key !== "u:" + this.user) continue
      for (const row of db.approvals ?? [])
        if (matches(stop, row) && ["pending", "approved"].includes(row.status)) {
          row.status = "cancelled"
          drained.approvals++
        }
      for (const row of db.leases ?? [])
        if (matches(stop, row) && !row.revoked && row.expires_at > this.now) {
          row.revoked = true
          drained.leases++
        }
    }
    for (const queue of Object.values<Data>(this.state.queues))
      for (const job of Object.values<Data>(queue)) {
        if (!global && (job.owner_user_id ?? "owner") !== this.user) continue
        if (matches(stop, job) && ["waiting", "running", "needs_human"].includes(job.status)) {
          for (const k of ["lease_id", "lease_expires_at", "node_id", "lost_lease"]) delete job[k]
          job.status = "stopped"
          drained.jobs++
        }
      }
    this.audit("kill.pause", "paused", {}, stop, drained)
    return { stop, drained }
  }

  /** Every audit row, newest first. The older ones come from the archive. */
  private *audits(): Iterable<Data> {
    const rows = this.rows("audit"), moved = movedRows(rows)
    for (let i = rows.length - 1; i >= (moved ? 1 : 0); i--) yield rows[i]
    if (moved) for (const text of this.archived!(moved)) yield JSON.parse(text)
  }

  private undo(key: string, reason: string) {
    let row: Data | undefined, previous: Data | undefined
    for (const r of this.audits()) {
      const self = r.id === key, names = r.inputs?.audit_id === key
      if (!self && !names) continue
      const part = decide("auditMatch", { self, names, action: r.action, decision: r.decision })
      if (part === "undone") previous = r
      if (part !== "target") continue
      row = r // an undo always follows its row, so every one of them has been seen
      break
    }
    const step = decide("auditUndo", { found: !!row, tier: row?.risk_tier ?? "", hook: !!row?.undo, undone: !!previous })
    if (step === "undone" && previous) return { undone: true, audit_id: previous.id }
    if (step !== "undo" || !row) throw new Reject(step === "not_found" ? step : "undo_unavailable")
    const hook = row.undo
    if (hook.kind === "revoke_lease") find(this.rows("leases"), hook.id)!.revoked = true
    else if (hook.kind === "cancel_queued") {
      const queue = this.state.queues[hook.project]
      const jobs: Data[] = hook.task_ids.map((id: string) => queue?.[id])
      check(jobs.every(j => j && (j.owner_user_id ?? "owner") === this.user &&
        j.status === "waiting" && j.submission_id === hook.revision), "undo_unavailable")
      for (const job of jobs) job.status = "stopped"
    } else if (hook.kind === "restore_caps") {
      const policy = find(this.rows("policies"), hook.id)
      check(policy && policy.revision === hook.revision, "undo_unavailable")
      this.db.policies = this.rows("policies").filter(p => p !== policy)
      if (hook.previous) this.append("policies", hook.previous)
    } else throw new Reject("undo_unavailable")
    return { undone: true, audit_id: this.audit("audit.undo", "undone", row, { audit_id: key, reason }) }
  }

  private query(data: Data) {
    const limit = data.limit ?? "100", q = (data.q ?? "").toLowerCase()
    check(holds("auditLimit", String(limit)))
    const filters = { actor: "actor", bot: "bot_id", tenant: "tenant", action: "action",
      surface: "surface", risk_tier: "risk_tier" }
    const start = "from" in data ? Date.parse(data.from) : -Infinity
    const end = "to" in data ? Date.parse(data.to) : Infinity
    check(!Number.isNaN(start) && !Number.isNaN(end))
    const found: Data[] = []
    for (const row of this.audits()) {
      if (Object.entries(filters).some(([k, v]) => data[k] && data[k] !== row[v])) continue
      const at = Date.parse(row.at)
      if (start <= at && at <= end && JSON.stringify(row).toLowerCase().includes(q) && found.push(row) === +limit) break
    }
    return found
  }

  route(method: string, path: string, d: Data, prepared: Prepared): Data | string {
    const ctx = context(d)
    if (this.origin === "carplay" && method !== "GET")
      check(holds("carplayAllows", path), "carplay_forbidden")
    check(d.reason === undefined || typeof d.reason === "string" && d.reason.length <= 1000)
    const reason = this.clean((d.reason ?? "").trim())
    const { route, id: target } = JSON.parse(ask("trustRoute", method + " " + path.slice("/api/trust/".length)))
    if (["POST evaluate", "POST dry-run", "POST actions/commit"].includes(route))
      return this.action(d, route.split(/[ /]/).at(-1)!, prepared)
    if (route === "POST redact") {
      check("value" in d)
      return { value: this.clean(d.value) }
    }
    if (route === "GET approvals") {
      const filters = { status: "status", bot: "bot_id", user: "user", risk_tier: "risk_tier" }
      return { approvals: this.rows("approvals").slice().reverse().filter(a =>
        Object.entries(filters).every(([k, v]) => !d[k] || a[v] === d[k])).map(project) }
    }
    if (route === "POST approvals/:/approve" || route === "POST approvals/:/deny") {
      const approve = route.endsWith("approve"), row = find(this.rows("approvals"), target)
      check(row, "not_found")
      check(row.status === "pending", "approval_invalid")
      const spoken = d.spoken_confirmation === undefined ? false : d.spoken_confirmation
      check(typeof spoken === "boolean")
      if (approve) {
        check(!this.paused(row), "paused")
        if (surface(row.surface, this.origin) === "carplay" && !(spoken && registry.spoken_carplay.includes(row.action))) {
          this.audit(row.action, "carplay_forbidden", row, { approval_id: row.id }, null, row.risk_tier)
          throw new Reject("carplay_forbidden")
        }
      }
      Object.assign(row, { status: approve ? "approved" : "denied", actor: this.user,
        decision_surface: this.origin, reason, spoken_confirmation: spoken, decided_at: this.at })
      this.audit(row.action, row.status, row, { approval_id: row.id }, project(row), row.risk_tier)
      return { approval: project(row) }
    }
    if (route === "GET caps") return { policies: this.rows("policies") }
    if (route === "PUT caps") {
      const scope = d.scope
      check(["bot", "user", "tenant"].includes(scope))
      const policy: Data = { id: scope, scope, daily: metrics("daily" in d ? d.daily : {}),
        monthly: metrics("monthly" in d ? d.monthly : {}), revision: uid() }
      if (scope === "bot") Object.assign(policy, { id: "bot:" + identifier(ctx.bot_id), bot_id: ctx.bot_id })
      const old = find(this.rows("policies"), policy.id)
      if (old) this.db.policies = this.rows("policies").filter(p => p !== old)
      this.append("policies", policy)
      const hook = { kind: "restore_caps", id: policy.id, revision: policy.revision, previous: old ?? null }
      return { policy, audit_id: this.audit("caps.update", "allow", ctx, policy, null, "write_reversible", hook) }
    }
    if (route === "GET usage") return this.usage(ctx)
    if (route === "POST usage/check" || route === "POST usage/record") {
      check(!this.paused(ctx), "paused")
      const record = route.endsWith("record"), result = this.usage(ctx, metrics(d.usage), record)
      if (record) this.audit("usage.record", "allow", ctx, d.usage, { frozen: result.frozen })
      return result
    }
    if (route === "GET audit" || route === "GET audit/export") {
      check(["json", "csv"].includes(d.format ?? "json"))
      const rows = this.query(d)
      if (route.endsWith("export") && d.format === "csv")
        return [columns.join(","), ...rows.map(r => columns.map(k => csvCell(r[k] ?? "")).join(","))].join("\r\n") + "\r\n"
      return { entries: rows }
    }
    if (route === "POST audit/:/undo") return this.undo(target, reason)
    if (route === "POST leases" || route === "POST leases/verify") {
      check(Array.isArray(d.scopes) && d.scopes.length && d.scopes.every((k: string) => scopes.has(k)))
      check(ctx.bot_id && ctx.task_id)
      if (route.endsWith("verify")) return { valid: true, lease: project(this.lease(prepared.digest, ctx, d.scopes)) }
      check(!this.paused(ctx), "paused")
      const ttl = d.ttl_seconds === undefined ? 300 : d.ttl_seconds
      check(allows("leaseTerm", ttl))
      const lease = this.append("leases", { id: uid(), user: this.user, digest: prepared.digest, scopes: d.scopes,
        surface: this.origin, expires_at: this.now + ttl, revoked: false, ...ctx })
      const hook = { kind: "revoke_lease", id: lease.id }
      const audit_id = this.audit("leases.issue", "allow", ctx, project(lease), null, "write_reversible", hook)
      return { lease: project(lease), lease_token: prepared.token, audit_id }
    }
    if (route === "POST leases/:/revoke") {
      const lease = find(this.rows("leases"), target)
      check(lease, "not_found")
      lease.revoked = true
      this.audit("leases.revoke", "revoked", lease, { id: lease.id, reason })
      return { lease: project(lease) }
    }
    if (route === "GET kill-switch") {
      const stops = this.rows("stops").slice()
      if (this.state.trust_global) stops.push({ scope: "global", id: "global", scope_id: "global" })
      return { stops, paused: !!stops.length }
    }
    if (route === "POST kill-switch/pause" || route === "POST kill-switch/resume") {
      const scope = d.scope
      const { code, target, id } = verdict<{ code: Code | "", target: string, id: string }>("trustStop",
        { scope, user: this.user, scope_id: d.scope_id, context: ctx })
      if (code) throw new Reject(code)
      if (route.endsWith("pause")) return this.pause({ id, scope, scope_id: target, actor: this.user, reason, at: this.at })
      check(reason)
      if (scope === "bot") check(!this.rows("rules").some(r => r.bot_id === target && r.open), "breaker_open")
      if (scope === "global") delete this.state.trust_global
      else this.db.stops = this.rows("stops").filter(s => s.id !== id)
      this.audit("kill.resume", "resumed", ctx, { id, reason })
      return { resumed: true }
    }
    if (route === "GET breakers") return { rules: this.rows("rules").map(project), alerts: this.rows("alerts") }
    if (route === "PUT breakers" || route === "POST breakers/signals") {
      const bot_id = identifier(ctx.bot_id), service = identifier(d.service), signal = d.signal
      check(["error", "invariant"].includes(signal))
      let rule = this.rows("rules").find(r => r.bot_id === bot_id && r.service === service && r.signal === signal)
      if (route === "PUT breakers") {
        const { threshold, window_seconds = 60 } = d
        check(allows("breakerRule", { threshold, window_seconds }))
        rule ??= this.append("rules", { id: uid(), bot_id, service, signal, open: false })
        check(!rule.open, "breaker_open")
        Object.assign(rule, { threshold, window_seconds, hits: [] })
        this.audit("breaker.configure", "allow", ctx, project(rule))
        return { rule: project(rule) }
      }
      check(rule, "not_found")
      check(["pulse", "vibe"].includes(d.source))
      const count = Number(decide("signalCount", d.count))
      check(count > 0)
      let tripped = false
      if (!rule.open) {
        const cutoff = this.now - rule.window_seconds
        rule.hits = [...rule.hits.filter((v: number) => v > cutoff), ...Array(count).fill(this.now)]
        if (rule.hits.length >= rule.threshold) {
          tripped = rule.open = true
          this.append("alerts", { id: uid(), at: this.at, source: d.source, rule_id: rule.id, bot_id, service, signal })
          this.pause({ id: "bot:" + bot_id, scope: "bot", scope_id: bot_id, actor: this.user,
            reason: "breaker_open", at: this.at })
        }
      }
      this.audit("breaker.signal", rule.open ? "open" : "closed", ctx, project(rule))
      return { rule: project(rule), tripped }
    }
    if (route === "POST breakers/:/reset") {
      const rule = find(this.rows("rules"), target)
      check(rule, "not_found")
      check(reason)
      Object.assign(rule, { open: false, hits: [] })
      this.audit("breaker.reset", "closed", rule, { id: rule.id, reason })
      return { rule: project(rule) }
    }
    throw new Reject("not_found")
  }
}
