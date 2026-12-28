import catalog from "../../blasto_node/catalog.json"
import { allows, decide, holds, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import type { Env } from "./index"
import { grantDue, GrantError, refreshGrant, type Grant } from "./oauth"

type Data = Record<string, any>
type Fields = Record<string, string>

interface Account {
  owner_user_id?: string
  id: string
  provider: string
  account_label: string
  projects: string[]
  auth_mode: "api_key" | "oauth"
  is_default: boolean
  created_at: string
  updated_at: string
  env: Fields
  source?: "connectors"
  oauth?: { access_token: string; refresh_token?: string; expires_at?: number }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid connection")
}

export function definition(provider: string) {
  const entry = catalog.find(item => item.provider === provider)
  check(entry)
  return entry
}

export const NON_SECRET_FIELDS = new Set(["AWS_DEFAULT_REGION", "CLOUDFLARE_ACCOUNT_ID", "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID", "GOOGLE_CLOUD_PROJECT", "JIRA_BASE_URL", "JIRA_EMAIL", "DD_SITE",
  "TWILIO_ACCOUNT_SID"])

/** The public ID of Core's GitHub app. Unlike browser sign-in, it needs no callback address. */
export function githubAppId(env: Env, app?: Data) {
  const own = env.BLASTO_OAUTH_GITHUB_CLIENT_ID ? "BLASTO_OAUTH_GITHUB" : "FOREMAN_OAUTH_GITHUB"
  const pair = (id: unknown, secret: unknown) => ({ id: id ?? "", secret: !!secret })
  return decide("githubAppId", {
    own: pair(env[`${own}_CLIENT_ID`], env[`${own}_CLIENT_SECRET`]),
    shared: pair(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET),
    saved: pair(app?.id, app?.secret),
  })
}

export function oauthClient(env: Env, origin: string, provider: string, app?: Data) {
  const config = definition(provider).oauth
  const tenant = env[`BLASTO_OAUTH_${provider.toUpperCase()}_TENANT`]
  if (config?.authorize.includes("{tenant}") && !/^[a-z0-9-]+$/.test(tenant || "")) return
  const oauth = config && {...config, authorize: config.authorize.replace("{tenant}",tenant || ""),
    token: config.token.replace("{tenant}",tenant || "")}
  const broker = env.BLASTO_OAUTH_MODE === "broker" ? (env.BLASTO_OAUTH_BROKER_URL || "https://oauth.blasto.dev").replace(/\/+$/, "") : ""

  const base = (env.BLASTO_PUBLIC_URL || env.FOREMAN_PUBLIC_URL || origin).replace(/\/+$/, "")
  if (!oauth || !base.startsWith("https://") && !(broker && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base))) return
  try {
    if (new URL(base).origin !== base) return
  } catch {
    return  // A bad callback origin must not prevent manual token setup.
  }
  const prefix = `FOREMAN_OAUTH_${provider.toUpperCase()}` as const
  let id = env[`${prefix}_CLIENT_ID`], secret = env[`${prefix}_CLIENT_SECRET`]
  const blasto = `BLASTO_OAUTH_${provider.toUpperCase()}` as const
  if (env[`${blasto}_CLIENT_ID`]) {
    id = env[`${blasto}_CLIENT_ID`]
    secret = env[`${blasto}_CLIENT_SECRET`]
  }
  if (provider === "github" && !(id && secret)) {
    const fromEnv = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
    id = fromEnv ? env.GITHUB_CLIENT_ID : app?.id
    secret = fromEnv ? env.GITHUB_CLIENT_SECRET : app?.secret
  }
  if (typeof id !== "string" || !id.trim() || !broker && (typeof secret !== "string" || !secret.trim())) return
  const callback = base + "/api/connections/oauth/" + provider + "/callback"
  return { id, secret:secret || "", oauth, provider, broker, callback,
    redirect_uri: broker ? broker + "/callback/" + provider : callback }
}

