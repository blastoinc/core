import { waitlist, type SignupEnv } from "./signup"
import type { MailEnv } from "./email"
import { DurableObject } from "cloudflare:workers"
import { ForemanState } from "./foreman_do"
import { metadata } from "./contract"
export { ForemanState }

export interface Env extends MailEnv, SignupEnv {
  BLASTO_LICENSE_KEY?: string
  BLASTO_LICENSE_SIGNING_SECRET?: string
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
  FOREMAN_SECRET_KEY?: string
  BLASTO_WORKER_KEY?: string
  ONEPASSWORD_ADAPTER_URL?: string
  FOREMAN_STATE: DurableObjectNamespace<ForemanState>
  FOREMAN_CONTAINER?: DurableObjectNamespace<ContainerWorker>
  FOREMAN_WORKSPACE_EXECUTOR?: Fetcher
  FOREMAN_API_TOKEN?: string
  ORIGIN_API_URL?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_API_TOKEN?: string
  FOREMAN_PUBLIC_URL?: string
  [name: `FOREMAN_OAUTH_${string}`]: string | undefined
  [name: `BLASTO_${string}`]: string | undefined
  MAIL_ADAPTER?: Fetcher
  BLASTO_UPDATE_ADAPTERS?: string
  BLASTO_ALERT_HOOK?: string
  LEASE_TTL?: string
  FOREMAN_UPDATE_REPO?: string
  FOREMAN_UPDATE_WORKFLOW?: string
  FOREMAN_UPDATE_REF?: string
  FOREMAN_DEPLOY_HOOK_URL?: string
}

export class ContainerWorker extends DurableObject<Env> {
  launch(env: Record<string, string>) {
    const container = this.ctx.container!
    if (!container.running) container.start({ enableInternet: true, env })
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (["POST", "OPTIONS"].includes(request.method) && ["/api/v1/waitlist", "/api/waitlist"].includes(new URL(request.url).pathname))
      return waitlist(request, env)
    if (request.method === "GET" && new URL(request.url).pathname === "/api/capabilities" &&
        !request.headers.has("X-Blasto-User-Id"))
      return Response.json(metadata)
    return env.FOREMAN_STATE.get(env.FOREMAN_STATE.idFromName("default")).fetch(request)
  },
} satisfies ExportedHandler<Env>
