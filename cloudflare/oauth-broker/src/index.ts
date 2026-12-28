import { invoke, isBlastoRuntimeError, logBlastoRuntimeError } from "./blasto-runtime"
import { t } from "../../src/i18n"
import { resolveLanguage } from "../../src/languages"
import catalog from "../../../blasto_node/catalog.json"

const providers = catalog.filter((p) => p.oauth)
const meta = { api_version: "2026-12-22", capabilities: ["S256"] }
const base = "https://oauth.blasto.dev/callback/"
const bytes = new TextEncoder()
type Env = Record<string, string>

/** Refuse the request unless the Blasto policy accepts it. */
function require(op: string, value: unknown) {
  if (invoke(op, JSON.stringify(value)) !== "true") throw Error()
}
function target(value: string, env: Env) {
  const u = new URL(value)
  require("return", { protocol: u.protocol, origin: u.origin, credentials: !!(u.username || u.password), fragment: !!u.hash,
    allowed: (env.ALLOWED_RETURN_ORIGINS || "").split(",").map((s) => s.trim()) })
  return u
}
function encode(data: Uint8Array) {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}
function decode(s: string) {
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
}
function redirect(u: URL) {
  return new Response(null, {
    status: 302,
    headers: { Location: u.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  })
}
export default {
  async fetch(req: Request, env: Env) {
    try {
      const { pathname, searchParams: q } = new URL(req.url)
      const action = invoke("route", req.method + " " + pathname)
      if (action === "invalid") throw Error()
      if (action === "health")
        return Response.json({
          ...meta,
          ...JSON.parse(invoke("health")),
          providers_count: providers.length,
        })
      if (action === "providers")
        return Response.json({
          ...meta,
          providers: providers.map(({ provider }) => ({ provider, callback_url: base + provider })),
        })
      const provider = pathname.split("/")[2]
      const oauth = providers.find((p) => p.provider === provider)?.oauth
      if (!oauth || !env.BROKER_STATE_SECRET) throw Error()
      const key = await crypto.subtle.importKey(
        "raw",
        bytes.encode(env.BROKER_STATE_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      )
      const now = Math.floor(Date.now() / 1000)
      if (action === "start") {
        const return_url = target(q.get("return_url")!, env).href
        const client_state = q.get("client_state") || q.get("state")
        const code_challenge = q.get("code_challenge") || ""
        const prefix = "BLASTO_OAUTH_" + provider.toUpperCase()
        const client_id = env[prefix + "_CLIENT_ID"] || env[provider.toUpperCase() + "_CLIENT_ID"]
        const tenant = env[prefix + "_TENANT"] || ""
        require("start", { configured: !!client_id, client_state: !!client_state, challenge: code_challenge,
          method: q.get("code_challenge_method") || "", tenanted: oauth.authorize.includes("{tenant}"), tenant })
        const body = encode(
          bytes.encode(
            JSON.stringify({
              return_url,
              client_state,
              provider,
              exp: now + 600,
              nonce: crypto.randomUUID(),
              code_challenge_method: "S256",
            }),
          ),
        )
        const state =
          body + "." + encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(body))))
        const u = new URL(oauth.authorize.replace("{tenant}", tenant))
        u.search = new URLSearchParams({
          response_type: "code",
          // TikTok calls the client ID a client key.
          [("client" in oauth && oauth.client) || "client_id"]: client_id,
          state,
          redirect_uri: base + provider,
          code_challenge,
          code_challenge_method: "S256",
        }).toString()
        for (const [k, v] of Object.entries(oauth.params || {})) if (v) u.searchParams.set(k, v)
        if (oauth.scope) u.searchParams.set("scope", oauth.scope)
        return redirect(u)
      }
      const [body, sig, ...rest] = q.get("state")!.split(".")
      if (
        rest.length ||
        !sig ||
        encode(decode(sig)) !== sig ||
        !(await crypto.subtle.verify("HMAC", key, decode(sig), bytes.encode(body)))
      )
        throw Error()
      const s = JSON.parse(new TextDecoder().decode(decode(body)))
      require("claims", { expires: s.exp, now, provider: s.provider, expected: provider })
      const u = target(s.return_url, env)
      u.searchParams.set("state", s.client_state)
      u.searchParams.set("provider", provider)
      const failed = q.get("error")
      const denial = invoke("denial", failed ? "error" : q.get("code") ? "code" : "none")
      if (denial) {
        u.searchParams.set("error", denial === "provider" ? failed! : denial)
        return redirect(u)
      }
      u.searchParams.set("code", q.get("code")!)
      const realm = q.get("realmId") || ""
      if (invoke("company", (provider + " " + realm).replaceAll("\0", "")) === "true") u.searchParams.set("realmId", realm)
      return redirect(u)
    } catch (error) {
      if (isBlastoRuntimeError(error)) {
        // A Blasto runtime failure is a server problem, not a bad client request.
        logBlastoRuntimeError(error)
        return Response.json({ ...meta, error: "server_error" }, { status: 503, headers: { "Cache-Control": "no-store" } })
      }
      const lang = resolveLanguage(null, req.headers.get("Accept-Language"))
      const path = new URL(req.url).pathname
      if (path.startsWith("/callback/"))
        return new Response(t("hub_authorization", lang), {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        })
      return Response.json({ ...meta, error: t("hub_authorization", lang) }, { status: 400 })
    }
  },
}
