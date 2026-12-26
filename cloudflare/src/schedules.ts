// Shared wire format and clock rules with blasto_node/schedules.py.
import { allows, ask, textKinds } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { hasPermission, type User } from "./rbac"
import { Reject } from "./trust"
import { requirements, SPEED_MODES } from "./routing"
import { migratedPick } from "./tenants"

type Data = Record<string, any>
export const base = "/api/v1/schedules"
const options = ["labels", "risk_tier", "usage", "org_id", "store_id"]
const sourceFields = ["bot_id", "conversation_id", "vibe_project_id", "workspace_id", "repo"]
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
const stamp = (ms: number) => new Date(ms).toISOString()
function check(ok: unknown, code: "not_found" | "forbidden" | "invalid_request" = "invalid_request"): asserts ok {
  if (!ok) throw new Reject(code)
}
function text(value: unknown) {
  check(typeof value === "string" && value.trim())
  return value.trim()
}

export function nextRun(trigger: Data, now: number) {
  if (trigger.kind === "event") return null
  if (trigger.kind === "interval") {
    const next = now + trigger.every_seconds * 1000
    check(next < Date.UTC(10000, 0, 1))
    return stamp(next)
  }
  const format = new Intl.DateTimeFormat(undefined, { timeZone: trigger.timezone, hourCycle: "h23",
    calendar: "gregory", numberingSystem: "latn",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
  // Interpret local parts as UTC to measure the offset on either side of a transition.
  function wall(ms: number) {
    const parts = Object.fromEntries(format.formatToParts(ms).map(p => [p.type, Number(p.value)]))
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  }
  const day = 86400000, [hour, minute] = trigger.time.split(":").map(Number)
  const today = Math.floor(wall(now) / day) * day
  const last = today + (trigger.kind === "weekly" ? 16 : 3) * day
  for (let date = today; date <= last; date += day) {
    const target = date + (hour * 60 + minute) * 60000
    const matches = [target - day, target, target + day].map(ms => target + ms - wall(ms))
      .filter(ms => wall(ms) === target)
    // Skip gaps. Only the first instant of a repeated local time counts.
    if (matches.length && Math.min(...matches) > now) {
      if (trigger.kind === "weekly") {
        const local = Object.fromEntries(format.formatToParts(Math.min(...matches)).map(p => [p.type, Number(p.value)]))
        const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()
        if (weekday !== (trigger.weekday ?? 1)) continue
      }
      return stamp(Math.min(...matches))
    }
  }
  throw new Reject()
}

// Large application data stays here. The policy only needs to know that it is an object.
const shape = (value: unknown) => object(value) ? {} : value

function normalize(value: Data) {
  check(object(value) && allows("scheduleTrigger", { ...value, ...("filter" in value && { filter: shape(value.filter) }) }))
  const { kind } = value
  if (kind === "interval") return { kind, every_seconds: "every_seconds" in value ? value.every_seconds : value.every_minutes * 60 }
  if (kind === "daily") return { kind, time: text(value.time), timezone: text(value.timezone === undefined ? "UTC" : value.timezone) }
  if (kind === "weekly") return { kind, time: text(value.time), timezone: text(value.timezone === undefined ? "UTC" : value.timezone),
    weekday: value.weekday === undefined ? 1 : value.weekday }
  return { kind, event_type: text(value.event_type), ...("filter" in value && { filter: value.filter }) }
}

function source(value: Data = {}) {
  check(object(value))
  const fields = Object.fromEntries(["kind", ...sourceFields].filter(k => value[k] !== undefined).map(k => [k, value[k]]))
  check(allows("scheduleSource", { ...fields, ...("metadata" in value && { metadata: shape(value.metadata) }) }))
  return { kind: text(value.kind === undefined ? "core" : value.kind),
    ...Object.fromEntries(sourceFields.filter(k => k in value).map(k => [k, text(value[k])])),
    ...("metadata" in value && { metadata: value.metadata }) }
}

function task(value: Data | string): Data {
  if (typeof value === "string") return { prompt: text(value) }
  check(object(value))
  const { id, owner_user_id, spec, spec_url, ...item } = value
  item.prompt = text("prompt" in item ? item.prompt : spec ?? spec_url)
  const { prompt, title, role, stream, kind, difficulty, work_type, speed_mode, tags, labels, depends_on } = item
  check(allows("scheduleTask", { prompt, title, role, stream, kind, difficulty, work_type, speed_mode,
    speed_known: SPEED_MODES.includes(speed_mode), fields: Object.keys(item),
    tags: textKinds(tags), labels: textKinds(labels), depends_on: textKinds(depends_on) }))
  requirements(item)
  return item
}

export function submission(record: Data) {
  const fields = { ...record.task }, body: Data = { project: record.project, surface: "api" }
  for (const key of options) if (key in fields) {
    body[key] = fields[key]
    delete fields[key]
  }
  body.tasks = [{ ...fields, id: crypto.randomUUID() }]
  return body
}

type Submit = (record: Data) => string | null
export function fire(state: Data, record: Data, now: number, manual: boolean, submit: Submit) {
  if (!manual) {
    if (!record || record.status !== "active" || !record.next_run_at || Date.parse(record.next_run_at) > now) return
    record.next_run_at = nextRun(record.trigger, now)
  }
  const run: Data = { run_id: crypto.randomUUID(), schedule_id: record.id, started_at: stamp(now),
    triggered_by: manual ? "manual" : "schedule", job_id: null, status: "failed" }
  try {
    const id = submit(record)
    if (id === null) run.error = "license_suspended"
    else {
      Object.assign(state.queues[record.project][id], {
        schedule_id: record.id, schedule_run_id: run.run_id, source_context: record.source,
      })
      Object.assign(run, { job_id: id, status: "submitted" })
    }
  } catch (e) {
    // A policy runtime failure must propagate so the scheduled submission is not committed as failed.
    if (isBlastoRuntimeError(e)) throw e
    run.error = e instanceof Reject ? e.code : (e && typeof e === "object" && "code" in e ? String(e.code) : "invalid_request")
  }
  record.last_run = run
  const history = ((state.schedule_runs ??= {})[record.id] ??= [])
  history.unshift(run)
  history.splice(100)
  return run
}

export function route(state: Data, user: User, current: string, created: string | null, method: string,
  url: URL, data: Data, now: number, submit: Submit) {
  const records = state.schedules ??= {}, write = method !== "GET"
  const known = new Map<string, boolean>()
  const once = (key: string, find: () => boolean) => known.get(key) ?? (known.set(key, find()), known.get(key)!)
  const permitted = (project: string) =>
    once("project " + project, () => hasPermission(user, write ? "project:write" : "project:read", project))
  function visible(record: Data) {
    const project = record.project, owner = record.owner_user_id === current
    const shares = state.project_shares?.[project] ?? {}
    const role = Object.hasOwn(shares, current) ? shares[current].role : current === user.id && user.projects[project]
    const evidence = { permitted: permitted(project), owner, role: role || "", write }
    return once("record " + JSON.stringify(evidence), () => allows("scheduleVisible", evidence))
  }
  const params = url.searchParams
  function matches(record: Data) {
    const fields = { ...record.source, source_kind: record.source.kind, project: record.project, status: record.status }
    return ["project", "source_kind", "bot_id", "conversation_id", "vibe_project_id", "status"]
      .every(k => !params.get(k) || params.get(k) === fields[k])
  }
  const migrated = (r: Data) => ({ ...r, task: migratedPick(state, r.owner_user_id, r.task) })
  const reply = (result: Data, status = 200) => Response.json({ ok: true, api_version: "v1", ...result },
    { status, headers: { "Cache-Control": "no-store" } })
  const { action, id }: { action: string, id: string } = JSON.parse(ask("scheduleRoute", method + " " + url.pathname))
  if (action === "list")
    return reply({ schedules: Object.values<Data>(records).filter(r => visible(r) && matches(r)).map(migrated) })
  const creating = action === "create"
  let record = records[id]
  check(action && (creating || Object.hasOwn(records, id) && visible(record)), "not_found")
  if (action === "runs") return reply({ runs: state.schedule_runs?.[id] ?? [] })
  if (action === "read") return reply({ schedule: migrated(record) })
  if (action === "delete") {
    delete records[id]
    delete state.schedule_runs?.[id]
    return reply({ deleted: true, id })
  }
  if (action === "run") {
    const run = fire(state, record, now, true, submit)
    return reply({ schedule: migrated(record), run })
  }
  const at = stamp(now)
  if (creating || action === "update") {
    const fields = { ...record, ...data }
    const project = text("project" in fields ? fields.project : params.get("project") || "default")
    check(Object.hasOwn(state.projects, project))
    check(permitted(project) && (creating || project === record.project), "forbidden")
    const saved = task("task" in data ? data.task : data.prompt ?? data.spec ?? fields.task)
    const trigger = normalize(fields.trigger), following = nextRun(trigger, now)
    if (creating) record = { id: crypto.randomUUID(), owner_user_id: current, project, created_at: at,
      owner_created_at: created, status: "active", last_run: null }
    const name = text("name" in fields ? fields.name : Array.from(saved.prompt).slice(0, 80).join(""))
    Object.assign(record, { name, task: saved, trigger, source: source(fields.source) })
    if (creating || "trigger" in data) record.next_run_at = record.status === "active" ? following : null
  } else if (action === "pause") Object.assign(record, { status: "paused", next_run_at: null })
  else if (record.status === "paused") Object.assign(record, { status: "active", next_run_at: nextRun(record.trigger, now) })
  record.updated_at = at
  record = migrated(record)
  records[record.id] = record
  return reply({ schedule: record }, creating ? 201 : 200)
}
