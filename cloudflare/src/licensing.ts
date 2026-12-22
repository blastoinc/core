import type { Env } from "./index"
import { hash } from "./auth"

interface State {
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
  grace_until: string | null
}

type Claims = Partial<State> & { exp?: number }
type Result = Claims & { license?: Claims, license_key?: string, key?: string }
type RecordData = { scope: string, activated?: string, state: State }

function state(mode: string, status: string, valid = false): State {
  return { ok: valid, api_version: "1", mode, valid, status, plan: null, is_comped: false,
    is_trial: false, trial_days_remaining: null, expires_at: null, entitlements: {}, grace_until: null }
}

function timestamp(value: number | string) {
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value)
  if (!Number.isFinite(ms)) throw Error("invalid date")
  return ms
}

function verified(data: Result, mode: string, now: number): State {
  const c = data.license ?? data
  const status = c.status ?? "active"
  const active = ["active", "trial", "trialing", "comped"].includes(status)
  const confirmed = data.valid ?? c.valid ?? (mode === "offline")
  const valid = active && (data.ok ?? true) === true && confirmed === true && (c.valid ?? true) === true
  const expires_at = c.expires_at ?? c.exp ?? null
  const result = { ...state(mode, active && !valid ? "invalid" : status, valid), expires_at,
    plan: c.plan ?? null, is_comped: c.is_comped ?? false, is_trial: c.is_trial ?? false,
    trial_days_remaining: c.trial_days_remaining ?? null, entitlements: c.entitlements ?? {} }
  if (expires_at !== null) {
    const left = timestamp(expires_at) - now
    if (result.is_trial) result.trial_days_remaining = Math.max(0, Math.ceil(left / 86400000))
    if (left <= 0) Object.assign(result, { valid: false, ok: false, status: "expired" })
  }
  return result
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0))
}

async function offline(key: string, secret: string): Promise<Result> {
  const [payload, sig] = key.slice(7).split(".")
  if (!sig || key.split(".").length !== 2) throw Error("invalid key")
  const encoder = new TextEncoder()
  const hmac = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  const signature = /^[a-f0-9]{64}$/i.test(sig)
    ? Uint8Array.from(sig.match(/../g)!, pair => parseInt(pair, 16)) : decode(sig)
  if (!await crypto.subtle.verify("HMAC", hmac, signature, encoder.encode(payload))) throw Error("invalid signature")
  const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(decode(payload)))
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw Error("invalid claims")
  return claims
}

async function post(url: string, action: string, body: object): Promise<Result | null> {
  let response: Response
  try {
    response = await fetch(url + "/api/licenses/" + action, { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  } catch {
    return null
  }
  if (response.status >= 500) return null
  if (!response.ok) return { valid: false }
  return await response.json<Result>() ?? { valid: false }
}

export class Licensing {
  private pending = Promise.resolve()
  constructor(private env: Env, private storage: DurableObjectStorage) {}

  handle(method: string, path: string, body: Record<string, unknown>) {
    // Serialize only license requests so a slow refresh cannot overwrite activation.
    const response = this.pending.then(async () => {
      const url = (this.env.BLASTO_ADMIN_URL || "").replace(/\/+$/, "")
      let result: State
      if (method === "GET" && path === "/api/license/status") result = await this.check(url)
      else if (method === "POST" && path === "/api/license/activate")
        result = await this.activate(url, body?.license_key || body?.key)
      else if (method === "POST" && path === "/api/license/redeem")
        result = await this.redeem(url, body?.code)
      else return new Response(null, { status: 404 })
      return Response.json(result, { headers: { "Cache-Control": "no-store" } })
    })
    this.pending = response.then(() => {}, () => {})
    return response
  }

  private activate(url: string, key: unknown) {
    if (typeof key !== "string" || !key.trim()) return state("online", "missing_key")
    return this.check(url, key.trim())
  }

  private async redeem(url: string, code: unknown) {
    if (!url) return state("online", "admin_not_configured")
    if (typeof code !== "string" || !code.trim()) return state("online", "missing_code")
    const data = await post(url, "redeem", { code: code.trim() }).catch(() => ({ valid: false } as Result))
    if (!data) return state("online", "unavailable")
    const key = data.license_key || data.key
    if (data.ok === false || data.valid === false || !key) return state("online", "invalid_code")
    return this.activate(url, key)
  }

  private async check(url: string, candidate?: string) {
    const configured = this.env.BLASTO_LICENSE_KEY?.trim() || ""
    const scope = await hash(JSON.stringify([url, configured]))
    const stored = await this.storage.get<RecordData>("blasto-license")
    const saved = stored?.scope === scope ? stored : undefined
    const activated = candidate || saved?.activated
    const key = activated || configured
    if (!key) {
      if (url) return state("online", "missing_key")
      return { ...state("self_hosted", "active", true), plan: "self_hosted", entitlements: {
        products: ["core", "vibe", "bots", "pulse"], max_users: 0, max_workers: 0, max_bots: 0,
        max_projects: 0, storage_gb: 0, shared_spaces: true, ai_features: true } }
    }
    const secret = this.env.BLASTO_LICENSE_SIGNING_SECRET
    const mode = secret && key.startsWith("BLASTO-") ? "offline" : "online"
    if (mode === "online" && !url) return state("offline", "unconfigured")
    const now = Date.now()
    let result: State
    try {
      const data = mode === "offline" ? await offline(key, secret!) : await post(url, "verify", { license_key: key })
      if (data === null) {
        const cached = saved?.state
        if (!candidate && mode === "online" && cached?.valid && cached.grace_until && now < timestamp(cached.grace_until))
          return { ...verified(cached, "grace", now), grace_until: cached.grace_until }
        return state(mode, "unavailable")
      }
      result = verified(data, mode, now)
      if (mode === "online" && result.valid) {
        const hours = this.env.BLASTO_LICENSE_GRACE_HOURS || ""
        let until = now + (/^\d+$/.test(hours) ? Number(hours) : 168) * 3600000
        if (data.grace_until != null) until = Math.min(until, timestamp(data.grace_until))
        result.grace_until = new Date(until).toISOString()
      }
    } catch {
      result = state(mode, "invalid")
    }
    if ((result.valid || !candidate) && (mode === "online" || candidate))
      await this.storage.put("blasto-license", { scope, activated, state: result })
    return result
  }
}
