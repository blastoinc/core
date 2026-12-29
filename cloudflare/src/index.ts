import { invoke, isBlastoRuntimeError, logBlastoRuntimeError } from "./blasto-runtime"
import { publicAsset } from "./assets"
import { TelemetryEdge } from "./intake-bridge"
import type { SignupEnv } from "./signup"
import type { TurnstileEnv } from "./turnstile"
import type { MailEnv } from "./email"
import { DurableObject } from "cloudflare:workers"
import { ForemanState } from "./core_do"
import { metadata } from "./contract"
import { queue, scheduled } from "./background"
import type { OutboxMessage } from "./db/outbox_queue"
import { direct } from "./db/direct"
import { serves } from "./db/serve"
import { cloudMode } from "./db/managed"
import { StorageUnavailable, storageFailure } from "./db/store"
export { ForemanState }

export interface Env extends MailEnv, SignupEnv, TurnstileEnv {
  CORE_JOBS?: Queue<OutboxMessage>
  CORE_TELEMETRY?: Queue<OutboxMessage>
  CORE_JOBS_DLQ?: Queue<OutboxMessage>
  CORE_TELEMETRY_DLQ?: Queue<OutboxMessage>
  BLASTO_INTAKE_DEV?: string
  BLASTO_LICENSE_KEY?: string
  LICENSE_ED25519_PUBLIC_KEY?: string
  LICENSE_TENANT_ID?: string
  ADMIN?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }
  ADMIN_PUBLIC_URL?: string
  [name: `${string}_URL`]: string | undefined
  LICENSE_OFFLINE_GRACE_HOURS?: string
  BLASTO_LOCAL_MODE?: string
  BLASTO_DATABASE?: string
  BLASTO_LICENSE_GRACE_HOURS?: string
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
  /** Opens /api/migration/ for the move to the database. At least 32 characters. Deleted with the Durable Object. */
  CORE_MIGRATION_SECRET?: string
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

  async stop() {
    const container = this.ctx.container!
    if (container.running) await container.destroy()
  }
}

const telemetry = new TelemetryEdge()

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const cloud = cloudMode(env, request)
    if (cloud === "refuse") return new Response(null, { status: 404 })
    if (cloud === "managed") {
      // Only the per-workspace gateway has a service binding and this secret.
      // Drop it before dispatching to any product handler.
      const privateRequest = new Request(request)
      privateRequest.headers.delete("X-Blasto-Gateway")
      const state = env.CORE_STATE.get(env.CORE_STATE.idFromName(env.BLASTO_CLOUD_ID!))
      return await publicAsset(privateRequest) ?? await state.fetch(privateRequest).catch(() => storageFailure(new StorageUnavailable()))
    }
    if (cloud !== "existing") return storageFailure(new StorageUnavailable())
    const url = new URL(request.url)
    const route = invoke("route", request.method + " " + url.pathname)
    if (route === "capabilities" &&
        !request.headers.has("X-Blasto-User-Id"))
      return Response.json(metadata)
    const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
    // Once the database holds Core's data the Durable Object, while it still exists, answers only the steps of the move.
    const object = namespace && ((request: Request) => namespace.get(namespace.idFromName("default")).fetch(request))
    let down: StorageUnavailable | undefined
    const mode = await serves(env).catch(error => {
      if (!(error instanceof StorageUnavailable)) throw error
      down = error
    })
    const state = { fetch: mode === "object" ? object : (request: Request) => direct(request, env, ctx, object, down) }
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
  scheduled,
  queue,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      return await worker.fetch(request, env, ctx)
    } catch (error) {
      // The database that holds Core's data cannot answer. Nothing else answers in its place.
      if (error instanceof StorageUnavailable) return storageFailure(error)
      // A Blasto runtime failure (trap, bad module or invalid bridge output) is a server error.
      if (!isBlastoRuntimeError(error)) throw error
      logBlastoRuntimeError(error)
      return Response.json({ error: "Blasto runtime unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
  },
} satisfies ExportedHandler<Env>
