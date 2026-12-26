import { invoke, isBlastoRuntimeError, logBlastoRuntimeError } from "./blasto-runtime"
import { publicAsset } from "./assets"
import { TelemetryEdge } from "./intake-bridge"
import { safetyFailure, type SafetyEnv } from "./core_safety"
import { adminUrl, failure as signupFailure, waitlist, type SignupEnv } from "./signup"
import { clientIp, guard, type TurnstileEnv } from "./turnstile"
import { resolveLanguage } from "./languages"
import type { MailEnv } from "./email"
import { DurableObject } from "cloudflare:workers"
import { ForemanState } from "./core_do"
import { metadata } from "./contract"
export { ForemanState }

export interface Env extends MailEnv, SignupEnv, SafetyEnv, TurnstileEnv {
  BLASTO_INTAKE_DEV?: string
  ADMIN_PUBLIC_URL?: string
  [name: `${string}_URL`]: string | undefined
  BLASTO_LOCAL_MODE?: string
  BLASTO_DATABASE?: string
  DB?: D1Database
  HYPERDRIVE?: Hyperdrive
  STORAGE_BUCKET?: R2Bucket
  R2_BUCKET?: R2Bucket
  GCS_ENDPOINT?: string
  AZURE_BLOB_ENDPOINT?: string
  S3_ENDPOINT?: string
  S3_ACCESS_KEY_ID?: string
  S3_SECRET_ACCESS_KEY?: string
  S3_SESSION_TOKEN?: string
  querySQL?: (binding: Hyperdrive, dialect: string, sql: string, params: string[]) => Promise<{ data: string }[]>
  BLASTO_MASTER_KEY?: string
  [name: `CORE_SAFETY_${string}`]: string | undefined
  CORE_SECRET_KEY?: string
  FOREMAN_SECRET_KEY?: string
  BLASTO_WORKER_KEY?: string
  ONEPASSWORD_ADAPTER_URL?: string
  CORE_STATE: DurableObjectNamespace<ForemanState>
  FOREMAN_STATE?: DurableObjectNamespace<ForemanState>
  CORE_CONTAINER?: DurableObjectNamespace<ContainerWorker>
  FOREMAN_CONTAINER?: DurableObjectNamespace<ContainerWorker>
  FOREMAN_WORKSPACE_EXECUTOR?: Fetcher
  BLASTO_APPLE_APP_IDS?: string
  BLASTO_ANDROID_PACKAGES?: string
  BLASTO_ANDROID_SHA256?: string
  CORE_API_TOKEN?: string
  FOREMAN_API_TOKEN?: string
  ORIGIN_API_URL?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_API_TOKEN?: string
  [name: `${string}_API_KEY`]: string | undefined
  AWS_BEARER_TOKEN_BEDROCK?: string
  AZURE_OPENAI_BASE_URL?: string
  FOREMAN_PUBLIC_URL?: string
  SSO_APP_CLIENTS?: string
  [name: `FOREMAN_OAUTH_${string}`]: string | undefined
  [name: `BLASTO_${string}`]: string | undefined
  MAIL_ADAPTER?: Fetcher
  BLASTO_UPDATE_ADAPTERS?: string
  BLASTO_ALERT_HOOK?: string
  LEASE_TTL?: string
  CORE_RELEASES_TOKEN?: string
  CORE_UPDATE_REPO?: string
  FOREMAN_UPDATE_REPO?: string
  CORE_UPDATE_WORKFLOW?: string
  FOREMAN_UPDATE_WORKFLOW?: string
  CORE_UPDATE_REF?: string
  FOREMAN_UPDATE_REF?: string
  CORE_DEPLOY_HOOK_URL?: string
  FOREMAN_DEPLOY_HOOK_URL?: string
}

export class ContainerWorker extends DurableObject<Env> {
  launch(env: Record<string, string>) {
    const container = this.ctx.container!
    if (!container.running) container.start({ enableInternet: true, env })
  }
}