export function publicCatalog(env: Env, origin: string, app?: Data) {
  return catalog.filter(p=>p.legacy_auth_modes).map(({ oauth, legacy_auth_modes, operations, fields, ...entry }) => {
    entry.auth_modes = legacy_auth_modes!
    if (!entry.auth_modes.includes("oauth")) oauth = undefined
    const oauth_available = !!oauth && !!oauthClient(env, origin, entry.provider, app)
    const oauth_reason = oauth_available ? null : oauth
      ? "OAuth requires a stable HTTPS callback URL and OAuth client credentials. API Key / Token works anywhere immediately."
      : "This provider uses API Key / Token."
    return { ...entry, oauth_available, oauth_reason }
  })
}

function metadata({ env, oauth, owner_user_id, ...account }: Account) {
  const masked_preview = Object.fromEntries(Object.entries(env).map(([key, value]) =>
    [key, "****" + (value.length >= 6 ? value.slice(-4) : "")]))
  return { ...account, env_vars: Object.keys(env), masked_preview, status: "connected" }
}

function group(account: Account) {
  return account.provider === "custom" ? "custom:" + Object.keys(account.env)[0] : account.provider
}

function names(account: Account) {
  return account.provider === "github" ? ["GITHUB_TOKEN", "GH_TOKEN"] : Object.keys(account.env)
}

function allowed(account: Account, project: string) {
  return account.projects.includes("*") || account.projects.includes(project)
}

export function options(d: Data, old?: Account) {
  const projects = "projects" in d ? d.projects : "scopes" in d ? d.scopes : old?.projects ?? ["*"]
  check(Array.isArray(projects) && projects.length)
  for (let i = 0; i < projects.length; i += 200)
    check(allows("connectionProjects", { projects: projects.slice(i, i + 200), single: projects.length === 1 }))
  const account_label = (d.account_label ?? d.label ?? old?.account_label ?? "").trim()
  check(allows("connectionLabel", { label: account_label, is_default: d.is_default }))
  return { projects: [...new Set<string>(projects)], account_label, is_default: d.is_default ?? old?.is_default ?? false }
}

export function secretValues(account: Account) {
  const values = Object.entries(account.env).filter(([key]) => !NON_SECRET_FIELDS.has(key)).map(([, value]) => value)
  if (account.oauth?.refresh_token) values.push(account.oauth.refresh_token)
  return values
}

// Each instance edits a private snapshot of one user's accounts.
export class Connections {
  readonly accounts: Account[]
  // GitHub accounts from Connectors. They are never saved here. A task gets one only through taskGithub.
  private readonly linked: Account[] = []

  constructor(accounts: Account[], private extraValues: string[] = [], readonly current = "owner") {
    this.accounts = structuredClone(accounts.filter(a => (a.owner_user_id ?? "owner") === current))
  }

  list() {
    return this.redact([...this.accounts, ...this.linked].map(metadata))
  }

  /** Offer the user's GitHub accounts from Connectors after the ones saved here, once per token. */
  link(hub: Data[]) {
    for (const { id, provider, status, account_label, auth_mode, created_at = "", updated_at = "", credentials } of hub) {
      const github = [...this.accounts, ...this.linked].filter(a => a.provider === "github")
      const state = (value: unknown) => typeof value !== "string" || !value.trim() ? ""
        : github.some(a => a.env.GITHUB_TOKEN === value) ? "known" : "new"
      const { access_token, token, api_key, GITHUB_TOKEN } = credentials
      const { field, is_default } = verdict<{ field: string; is_default: boolean }>("githubLink", { provider, status,
        listed: github.length, access_token: state(access_token), token: state(token), api_key: state(api_key),
        GITHUB_TOKEN: state(GITHUB_TOKEN) })
      if (!field) continue
      const { refresh_token } = credentials
      this.linked.push({ id, provider, account_label, projects: ["*"], auth_mode, is_default, created_at, updated_at,
        source: "connectors", env: { GITHUB_TOKEN: credentials[field] },
        ...(refresh_token && { oauth: { access_token, refresh_token } }) })
    }
    return this
  }

