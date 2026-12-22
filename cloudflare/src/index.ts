import { html } from "./ui"
import { ForemanState } from "./foreman_do"
export { ForemanState }

export interface Env {
  FOREMAN_STATE: DurableObjectNamespace<ForemanState>
  FOREMAN_API_TOKEN?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  LEASE_TTL?: string
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (url.pathname === "/") {
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
    }
    if (!url.pathname.startsWith("/api/")) return new Response(null, { status: 404 })
    if (!env.FOREMAN_API_TOKEN) return new Response("Configure FOREMAN_API_TOKEN", { status: 503 })
    if (url.pathname === "/api/github/oauth/callback") {
      const state = url.searchParams.get("state") || ""
      if (!state.includes(".")) return new Response(null, { status: 403 })
      url.searchParams.set("project", decodeURIComponent(state.slice(state.indexOf(".") + 1)))
      request = new Request(url, request)
    }
    const sync = url.pathname.startsWith("/api/sync/")
    const project = sync
      ? (await request.clone().json<{ project: string }>()).project
      : url.searchParams.get("project") || "default"
    if (typeof project !== "string" || !project) return new Response(null, { status: 400 })
    const namespace = env.FOREMAN_STATE
    return namespace.get(namespace.idFromName(project)).fetch(request)
  },
} satisfies ExportedHandler<Env>
