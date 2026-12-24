/** Optional Turnstile checks for the broker email form. */

import { allows, decide } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"

export interface TurnstileEnv {
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  TURNSTILE_REQUIRED?: string
}

const trim = (value?: string) => value?.trim() ?? ""
export const siteKey = (env: TurnstileEnv) => trim(env.TURNSTILE_SITE_KEY)
const secretKey = (env: TurnstileEnv) => trim(env.TURNSTILE_SECRET_KEY)

export function mode(env: TurnstileEnv) {
  return decide("challengeMode", { site: env.TURNSTILE_SITE_KEY, secret: !!secretKey(env) && "set", required: env.TURNSTILE_REQUIRED })
}

export function csp(env: TurnstileEnv) {
  return siteKey(env)
    ? "default-src 'none'; style-src 'unsafe-inline'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'none'"
    : "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
}

export function widget(env: TurnstileEnv) {
  const key = siteKey(env)
  if (!key) return ""
  const safe = key.replace(/[&<>"']/g, (char) => "&#" + char.charCodeAt(0) + ";")
  return '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' +
    '<div class="cf-turnstile" data-sitekey="' + safe + '" data-action="sso"></div>'
}

export async function verifyTurnstile(token: unknown, env: TurnstileEnv, ip: string, expectedAction: string, hostname = "") {
  const state = mode(env)
  if (state === "disabled") return null
  if (state === "misconfigured") return 503
  if (typeof token !== "string" || !token.trim()) return 400
  try {
    const body = new URLSearchParams({ secret: secretKey(env), response: token.trim() })
    if (ip) body.set("remoteip", ip)
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body, redirect: "manual" })
    const result = await response.json<{ success?: boolean; hostname?: string; action?: string }>()
    return allows("challengeVerdict", { success: result.success, hostname, expected_action: expectedAction,
      result_hostname: result.hostname, result_action: result.action }) ? null : 403
  } catch (error) {
    if (isBlastoRuntimeError(error)) throw error
    return 403
  }
}
