import { allows, decide } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { t } from "./i18n"
import type { Language } from "./languages"

export interface SignupEnv {
  BLASTO_CLOUD_ID?: string
  BLASTO_PUBLIC_URL?: string
  ADMIN_API_URL?: string
  BLASTO_ADMIN_URL?: string
  BLASTO_INVITE_SERVICE_SECRET?: string
  BLASTO_INVITE_CODES?: string
}

export function failure(status: number, error: string, locale: Language, key: Parameters<typeof t>[0]) {
  return Response.json({ ok: false, api_version: "1", error, message: t(key, locale), locale }, { status })
}

async function admin(env: SignupEnv, payload: object, lang: Language) {
  const secret = env.BLASTO_INVITE_SERVICE_SECRET?.trim()
  if (!secret) return failure(503, "INVITE_SERVICE_UNAVAILABLE", lang, "signup_unavailable")
  const origin = env.ADMIN_API_URL || env.BLASTO_ADMIN_URL || "https://admin.blasto.dev"
  try {
    // Some Workers reject redirect mode "error". Never follow redirects with signup data.
    const response = await fetch(origin.replace(/\/+$/, "") + "/api/v1/invites/redeem", {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json", "Accept-Language": lang, "X-Blasto-Service-Secret": secret },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    })
    const body = await response.json<Record<string, any>>().catch(() => null)
    const reply = decide("signupReply", { status: response.status,
      body: { ok: body?.ok, error: body?.error, data: { redeemed: body?.data?.redeemed } } })
    if (reply === "unavailable") return failure(503, "INVITE_SERVICE_UNAVAILABLE", lang, "signup_unavailable")
    if (reply === "limited") return failure(429, "RATE_LIMITED", lang, "signup_unavailable")
    if (reply === "refused") return Response.json(body, { status: response.status })
    if (reply === "accepted") return Response.json(body)
  } catch (e) {
    // A local policy runtime failure is not an Admin outage.
    if (isBlastoRuntimeError(e)) throw e
    /* Never expose transport details. */
  }
  return failure(502, "ADMIN_UNAVAILABLE", lang, "signup_unavailable")
}

let overrideWarned = false

export async function redeem(env: SignupEnv, code: string, username: string, email: string, lang: Language) {
  const codes = env.BLASTO_INVITE_CODES?.trim()
  if (codes && !overrideWarned) {
    overrideWarned = true
    console.warn("BLASTO_INVITE_CODES offline/CI override bypasses Admin redemption")
  }
  if (codes) return allows("offlineInvite", { codes: codes.toUpperCase(), code })
    ? null : failure(404, "INVITE_INVALID", lang, "signup_invalid")
  const result = await admin(env, { code, username, email, product: "core" }, lang)
  return result.ok ? null : result
}
