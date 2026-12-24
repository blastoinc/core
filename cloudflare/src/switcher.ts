import apps from "../../blasto_node/switcher.json"
import { appAccess, type User } from "./rbac"
import type { Env } from "./index"

const siblingHost: Record<string, string> = {
  "command-center": "command", core: "core", vibe: "vibe", pulse: "pulse", bots: "bots", admin: "admin",
}

export function origin(value: unknown, local: boolean) {
  if (typeof value !== "string" || !/^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?\/?$/.test(value))
    return null
  try {
    const url = new URL(value), host = url.hostname
    if (url.port === "0" || host.length > 253 || host === "0.0.0.0" || host === "[::]") return null
    if (!host.startsWith("[")) {
      if (host !== value.split("/")[2].split(":")[0].toLowerCase()) return null
      if (host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ||
          ["invalid", "placeholder", "changeme", "your-domain", "example"].includes(label))) return null
    }
    if (url.protocol === "http:" && !(local && ["localhost", "127.0.0.1"].includes(host))) return null
    return url.origin
  } catch { return null }
}

export function siblingOrigin(host: unknown, id: string) {
  if (typeof host !== "string" || !host) return null
  const name = host.split(":")[0].toLowerCase()
  const prefix = siblingHost[id]
  if (!prefix) return null
  if (name === "dev.blasto.dev" || name.endsWith(".dev.blasto.dev"))
    return origin("https://" + prefix + ".dev.blasto.dev", false)
  if (name === "blasto.dev" || name.endsWith(".blasto.dev"))
    return origin("https://" + prefix + ".blasto.dev", false)
  return null
}

type License = { valid: boolean, status: string, entitlements: Record<string, unknown> }

export function switcher(state: License, user: User | undefined, env: Env, host?: string) {
  const entitled_apps: (typeof apps[number] & { web_url: string })[] = []
  if (state.valid && ["active", "grace"].includes(state.status) && user?.active) {
    const { products, instance_urls } = state.entitlements
    const limits = [products]
    for (const key of ["core", "command_center"]) {
      const { scopes } = appAccess(user, key)
      if ("product_scopes" in scopes) limits.push(scopes.product_scopes)
    }
    const admin = appAccess(user, "admin")
    const operator = ["admin", "operator"].includes(admin.role) ||
      admin.permissions.some(p => ["admin:read", "admin:operate", "admin:admin"].includes(p))
    for (const app of apps) {
      const key = app.id
      if (key === "admin" ? !operator :
          !limits.every(items => Array.isArray(items) && (items.includes("*") || items.includes(key)))) continue
      const prefix = key.toUpperCase().replace("-", "_")
      let value: unknown = env[`${prefix}_PUBLIC_URL`]
      if (key === "core") value ||= env.BLASTO_PUBLIC_URL || env.FOREMAN_PUBLIC_URL
      if (key !== "admin") value ||= env[`${prefix}_URL`]
      if (key === "core") value ||= env.CORE_SSO_URL
      const overridden = Boolean(instance_urls && typeof instance_urls === "object" && Object.hasOwn(instance_urls, key))
      if (overridden) value = (instance_urls as Record<string, unknown>)[key]
      const web_url = origin(value, env.BLASTO_LOCAL_MODE === "true") ||
        (!overridden && (value === undefined || value === null || value === "") ? siblingOrigin(host, key) : null)
      if (web_url) entitled_apps.push({ ...app, web_url })
    }
  }
  let revision = 2166136261
  for (const byte of new TextEncoder().encode(JSON.stringify(entitled_apps)))
    revision = Math.imul(revision ^ byte, 16777619) >>> 0
  return { api_version: "1", switcher: { current_app: "core", revision, entitled_apps } }
}