  save(d: Data, id?: string, oauth = false) {
    const old = this.accounts.find(a => a.id === id)
    check(!id || old)
    const provider = d.provider ?? old?.provider ?? "custom"
    check(!old || old.provider === provider)
    const spec = definition(provider)
    const now = new Date().toISOString()
    const auth_mode = oauth ? "oauth" : old?.auth_mode ?? "api_key"
    check(!d.auth_mode || d.auth_mode === auth_mode)
    const env: Fields = { ...old?.env }
    const updates = d.env ?? d.values ?? {}
    check(typeof updates === "object" && !Array.isArray(updates))
    if (provider === "custom") {
      const [previous] = Object.keys(env)
      const name = d.name ?? previous ?? Object.keys(updates)[0]
      check(typeof name === "string" && holds("connectionName", name))
      check(Object.keys(updates).every(k => k === name))
      const value = "value" in d ? d.value : name in updates ? updates[name] : env[previous]
      delete env[previous]
      env[name] = value
    } else {
      const fields = auth_mode === "oauth" ? [spec.oauth!.env_var] : spec.env_vars
      if ("value" in d || "token" in d) updates[fields[0]] = "value" in d ? d.value : d.token
      if (provider === "github" && "GH_TOKEN" in updates) {
        const alias = updates.GH_TOKEN
        delete updates.GH_TOKEN
        if (alias) {
          check(!("GITHUB_TOKEN" in updates) || updates.GITHUB_TOKEN === alias)
          updates.GITHUB_TOKEN = alias
        }
      }
      for (const [name, value] of Object.entries(updates)) {
        check(fields.includes(name))
        if (value === null) delete env[name]
        else {
          check(typeof value === "string")
          env[name] = value
        }
      }
      check(fields.every(k => (spec.optional as string[]).includes(k) || Object.hasOwn(env, k)))
    }
    check(Object.keys(env).length && Object.values(env).every(value =>
      typeof value === "string" && value.trim() && !value.includes("\0")))
    const account: Account = { owner_user_id: this.current, id: old?.id ?? crypto.randomUUID(), provider, auth_mode, ...options(d, old),
      created_at: old?.created_at ?? now, updated_at: now, env }
    account.account_label ||= provider === "custom" ? Object.keys(env)[0] : spec.display_name
    for (const a of this.accounts) {
      if (a === old) continue
      if (group(a) === group(account)) {
        if (account.is_default && a.is_default) Object.assign(a, { is_default: false, updated_at: now })
      } else if (a.projects.includes("*") || a.projects.some(p => allowed(account, p))) {
        check(!names(a).some(k => names(account).includes(k)))
      }
    }
    if (oauth && d.oauth) account.oauth = d.oauth
    else if (old?.oauth && auth_mode === "oauth") account.oauth = old.oauth
    if (old) this.accounts[this.accounts.indexOf(old)] = account
    else this.accounts.push(account)
    this.ensureDefaults(now)
    return this.redact(metadata(account))
  }

  remove(id: string) {
    const index = this.accounts.findIndex(a => a.id === id)
    check(index !== -1)
    this.accounts.splice(index, 1)
    this.ensureDefaults(new Date().toISOString())
    return { ok: true }
  }

  private ensureDefaults(now: string) {
    const defaults = new Set(this.accounts.filter(a => a.is_default).map(group))
    for (const a of this.accounts) {
      if (!defaults.has(group(a))) {
        Object.assign(a, { is_default: true, updated_at: now })
        defaults.add(group(a))
      }
    }
  }

  selected(project: string, ids?: string[]) {
    const scoped = this.accounts.filter(a => allowed(a, project) && (!ids || ids.includes(a.id)))
    if (ids && (scoped.length !== ids.length || new Set(scoped.map(group)).size !== scoped.length)) return
    const chosen = new Map<string, Account>()
    for (const a of scoped) if (a.is_default || !chosen.has(group(a))) chosen.set(group(a), a)
    return [...chosen.values()]
  }

