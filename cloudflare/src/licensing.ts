import { isBlastoRuntimeError } from "./blasto-runtime"
import type { Env } from "./index"
import { hash } from "./auth"
import { allows, ask, decide, holds, verdict } from "./blasto-policy"
import { t } from "./i18n"
import type { Language } from "./languages"

interface State {
  code?: string
  error?: string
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

type Result = { ok?: boolean, valid?: boolean, signed?: string, license_key?: string, key?: string, code?: string }
type RecordData = { scope: string, activated?: string, checked?: number, signed?: string }

function state(mode: string, status: string, valid = false): State {
  return { ok: valid, api_version: "1", mode, valid, status, plan: null, is_comped: false,
    is_trial: false, trial_days_remaining: null, expires_at: null, entitlements: {}, grace_until: null }
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw Error("invalid date")
  return Date.parse(value)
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
  const { tenant_id, offlineGraceHours, access } = c
  const products = Array.isArray(c.entitlements?.products) ? [...c.entitlements.products] : c.entitlements?.products
  if (c.plan === "free") {
    const list = Array.isArray(products) ? products : []
    if (!list.includes("core") && !list.includes("*")) list.push("core")
    c.entitlements = { ...(c.entitlements ?? {}), products: list }
  }
  if (!allows("licenseIncludesCore", { plan: c.plan ?? "", products: c.entitlements?.products ?? [] }))
    throw Error("invalid manifest")
  const judged = decide("licenseManifest", { tenant, now, denied,
    claims: { tenant_id, offlineGraceHours, access, state: c.state, products: c.entitlements?.products, plan: c.plan, is_trial: c.is_trial === true },
    due: timestamp(c.nextCheckInAt), issued: timestamp(c.issuedAt), expiry: c.expires_at === null ? null : timestamp(c.expires_at) })
  if (!judged) throw Error("invalid manifest")
  let { valid, status, limit, trial_days }: { valid: boolean, status: string, limit: number, trial_days: number | null } = JSON.parse(judged)
  const converted = allows("licenseTrialFree", { is_trial: c.is_trial === true, expiry: c.expires_at === null ? null : timestamp(c.expires_at),
    now, issued: timestamp(c.issuedAt), due: timestamp(c.nextCheckInAt), offlineGraceHours,
    access, state: c.state, plan: c.plan ?? "", products: c.entitlements?.products ?? [] })
  if (converted) {
    valid = true
    status = "active"
    limit = Math.max(limit, timestamp(c.nextCheckInAt) + Number(offlineGraceHours) * 3600000)
  }
  const result: State = { ...state("online", status, valid), expires_at: converted || c.plan === "free" ? null : c.expires_at,
    plan: converted ? "free" : c.plan ?? null, is_comped: c.is_comped ?? false, is_trial: converted ? false : c.is_trial ?? false,
    trial_days_remaining: converted ? null : c.trial_days_remaining ?? null, entitlements: c.entitlements ?? {}, renewUrl: c.renewUrl }
  if (result.plan === "free") {
    const entitlements = { ...(result.entitlements ?? {}) } as Record<string, unknown>
    const list = Array.isArray(entitlements.products) ? [...entitlements.products as string[]] : []
    if (!list.includes("core") && !list.includes("*")) list.push("core")
    entitlements.products = list
    Object.assign(entitlements, { max_workers: 1, max_users: 1, max_projects: 1 })
    result.entitlements = entitlements
    result.is_trial = false
    result.trial_days_remaining = null
  } else if (result.is_trial && trial_days !== null) result.trial_days_remaining = trial_days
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
  if (holds("licenseUnavailable", String(response?.status ?? 0))) return null
  if (!response) throw Error("missing response")
  if (!response.ok) {
    try {
      const body = await response.json<Result>() ?? { valid: false }
      if (ask("licenseClaim", String(body.code ?? ""))) return { ok: false, code: body.code }
      if (response.status === 402 && action === "checkin") return { ok: false, signed: body.signed }
    } catch (error) {
      if (isBlastoRuntimeError(error)) throw error
      if (response.status === 402 && action === "checkin") return { valid: false }
      const reason = error instanceof SyntaxError ? "malformed_json" : "read_error"
      if (holds("licenseUnavailable", reason)) return null
      throw error
    }
    return { valid: false }
  }
  try {
    const body = await response.json<Result>() ?? { valid: false }
    if (ask("licenseClaim", String(body.code ?? ""))) return { ok: false, code: body.code }
    return body
  } catch (error) {
    if (isBlastoRuntimeError(error)) throw error
    const reason = error instanceof SyntaxError ? "malformed_json" : "read_error"
    if (holds("licenseUnavailable", reason)) return null
    throw error
  }
}

const filled = (value: unknown) => typeof value === "string" && !!value.trim()

export class Licensing {
  private pending = Promise.resolve()
  private periodic?: Promise<State>
  constructor(private env: Env, private storage: DurableObjectStorage) {}

