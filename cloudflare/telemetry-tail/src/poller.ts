import { invoke } from "./blasto-runtime"

export interface Env {
  CORE_API_URL: string
  CORE_INTAKE_TOKEN: string
  CLOUDFLARE_ACCOUNT_ID: string
  CLOUDFLARE_ANALYTICS_TOKEN: string
  POLL_AUTH_TOKEN?: string
  TELEMETRY_SCRIPTS?: string
  SLOW_WALL_MS?: string
  SLOW_CPU_MS?: string
  MAX_BATCH_SIZE?: string
  MAX_EVENTS_PER_FLUSH?: string
}

export interface Policy {
  scripts: string[]
  scan: number
  lookback_ms: number
}

const allows = (op: string, value: unknown) => invoke(op, JSON.stringify(value)) === "true"

export function policy(env: Env): Policy {
  const { TELEMETRY_SCRIPTS, SLOW_WALL_MS, SLOW_CPU_MS, MAX_BATCH_SIZE, MAX_EVENTS_PER_FLUSH } = env
  return JSON.parse(invoke("policy", JSON.stringify({
    TELEMETRY_SCRIPTS, SLOW_WALL_MS, SLOW_CPU_MS, MAX_BATCH_SIZE, MAX_EVENTS_PER_FLUSH,
  })))
}

export interface Sample {
  script: string
  outcome: string
  status: number
  wall_ms: number
  cpu_ms: number
  errors: number
  requests: number
  path: string
  name: string
  message: string
  logs: string
  timestamp: string
}

// Keep even escaped UTF-16 input within the Blasto JSON reader's 1 MiB limit.
// Omit oversized fields in full. A clipped credential could lose its marker.
export function field(value: string | null | undefined, limit: number) {
  if (typeof value !== "string" || value.length > limit) return ""
  return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
}

/** Failures that wait for delivery, and breaker signals for the events that Core already has. */
export interface Outbox { events: unknown[]; signals: unknown[] }

// Every request of this isolate shares one pace. Tail runs also share one outbox, so a burst of failed
// requests becomes a few grouped uploads. Nothing here is durable: a lost isolate loses its samples.
const outbox: Outbox = { events: [], signals: [] }
const gate = { next_at: 0, failures: 0, lease: 0 }
const ask = <T>(op: string, value: unknown): T => JSON.parse(invoke(op, JSON.stringify(value)))

function origin(env: Env) {
  const core = new URL(env.CORE_API_URL)
  if (!allows("core", { protocol: core.protocol, credentials: !!(core.username || core.password), token: !!env.CORE_INTAKE_TOKEN }))
    throw new Error("CORE_CONFIGURATION")
  return core.origin
}

