import { allows, ask, decide, holds, textKinds, urlFacts, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { userKey } from "./tenants"
import { t } from "./i18n"
import type { Language } from "./languages"
import { b64, seal, unseal } from "./vault"
import catalog from "../../blasto_node/catalog.json"
import { oauthClient } from "./connections"
import { authorize, exchangeGrant, refreshGrant } from "./oauth"
import type { Fleet } from "./fleet"
import type { Env } from "./index"

type Data = Record<string, any>
type Method = "GET" | "POST" | "PATCH" | "DELETE"
interface Account {
  id: string
  provider: string
  credentials: Data
  [key: string]: any
}
export const meta = {
  api_version: "2026-12-22",
  capabilities: [
    "accounts",
    "oauth",
    "mail",
    "calendar",
    "files",
    "contacts",
    "tasks",
    "apple/device-bridge",
    "actions",
    "custom",
  ],
}
const types = ["mcp", "rest", "mail_dav", "webhook"]
const collections = ["events", "contacts", "reminders", "notes"]
const bytes = new TextEncoder()
const encode = (s: string) => bytes.encode(s)
const json = (data: Data, status = 200) =>
  Response.json({ ...meta, ...data }, { status, headers: { "Cache-Control": "no-store" } })
function check(ok: any): asserts ok {
  if (!ok) throw Error()
}
type MessageKey = Parameters<typeof t>[0]
/** A failure the user can fix. The key names its message in the catalogs. */
class ConnectorError extends Error {
  constructor(readonly key: MessageKey) {
    super(key)
  }
}
const categoryOf = (provider: string) => catalog.find((x) => x.provider === provider)?.category || "Custom"
function clean(data: any, credentials: Data): any {
  const secrets: string[] = []
  function collect(x: any) {
    if (typeof x === "string" && x) secrets.push(x)
    else if (x && typeof x === "object") Object.values(x).forEach(collect)
  }
  collect(credentials)
  function strip(x: any): any {
    if (typeof x === "string") return secrets.reduce((s, v) => s.replaceAll(v, "[REDACTED]"), x)
    if (Array.isArray(x)) return x.map(strip)
    if (x && typeof x === "object")
      return Object.fromEntries(
        Object.entries(x)
          .filter(
            ([k]) => !/token|secret|password|api.?key|authorization|cookie|headers|credentials/i.test(k),
          )
          .map(([k, v]) => [strip(k), strip(v)]),
      )
    return x
  }
  return strip(data)
}
function metadata(a: Account) {
  const keys =
    "id provider account_label email scopes status auth_mode last_sync_at health category type".split(" ")
  const row: Data = Object.fromEntries(keys.map((k) => [k, a[k]]))
  row.category = categoryOf(a.provider)
  if (a.account_id) row.provider_account_id = a.account_id
  return clean(row, a.credentials)
}
export function validateUrl(value: string, local = false) {
  check(allows("publicUrl", { address: value, url: urlFacts(value), local }))
}
async function http(url: string, method: string, headers: Record<string, string>, body?: string) {
  const r = await fetch(url, {
    method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  })
  check(r.ok)
  let s = await r.text()
  check(s.length <= 4000000)
  if (r.headers.get("content-type")?.includes("event-stream"))
    s =
      s
        .split("\n")
        .find((x) => x.startsWith("data:"))
        ?.slice(5) || ""
  return /^[\s]*[\[{]/.test(s) ? JSON.parse(s) : {}
}
function validateCustom(a: Data, local: boolean) {
  for (const k of ["url", "base_url"]) if (a[k]) validateUrl(a[k], local)
  if (a.type === "mail_dav") {
    let found = false
    for (const k of ["imap", "smtp", "caldav", "carddav", "imap_host", "smtp_host"])
      if (a[k]) {
        const v = a[k].host || a[k]
        validateUrl(v.includes("://") ? v : "https://" + v, local)
        found = true
      }
    check(found)
  } else validateUrl(a.url || a.base_url, local)
  if (a.credentials.authorize_url) {
    validateUrl(a.credentials.authorize_url, local)
    const u = new URL(a.credentials.authorize_url)
    check(!u.search && u.protocol === "https:")
  }
  if (a.credentials.token_url) validateUrl(a.credentials.token_url, local)
}
async function signature(secret: string, body: string) {
  check(secret)
  const key = await crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  return (
    "sha256=" +
    Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(body))), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("")
  )
}
export async function verifyWebhook(secret: string, body: string, sig: string) {
  const expected = await signature(secret, body)
  let diff = sig.length ^ expected.length
  for (let i = 0; i < expected.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}
async function custom(a: Account, test: boolean, d: Data, local: boolean) {
  validateCustom(a, local)
  const c = a.credentials,
    mode = a.auth_mode
  const h: Record<string, string> = { "Content-Type": "application/json", ...c.headers }
  check(allows("connectorHeaders", Object.keys(h)))
  if (mode === "basic") h.Authorization = "Basic " + btoa(c.username + ":" + c.password)
  else if (mode === "api_key") h["X-API-Key"] = c.api_key
  else if (mode === "oauth2_client_credentials") {
    validateUrl(c.token_url, local)
    const r = await http(
      c.token_url,
      "POST",
      { "Content-Type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: c.client_id,
        client_secret: c.client_secret,
      }).toString(),
    )
    check(r.access_token)
    h.Authorization = "Bearer " + r.access_token
  } else if (c.token || c.access_token) h.Authorization = "Bearer " + (c.token || c.access_token)
  let url = a.url || a.base_url,
    method = test ? "HEAD" : "POST",
    payload = d.payload ?? d.input ?? {}
  if (a.type === "mcp") {
    method = "POST"
    h.Accept = "application/json, text/event-stream"
    payload = {
      jsonrpc: "2.0",
      id: 1,
      method: test ? "tools/list" : "tools/call",
      params: test ? {} : { name: d.action, arguments: payload },
    }
  }
  if (a.type === "rest" && !test && d.action) {
    let action = a.actions?.[d.action]
    if (!action)
      for (const [path, ops] of Object.entries<Data>(a.openapi?.paths || {}))
        for (const [verb, entry] of Object.entries<Data>(ops))
          if (entry.operationId === d.action) action = { method: verb, path }
    method = action.method.toUpperCase()
    check(holds("connectorVerb", method))
    url = url.replace(/\/+$/, "") + "/" + action.path.replace(/^\/+/, "")
  }
  if (a.type === "webhook") method = "POST"
  validateUrl(url, local)
  const body = ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(payload)
  if (mode === "hmac" || c.hmac_secret)
    h["X-Blasto-Signature"] = await signature(c.hmac_secret || c.secret, body || "")
  return clean(await http(url, method, h, body), { ...c, headers: h })
}
/** Count the errors in a reply instead of sending their text to the policy. */
function replied(result: Data, provider: string) {
  const { ok, success, errors } = result
  return allows("connectorReply", {
    ok: typeof ok === "boolean" ? ok : null,
    success: typeof success === "boolean" ? success : null,
    errors: errors && typeof errors === "object" ? Object.keys(errors).length : errors ? 1 : 0,
    listed: Array.isArray(errors),
    cloudflare: provider === "cloudflare",
  })
}
async function verifyCloudflare(a: Account, token: string) {
  const { paths, advice } = verdict<{ paths: string[]; advice: MessageKey }>("cloudflareChecks", {
    account_id: a.account_id,
    account_token: token.startsWith("cfat_"),
  })
  for (const path of paths) {
    const reply: Data | null = await http("https://api.cloudflare.com/client/v4/" + path, "GET", {
      Authorization: "Bearer " + token,
      "User-Agent": "Blasto Core",
    }).catch(() => null)
    const status = reply?.result?.status
    const outcome = decide("cloudflareCheck", {
      path,
      ok: !!reply && replied(reply, a.provider),
      status: typeof status === "string" ? status : null,
      entries: Array.isArray(reply?.result) ? reply.result.length : 0,
    })
    if (outcome === "pass") return {}
    if (outcome === "stop") break
  }
  throw new ConnectorError(advice)
}
async function operation(a: Account, route: string, method: string, d: Data) {
  const p = a.provider,
    c = a.credentials,
    token = c.access_token || c.token || c.api_key
  check(token)
  // OAuth grants keep the plain profile request. Pasted tokens can lack access to it and still be valid.
  if (p === "cloudflare" && route === "test" && a.auth_mode !== "oauth") return verifyCloudflare(a, token)
  const ops: Data = catalog.find((x) => x.provider === p)?.operations || {}
  let url: string,
    body = d.input || {}
  if (route === "test" || route === "actions/invoke") {
    const action = route === "test" ? "profile" : d.action
    check(["profile", "repos", "channels", "teams"].includes(action))
    url = ops[action]
    method = "GET"
    if (url.includes(" ")) [method, url] = url.split(" ")
    if (["linear", "monday"].includes(p))
      body = { query: "{ " + (p === "linear" ? "viewer" : "me") + " { id name } }" }
    if (p === "dropbox") body = null
  } else {
    let key = route
    if (route === "tasks" && method === "POST" && ops.create) key = "create"
    if (d.id && (["mail/messages", "files"].includes(route) || method === "PATCH")) key += "/:id"
    check(ops[route] && (method !== "PATCH" || d.id))
    url = ops[key] || ops[route] + "/{id}"
    if (["mail/send", "mail/drafts"].includes(route)) {
      const to = Array.isArray(d.to) ? d.to : [d.to]
      check(allows("connectorMessage", { to, subject: d.subject, body: d.body }))
      if (p === "google") {
        const raw =
          "To: " +
          to.join(", ") +
          "\r\nSubject: =?UTF-8?B?" +
          b64(encode(d.subject)) +
          "?=\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" +
          d.body
        body = { raw: b64(encode(raw)).replaceAll("+", "-").replaceAll("/", "_") }
      } else
        body = {
          subject: d.subject,
          body: { contentType: "Text", content: d.body },
          toRecipients: to.map((address: string) => ({ emailAddress: { address } })),
        }
      if ((p === "google") === (route === "mail/drafts")) body = { message: body }
    }
    if (route === "calendar/events" && method !== "GET") {
      body = { [p === "google" ? "summary" : "subject"]: d.title }
      for (const k of ["start", "end"]) if (d[k]) body[k] = { dateTime: d[k], timeZone: d.timezone || "UTC" }
    }
    if (route === "tasks") {
      if (method === "POST") {
        check(d.title)
        body = (
          {
            microsoft: { title: d.title },
            asana: { data: { name: d.title, projects: [d.project_id] } },
            clickup: { name: d.title },
            trello: { name: d.title, idList: d.list_id },
            jira: {
              fields: { summary: d.title, project: { key: d.project_id }, issuetype: { name: "Task" } },
            },
          } as Data
        )[p]
      }
      if (["linear", "monday"].includes(p)) {
        const id = JSON.stringify(String(d.list_id)),
          title = JSON.stringify(d.title)
        let query =
          p === "linear"
            ? "{ issues { nodes { id title } } }"
            : "{ boards { items_page { items { id name } } } }"
        if (method === "POST")
          query =
            p === "linear"
              ? "mutation { issueCreate(input:{teamId:" +
                id +
                ",title:" +
                title +
                "}) { issue { id title } } }"
              : "mutation { create_item(board_id:" + id + ",item_name:" + title + ") { id name } }"
        body = { query }
        method = "POST"
      }
    }
    if (p === "dropbox") {
      method = "POST"
      body = { path: d.id || "" }
      if (d.q && !d.id) {
        url = url.replace("list_folder", "search_v2")
        body = { query: d.q }
      }
    } else if (d.q && method === "GET") {
      if (p === "box") url = "https://api.box.com/2.0/search"
      if (p === "microsoft" && route === "files") url = url.replace("root/children", "root/search(q='{q}')")
      else if (p === "google" && route === "contacts")
        url =
          "https://people.googleapis.com/v1/people:searchContacts?readMask=names,emailAddresses&query=" +
          encodeURIComponent(d.q)
      else
        url +=
          (url.includes("?") ? "&" : "?") +
          new URLSearchParams({
            [({ microsoft: "$search", box: "query", jira: "jql" } as Data)[p] || "q"]: d.q,
          })
    }
    if (p === "asana" && method === "GET") url += "?project={project_id}"
  }
  url = url.replace(/{(\w+)}/g, (_, k) => {
    const v = k === "tenant" ? a.tenant : d[k] || (k === "calendar_id" ? "primary" : "")
    check(v && v !== "." && v !== ".." && (k !== "tenant" || /^[a-z0-9-]+$/.test(v)))
    return encodeURIComponent(v).replaceAll("'", "%27")
  })
  const headers: Record<string, string> = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "User-Agent": "Blasto Core",
    "Notion-Version": "2022-06-28",
  }
  if (p === "trello") {
    check(c.api_key)
    headers.Authorization = 'OAuth oauth_consumer_key="' + c.api_key + '", oauth_token="' + token + '"'
  }
  if (p === "linear" && a.auth_mode === "api_key") headers.Authorization = token
  if (p === "shopify") headers["X-Shopify-Access-Token"] = token
  const result = await http(url, method, headers, method === "GET" ? undefined : JSON.stringify(body))
  check(replied(result, p))
  return clean(result, c)
}
function normalize(r: Data) {
  for (const k of "value messages items files entries connections contacts tasks issues data matches".split(
    " ",
  ))
    if (Array.isArray(r[k])) {
      r = r[k]
      break
    }
  if (r.data?.issues) r = r.data.issues.nodes
  if (r.data?.boards) r = r.data.boards.flatMap((b: Data) => b.items_page.items)
  const item = (x: Data) => ({
    ...x,
    title: x.title || x.subject || x.summary || x.name || x.displayName || x.fields?.summary || null,
    id: x.id || x.resourceName || null,
  })
  return Array.isArray(r) ? { items: r.map(item) } : { item: item(r) }
}

