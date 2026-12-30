// Shared wire format and clock rules with blasto_node/schedules.py.
import { allows, ask, textKinds, verdict } from "./blasto-policy"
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
const instant = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/
const stamp = (ms: number) => new Date(ms).toISOString()
// Date.parse moves February 30 into March.
const realDay = (day: string) => !isNaN(Date.parse(day)) && stamp(Date.parse(day)).startsWith(day)
function check(ok: unknown, code: "not_found" | "forbidden" | "invalid_request" = "invalid_request"): asserts ok {
  if (!ok) throw new Reject(code)
}
function text(value: unknown) {
  check(typeof value === "string" && value.trim())
  return value.trim()
}

/** The candidate dates the policy runs this trigger on. */
function runDays({ kind, weekday, weekdays, day }: Data, dates: number[]) {
  return verdict<number[]>("scheduleDays", { kind, weekday, weekdays, day, dates: dates.map(ms => {
    const date = new Date(ms)
    return { weekday: date.getUTCDay(), day: date.getUTCDate(),
      last: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate() }
  }) }).map(index => dates[index])
}

export function nextRun(trigger: Data, now: number, since = now) {
  if (trigger.kind === "interval") {
    // Count from the last deadline, so a late check does not shift the ones after it.
    const step = Math.max(trigger.every_minutes ?? trigger.every_seconds / 60, 5) * 60000
    return stamp(since + (Math.max(0, Math.floor((now - since) / step)) + 1) * step)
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
  const span = trigger.kind === "monthly" ? 93 : trigger.kind === "weekly" ? 16 : 3
  for (const date of runDays(trigger, Array.from({ length: span + 1 }, (_, i) => today + i * day))) {
    const target = date + (hour * 60 + minute) * 60000
    const matches = [target - day, target, target + day].map(ms => target + ms - wall(ms))
      .filter(ms => wall(ms) === target)
    // Skip gaps. Only the first instant of a repeated local time counts.
    if (matches.length && Math.min(...matches) > now) return stamp(Math.min(...matches))
  }
  throw new Reject()
}

// Large application data stays here. The policy only needs to know that it is an object.
const shape = (value: unknown) => object(value) ? {} : value

function normalize(value: Data) {
  check(object(value) && allows("scheduleTrigger", { ...value, ...("filter" in value && { filter: shape(value.filter) }) }))
  const { kind } = value
  if (kind === "interval") return { kind, every_minutes: value.every_minutes ?? value.every_seconds / 60 }
  const result: Data = { kind, time: text(value.time), timezone: text(value.timezone === undefined ? "UTC" : value.timezone) }
  if (kind === "monthly") result.day = value.day ?? 1
  if (kind === "weekly") {
    const days = value.weekdays?.toSorted((a: number, b: number) => a - b)
    // Clients that know a single weekday show the first one.
    Object.assign(result, days ? { weekday: days[0], weekdays: days } : { weekday: value.weekday ?? 1 })
  }
  return result
}

/** Whether the next deadline is inside the end date and the number of runs. The rule also refuses a malformed end. */
const continues = ({ ends_at, max_runs, run_count = 0 }: Data, next: string) => allows("scheduleContinues", {
  next: Date.parse(next), runs: run_count, limit: max_runs,
  ends: ends_at == null ? null : typeof ends_at === "string" && instant.test(ends_at) && realDay(ends_at.slice(0, 10)) ? Date.parse(ends_at) : "",
})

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
    if (!record || !allows("scheduleDue", { status: record.status, next: Date.parse(record.next_run_at), now })) return
    const following = nextRun(record.trigger, now, Date.parse(record.next_run_at))
    // A short interval must not pile up work behind a slow or missing worker.
    const jobs = Object.values<Data>(state.queues?.[record.project] ?? {}).filter(job => job.schedule_id === record.id)
    const busy = allows("scheduleBusy", { kind: record.trigger.kind, statuses: [...new Set(jobs.map(job => job.status))] })
    if (!busy) record.run_count = (record.run_count ?? 0) + 1
    record.next_run_at = following
    if (!continues(record, following)) Object.assign(record, { status: "paused", next_run_at: null, ended_at: stamp(now) })
    if (busy) return
  }
  const run: Data = { run_id: crypto.randomUUID(),
    schedule_id: record.id, started_at: stamp(now),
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
    const trigger = normalize(fields.trigger)
    if (creating) record = { id: crypto.randomUUID(), owner_user_id: current, project, created_at: at,
      owner_created_at: created, status: "active", last_run: null, run_count: 0, ended_at: null }
    const name = text("name" in fields ? fields.name : Array.from(saved.prompt).slice(0, 80).join(""))
    const changed: Data = { ...record, name, task: saved, trigger, source: source(fields.source),
      ends_at: fields.ends_at ?? null, max_runs: fields.max_runs ?? null }
    if (creating || ["trigger", "ends_at", "max_runs"].some(k => k in data)) {
      // A new end keeps the current deadline.
      const following = !("trigger" in data) && changed.next_run_at || nextRun(trigger, now)
      check(continues(changed, following))
      if (changed.ended_at) Object.assign(changed, { status: "active", ended_at: null })
      if (changed.ends_at) changed.ends_at = stamp(Date.parse(changed.ends_at))
      changed.next_run_at = changed.status === "active" ? following : null
    }
    record = changed
  } else if (action === "pause") Object.assign(record, { status: "paused", next_run_at: null })
  else if (record.status === "paused") {
    const following = nextRun(record.trigger, now)
    check(continues(record, following))
    Object.assign(record, { status: "active", next_run_at: following, ended_at: null })
  }
  record.updated_at = at
  record = migrated(record)
  records[record.id] = record
  return reply({ schedule: record }, creating ? 201 : 200)
}
