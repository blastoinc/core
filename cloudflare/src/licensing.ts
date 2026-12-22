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
type RecordData = { scope: string, activated?: string, checked?: number, until?: number }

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

async function manifest(key: string, publicKey: string, now: number) {
  const parts = key.replace(/^BLASTO-/, "").split(".")
  const [payload, sig] = parts
  const verifier = await crypto.subtle.importKey("raw", decode(publicKey), "Ed25519", false, ["verify"])
  if (parts.length !== 2 || !await crypto.subtle.verify("Ed25519", verifier, decode(sig), new TextEncoder().encode(payload)))
    throw Error("invalid signature")
  const bytes = decode(payload)
  const json = new TextDecoder().decode(bytes)
  const encoded = new TextEncoder().encode(json)
  if (encoded.length !== bytes.length || bytes.some((byte, i) => byte !== encoded[i]))
    throw Error("invalid manifest encoding")
  const claims = JSON.parse(json)
  const result = verified(claims, "offline", now)
  if (!result.valid || result.expires_at == null) throw Error("invalid manifest")
  return result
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

  private get url() {
    return (this.env.ADMIN_PUBLIC_URL || this.env.BLASTO_ADMIN_URL || "https://admin.blasto.dev").replace(/\/+$/, "")
  }

  private suspended(result: State) {
    return { ...result, status: "suspended_unpaid", code: "LICENSE_SUSPENDED", renewUrl: this.url + "/renew" }
  }

  async gate() {
    const check = this.pending.then(() => this.check(this.url, undefined, true))
    this.pending = check.then(() => {}, () => {})
    const result = await check
    if (!result.valid) return Response.json(this.suspended(result), { status: 402 })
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
      return Response.json(method === "GET" && !result.valid ? this.suspended(result) : result, { headers: { "Cache-Control": "no-store" } })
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
    const data = await post(url, "redeem", { code: code.trim() }).catch(() => ({ valid: false } as Result))
    if (!data) return state("online", "unavailable")
    const key = data.license_key || data.key
    if (data.ok === false || data.valid === false || !key) return state("online", "invalid_code")
    return this.activate(url, key)
  }

  private async check(url: string, candidate?: string, periodic = false) {
    const configured = this.env.BLASTO_LICENSE_KEY?.trim() || ""
    const publicKey = this.env.LICENSE_ED25519_PUBLIC_KEY || ""
    const hours = this.env.LICENSE_OFFLINE_GRACE_HOURS ?? this.env.BLASTO_LICENSE_GRACE_HOURS ?? "72"
    const scope = await hash(JSON.stringify([url, configured, publicKey, hours]))
    const stored = await this.storage.get<RecordData>("blasto-license")
    const saved = stored?.scope === scope ? stored : undefined
    const activated = candidate || saved?.activated
    const key = activated || configured
    const now = Date.now()
    const invalid = state("online", "invalid")
    try {
      if (!url.startsWith("https://") || !/^\d+$/.test(hours)) return invalid
      const result = await manifest(key, publicKey, now)
      const checked = saved?.checked ?? 0
      const window = Number(hours) * 3600000
      const deadline = Math.min(saved?.until ?? 0, checked + window)
      const cached = !candidate && checked <= now && now < deadline
      if (cached && periodic && now - checked < 60000)
        return { ...result, mode: "online", grace_until: new Date(deadline).toISOString() }
      const data = await post(url, "verify", { license_key: key })
      if (data === null) return cached && Date.now() < deadline
        ? { ...result, mode: "grace", grace_until: new Date(deadline).toISOString() } : invalid
      const confirmation = verified(data, "online", Date.now())
      if (!confirmation.valid || Date.now() >= timestamp(result.expires_at!)) throw Error("denied")
      let until = Math.min(now + window, timestamp(result.expires_at!))
      if (confirmation.expires_at != null) until = Math.min(until, timestamp(confirmation.expires_at))
      if (data.grace_until != null) until = Math.min(until, timestamp(data.grace_until))
      const grace_until = new Date(until).toISOString()
      await this.storage.put("blasto-license", { scope, activated, checked: now, until })
      return { ...result, mode: "online", grace_until }
    } catch {
      if (saved?.checked && (!candidate || candidate === (saved.activated || configured))) await this.storage.put("blasto-license", { scope, activated })
      return invalid
    }
  }
}
