import { address } from "./email"
import { ask, decide } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { t } from "./i18n"
import { resolveLanguage, type Language } from "./languages"

export interface SignupEnv {
  ADMIN_API_URL?: string
  BLASTO_ADMIN_URL?: string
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

/** The Admin that receives waitlist requests, when the operator configured one. */
export const adminUrl = (env: SignupEnv) => env.ADMIN_API_URL || env.BLASTO_ADMIN_URL

/** Send a request to the Admin that the operator configured. */
async function forward(origin: string, payload: object, lang: Language) {
  try {
    // Some Workers reject redirect mode "error". Never follow redirects with signup data.
    const response = await fetch(origin.replace(/\/+$/, "") + "/api/v1/waitlist", {
      method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", "Accept-Language": lang },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    })
    const body = await response.json<Record<string, any>>().catch(() => null), request = body?.data?.request
    const reply = decide("signupReply", { status: response.status,
      body: { ok: body?.ok, error: body?.error, data: { request: { id: request?.id, status: request?.status } } } })
    if (reply === "refused") return Response.json(body, { status: response.status, headers: cors })
    if (reply === "accepted") return Response.json(body, { headers: cors })
  } catch (e) {
    // A local policy runtime failure is not an Admin outage.
    if (isBlastoRuntimeError(e)) throw e
    /* Never expose transport details. */
  }
  return failure(502, "ADMIN_UNAVAILABLE", lang, "signup_unavailable", cors)
}

/** Codes the operator chose for the first owner. Setup asks for one only when some are set. */
export const invites = (env: SignupEnv) => ask("invitesSet", env.BLASTO_INVITE_CODES ?? "") === "true"

/** Why the first owner cannot be saved, or null. */
export function invited(env: SignupEnv, raw: unknown, lang: Language) {
  const verdict = decide("setupInvite", { codes: (env.BLASTO_INVITE_CODES ?? "").toUpperCase(),
    code: typeof raw === "string" ? raw.toUpperCase() : "" })
  if (verdict === "required") return failure(400, "INVITE_REQUIRED", lang, "signup_required")
  if (verdict === "invalid") return failure(404, "INVITE_INVALID", lang, "signup_invalid")
  return null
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
  const origin = adminUrl(env)
  if (origin) return forward(origin, fields, lang)
  return Response.json({ ok: true, api_version: "1", data: { request: { id: crypto.randomUUID(), status: "pending" } } },
    { headers: cors })
}
