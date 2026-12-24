import { invoke } from "./blasto-runtime"
import { appAccess, type User } from "./rbac"
import type { Env } from "./index"

const ids = ["command-center", "core", "vibe", "pulse", "bots", "admin"] as const

function field(value: unknown) {
  if (typeof value === "string") return { text: value, set: value !== "" }
  if (value === undefined || value === null || value === "") return { text: "", set: false }
  return { text: "\n", set: true }
}

function limit(value: unknown) {
  if (value === undefined) return { ok: true, values: ["*"] }
  if (!Array.isArray(value)) return { ok: false, values: [] as string[] }
  return { ok: true, values: value.filter((item): item is string => typeof item === "string") }
}

export function origin(value: unknown, local: boolean) {
  const given = typeof value === "string"
  const result = invoke("switcherOrigin", JSON.stringify({ value: given ? value : "", given, local }))
  return result === "" ? null : result
}

export function siblingOrigin(host: unknown, id: string) {
  const result = invoke("switcherSibling", JSON.stringify({ host: typeof host === "string" ? host : "", id }))
  return result === "" ? null : result
}

type License = { valid: boolean, status: string, entitlements: Record<string, unknown> }

export function switcher(state: License, user: User | undefined, env: Env, host?: string) {
  const scopes = (key: string) => {
    const { scopes } = appAccess(user, key)
    return "product_scopes" in scopes ? limit(scopes.product_scopes) : { ok: true, values: ["*"] }
  }
  const admin = appAccess(user, "admin")
  const operator = ["admin", "operator"].includes(admin.role) ||
    admin.permissions.some(p => ["admin:read", "admin:operate", "admin:admin"].includes(p))
  const urls = state.entitlements?.instance_urls
  const dests = ids.map(id => {
    const prefix = id.toUpperCase().replace("-", "_")
    const pub = field(env[`${prefix}_PUBLIC_URL`])
    const blasto = field(env.BLASTO_PUBLIC_URL)
    const foreman = field(env.FOREMAN_PUBLIC_URL)
    const app = field(env[`${prefix}_URL`])
    const sso = field(env.CORE_SSO_URL)
    const overridden = Boolean(urls && typeof urls === "object" && Object.hasOwn(urls, id))
    const instance = field(overridden ? (urls as Record<string, unknown>)[id] : "")
    return {
      id, public_url: pub.text, public_set: pub.set, blasto_url: blasto.text, blasto_set: blasto.set,
      foreman_url: foreman.text, foreman_set: foreman.set, app_url: app.text, app_set: app.set,
      sso_url: sso.text, sso_set: sso.set, instance_url: instance.text, overridden,
    }
  })
  return JSON.parse(invoke("switcherBuild", JSON.stringify({
    valid: state.valid === true, status: String(state.status ?? ""), active: user?.active === true,
    operator, local: env.BLASTO_LOCAL_MODE === "true", host: host ?? "",
    products: state.entitlements?.products === undefined ? { ok: false, values: [] as string[] } : limit(state.entitlements.products),
    core_limit: scopes("core"), command_limit: scopes("command_center"),
    dests,
  })))
}

export function switcherMenu(ids: string[]) {
  return JSON.parse(invoke("switcherMenu", JSON.stringify({ ids }))) as { jump: boolean, rows: { id: string, current: boolean }[] }
}