async function post(env: Env, path: string, payload: unknown) {
  try {
    const response = await fetch(origin(env) + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + env.CORE_INTAKE_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    await response.body?.cancel()
    const after = response.headers.get("Retry-After") ?? ""
    const seconds = /^\d+$/.test(after) ? Number(after) : (Date.parse(after) - Date.now()) / 1000
    const wait = Math.ceil(seconds)
    return { status: response.status, retry_after: Number.isSafeInteger(wait) ? Math.max(0, wait) : 0 }
  } catch {
    return { status: 0, retry_after: 0 }
  }
}

function add(box: Outbox, pending: unknown[], events: unknown[]) {
  const { events: kept, dropped } = ask<{ events: unknown[]; dropped: number }>("merge", { pending, events })
  box.events = kept
  if (dropped) console.warn("TELEMETRY_TAIL_FULL")
}

/** Send the outbox in order. A poll owns its outbox and fails on the first loss. Tail runs keep going. */
export async function deliver(env: Env, policy: Policy, box = outbox) {
  const poll = box !== outbox
  const started = Date.now()
  let progress = started
  let own = poll
  try {
    while (box.events.length || box.signals.length) {
      const move = ask<{ action: string; wait_ms: number; next_at: number; lease: number }>("turn",
        { now: Date.now(), started, progress, next_at: gate.next_at, lease: gate.lease, own, poll })
      if (move.action === "leave") {
        if (poll) throw new Error("CORE_BUSY")
        return
      }
      own = true
      if (!poll) gate.lease = move.lease
      if (move.action === "wait") {
        await new Promise(resolve => setTimeout(resolve, move.wait_ms))
        continue
      }
      gate.next_at = move.next_at
      const kind = box.signals.length ? "signal" : "events"
      const batch = kind === "events" ? ask<Outbox & { rest: unknown[] }>("take", { policy, events: box.events }) : null
      if (batch) box.events = batch.rest
      const reply = await (batch ? post(env, "/api/intake/telemetry", { events: batch.events })
        : post(env, "/api/trust/breakers/signals", box.signals[0]))
      const { action, wait_ms, failures } = ask<{ action: string; wait_ms: number; failures: number }>("pace",
        { kind, ...reply, failures: gate.failures, jitter: Math.floor(Math.random() * 1000) })
      gate.failures = failures
      gate.next_at = Date.now() + wait_ms
      if (action === "retry") {
        if (batch) add(box, batch.events, box.events)
        continue
      }
      if (!batch) box.signals.shift()
      else if (action === "next") box.signals = batch.signals
      if (action === "next") {
        progress = Date.now()
        continue
      }
      if (poll) throw new Error(batch ? "INTAKE_FAILED" : "SIGNAL_FAILED")
      console.warn("TELEMETRY_TAIL_FAILED")
    }
  } finally {
    if (own && !poll) gate.lease = 0
  }
}

export async function forward(env: Env, policy: Policy, source: string, samples: Sample[], box = outbox) {
  const { events, accepted } = ask<{ events: unknown[]; accepted: number }>("plan", { policy, source, samples })
  if (accepted) {
    origin(env)
    add(box, box.events, events)
    await deliver(env, policy, box)
  }
  return { ok: true, accepted }
}

interface Group {
  dimensions: { scriptName: string; status: string; httpResponseStatus: number }
  quantiles: { cpuTimeP99: number; wallTimeP99: number }
  sum: { requests: number; errors: number }
}

interface Analytics {
  errors?: unknown[]
  data?: { viewer: { accounts: { workersInvocationsAdaptive: Group[] }[] } }
}

export async function poll(env: Env, now = Date.now()) {
  const config = policy(env)
  if (!allows("source", { account: !!env.CLOUDFLARE_ACCOUNT_ID, token: !!env.CLOUDFLARE_ANALYTICS_TOKEN,
    scripts: config.scripts.length }))
    throw new Error("ANALYTICS_CONFIGURATION")
  const query = `query WorkerMetrics($accountTag: string!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject!) {
    viewer {
      accounts(filter: {accountTag: $accountTag}) {
        workersInvocationsAdaptive(limit: ${config.scan}, filter: $filter) {
          dimensions { scriptName status httpResponseStatus }
          sum { requests errors }
          quantiles { cpuTimeP99 wallTimeP99 }
        }
      }
    }
  }`
  const variables = {
    accountTag: env.CLOUDFLARE_ACCOUNT_ID,
    filter: {
      scriptName_in: config.scripts,
      datetime_geq: new Date(now - config.lookback_ms).toISOString(),
      datetime_lt: new Date(now).toISOString(),
    },
  }
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: "Bearer " + env.CLOUDFLARE_ANALYTICS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("ANALYTICS_FAILED")
  }
  const result: Analytics = await response.json()
  const rows = result.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
  if (result.errors?.length || !Array.isArray(rows)) throw new Error("ANALYTICS_FAILED")
  return forward(env, config, "cf_analytics", rows.slice(0, config.scan).map(({ dimensions, quantiles, sum }) => ({
    script: field(dimensions.scriptName, 64), outcome: field(dimensions.status, 48),
    status: dimensions.httpResponseStatus ?? 0, errors: sum.errors, requests: sum.requests,
    // GraphQL invocation quantiles are microseconds. TraceItem reports milliseconds.
    cpu_ms: Math.floor((quantiles?.cpuTimeP99 ?? 0) / 1000),
    wall_ms: Math.floor((quantiles?.wallTimeP99 ?? 0) / 1000),
    timestamp: variables.filter.datetime_lt, path: "", name: "", message: "", logs: "",
  })), { events: [], signals: [] })
}