  private get url() {
    return (this.env.ADMIN_PUBLIC_URL || this.env.BLASTO_ADMIN_URL || "https://admin.blasto.dev").replace(/\/+$/, "")
  }

  private failure(result: State, lang: Language = "en") {
    const claimed = ask("licenseClaim", result.status === "machine_already_claimed" ? "machine_already_claimed" :
      result.status === "machine_transfer_cooldown" ? "machine_transfer_cooldown" : "")
    if (claimed) {
      const { http, status, code }: { http: number, status: string, code: string } = JSON.parse(claimed)
      return { body: { ...result, status, code, valid: false, ok: false,
        error: t(code === "MACHINE_ALREADY_CLAIMED" ? "machine_already_claimed" : "machine_transfer_cooldown", lang) }, http }
    }
    const { http, status, code, renew }: { http: number, status: string, code: string, renew: boolean } =
      JSON.parse(ask("licenseFailure", result.status))
    const body = { ...result, status, code }
    if (renew) body.renewUrl ||= this.url + "/renew"
    return { body, http }
  }

  private async periodicCheck(lang: Language = "en") {
    // Requests that arrive during a check-in share it. In a queue, each would wait for its own Admin timeout.
    if (!this.periodic) {
      const check = this.pending.then(() => this.check(this.url, undefined, true))
      const done = () => { if (this.periodic === check) this.periodic = undefined }
      this.periodic = check
      this.pending = check.then(done, done)
    }
    const result = await this.periodic
    return result.valid ? { body: result, http: 200 } : this.failure(result, lang)
  }

  async periodicStatus(lang: Language = "en") {
    return (await this.periodicCheck(lang)).body
  }

  async gate(lang: Language = "en") {
    const { body, http } = await this.periodicCheck(lang)
    if (!body.valid) return Response.json(body, { status: http })
  }

  handle(method: string, path: string, body: Record<string, unknown>, lang: Language = "en") {
    // Serialize only license requests so a slow refresh cannot overwrite activation.
    const response = this.pending.then(async () => {
      const url = this.url, route = ask("licenseRoute", method + " " + path)
      let result: State
      if (route === "status") result = await this.check(url)
      else if (route === "activate") result = await this.activate(url, body?.license_key || body?.key)
      else if (route === "redeem")
        result = await this.redeem(url, body?.code)
      else return new Response(null, { status: 404 })
      const claim = result.code === "MACHINE_ALREADY_CLAIMED" || result.code === "MACHINE_TRANSFER_COOLDOWN"
      const shown = !result.valid && (method === "GET" || claim) ? this.failure(result, lang).body : result
      return Response.json(shown, { headers: { "Cache-Control": "no-store" } })
    })
    this.pending = response.then(() => {}, () => {})
    return response
  }

  private activate(url: string, key: unknown) {
    const refused = decide("licenseInput", { kind: "activate", url, given: filled(key) })
    if (refused) return state("online", refused)
    return this.check(url, (key as string).trim())
  }

  private async redeem(url: string, code: unknown) {
    const refused = decide("licenseInput", { kind: "redeem", url, given: filled(code) })
    if (refused) return state("online", refused)
    const data = await post(this.env, url, "redeem", { code: (code as string).trim() }).catch((error): Result => {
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
      if (!allows("licenseReady", { key: !!key, public_key: !!publicKey, url, hours })) return invalid
      const checked = saved?.checked ?? 0
      const window = Number(hours) * 3600000
      const cache = verdict<{ recent: boolean, failure: string, mode: string, usable: boolean }>("licenseCache", {
        now, checked, hours, candidate: !!candidate, signed: !!saved?.signed, periodic
      })
      const machine = await this.storage.get<string>("machine-hash")
      const checkin: Record<string, string> = { license_key: key }
      if (tenant) checkin.tenant_id = tenant
      if (typeof machine === "string" && holds("machineHash", machine)) checkin.machine_hash = machine
      const data = cache.recent ? null : await post(this.env, url, "checkin", checkin)
      const current = Date.now()
      if (data?.code && ask("licenseClaim", data.code)) {
        if (!candidate && saved?.checked !== undefined)
          await this.storage.put("blasto-license", { scope, activated })
        return this.failure(state("online", data.code === "machine_already_claimed" ?
          "machine_already_claimed" : "machine_transfer_cooldown")).body
      }
      if (!data) {
        invalid = state("online", cache.failure)
        // Recheck the original deadline after the Admin request.
        const end = Math.min(Number.MAX_SAFE_INTEGER, checked + window)
        if (!cache.usable || !holds("licenseTime", [checked, current, end].join(" "))) return invalid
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
      else result.mode = cache.mode
      return result
    } catch (error) {
      if (isBlastoRuntimeError(error)) throw error
      if (allows("licenseClear", {
        status: invalid.status, checked: saved?.checked !== undefined,
        candidate: !!candidate, matches: candidate === (saved?.activated || configured)
      })) {
        await this.storage.put("blasto-license", { scope, activated })
      }
      return invalid
    }
  }
}
