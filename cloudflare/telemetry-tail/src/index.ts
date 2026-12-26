import { invoke, isBlastoRuntimeError } from "./blasto-runtime"
import { deliver, field, forward, policy, poll, type Env, type Sample } from "./poller"

function trace(item: TraceItem): Sample {
  const event = item.event
  const error = item.exceptions?.[0]
  let path = ""
  if (event && "request" in event) {
    try { path = new URL(event.request.url).pathname } catch { /* No usable HTTP route. */ }
  }
  const logs = item.logs?.slice(0, 4).map(({ message }) => {
    if (typeof message === "string") return message
    try { return JSON.stringify(message) } catch { return "" }
  }).join("\n")
  return {
    script: field(item.scriptName, 64), outcome: field(item.outcome, 48),
    status: event && "response" in event ? event.response?.status ?? 0 : 0,
    wall_ms: Math.floor(item.wallTime ?? 0), cpu_ms: Math.floor(item.cpuTime ?? 0),
    errors: item.exceptions?.length ?? 0, requests: 1,
    timestamp: new Date(item.eventTimestamp ?? Date.now()).toISOString(),
    path: field(path, 256),
    name: field(error?.name, 64), message: field(error?.message, 256), logs: field(logs, 512),
  }
}

export default {
  async tail(events: TraceItem[], env: Env, _ctx: ExecutionContext) {
    try {
      const config = policy(env)
      await forward(env, config, "cf_tail", events.slice(0, config.scan).map(trace))
    } catch {
      // Never log trace contents, credentials or upstream response bodies.
      console.warn("TELEMETRY_TAIL_FAILED")
    }
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
    try {
      await poll(env, controller.scheduledTime)
    } catch {
      // An earlier batch may already have counted towards a breaker.
      controller.noRetry?.()
      console.warn("TELEMETRY_POLL_FAILED")
    }
    // Finish what an earlier tail run of this isolate had to leave.
    await deliver(env, policy(env)).catch(() => console.warn("TELEMETRY_TAIL_FAILED"))
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    try {
      const route = invoke("route", request.method + " " + new URL(request.url).pathname)
      if (route === "health") return Response.json(JSON.parse(invoke("health")))
      if (route !== "poll") return Response.json({ ok: false, code: "NOT_FOUND" }, { status: 404 })
      if (!env.POLL_AUTH_TOKEN || request.headers.get("Authorization") !== "Bearer " + env.POLL_AUTH_TOKEN)
        return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 })
      return Response.json(await poll(env))
    } catch (error) {
      const status = isBlastoRuntimeError(error) ? 503 : 502
      return Response.json({ ok: false, code: "TELEMETRY_UNAVAILABLE" }, { status })
    }
  },
} satisfies ExportedHandler<Env>
