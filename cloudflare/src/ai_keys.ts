import catalog from "../../blasto_node/ai_keys.json"
import type { Connections } from "./connections"
import { userKey } from "./tenants"

type Data = Record<string, any>
type Accounts = Connections["accounts"]
const providers = Object.entries(catalog.providers).map(([id, spec]) => ({ id, ...spec }))
type Provider = typeof providers[number]
const aliases = new Map(Object.entries(catalog.aliases))

export function keyProvider(name: string) {
  const id = aliases.get(name.toLowerCase()) ?? name.toLowerCase()
  return providers.find(p => p.id === id || p.env === name.toUpperCase())
}

export function keyId(provider: Provider, user?: string) {
  return user === undefined ? "ai_key:global:" + provider.id : userKey("ai_key:user:" + provider.id, user)
}

// Only approved API destinations can receive a Core key. Do not forward custom headers or URLs.
function destination(name: string, spec: Data, env: Data) {
  const type = spec.type ?? name, options = spec.options ?? {}
  if (type !== "openai_compatible" && type !== "openrouter") return
  const raw = options.base_url ?? (type === "openrouter" ? catalog.providers.openrouter.base_url : "")
  if (typeof raw !== "string") return
  const base = raw.replace(/\/+$/, "")
  const provider = providers.find(p => p.id === "azure_openai"
    ? typeof env.AZURE_OPENAI_BASE_URL === "string" && base === env.AZURE_OPENAI_BASE_URL.replace(/\/+$/, "") &&
      /^https:\/\/[a-zA-Z0-9-]+\.openai\.azure\.com\/openai\/v1$/.test(base)
    : p.base_url === base)
  if (!provider || (type === "openrouter" && provider.id !== "openrouter") ||
      (options.api_key_env !== undefined && options.api_key_env !== provider.env)) return
  return { provider, url: base + "/chat/completions" }
}

// The durable rows are sealed by Fleet. Keep only the in-memory copies for synchronous lease checks.
export class AIKeys {
  readonly saved = new Map<string, string>()

  constructor(private env: Data) {}

  intakeIds(user: string) {
    return providers.map(p => userKey("ai_key:intake:" + p.id, user)).filter(id => this.saved.has(id))
  }

  overrideIds(user: string) {
    return providers.map(p => keyId(p, user)).filter(id => this.saved.has(id))
  }

  private binding(provider: Provider) {
    const value = this.env[provider.env]
    return typeof value === "string" ? value.trim() : ""
  }

  private resolve(provider: Provider, user?: string, accounts: Accounts = []) {
    const global = this.saved.get(keyId(provider))
    const fallback = global || this.binding(provider)
    const override = user === undefined ? undefined : this.saved.get(keyId(provider, user))
    // Match the order of the selected accounts in the worker's environment.
    let legacy: string | undefined
    for (const account of accounts)
      if (Object.hasOwn(account.env, provider.env)) legacy = account.env[provider.env]
    const personal = override || legacy
    return { key: personal || fallback, saved: !!(override || !legacy && global), connection: !!legacy && !override,
      global_configured: !!fallback, user_override: !!personal }
  }

  status(provider: Provider, user?: string, accounts?: Accounts) {
    const { key, global_configured, user_override } = this.resolve(provider, user, accounts)
    const characters = Array.from(key)
    return { ok: true, provider: provider.id, scope: user === undefined ? "global" : "user",
      configured: !!key, source: user_override ? "user" : global_configured ? "global" : "none",
      hint: key ? "****" + (characters.length >= 6 ? characters.slice(-4).join("") : "") : null,
      global_configured, user_override }
  }

  proxy(name: string, spec: Data, user: string, accounts: Accounts, intakeProvider?: string) {
    const target = destination(name, spec, this.env)
    if (!target) return
    if (intakeProvider) {
      const key = this.saved.get(userKey("ai_key:intake:" + intakeProvider, user))
      if (key && target.provider.id === intakeProvider && name === intakeProvider)
        return { ...target, key, saved: true, connection: false }
      return
    }
    const { key, saved, connection } = this.resolve(target.provider, user, accounts)
    if (key) return { ...target, key, saved, connection }
  }

  available(node: Data, name: string, spec: Data, user: string, accounts: Accounts, bot = false) {
    const needed = node.requires_env?.[name]
    const proxy = this.proxy(name, spec, user, accounts)
    if (proxy) {
      if (node.ai_proxy === true) return true
      if (proxy.saved || bot) return false
    }
    return !needed || !bot && accounts.some(a => Object.hasOwn(a.env, needed))
  }

  redactions(user: string, worker: boolean) {
    const values: string[] = worker ? [...this.saved.values()] : []
    if (!worker) for (const id of this.intakeIds(user)) values.push(this.saved.get(id)!)
    for (const p of providers) {
      values.push(this.binding(p))
      if (!worker) values.push(this.saved.get(keyId(p)) ?? "", this.saved.get(keyId(p, user)) ?? "")
    }
    return values
  }
}
