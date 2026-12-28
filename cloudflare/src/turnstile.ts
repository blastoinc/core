/** Optional Cloudflare Turnstile checks and public-form rate limits. */

import { allows, decide, verdict } from "./blasto-policy"
import { BlastoRuntimeError, isBlastoRuntimeError } from "./blasto-runtime"
import { t } from "./i18n"
import type { Language } from "./languages"

export const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
export const TOKEN = "cf-turnstile-response"
export interface TurnstileEnv {
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  TURNSTILE_REQUIRED?: string
}

const hits = new Map<string, number[]>()

const trim = (value?: string) => value?.trim() ?? ""

export function siteKey(env: TurnstileEnv = {}) {
  return trim(env.TURNSTILE_SITE_KEY)
}

export function secretKey(env: TurnstileEnv = {}) {
  return trim(env.TURNSTILE_SECRET_KEY)
}

export function required(env: TurnstileEnv = {}) {
  return trim(env.TURNSTILE_REQUIRED).toLowerCase() === "true"
}

export function mode(env: TurnstileEnv = {}) {
  return decide("turnstileMode", { site: env.TURNSTILE_SITE_KEY, secret: secretKey(env) && "set", required: env.TURNSTILE_REQUIRED })
}

export function clientIp(request: Request) {
  return request.headers.get("CF-Connecting-IP") || "local"
}

export function loginCsp(env: TurnstileEnv = {}) {
  return siteKey(env)
    ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'none'"
    : "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
}

export function idpCsp(env: TurnstileEnv = {}) {
  return siteKey(env)
    ? "default-src 'none'; style-src 'unsafe-inline'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'none'"
    : "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
}

export function widget(env: TurnstileEnv, action: string) {
  const key = siteKey(env)
  if (!key) return ""
  const safe = key.replace(/[&<>"']/g, (char) => "&#" + char.charCodeAt(0) + ";")
  return `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` +
    `<div class="cf-turnstile" data-sitekey="${safe}" data-action="${action}"></div>`
}

const policy = (path: string, password: boolean) =>
  verdict<{ limit: number; counted: boolean; action: string }>("turnstilePath", { path, password })

export interface AttemptCounter {
  (scope: string, ip: string, path: string, limit: number): boolean | Promise<boolean>
}

export function attemptWindow(hits: unknown, now: number, limit: number) {
  const outcome = verdict<{ allowed: boolean; hits: number[]; expires: number } | null>("turnstileAttempt", { hits, now, limit })
  if (!outcome) throw new BlastoRuntimeError("invalid form rate limit state")
  return outcome
}

export function allow(scope: string, ip: string, path: string, limit = policy(path, true).limit) {
  if (!limit) return true
  const key = scope + " " + (ip || "local") + " " + path
  const outcome = attemptWindow(hits.get(key) ?? [], Date.now(), limit)
  hits.set(key, outcome.hits)
  return outcome.allowed
}

export function failure(status: number, code: string, lang: Language, key: "turnstile_failed" | "turnstile_misconfigured" | "too_many_attempts") {
  return Response.json({ ok: false, error: t(key, lang), code }, { status, headers: { "Cache-Control": "no-store" } })
}

export async function verifyTurnstile(token: unknown, env: TurnstileEnv, ip: string, expectedAction: string, hostname = "") {
  const state = mode(env)
  if (state === "disabled") return null
  if (state === "misconfigured") return { status: 503, code: "TURNSTILE_MISCONFIGURED" as const }
  if (typeof token !== "string" || !token.trim()) return { status: 400, code: "TURNSTILE_FAILED" as const }
  try {
    const body = new URLSearchParams({ secret: secretKey(env), response: token.trim() })
    if (ip) body.set("remoteip", ip)
    const response = await fetch(SITEVERIFY, { method: "POST", body, redirect: "manual" })
    const result = await response.json<{ success?: boolean; hostname?: string; action?: string }>()
    if (!allows("turnstileVerdict", { success: result.success, result_hostname: result.hostname, result_action: result.action,
      hostname, expected_action: expectedAction })) return { status: 403, code: "TURNSTILE_FAILED" as const }
    return null
  } catch (error) {
    // A policy runtime failure is a service failure, not a failed challenge.
    if (isBlastoRuntimeError(error)) throw error
    return { status: 403, code: "TURNSTILE_FAILED" as const }
  }
}

export async function guard(path: string, data: Record<string, unknown> | null, env: TurnstileEnv, ip: string,
                            hostname: string, lang: Language, scope: string, passwordGrant = false,
                            count: AttemptCounter = allow) {
  const { limit, counted, action } = policy(path, passwordGrant)
  if (counted && !await count(scope, ip, path, limit))
    return failure(429, "RATE_LIMITED", lang, "too_many_attempts")
  if (!action) return null
  const checked = await verifyTurnstile(data?.[TOKEN], env, ip, action, hostname)
  if (!checked) return null
  return failure(checked.status, checked.code, lang, checked.status === 503 ? "turnstile_misconfigured" : "turnstile_failed")
}