  /** The policy picks the GitHub account from its ID, source and scope. It never sees a credential. */
  github(project: string, id?: string) {
    const accounts = [...this.accounts, ...this.linked].filter(a => a.provider === "github")
    const chosen = decide("githubAccount", { account_id: id, accounts: accounts.map(a => ({ id: a.id, source: a.source ?? "saved",
      is_default: a.is_default, everywhere: a.projects.includes("*"), in_project: a.projects.includes(project) })) })
    return accounts.find(a => a.id === chosen)
  }

  vcs(project: string, provider: string, id?: string) {
    return this.selected(project, id ? [id] : undefined)?.find(a => a.provider === provider)
  }

  context(project: string, attachedOnly = false) {
    check(/^[a-zA-Z0-9][\w.-]*$/.test(project))
    const accounts = attachedOnly ? this.selected(project)! : this.accounts.filter(a => allowed(a, project))
    const items = accounts.map(({ id, provider, account_label, is_default, env, auth_mode }) =>
      ({ id, provider, account_label, is_default, env_vars: Object.keys(env), auth_mode, status: "connected" }))
    const connections = items.filter(a => a.provider !== "custom")
    const custom_secrets = items.filter(a => a.provider === "custom").map(a =>
      ({ ...a, name: a.env_vars[0], label: a.account_label }))
    const lines = items.map(a => "- " + definition(a.provider).display_name + " (" + a.account_label +
      (a.is_default ? ", default" : "") + "): " + a.env_vars.join(", "))
    const prompt_snippet = lines.length ? "Available environment variables (never print or commit values):\n" +
      lines.join("\n") : ""
    return this.redact({ project, connections, custom_secrets, prompt_snippet })
  }

  // Renew OAuth access tokens that expire within a minute when a refresh token exists.
  /** The accounts whose token is about to run out and can be renewed. */
  due(env: Env, origin: string, app?: Data) {
    return this.accounts.filter(a => a.auth_mode === "oauth" && a.oauth && grantDue(a.oauth) && oauthClient(env, origin, a.provider, app))
  }

  /** Renew the tokens that are due. `failed` hears the status of each refusal, 0 when the provider did not answer. */
  async refresh(env: Env, origin: string, app?: Data, failed?: (status: number) => void) {
    let changed = false
    for (const a of this.accounts) {
      const g = a.oauth
      if (a.auth_mode !== "oauth" || !g || !grantDue(g)) continue
      const client = oauthClient(env, origin, a.provider, app)
      if (!client) continue
      try {
        const next: Grant = await refreshGrant(client, g)
        a.env[client.oauth.env_var] = next.access_token
        a.oauth = { ...next, access_token: next.access_token }
        changed = true
      } catch (e) {
        if (isBlastoRuntimeError(e)) throw e
        // Keep the stored token. The provider call reports any other failure.
        failed?.(e instanceof GrantError ? e.status : 0)
      }
    }
    return changed
  }

  redact<T>(data: T, keys = false): T {
    const raw = [...this.extraValues, ...[...this.accounts, ...this.linked].flatMap(secretValues)]
    const patterns = new Set<string>()
    for (const value of raw) {
      if (value.length < 6) continue
      const escaped = JSON.stringify(value).slice(1, -1)
      patterns.add(value)
      patterns.add(escaped)
      patterns.add(escaped.replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))
    }
    const values = [...patterns].sort((a, b) => b.length - a.length)
    const clean = (s: string) => values.reduce((text, value) => text.replaceAll(value, "[REDACTED]"), s)
    const visit = (v: any): any => {
      if (typeof v === "string") return clean(v)
      if (Array.isArray(v)) return v.map(visit)
      if (v && typeof v === "object")
        return Object.fromEntries(Object.entries(v).map(([k, val]) => [keys ? clean(k) : k, visit(val)]))
      return v
    }
    return values.length ? visit(data) : data
  }
}
