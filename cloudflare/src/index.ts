import { DurableObject } from "cloudflare:workers"
import { html, loginPage } from "./ui"
import { ForemanState } from "./foreman_do"
import { equal } from "./fleet"
export { ForemanState }

export interface Env {
  FOREMAN_STATE: DurableObjectNamespace<ForemanState>
  FOREMAN_CONTAINER?: DurableObjectNamespace<ContainerWorker>
  FOREMAN_API_TOKEN?: string
  SESSION_SECRET?: string
  ALLOWED_GITHUB_USERS?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  OPENAI_API_KEY?: string
  OPENROUTER_API_KEY?: string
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

export const configured = (env: Env) =>
  !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.ALLOWED_GITHUB_USERS)

export const allowed = (env: Env, login: string, linked: string[] = []) =>
  !!login && [...(env.ALLOWED_GITHUB_USERS ?? "").split(","), ...linked]
    .some(x => x.trim().toLowerCase() === login.toLowerCase())

export function cookie(request: Request, name: string) {
  return request.headers.get("Cookie")?.split(/; */).find(c => c.startsWith(name + "="))?.slice(name.length + 1)
}

export function setCookie(name: string, value: string, age: number) {
  return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age
}

export async function session(env: Env, login: string, expires = String(Date.now() + 86400000)) {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET || env.FOREMAN_API_TOKEN!),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const value = login + "." + expires
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value))
  return value + "." + btoa(String.fromCharCode(...new Uint8Array(signature)))
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname: path, searchParams } = new URL(request.url)
    const value = cookie(request, "foreman") || ""
    const [login, expires] = value.split(".")
    const admin = !!env.FOREMAN_API_TOKEN && equal(request.headers.get("Authorization") || "", "Bearer " + env.FOREMAN_API_TOKEN)
    const state = env.FOREMAN_STATE.get(env.FOREMAN_STATE.idFromName("default"))
    const fromEnv = configured(env)
    // Worker traffic has no cookie, so it skips this extra lookup.
    const app = !fromEnv && (value || path === "/") ? await state.signIn() : { ready: false, users: [] }
    const signed = (fromEnv || app.ready) && !!(env.SESSION_SECRET || env.FOREMAN_API_TOKEN) &&
      allowed(env, login, app.users) && Number(expires) > Date.now() &&
      equal(value, await session(env, login, expires))
    if (path === "/") {
      // The dashboard page holds no data. ?auth=token opens it for API token users.
      const dashboard = signed || admin || searchParams.get("auth") === "token"
      const mode = fromEnv ? "env" : app.ready ? "ready" : "setup"
      return new Response(dashboard ? html : loginPage.replace("__MODE__", mode),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
    }
    if (path === "/auth/logout" && request.method === "POST")
      return Response.json({ ok: true }, { headers: { "Set-Cookie": setCookie("foreman", "", 0) } })
    if (path === "/api/auth/me" && request.method === "GET")
      return Response.json({ authenticated: !!(signed || admin), login: signed ? login : null, sign_in: true })
    if (!path.startsWith("/api/") && !path.startsWith("/auth/github/")) return new Response(null, { status: 404 })
    if (!env.FOREMAN_API_TOKEN && !(configured(env) && env.SESSION_SECRET))
      return new Response("Configure FOREMAN_API_TOKEN or a session secret", { status: 503 })
    if (signed && request.method !== "GET" && request.headers.get("Origin") !== new URL(request.url).origin && !admin)
      return new Response(null, { status: 403 })
    const forwarded = new Request(request)
    forwarded.headers.delete("X-Foreman-Session")
    if (signed) forwarded.headers.set("X-Foreman-Session", "1")
    return state.fetch(forwarded)
  },
} satisfies ExportedHandler<Env>
