import { ask, decide, verdict } from "./blasto-policy"
import type { oauthClient } from "./connections"

type Client = NonNullable<ReturnType<typeof oauthClient>>

/** What the service calls the client ID. */
const named = (client: Client) => ask("clientField", client.provider)

// OAuth providers redirect with GET. A same-origin form submits the exact callback
// (including its query) via POST so only that POST consumes state or stores tokens.
export function continueWithPost() {
  return new Response(
    '<!doctype html><title>Continue authorization</title><form method="post"><button>Continue</button></form>' +
    '<script>document.forms[0].submit()</script>',
    { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
    } },
  )
}

export async function authorize(client: Client, state: string) {
  const { id, oauth, redirect_uri } = client
  const params = new URLSearchParams({ response_type: "code", [named(client)]: id, redirect_uri, state })
  if (oauth.scope) params.set("scope", oauth.scope)
  if (oauth.env_var === "CLOUDSDK_AUTH_ACCESS_TOKEN") {
    params.set("access_type", "offline")  // ask Google for a refresh token
    params.set("prompt", "consent")
  }
  if (oauth.style === "basic") params.set("owner", "user")
  let verifier
  if (oauth.pkce) {
    verifier = crypto.randomUUID() + crypto.randomUUID()
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    params.set("code_challenge", challenge)
    params.set("code_challenge_method", "S256")
  }
  for (const [key,value] of Object.entries(oauth.params || {})) if (value) params.set(key,value)
  if (client.broker) return {verifier,url:client.broker+"/start/"+client.provider+"?"+new URLSearchParams({
    client_state:state,return_url:client.callback,code_challenge:params.get("code_challenge")!,code_challenge_method:"S256"
  })}
  return { url: oauth.authorize + "?" + params, verifier }
}

export async function exchange(client: Client, code: string, verifier?: string) {
  const { id, secret, oauth, redirect_uri } = client
  const data: Record<string, string> = { code, redirect_uri, grant_type: "authorization_code" }
  const headers = new Headers({ Accept: "application/json", "User-Agent": "Blasto Core" })
  if (oauth.style === "basic" || oauth.style === "basic_form") headers.set("Authorization", "Basic " + btoa(id + ":" + secret))
  else Object.assign(data, { [named(client)]: id, ...(secret ? {client_secret: secret} : {}) })
  if (verifier) data.code_verifier = verifier
  const json = oauth.style === "json" || oauth.style === "basic"
  headers.set("Content-Type", json ? "application/json" : "application/x-www-form-urlencoded")
  const res = await fetch(oauth.token, {
    method: "POST", redirect: "manual", headers, body: json ? JSON.stringify(data) : new URLSearchParams(data),
  })
  const result = await res.json<TokenResponse>()
  const { access_token } = result
  if (!res.ok || typeof access_token !== "string" || !access_token.trim()) throw Error("OAuth exchange failed")
  return access_token
}

export interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number | string
}

export interface Grant {
  access_token: string
  refresh_token?: string
  expires_at?: number
}

export interface PendingConnection {
  state: string
  owner_user_id?: string
  expires: number
  project: string
  options: Record<string, unknown>
  verifier?: string
  sealed?: { iv: string; data: string; local?: boolean }
  client_digest?: string
}

/** A database callback consumes its state before it sends the one-use code. */
export interface OAuthExchangeEffects<Pending> {
  pending(key: string): Pending | undefined
  exchange(key: string, pending: Pending, fingerprint: string, consume: () => Promise<void> | void,
    perform: () => Promise<Grant>): Promise<Grant>
  saved(user: string): void
}

export type ConnectionOAuthEffects = OAuthExchangeEffects<PendingConnection>

function grant(result: TokenResponse, previous?: Grant): Grant {
  const out: Grant = { access_token: result.access_token! }
  const refresh = typeof result.refresh_token === "string" && result.refresh_token.trim()
    ? result.refresh_token : previous?.refresh_token
  if (refresh) out.refresh_token = refresh
  const { expires_at } = verdict<{ expires_at: number | null }>("connectorExpiry", { expires_in: result.expires_in, now: Date.now() / 1000 })
  if (expires_at !== null) out.expires_at = expires_at
  return out
}

/** A refused token request. Status 0 means that the provider did not answer. */
export class GrantError extends Error {
  constructor(readonly status: number) {
    super("OAuth exchange failed")
  }
}

/** Whether a sign-in server granted a token. The policy learns only whether the reply has one. */
export const granted = (status: number, token: unknown) =>
  verdict<{ ok: boolean; status: number }>("connectorGrant", { status, token: typeof token === "string" && !!token.trim() })

async function tokenRequest(client: Client, data: Record<string, string>) {
  const { id, secret, oauth } = client
  const headers = new Headers({ Accept: "application/json", "User-Agent": "Blasto Core" })
  if (oauth.style === "basic" || oauth.style === "basic_form") headers.set("Authorization", "Basic " + btoa(id + ":" + secret))
  else Object.assign(data, { [named(client)]: id, ...(secret ? {client_secret: secret} : {}) })
  const json = oauth.style === "json" || oauth.style === "basic"
  headers.set("Content-Type", json ? "application/json" : "application/x-www-form-urlencoded")
  const res = await fetch(oauth.token, {
    method: "POST", redirect: "manual", headers, body: json ? JSON.stringify(data) : new URLSearchParams(data),
  }).catch(() => { throw new GrantError(0) })
  const result = await res.json<TokenResponse>().catch((): TokenResponse => ({}))
  const { ok, status } = granted(res.status, result.access_token)
  if (!ok) throw new GrantError(status)
  return result
}

// Full grant, including refresh token and expiry when the provider returns them.
export async function exchangeGrant(client: Client, code: string, verifier?: string): Promise<Grant> {
  const data: Record<string, string> = { code, redirect_uri: client.redirect_uri, grant_type: "authorization_code" }
  if (verifier) data.code_verifier = verifier
  return grant(await tokenRequest(client, data))
}

/** Whether a saved sign-in is renewed before it is used. The connectorRefresh rule decides. */
export const grantDue = (auth_mode: unknown, grant: Partial<Grant> | undefined, client: unknown) => decide("connectorRefresh", {
  auth_mode, refresh_token: !!grant?.refresh_token, client: !!client, expires_at: typeof grant?.expires_at === "number" ? grant.expires_at : null,
  now: Date.now() / 1000, stage: "before", status: 0, retried: false, failed: false }) === "refresh"

export async function refreshGrant(client: Client, previous: Grant): Promise<Grant> {
  const result = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: previous.refresh_token! })
  return grant(result, previous)
}