export class Hub {
  private queue = Promise.resolve()
  private db: Data = {}

  constructor(
    private fleet: Fleet,
    private env: Env,
    private current = "owner",
  ) {}
  handle(url: URL, method: Method, body: Data, lang: Language = "en", current = this.current, gate?: () => void) {
    const task = this.queue.then(() => {
      // Check the live pause, lease and approval after earlier connector requests finish.
      gate?.()
      return new Hub(this.fleet, this.env, current).run(url, method, { ...Object.fromEntries(url.searchParams), ...body }, lang)
        .catch((e) => {
          // A policy runtime failure is a service failure, not a connector failure.
          if (isBlastoRuntimeError(e)) throw e
          return json({ error: t(e instanceof ConnectorError ? e.key : "hub_failure", lang) }, 400)
        })
    })
    this.queue = task.then(() => {}, () => {})
    return task
  }
  private async load() {
    const saved = this.fleet.get(userKey("connectors", this.current))
    const secret = this.env.BLASTO_CONNECTOR_KEY
    check(secret)
    this.db = saved ? await unseal(saved, secret) : { accounts: {}, custom: {}, pending: {} }
  }
  private async save() {
    const sealed = await seal(this.db, this.env.BLASTO_CONNECTOR_KEY)
    this.fleet.initialize()
    this.fleet.put(userKey("connectors", this.current), sealed)
  }
  private async run(url: URL, m: Method, d: Data, lang: Language): Promise<Response> {
    const path = url.pathname.split("/").slice(3).join("/")
    const parts = path.split("/"),
      [kind, id, action] = parts
    const env = this.env,
      local = env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1"
    const client = (p: string) => oauthClient(env, url.origin, p, this.fleet.githubApp())
    if (path === "providers" && m === "GET") {
      const broker_url = (env.BLASTO_OAUTH_BROKER_URL || "https://oauth.blasto.dev").replace(/\/+$/, "")
      const providers = catalog.map(({ legacy_auth_modes, operations, oauth, ...item }) => {
        const c = client(item.provider)
        return {
          ...item,
          oauth_mode: c ? (c.broker ? "broker" : "direct") : "unconfigured",
          oauth_available: !!c,
          broker_url,
          required_scopes: oauth?.scope.split(/[, ]+/).filter(Boolean) || [],
          capabilities: item.capabilities || Object.keys(operations || {}),
        }
      })
      return json({
        providers,
        broker_url,
        categories: [...new Set(providers.map((x) => x.category))],
        custom_types: types,
      })
    }
    if (path === "mail/send" && d.confirm_send !== true)
      return json({ error: t("hub_confirm", lang) }, 400)
    if (path === "apple/device-bridge" && m === "GET") return json({ collections, mode: "snapshot" })
    await this.load()
    const accounts = this.db.accounts
    if (kind === "oauth") {
      check(parts.length === 3 && (m === "POST" || (m === "GET" && ["start", "callback"].includes(action))))
      const customAccount =
        id === "custom"
          ? this.db.custom[action === "callback" ? this.db.pending[d.state].custom : d.account_id]
          : null
      let c = client(id)
      if (customAccount) {
        validateCustom(customAccount, local)
        const credentials = customAccount.credentials
        check(
          customAccount.auth_mode === "oauth2_pkce" &&
            credentials.client_id &&
            credentials.authorize_url &&
            new URL(credentials.token_url).protocol === "https:",
        )
        const callback = new URL(
          "/api/connectors/oauth/custom/callback",
          env.BLASTO_PUBLIC_URL || env.FOREMAN_PUBLIC_URL || url.origin,
        ).href
        check(callback.startsWith("https://"))
        c = {
          provider: id,
          id: credentials.client_id,
          secret: credentials.client_secret || "",
          callback,
          redirect_uri: callback,
          broker: "",
          oauth: {
            authorize: credentials.authorize_url,
            token: credentials.token_url,
            pkce: true,
            scope: customAccount.scopes.join(" "),
            env_var: "CUSTOM_TOKEN",
          },
        }
      }
      check(c)
      c.callback = c.callback.replace("/connections/", "/connectors/")
      if (!c.broker) c.redirect_uri = c.callback
      const pending = this.db.pending
      if (action === "start") {
        const state = crypto.randomUUID(),
          start = await authorize(c, state)
        for (const k in pending) if (pending[k].exp < Date.now()) delete pending[k]
        pending[state] = {
          owner_user_id: this.current,
          custom: customAccount?.id,
          exp: Date.now() + 600000,
          provider: id,
          verifier: start.verifier,
          redirect: c.redirect_uri,
          label: d.account_label,
        }
        await this.save()
        return m === "GET"
          ? new Response(null, {
              status: 302,
              headers: { Location: start.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
            })
          : json({ authorize_url: start.url, state, oauth_mode: c.broker ? "broker" : "direct" })
      }
      if (action === "callback") {
        const flow = pending[d.state]
        if (m === "GET" && flow && (d.error || !d.code) && (flow.owner_user_id ?? "owner") === this.current &&
            flow.provider === id && flow.exp > Date.now() && flow.redirect === c.redirect_uri) {
          delete pending[d.state]
          await this.save()
          return new Response(null, {
            status: 302,
            headers: { Location: "/?oauth=connect#settings", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
          })
        }
        check((flow?.owner_user_id ?? "owner") === this.current && flow?.provider === id && flow.exp > Date.now() && d.code && flow.redirect === c.redirect_uri)
        delete pending[d.state]
        await this.save()
        const credentials = await exchangeGrant(c, d.code, flow.verifier)
        if (customAccount) {
          Object.assign(customAccount.credentials, credentials)
          await this.save()
          return json({ connector: metadata(customAccount) })
        }
        return this.edit("accounts", "POST", {
          provider: id,
          credentials,
          auth_mode: "oauth",
          account_label: flow.label || catalog.find((x) => x.provider === id)!.display_name,
          scopes: c.oauth.scope.split(/[, ]+/).filter(Boolean),
        })
      }
      if (customAccount) {
        const credentials = customAccount.credentials
        if (action === "revoke") {
          delete credentials.access_token
          delete credentials.refresh_token
        } else {
          check(action === "refresh" && credentials.refresh_token)
          Object.assign(credentials, await refreshGrant(c, credentials))
        }
        await this.save()
        return json({ connector: metadata(customAccount) })
      }
      const a = accounts[d.account_id]
      check(a?.provider === id && a.auth_mode === "oauth")
      if (action === "revoke") {
        if (c.oauth.revoke)
          await http(
            c.oauth.revoke,
            "POST",
            { "Content-Type": "application/x-www-form-urlencoded" },
            new URLSearchParams({
              token: a.credentials.access_token,
              ...(id === "discord" ? { client_id: c.id, client_secret: c.secret } : {}),
            }).toString(),
          )
        delete accounts[a.id]
        await this.save()
        return json({ ok: true })
      }
      check(action === "refresh" && a.credentials.refresh_token)
      a.credentials = await refreshGrant(c, a.credentials)
      await this.save()
      return json({ account: metadata(a) })
    }
    if (path === "apple/device-bridge") {
      check(m === "POST")
      const synced: Data = {}
      for (const [k, v] of Object.entries(d.snapshot)) {
        check(collections.includes(k) && Array.isArray(v))
        synced[k] = v.length
      }
      this.db.snapshot = d.snapshot
      await this.save()
      return json({ synced })
    }
    if (kind === "accounts" || kind === "custom") {
      const rows = this.db[kind]
      if (parts.length === 1 && m === "GET")
        return json({ [kind]: Object.values<Account>(rows).map(metadata) })
      if (parts.length === 1) {
        check(m === "POST")
        return this.edit(kind, m, d)
      }
      check(Object.hasOwn(rows, id))
      const a = rows[id]
      if (parts.length === 3) {
        check(m === "POST" && (action === "test" || (kind === "custom" && action === "invoke")))
        if (a.type === "mail_dav" && action === "invoke")
          check(
            ["mail/messages", "calendar/calendars", "calendar/events", "contacts", "tasks"].includes(
              d.action,
            ),
          )
        const result =
          kind === "custom" && a.type !== "mail_dav"
            ? await custom(a, action === "test", d, local)
            : await this.adapter(a, action === "test" ? "test" : d.action, "GET", d)
        if (action === "invoke") return json({ result })
        a.health = "ok"
        await this.save()
        return json({ ok: true, health: "ok", account: metadata(a) })
      }
      check(parts.length === 2)
      if (m === "DELETE") {
        delete rows[id]
        await this.save()
        return json({ ok: true })
      }
      check(m === "PATCH")
      return this.edit(kind, m, d, a)
    }
    const { route, id: item } = JSON.parse(ask("connectorRoute", m + " " + path))
    if (item) d.id = decodeURIComponent(item)
    check(route && Object.hasOwn(accounts, d.account_id))
    const a = accounts[d.account_id]
    if (
      a.provider === "apple" &&
      a.auth_mode === "device_bridge" &&
      m === "GET" &&
      ["calendar/events", "tasks", "contacts"].includes(route)
    )
      return json(
        normalize(
          clean(
            this.db.snapshot?.[
              ({ "calendar/events": "events", tasks: "reminders" } as Data)[route] || route
            ] || [],
            {},
          ),
        ),
      )
    const result = await this.adapter(a, route, m, d)
    return json(route === "actions/invoke" ? { result } : normalize(result))
  }
  private async adapter(a: Account, route: string, method: string, d: Data) {
    if (!["apple", "imap_smtp", "mail_dav"].includes(a.provider)) return operation(a, route, method, d)
    if (a.auth_mode === "device_bridge" && route === "test") {
      check(this.db.snapshot)
      return {}
    }
    const service = this.env.MAIL_ADAPTER
    check(service)
    if (a.provider !== "apple")
      validateCustom({ ...a, type: "mail_dav" }, this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1")
    if (route === "mail/send") check(d.confirm_send === true)
    const response = await service.fetch("https://adapter.internal/mail", {
      method: "POST",
      redirect: "manual",
      body: JSON.stringify({ account: a, route, method, input: d }),
    })
    check(response.ok)
    return clean(await response.json(), a.credentials)
  }
  private async edit(kind: string, m: Method, d: Data, old?: Account) {
    const p = old?.provider || (kind === "accounts" ? d.provider : d.type)
    const spec = catalog.find((x) => x.provider === p)
    check(kind === "custom" ? allows("connectorKind", p) : spec)
    const a: Account = old || {
      id: crypto.randomUUID(),
      provider: p,
      category: categoryOf(p),
      account_label: spec?.display_name || p,
      email: "",
      auth_mode: p === "apple" ? "app_password" : spec?.auth_modes.at(-1) || "none",
      scopes: [],
      health: "unknown",
      status: "connected",
      last_sync_at: null,
      credentials: {},
      type: kind === "custom" ? p : undefined,
      tenant: this.env[`BLASTO_OAUTH_${p.toUpperCase()}_TENANT`],
    }
    for (const k of "email account_label auth_mode scopes preset tls imap smtp caldav carddav imap_host smtp_host actions openapi tools url base_url".split(
      " ",
    ))
      if (k in d) a[k] = d[k]
    if ("label" in d) a.account_label = d.label
    check(allows("connectorFields", { email: a.email, account_label: a.account_label, auth_mode: a.auth_mode,
      scopes: textKinds(a.scopes) }))
    a.credentials = { ...a.credentials, ...d.credentials }
    for (const k of "token api_key access_token password app_password headers hmac_secret".split(" "))
      if (k in d) a.credentials[k] = d[k]
    if (p === "cloudflare")
      for (const source of [a.credentials, d])
        for (const k of ["CLOUDFLARE_ACCOUNT_ID", "account_id"])
          if (k in source) {
            const value = typeof source[k] === "string" ? source[k].trim() : source[k]
            if (source === a.credentials) delete source[k]
            if (value && !(typeof value === "string" && holds("cloudflareAccount", value)))
              throw new ConnectorError("hub_account_id_invalid")
            a.account_id = value || undefined
          }
    const local = this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1"
    if (kind === "custom") {
      check(allows("connectorAuth", a.auth_mode))
      validateCustom(a, local)
    } else {
      check(spec!.auth_modes.includes(a.auth_mode))
      if (p === "apple" && a.auth_mode !== "device_bridge")
        validateCustom({ ...spec!.endpoints, ...a, type: "mail_dav" }, local)
      check(Object.keys(a.credentials).length || a.auth_mode === "device_bridge")
      if (p === "imap_smtp") {
        if (a.preset && a.preset !== "custom") Object.assign(a, (spec!.presets as Data)[a.preset])
        validateCustom({ ...a, type: "mail_dav" }, local)
      }
    }
    this.db[kind][a.id] = a
    await this.save()
    return json({ [kind === "accounts" ? "account" : "connector"]: metadata(a) })
  }
}
