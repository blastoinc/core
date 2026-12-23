import { address } from "./email"
import { t } from "./i18n"
import { resolveLanguage, type Language } from "./languages"

export interface SignupEnv {
  ADMIN_API_URL?: string
  BLASTO_ADMIN_URL?: string
  BLASTO_INVITE_SERVICE_SECRET?: string
  BLASTO_INVITE_CODES?: string
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

export function failure(status: number, error: string, locale: Language, key: Parameters<typeof t>[0], headers = {}) {
  return Response.json({ ok: false, api_version: "1", error, message: t(key, locale), locale }, { status, headers })
}

async function admin(env: SignupEnv, path: string, payload: object, lang: Language, headers = {}) {
  const outbound: Record<string, string> = { "Content-Type": "application/json", "Accept-Language": lang }
  if (path === "invites/redeem") {
    const secret = env.BLASTO_INVITE_SERVICE_SECRET?.trim()
    if (!secret) return failure(503, "INVITE_SERVICE_UNAVAILABLE", lang, "signup_unavailable")
    outbound["X-Blasto-Service-Secret"] = secret
  }
  const origin = env.ADMIN_API_URL || env.BLASTO_ADMIN_URL || "https://admin.blasto.dev"
  try {
    // Some Workers reject redirect mode "error". Never follow redirects with signup data.
    const response = await fetch(origin.replace(/\/+$/, "") + "/api/v1/" + path, {
      method: "POST", redirect: "manual", headers: outbound,
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    })
    if (path === "invites/redeem") {
      if (response.status === 401 || response.status === 503)
        return failure(503, "INVITE_SERVICE_UNAVAILABLE", lang, "signup_unavailable")
      if (response.status === 429) return failure(429, "RATE_LIMITED", lang, "signup_unavailable")
    }
    const body = await response.json<Record<string, any>>()
    if (response.status >= 400 && body?.ok === false && typeof body.error === "string")
      return Response.json(body, { status: response.status, headers })
    const data = body?.data
    if (response.status === 200 && body?.ok === true && (path === "invites/redeem"
      ? data?.redeemed === true : data?.request?.id && data.request.status === "pending"))
      return Response.json(body, { headers })
  } catch { /* Never expose transport details. */ }
  return failure(502, "ADMIN_UNAVAILABLE", lang, "signup_unavailable", headers)
}

let overrideWarned = false

export async function redeem(env: SignupEnv, code: string, username: string, email: string, lang: Language) {
  const codes = env.BLASTO_INVITE_CODES?.trim()
  if (codes && !overrideWarned) {
    overrideWarned = true
    console.warn("BLASTO_INVITE_CODES offline/CI override bypasses Admin redemption")
  }
  if (codes) return codes.split(",").some(item => item.trim().toUpperCase() === code)
    ? null : failure(404, "INVITE_INVALID", lang, "signup_invalid")
  const result = await admin(env, "invites/redeem", { code, username, email, product: "core" }, lang)
  return result.ok ? null : result
}

export async function waitlist(request: Request, env: SignupEnv) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
  const data = await request.json<Record<string, unknown>>().catch(() => null)
  const lang = resolveLanguage(data?.language, request.headers.get("Accept-Language"))
  const email = address(data?.email)
  if (!email || typeof data?.name !== "string" || !data.name.trim())
    return failure(400, "Invalid input", lang, "signup_fields", cors)
  const fields: Record<string, string> = { name: data.name.trim(), email, language: lang }
  for (const key of ["company", "use_case", "source"]) {
    const value = data[key]
    if (typeof value === "string") fields[key] = value
  }
  return admin(env, "waitlist", fields, lang, cors)
}
