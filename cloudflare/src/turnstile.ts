/** Optional Cloudflare Turnstile checks and public-form rate limits. */

import { t } from "./i18n"
import type { Language } from "./languages"

export const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
export const TOKEN = "cf-turnstile-response"
const WINDOW_MS = 900_000
const LIMITS: Record<string, number> = {
  "/auth/login": 20,
  "/authorize": 20,
  "/api/auth/forgot-password": 8,
  "/api/auth/reset-password": 10,
  "/api/auth/verify-email/request": 10,
  "/api/auth/verify-email/confirm": 10,
}
const ACTIONS: Record<string, string> = {
  "/auth/login": "login",
  "/auth/setup": "setup",
  "/api/auth/forgot-password": "recovery",
  "/api/auth/reset-password": "recovery",
  "/api/auth/verify-email/request": "recovery",
  "/api/auth/verify-email/confirm": "recovery",
  "/api/v1/waitlist": "waitlist",
  "/api/waitlist": "waitlist",
  "/authorize": "authorize",
  "/token": "authorize",
}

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
  const site = siteKey(env), secret = secretKey(env)
  if (site && secret) return "enabled"
  if (!site && !secret && !required(env)) return "disabled"
  return "misconfigured"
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

export function allow(scope: string, ip: string, path: string) {
  const limit = LIMITS[path]
  if (!limit) return true
  const now = Date.now(), key = scope + " " + (ip || "local") + " " + path
  const window = (hits.get(key) ?? []).filter((stamp) => stamp > now - WINDOW_MS)
  if (window.length >= limit) {
    hits.set(key, window)
    return false
  }
  window.push(now)
  hits.set(key, window)
  return true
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
    if (result.success !== true) return { status: 403, code: "TURNSTILE_FAILED" as const }
    if (!hostname || (result.hostname || "").toLowerCase() !== hostname.toLowerCase())
      return { status: 403, code: "TURNSTILE_FAILED" as const }
    if (expectedAction && result.action !== expectedAction) return { status: 403, code: "TURNSTILE_FAILED" as const }
    return null
  } catch {
    return { status: 403, code: "TURNSTILE_FAILED" as const }
  }
}

export async function guard(path: string, data: Record<string, unknown> | null, env: TurnstileEnv, ip: string,
                            hostname: string, lang: Language, scope: string, passwordGrant = false) {
  const passwordPath = path === "/authorize" || path === "/token"
  if (LIMITS[path] && (!passwordPath || passwordGrant) && !allow(scope, ip, path))
    return failure(429, "RATE_LIMITED", lang, "too_many_attempts")
  const action = ACTIONS[path]
  if (!action) return null
  if (passwordPath && !passwordGrant) return null
  const checked = await verifyTurnstile(data?.[TOKEN], env, ip, action, hostname)
  if (!checked) return null
  return failure(checked.status, checked.code, lang, checked.status === 503 ? "turnstile_misconfigured" : "turnstile_failed")
}
