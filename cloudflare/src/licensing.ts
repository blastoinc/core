import type { Env } from "./index"
import { hash } from "./auth"
import { invoke, isBlastoRuntimeError } from "./blasto-runtime"

interface State {
  code?: string
  ok: boolean
  api_version: string
  mode: string
  valid: boolean
  status: string
  plan: string | null
  is_comped: boolean
  is_trial: boolean
  trial_days_remaining: number | null
  expires_at: string | number | null
  entitlements: Record<string, unknown>
  renewUrl?: string
  grace_until: string | null
}

type Result = { ok?: boolean, valid?: boolean, signed?: string, license_key?: string, key?: string }
type RecordData = { scope: string, activated?: string, checked?: number, signed?: string }

function state(mode: string, status: string, valid = false): State {
  return { ok: valid, api_version: "1", mode, valid, status, plan: null, is_comped: false,
    is_trial: false, trial_days_remaining: null, expires_at: null, entitlements: {}, grace_until: null }
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw Error("invalid date")
  return Date.parse(value)
}

// WASI takes integer milliseconds. Rounding up preserves the strict comparison
// for fractional grace periods, and the cap is beyond every valid Date.
function deadline(ms: number) {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ms))
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0))
}

async function manifest(signed: string, publicKey: string, tenant: string, now: number, denied: boolean) {
  if (!/^[\w-]+[.][\w-]+$/.test(signed)) throw Error("invalid manifest")
  const [payload, sig] = signed.split(".")
  const verifier = await crypto.subtle.importKey("spki", decode(publicKey), "Ed25519", false, ["verify"])
  const signature = decode(sig)
  if (signature.length !== 64) throw Error("invalid signature")
  const canonical = btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
  if (canonical !== sig || !await crypto.subtle.verify("Ed25519", verifier, signature, new TextEncoder().encode(payload)))
    throw Error("invalid signature")
  const bytes = decode(payload)
  const json = new TextDecoder().decode(bytes)
  const encoded = new TextEncoder().encode(json)
  if (encoded.length !== bytes.length || bytes.some((byte, i) => byte !== encoded[i]))
    throw Error("invalid manifest encoding")
  const c = JSON.parse(json)
  const products = c.entitlements?.products
  if ((tenant && c.tenant_id !== tenant) || !Array.isArray(products) ||
      !(products.includes("core") || products.includes("*")) ||
      !Number.isFinite(c.offlineGraceHours) || c.offlineGraceHours < 0)
    throw Error("invalid manifest")
  const due = timestamp(c.nextCheckInAt)
  const expiry = c.expires_at === null ? Infinity : timestamp(c.expires_at)
  const limit = Math.min(expiry, due + c.offlineGraceHours * 3600000)
  const valid = !denied && c.access === "active" && ["active", "grace"].includes(c.state) &&
    invoke("licenseTime", [timestamp(c.issuedAt), now, deadline(limit)].join(" ")) === "true"
  const status = valid ? (now < due ? "active" : "grace") : "suspended_unpaid"
  const result: State = { ...state("online", status, valid), expires_at: c.expires_at,
    plan: c.plan ?? null, is_comped: c.is_comped ?? false, is_trial: c.is_trial ?? false,
    trial_days_remaining: c.trial_days_remaining ?? null, entitlements: c.entitlements, renewUrl: c.renewUrl }
  if (result.is_trial && c.expires_at !== null)
    result.trial_days_remaining = Math.max(0, Math.ceil((expiry - now) / 86400000))
  return { result, limit }
}

async function post(env: Env, url: string, action: string, body: object): Promise<Result | null> {
  let response: Response | undefined
  try {
    const path = action === "checkin" ? "/api/v1/licenses/checkin" : "/api/licenses/" + action
    const init: RequestInit = { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }
    response = await (env.ADMIN ? env.ADMIN.fetch(url + path, init) : fetch(url + path, init))
  } catch {
    response = undefined
  }
  if (invoke("licenseUnavailable", String(response?.status ?? 0)) === "true") return null
  if (!response) throw Error("missing response")
  if (response.status === 402 && action === "checkin")
    return { ok: false, signed: (await response.json<Result>()).signed }
  if (!response.ok) return { valid: false }
  try {
    return await response.json<Result>() ?? { valid: false }
  } catch (error) {
    const reason = error instanceof SyntaxError ? "malformed_json" : "read_error"
    if (invoke("licenseUnavailable", reason) === "true") return null
    throw error
  }
}

export class Licensing {
  private pending = Promise.resolve()
  constructor(private env: Env, private storage: DurableObjectStorage) {}

  private get url() {
    return (this.env.ADMIN_PUBLIC_URL || this.env.BLASTO_ADMIN_URL || "https://admin.blasto.dev").replace(/\/+$/, "")
  }

