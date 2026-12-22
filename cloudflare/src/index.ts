import { DurableObject } from "cloudflare:workers"
import { ForemanState } from "./foreman_do"
import { api_version, capabilities } from "./tenants"
export { ForemanState }

export interface Env {
  FOREMAN_STATE: DurableObjectNamespace<ForemanState>
  FOREMAN_CONTAINER?: DurableObjectNamespace<ContainerWorker>
  FOREMAN_API_TOKEN?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  FOREMAN_PUBLIC_URL?: string
  [name: `FOREMAN_OAUTH_${string}`]: string | undefined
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
    if (request.method === "GET" && new URL(request.url).pathname === "/api/capabilities")
      return Response.json({ api_version, capabilities })
    return env.FOREMAN_STATE.get(env.FOREMAN_STATE.idFromName("default")).fetch(request)
  },
} satisfies ExportedHandler<Env>