const telemetry = new TelemetryEdge()

const worker = {
  async fetch(request: Request, env: Env) {
    const failure = await safetyFailure(request, env)
    if (failure) return failure
    const url = new URL(request.url)
    const route = invoke("route", request.method + " " + url.pathname)
    if (route === "join" || route === "preflight") {
      const inbound = route === "join" ? request.clone() : null
      if (route === "join") {
        const data = await request.clone().json<Record<string, unknown>>().catch(() => null)
        const lang = resolveLanguage(typeof data?.language === "string" ? data.language : null, request.headers.get("Accept-Language"))
        const blocked = await guard(url.pathname, data, env, clientIp(request), url.hostname, lang, "waitlist")
        if (blocked) {
          const headers = new Headers(blocked.headers)
          headers.set("Access-Control-Allow-Origin", "*")
          headers.set("Access-Control-Allow-Methods", "POST, OPTIONS")
          headers.set("Access-Control-Allow-Headers", "Content-Type")
          return new Response(blocked.body, { status: blocked.status, headers })
        }
      }
      const response = await waitlist(request, env)
      if (route === "join" && response.ok && inbound) {
        const payload = await response.clone().json<{ data?: { request?: { id?: string } } }>().catch(() => null)
        const data = await inbound.json<Record<string, unknown>>().catch(() => null)
        const requestId = payload?.data?.request?.id
        if (requestId && data) {
          const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
          try {
            await namespace.get(namespace.idFromName("default")).recordWaitlist(data, requestId)
          } catch {
            // Admin already holds a forwarded request. Otherwise nothing does, so do not report success.
            if (!adminUrl(env)) return signupFailure(503, "WAITLIST_UNAVAILABLE",
              resolveLanguage(typeof data.language === "string" ? data.language : null, request.headers.get("Accept-Language")),
              "signup_unavailable", { "Access-Control-Allow-Origin": "*" })
          }
        }
      }
      return response
    }
    if (route === "capabilities" &&
        !request.headers.has("X-Blasto-User-Id"))
      return Response.json(metadata)
    const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
    const state = namespace.get(namespace.idFromName("default"))
    const answer = async (request: Request) => await publicAsset(request) ?? await state.fetch(request)
    if (env.BLASTO_LOCAL_MODE !== "true" || invoke("host", url.hostname) !== "true")
      return route === "telemetry" ? telemetry.forward(request, () => state.fetch(request)) : answer(request)
    const origin = request.headers.get("Origin") || ""
    const allow = invoke("origin", origin) === "true"
    if (allow) {
      request = new Request(request)
      request.headers.set("Origin", url.origin)
    }
    const response = allow && request.method === "OPTIONS" ? new Response(null, { status: 204 }) : await answer(request)
    if (response.webSocket) return response
    const headers = new Headers(response.headers)
    if (allow) {
      headers.append("Vary", "Origin")
      headers.set("Access-Control-Allow-Origin", origin)
      headers.set("Access-Control-Allow-Credentials", "true")
      headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Blasto-Surface, X-Blasto-User-Id, X-Blasto-MFA, X-Foreman-MFA, X-QR-Poll-Token")
      headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE")
    }
    if (url.protocol === "http:") {
      const cookies = headers.getAll("Set-Cookie")
      headers.delete("Set-Cookie")
      for (const cookie of cookies) headers.append("Set-Cookie", cookie.replace(/; Secure/gi, ""))
    }
    return new Response(response.body, { status: response.status, headers })
  },
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      return await worker.fetch(request, env)
    } catch (error) {
      // A Blasto runtime failure (trap, bad module or invalid bridge output) is a server error.
      if (!isBlastoRuntimeError(error)) throw error
      logBlastoRuntimeError(error)
      return Response.json({ error: "Blasto runtime unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
  },
} satisfies ExportedHandler<Env>
