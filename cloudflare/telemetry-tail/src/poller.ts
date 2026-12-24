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

interface Policy {
  scripts: string[]
  scan: number
  lookback_ms: number
}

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

interface Plan {
  batches: { events: unknown[]; signals: unknown[] }[]
  accepted: number
}

// Keep even escaped UTF-16 input within the Blasto JSON reader's 1 MiB limit.
// Omit oversized fields in full. A clipped credential could lose its marker.
export function field(value: string | null | undefined, limit: number) {
  if (typeof value !== "string" || value.length > limit) return ""
  return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
}

export async function forward(env: Env, policy: Policy, source: string, samples: Sample[]) {
  const plan: Plan = JSON.parse(invoke("plan", JSON.stringify({ policy, source, samples })))
  if (!plan.accepted) return { ok: true, accepted: 0 }
  const core = new URL(env.CORE_API_URL)
  if (core.protocol !== "https:" || core.username || core.password || !env.CORE_INTAKE_TOKEN)
    throw new Error("CORE_CONFIGURATION")

  const post = async (path: string, payload: unknown) => {
    const response = await fetch(core.origin + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + env.CORE_INTAKE_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    await response.body?.cancel()
    return response.status
  }
  for (const { events, signals } of plan.batches) {
    const status = await post("/api/intake/telemetry", { events })
    if (status < 200 || status >= 300) throw new Error("INTAKE_FAILED")
    for (const signal of signals) {
      const code = await post("/api/trust/breakers/signals", signal)
      // Core has no matching breaker rule until the operator registers one.
      if (code !== 404 && (code < 200 || code >= 300)) throw new Error("SIGNAL_FAILED")
    }
  }
  return { ok: true, accepted: plan.accepted }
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
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_ANALYTICS_TOKEN || !config.scripts.length)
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
  })))
}
