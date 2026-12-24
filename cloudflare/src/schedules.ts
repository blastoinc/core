// Shared wire format and clock rules with blasto_node/schedules.py.
import { hasPermission, type User } from "./rbac"
import { Reject } from "./trust"
import { requirements, SPEED_MODES, WORK_TYPES } from "./routing"
import { migratedPick } from "./tenants"

type Data = Record<string, any>
export const base = "/api/v1/schedules"
const options = ["labels", "risk_tier", "usage", "org_id", "store_id"]
const taskFields = ["prompt", "title", "stream", "role", "tags", "kind", "repo", "depends_on", "difficulty",
  "provider", "model", "speed_mode", "work_type", ...Object.keys(requirements({})), ...options]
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
  for (let date = today; date <= today + 3 * day; date += day) {
    const target = date + (hour * 60 + minute) * 60000
    const matches = [target - day, target, target + day].map(ms => target + ms - wall(ms))
      .filter(ms => wall(ms) === target)
    // Skip gaps. Only the first instant of a repeated local time counts.
    if (matches.length && Math.min(...matches) > now) return stamp(Math.min(...matches))
  }
  throw new Reject()
}

function normalize(value: Data) {
  check(object(value))
  const { kind } = value
  if (kind === "interval") {
    check("every_seconds" in value || typeof value.every_minutes === "number")
    const seconds = "every_seconds" in value ? value.every_seconds : value.every_minutes * 60
    check(Number.isFinite(seconds) && seconds >= 60)
    return { kind, every_seconds: seconds }
  }
  if (kind === "daily") {
    const time = text(value.time), timezone = text(value.timezone === undefined ? "UTC" : value.timezone)
    check(/^([01]\d|2[0-3]):[0-5]\d$/.test(time) && /^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone))
    return { kind, time, timezone }
  }
  check(kind === "event" && (!("filter" in value) || object(value.filter)))
  return { kind, event_type: text(value.event_type), ...("filter" in value && { filter: value.filter }) }
}

function source(value: Data = {}) {
  check(object(value) && (!("metadata" in value) || object(value.metadata)))
  return { kind: text(value.kind === undefined ? "core" : value.kind),
    ...Object.fromEntries(sourceFields.filter(k => k in value).map(k => [k, text(value[k])])),
    ...("metadata" in value && { metadata: value.metadata }) }
}

function task(value: Data | string): Data {
  if (typeof value === "string") return { prompt: text(value) }
  check(object(value))
  const { id, owner_user_id, spec, spec_url, ...item } = value
  item.prompt = text("prompt" in item ? item.prompt : spec ?? spec_url)
  for (const key of ["tags", "labels", "depends_on"])
    check(!(key in item) || Array.isArray(item[key]) && item[key].every((v: unknown) => typeof v === "string"))
  if ("stream" in item) text(item.stream)
  check((item.title == null || typeof item.title === "string") && (item.role == null || typeof item.role === "string"))
  check(Object.keys(item).every(k => taskFields.includes(k)))
  check(item.speed_mode == null || SPEED_MODES.includes(item.speed_mode))
  check(["code", "research", "plan"].includes(item.kind ?? "code") &&
    ["auto", "low", "medium", "high"].includes(item.difficulty ?? "auto") &&
    ["auto", ...WORK_TYPES].includes(item.work_type ?? "auto"))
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
    run.error = e instanceof Reject ? e.code : "invalid_request"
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
  const permitted = (project: string) => hasPermission(user, write ? "project:write" : "project:read", project)
  function visible(record: Data) {
    const project = record.project
    if (!permitted(project)) return false
    if (record.owner_user_id === current) return true
    const shares = state.project_shares?.[project] ?? {}
    const role = Object.hasOwn(shares, current) ? shares[current].role : current === user.id && user.projects[project]
    return role && (!write || role !== "viewer")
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
  if (url.pathname === base && !write)
    return reply({ schedules: Object.values<Data>(records).filter(r => visible(r) && matches(r)).map(migrated) })
  const creating = url.pathname === base && method === "POST"
  const [id, action, ...extra] = url.pathname.slice(base.length + 1).split("/")
  let record = records[id]
  check(!extra.length && (creating || Object.hasOwn(records, id) && visible(record)), "not_found")
  if (!write && action === "runs") return reply({ runs: state.schedule_runs?.[id] ?? [] })
  if (!write && !action) return reply({ schedule: migrated(record) })
  if (method === "DELETE" && !action) {
    delete records[id]
    delete state.schedule_runs?.[id]
    return reply({ deleted: true, id })
  }
  if (method === "POST" && action === "run") {
    const run = fire(state, record, now, true, submit)
    return reply({ schedule: migrated(record), run })
  }
  const at = stamp(now)
  if (creating || method === "PATCH" && !action) {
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
  } else if (method === "POST" && (action === "pause" || action === "resume")) {
    if (action === "pause") Object.assign(record, { status: "paused", next_run_at: null })
    else if (record.status === "paused")
      Object.assign(record, { status: "active", next_run_at: nextRun(record.trigger, now) })
  } else throw new Reject("not_found")
  record.updated_at = at
  record = migrated(record)
  records[record.id] = record
  return reply({ schedule: record }, creating ? 201 : 200)
}