  private failure(result: State) {
    const { http, status, code, renew }: { http: number, status: string, code: string, renew: boolean } =
      JSON.parse(invoke("licenseFailure", result.status))
    const body = { ...result, status, code }
    if (renew) body.renewUrl ||= this.url + "/renew"
    return { body, http }
  }

  private async periodicCheck() {
    const check = this.pending.then(() => this.check(this.url, undefined, true))
    this.pending = check.then(() => {}, () => {})
    const result = await check
    return result.valid ? { body: result, http: 200 } : this.failure(result)
  }

  async periodicStatus() {
    return (await this.periodicCheck()).body
  }

  async gate() {
    const { body, http } = await this.periodicCheck()
    if (!body.valid) return Response.json(body, { status: http })
  }

  handle(method: string, path: string, body: Record<string, unknown>) {
    // Serialize only license requests so a slow refresh cannot overwrite activation.
    const response = this.pending.then(async () => {
      const url = this.url
      let result: State
      if (method === "GET" && path === "/api/license/status") result = await this.check(url)
      else if (method === "POST" && path === "/api/license/activate")
        result = await this.activate(url, body?.license_key || body?.key)
      else if (method === "POST" && path === "/api/license/redeem")
        result = await this.redeem(url, body?.code)
      else return new Response(null, { status: 404 })
      return Response.json(method === "GET" && !result.valid ? this.failure(result).body : result, { headers: { "Cache-Control": "no-store" } })
    })
    this.pending = response.then(() => {}, () => {})
    return response
  }

  private activate(url: string, key: unknown) {
    if (typeof key !== "string" || !key.trim()) return state("online", "missing_key")
    return this.check(url, key.trim())
  }

  private async redeem(url: string, code: unknown) {
    if (!url.startsWith("https://")) return state("online", "admin_not_configured")
    if (typeof code !== "string" || !code.trim()) return state("online", "missing_code")
    const data = await post(this.env, url, "redeem", { code: code.trim() }).catch((error): Result => {
      if (isBlastoRuntimeError(error)) throw error
      return { valid: false }
    })
    if (!data) return state("online", "unavailable")
    const key = data.license_key || data.key
    if (data.ok === false || data.valid === false || !key) return state("online", "invalid_code")
    return this.activate(url, key)
  }

  private async check(url: string, candidate?: string, periodic = false) {
    const configured = this.env.BLASTO_LICENSE_KEY?.trim() || ""
    const publicKey = this.env.LICENSE_ED25519_PUBLIC_KEY || ""
    const hours = this.env.LICENSE_OFFLINE_GRACE_HOURS ?? this.env.BLASTO_LICENSE_GRACE_HOURS ?? "72"
    const tenant = this.env.LICENSE_TENANT_ID?.trim() || ""
    const scope = await hash(JSON.stringify([url, configured, publicKey, hours, tenant]))
    const stored = await this.storage.get<RecordData>("blasto-license")
    const saved = stored?.scope === scope ? stored : undefined
    const activated = candidate || saved?.activated
    const key = activated || configured
    const now = Date.now()
    let invalid = state("online", "invalid")
    try {
      if (!key || !publicKey || !url.startsWith("https://") || !/^\d+$/.test(hours)) return invalid
      const checked = saved?.checked ?? 0
      const window = Number(hours) * 3600000
      const cache = (current: number): { recent: boolean, failure: string, mode: string, usable: boolean } =>
        JSON.parse(invoke("licenseCache", JSON.stringify({
          started: now, now: current, checked, until: deadline(checked + window),
          candidate: !!candidate, signed: !!saved?.signed, periodic
        })))
      const recent = cache(now).recent
      const data = recent ? null : await post(this.env, url, "checkin", { license_key: key, tenant_id: tenant || undefined })
      const current = Date.now()
      const fallback = data ? undefined : cache(current)
      if (fallback) {
        invalid = state("online", fallback.failure)
        if (!fallback.usable) return invalid
      }
      const signed = data ? data.signed : saved?.signed
      if (!signed) throw Error("missing manifest")
      const { result, limit } = await manifest(signed, publicKey, tenant, current, data?.ok === false)
      if (!result.valid) {
        if (!data) return invalid
        invalid = this.failure(result).body
        throw Error("denied")
      }
      const until = Math.min(limit, (data ? current : checked) + window)
      result.grace_until = new Date(until).toISOString()
      if (data) await this.storage.put("blasto-license", { scope, activated, checked: current, signed })
      else if (fallback) result.mode = fallback.mode
      return result
    } catch (error) {
      if (isBlastoRuntimeError(error)) throw error
      if (invoke("licenseClear", JSON.stringify({
        status: invalid.status, checked: saved?.checked !== undefined,
        candidate: !!candidate, matches: candidate === (saved?.activated || configured)
      })) === "true") {
        await this.storage.put("blasto-license", { scope, activated })
      }
      return invalid
    }
  }
}
