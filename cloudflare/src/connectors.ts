import { allows, ask, decide, holds, textKinds, urlFacts, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { hash } from "./auth"
import { isRequestEffectPause, RequestEffectChanged } from "./db/request_effects"
import { Conflict, StorageUnavailable } from "./db/errors"
import { userKey } from "./tenants"
import { isMessage, t, type MessageKey } from "./i18n"
import type { Language } from "./languages"
import { b64, seal, unseal } from "./vault"
import { usersOf } from "./rbac"
import shareFields from "../../blasto_node/share_fields.json"
import shareActions from "../../blasto_node/share_actions.json"
import catalog from "../../blasto_node/catalog.json"
import { oauthClient } from "./connections"
import { authorize, exchangeGrant, grantDue, granted, GrantError, refreshGrant, type Grant, type OAuthExchangeEffects } from "./oauth"
import { appleToken, awsHeaders, cloudkitHeaders, googleAssertion, serviceAccount, type AwsKeys } from "./signing"
import { testDatabase } from "./databases"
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

export interface HubOAuthPending {
  owner_user_id?: string
  custom?: string
  exp: number
  provider: string
  verifier?: string
  redirect: string
  label?: string
  client_digest?: string
}

export interface HubProviderTarget {
  user: string
  kind: "accounts" | "custom" | "saved"
  id: string
  version: string
  credentialVersion: string
}

export interface HubProviderWrites {
  save(credentials: Data): Promise<void>
  remove(): Promise<void>
}

export type HubProviderCheck = (hub: Hub, account: Account) => {
  recipient_allowed: boolean, grant_live: boolean, grant_unchanged: boolean
}
type HubProviderScope = { kind: HubProviderTarget["kind"], check: HubProviderCheck }

export interface HubProviderEffects {
  run<T>(target: HubProviderTarget, evidence: string, work: (writes: HubProviderWrites) => Promise<T>, check?: HubProviderCheck): Promise<T>
  admit(record: () => Promise<void>): Promise<void>
  removed(user: string, id: string): boolean
  changed(user: string): void
}

const sharePermits = (op: string, facts: Data) => decide("sharePolicy", { op, ...facts }) === "ok"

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
const redirect = (location: string) => new Response(null, {
  status: 302,
  headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
})
const json = (data: Data, status = 200) =>
  Response.json({ ...meta, ...data }, { status, headers: { "Cache-Control": "no-store" } })
function check(ok: any): asserts ok {
  if (!ok) throw Error()
}
/** A failure the user can fix. The key names its message in the catalogs, and the field names a label in them. */
class ConnectorError extends Error {
  constructor(readonly key: MessageKey, readonly status = 0, readonly field?: MessageKey) {
    super(key)
  }
  text(lang: Language) {
    return t(this.key, lang, { status: String(this.status), field: this.field ? t(this.field, lang) : "" })
  }
}
/** A refused request, or status 0 when nobody answered. The code and the message only help a policy to explain it. */
class HttpError extends Error {
  readonly code: string
  readonly detail: string
  /** A sign-in server accepted the saved credentials before the service refused this request. */
  exchanged = false
  constructor(readonly status = 0, reply: any = {}, readonly step = "") {
    super("Request failed")
    const text = (values: unknown[]) => String(values.find((x) => typeof x === "string") ?? "").slice(0, 200)
    this.code = text([reply?.name, reply?.detail?.status, reply?.error, reply?.code])
    this.detail = text([reply?.message])
  }
}
/** A test that passed with something the user should know. */
class Note {
  constructor(readonly key: MessageKey) {}
}
interface Field {
  name: string
  secret?: boolean
}
const entryOf = (provider: string) => catalog.find((x) => x.provider === provider)
const categoryOf = (provider: string) => entryOf(provider)?.category || "Custom"
const secretsOf = (provider: string) =>
  ((entryOf(provider)?.fields || []) as Field[]).filter((x) => x.secret).map((x) => x.name)
/** Where the main secret of a pasted key is. It can be saved or sent under another name than the one in the catalog. */
function mainSecret(a: Account, saved: Data, given: Data = {}) {
  // The policy learns which names hold text, never the text.
  const texts = (c: Data) => Object.fromEntries(["access_token", "token", "api_key", "api_key_secret", "auth_token"]
    .filter((k) => k in c).map((k) => [k, typeof c[k] === "string" && !!c[k].trim()]))
  return verdict<{ field: string; source: "saved" | "given" | ""; name: string; drop: string[] }>("connectorSecret", {
    auth_mode: a.auth_mode, fields: Object.fromEntries(secretsOf(a.provider).map((k) => [k, true])),
    saved: texts(saved), given: texts(given) })
}
/** Trim pasted keys and drop empty values. The policy learns the name and state of each credential, never its value. */
function tidy(a: Account) {
  const entries = Object.entries(a.credentials)
  const state = (v: unknown) => v === null ? "none" : typeof v !== "string" ? "other" : !v ? "empty" : v.trim() ? "text" : "blank"
  const steps = verdict<string[]>("connectorCredentials", { auth_mode: a.auth_mode,
    fields: Object.fromEntries(secretsOf(a.provider).map((k) => [k, true])), credentials: entries.map(([name, v]) => ({ name, state: state(v) })) })
  check(steps.length === entries.length)
  entries.forEach(([k, v], i) => {
    if (steps[i] === "trim") a.credentials[k] = v.trim()
    if (steps[i] === "remove") delete a.credentials[k]
  })
}
function labelOf(provider: string, name: string): MessageKey {
  const own = "field_" + provider + "_" + name, shared = "field_" + name
  return isMessage(own) ? own : isMessage(shared) ? shared : "field_token"
}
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
  const out = clean(row, a.credentials)
  // The names of these details can look like secrets, so only their values are cleaned.
  if (Object.keys(a.settings || {}).length)
    out.settings = Object.fromEntries(Object.entries(a.settings).map(([k, v]) => [k, clean(v, a.credentials)]))
  const names = secretsOf(a.provider), main = names.length ? mainSecret(a, a.credentials).field : ""
  const saved = names.filter((k) => a.credentials[k] || k === main)
  if (saved.length) out.credential_fields = saved
  return out
}
export function validateUrl(value: string, local = false) {
  check(allows("publicUrl", { address: value, url: urlFacts(value), local }))
}
const object = (text: string) => (/^[\s]*[\[{]/.test(text) ? JSON.parse(text) : {})
/** The JSON-RPC response in an event stream. A server can send empty events and notifications before it. */
function streamed(text: string) {
  const events = text.split("\n").filter((x) => x.startsWith("data:")).map((x) => object(x.slice(5)))
  const kinds = events.map((x) => "result" in x || "error" in x ? "answer" : Object.keys(x).length ? "message" : "")
  const kind = decide("connectorStream", { answer: kinds.includes("answer"), message: kinds.includes("message") })
  return events.find((_, i) => kind && kinds[i] === kind) || {}
}
async function http(url: string, method: string, headers: Record<string, string>, body?: string, seen?: Data) {
  let r: Response, s: string
  try {
    r = await fetch(url, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    })
    s = await r.text()
  } catch {
    throw new HttpError()
  }
  if (!r.ok) {
    let reply = {}
    try {
      reply = object(s)
    } catch {}
    throw new HttpError(r.status, reply)
  }
  check(s.length <= 4000000)
  if (seen) seen.session = r.headers.get("mcp-session-id")
  return r.headers.get("content-type")?.includes("event-stream") ? streamed(s) : object(s)
}
/** Ask a sign-in server for an access token. */
async function signIn(url: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<string> {
  const reply: Data = await http(url, "POST", { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    new URLSearchParams(form).toString()).catch((e) => {
      throw e instanceof HttpError ? new HttpError(e.status, {}, "exchange") : e
    })
  const { ok, status } = granted(200, reply.access_token)
  if (!ok) throw new HttpError(status, {}, "exchange")
  return reply.access_token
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
    h.Authorization = "Bearer " + await signIn(c.token_url, {
      grant_type: "client_credentials",
      client_id: c.client_id,
      client_secret: c.client_secret,
    })
  } else if (c.token || c.access_token) h.Authorization = "Bearer " + (c.token || c.access_token)
  let url = a.url || a.base_url,
    method = "POST"
  const payload = d.payload ?? d.input ?? {}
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
  validateUrl(url, local)
  async function send(method: string, payload: unknown, seen?: Data) {
    const body = ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(payload)
    if (mode === "hmac" || c.hmac_secret)
      h["X-Blasto-Signature"] = await signature(c.hmac_secret || c.secret, body || "")
    const [, token] = h.Authorization?.split(" ") || []
    return clean(await http(url, method, h, body, seen), { c, token, sent: [h.Authorization, h["X-Blasto-Signature"], h["Mcp-Session-Id"]] })
  }
  if (a.type === "mcp") return mcp(send, h, test, d.action, payload)
  if (a.type !== "rest" || !test) return send(method, payload)
  for (method = "HEAD"; ; method = "GET")
    try {
      return await send(method, payload)
    } catch (e) {
      const step = e instanceof HttpError ? decide("connectorProbe", { method, status: e.status }) : "fail"
      if (step === "note") return new Note("hub_note_post_only")
      if (step !== "GET") throw e
    }
}
type Send = (method: string, payload: unknown, seen?: Data) => Promise<Data>
/** Open an MCP session when the server has them, then list its tools or call one. */
async function mcp(send: Send, h: Record<string, string>, test: boolean, name: string, input: unknown) {
  const clientInfo = { name: "Blasto Core", version: meta.api_version }
  const request: Data = { jsonrpc: "2.0", id: 1, method: test ? "tools/list" : "tools/call",
    params: test ? {} : { name, arguments: input } }
  h.Accept = "application/json, text/event-stream"
  const seen: Data = {}
  let refused: HttpError | undefined
  const hello = await send("POST", { jsonrpc: "2.0", id: 0, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } }, seen).catch((e): Data => {
      if (!(e instanceof HttpError)) throw e
      refused = e
      return {}
    })
  const chosen = hello.result?.protocolVersion, id = seen.session || ""
  // The policy learns the format of the session ID, never the ID.
  const { version, stateless, session } = verdict<{ version: string; stateless: boolean; session: boolean }>("connectorHandshake", {
    ok: !!hello.result, status: refused ? refused.status : 200, version: typeof chosen === "string" ? chosen : null,
    session: { given: !!id, visible: !/[^\x21-\x7e]/.test(id) } })
  if (!version) throw refused
  h["MCP-Protocol-Version"] = version
  if (stateless) {
    h["Mcp-Method"] = request.method
    if (!test) h["Mcp-Name"] = name
    request.params._meta = { "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": clientInfo, "io.modelcontextprotocol/clientCapabilities": {} }
  } else {
    if (session) h["Mcp-Session-Id"] = id
    await send("POST", { jsonrpc: "2.0", method: "notifications/initialized" }).catch((e) => {
      if (!(e instanceof HttpError)) throw e  // The next request reports a server that does not answer.
    })
  }
  const reply = await send("POST", request)
  if (!allows("connectorToolsReply", { test, error: !!reply.error })) throw new HttpError(200, {}, "reply")
  return reply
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
    }).catch((e) => {
      if (isBlastoRuntimeError(e)) throw e
      return null
    })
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
interface Plan {
  missing: string
  advice: MessageKey | ""
  headers: Record<string, string>
  [key: string]: any
}
async function operation(a: Account, route: string, method: string, d: Data, base?: string, local = false) {
  const p = a.provider,
    c = a.credentials,
    settings: Record<string, string> = a.settings || {},
    action = route === "test" ? "profile" : route === "actions/invoke" ? d.action : ""
  let token = [c.access_token, c.token, c.api_key].find((x) => typeof x === "string" && x) || ""
  const keys = secretsOf(p).filter((k) => !["service_account_json", "private_key"].includes(k)).map((k) => c[k] || "")
  const file = serviceAccount(c.service_account_json)
  // The policy learns which credentials exist and what they look like, never their values.
  const plan = verdict<Plan>("connectorPlan", { provider: p, auth_mode: a.auth_mode, profile: action === "profile", settings,
    has: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, !!v])), token: !!token,
    broken: [token, ...keys].some((x) => /[^\x20-\x7e]/.test(x)), key_file: file.has, pem: String(c.private_key).includes("PRIVATE KEY"), personal: token.startsWith("pk_"),
    pair: token.includes(":"), scheme: (/^(bearer|bot|flyv1)\s/i.exec(token)?.[1] || "").toLowerCase(),
    tenant: a.tenant || "", company: !!d.company, base: base || "" })
  if (plan.missing) throw new ConnectorError("hub_fields_needed", 0, labelOf(p, plan.missing))
  if (plan.advice) throw new ConnectorError(plan.advice)
  if (plan.exchange === "database") {
    check(action === "profile")
    const failed = await testDatabase(p, c, settings, (url) => validateUrl(url, local),
      (url) => http(url, "GET", { Accept: "application/dns-json", "User-Agent": "Blasto Core" }), local)
    if (failed) throw new ConnectorError(failed)
    return { signed_in: true }
  }
  if (allows("cloudflareVerifies", { provider: p, route, auth_mode: a.auth_mode })) return verifyCloudflare(a, token)
  if (plan.strip) token = token.slice(plan.strip.length).trim()
  let exchanged = false
  if (["client_credentials", "refresh_token"].includes(plan.exchange)) {
    const form: Record<string, string> = { grant_type: plan.exchange }, signed: Record<string, string> = {}
    if (plan.style === "basic") signed.Authorization = "Basic " + b64(encode(settings.client_id + ":" + c.client_secret))
    else Object.assign(form, { client_id: settings.client_id, client_secret: c.client_secret })
    if (plan.scope) form.scope = plan.scope
    if (plan.audience) form.audience = plan.audience
    if (plan.exchange === "refresh_token") form.refresh_token = c.refresh_token
    token = await signIn(plan.address, form, signed)
    exchanged = true
  }
  if (plan.exchange === "service_account") {
    const assertion = await googleAssertion(file.account, plan.scope, plan.address).catch(() => {
      throw new ConnectorError("hub_key_file_invalid")
    })
    token = await signIn(plan.address, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
    exchanged = true
  }
  const unreadable = () => { throw new ConnectorError("hub_private_key_invalid") }
  if (plan.exchange === "apple") {
    // Signed here, so Apple has not accepted it yet.
    token = await appleToken(c.private_key, settings.key_id, plan.issuer, plan.audience, plan.bundle).catch(unreadable)
    if (plan.note) return route === "test" ? new Note(plan.note) : {}
  }
  if (plan.signed_in) return { signed_in: exchanged }
  const ops: Data = entryOf(p)?.operations || {}
  let url: string,
    body = d.input || {}
  if (route === "test" || route === "actions/invoke") {
    check(["profile", "repos", "channels", "teams"].includes(action))
    url = (action === "profile" && plan.profile) || ops[action]
    method = "GET"
    if (url.includes(" ")) [method, url] = url.split(" ")
    if (plan.query) body = { query: plan.query }
    else if (plan.body) body = plan.body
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
  if (plan.from && plan.to) url = url.replaceAll(plan.from, plan.to)
  url = url.replace(/{(\w+)}/g, (_, k) => {
    const v = d[k] || (k === "calendar_id" ? "primary" : "")
    check(v && v !== "." && v !== "..")
    return encodeURIComponent(v).replaceAll("'", "%27")
  })
  if (plan.key) url += (url.includes("?") ? "&" : "?") + new URLSearchParams({ [plan.key]: token })
  // Saved details can choose the host.
  if (plan.to) validateUrl(url)
  const values: Data = { ...c, token }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Blasto Core",
    ...Object.fromEntries(Object.entries(plan.headers).map(([k, v]) => [k, v.replace(/{(\w+)}/g, (_, name) => values[name])])),
  }
  // Some services want the key as the user name. The plan then holds the whole pair and names no secret.
  if (plan.basic) headers.Authorization = "Basic " + b64(encode(plan.secret ? plan.basic + ":" + values[plan.secret] :
    plan.basic.replace("{token}", () => token)))
  if (plan.exchange === "aws") Object.assign(headers, await awsHeaders(url, plan.service || "sts", plan.region, c as AwsKeys))
  if (plan.exchange === "cloudkit") Object.assign(headers, await cloudkitHeaders(url, settings.key_id, c.private_key).catch(unreadable))
  const result = await http(url, method, headers, method === "GET" ? undefined : JSON.stringify(body)).catch((e) => {
    if (e instanceof HttpError) e.exchanged = exchanged
    throw e
  })
  if (!replied(result, p)) throw new HttpError(200, result, "reply")
  return clean(result, { ...c, token })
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

async function sharedGithub(a: Account, grant: Data, input: Data) {
  const { branch, sha, title, base, path = "" } = input
  const suffix = decide("sharePolicy", { op: "github", action: grant.action, path, branch, sha, title, base })
  const token = a.credentials.access_token || a.credentials.token || a.credentials.api_key
  check(suffix && token)
  const url = "https://api.github.com/repos/" + grant.scope + suffix
  const headers = { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
    "Content-Type": "application/json", "User-Agent": "Blasto Core" }
  const body = suffix === "/git/refs" ? { ref: "refs/heads/" + branch, sha } :
    suffix === "/pulls" ? { title, head: branch, base } : undefined
  const result = await http(url, body ? "POST" : "GET", headers, JSON.stringify(body))
  const fields = body ? ["ref", "number", "html_url"] : ["name", "path", "type", "sha", "size", "encoding", "content"]
  const entry = (r: Data) => Object.fromEntries(fields.filter(k => k in r).map(k => [k, r[k]]))
  return Array.isArray(result) ? result.map(entry) : entry(result)
}

export class Hub {
  private queue = Promise.resolve()
  private db: Data = {}

  constructor(
    private fleet: Fleet,
    private env: Env,
    private current = "owner",
    private oauthEffects?: OAuthExchangeEffects<HubOAuthPending>,
    private providerEffects?: HubProviderEffects,
  ) {}
  handle(url: URL, method: Method, body: Data, lang: Language = "en", current = this.current, gate?: () => void, delegated = false) {
    const task = this.queue.then(() => {
      // Check the live pause, lease and approval after earlier connector requests finish.
      gate?.()
      return new Hub(this.fleet, this.env, current, this.oauthEffects, this.providerEffects)
        .run(url, method, { ...Object.fromEntries(url.searchParams), ...body }, lang, delegated, !!gate)
        .catch((e) => {
          // A policy runtime failure is a service failure, not a connector failure.
          if (isBlastoRuntimeError(e)) throw e
          if (isRequestEffectPause(e) || e instanceof RequestEffectChanged || e instanceof Conflict || e instanceof StorageUnavailable) throw e
          return json({ error: e instanceof ConnectorError ? e.text(lang) : t("hub_failure", lang) }, 400)
        })
        .then((response) => {
          const location = ask("connectorReturn", `${method} ${url.pathname.split("/").slice(3).join("/")} ${response.status}`)
          return location ? redirect(location) : response
        })
    })
    this.queue = task.then(() => {}, () => {})
    return task
  }
  /** The user's GitHub accounts. With an origin, first renew the sign-ins that are about to expire. */
  async github(current: string, origin?: string): Promise<Account[]> {
    const hub = new Hub(this.fleet, this.env, current)
    const rows = () => Object.values<Account>(hub.db.accounts).filter((a) => a.provider === "github")
    try {
      await hub.load()
    } catch (e) {
      if (isBlastoRuntimeError(e)) throw e
      return []  // A missing or changed connector key must not hide the accounts in Connections.
    }
    const client = origin && oauthClient(this.env, origin, "github", this.fleet.githubApp())
    const due = () => rows().filter((a) => grantDue(a.auth_mode, a.credentials, client))
    if (client && due().length) {
      const task = this.queue.then(async () => {
        // An earlier request may have renewed the sign-in. A refresh token can work only once.
        await hub.load()
        for (const a of due()) {
          try {
            await hub.renew(a, client, "before")
          } catch (e) {
            if (!(e instanceof ConnectorError)) throw e
            // Keep the stored token. The GitHub call reports any failure.
          }
        }
      })
      this.queue = task.catch(() => {})
      await task
    }
    return rows()
  }
  /** Due GitHub grants, with the account version the database must claim before exchange. */
  async githubDue(origin: string) {
    await this.load().catch(e => { if (isBlastoRuntimeError(e)) throw e })
    const client = oauthClient(this.env, origin, "github", this.fleet.githubApp())
    const due = Object.values<Account>(this.db.accounts ?? {})
      .filter(a => a.provider === "github" && grantDue(a.auth_mode, a.credentials, client))
    if (!client || !due.length) return
    return Promise.all(due.map(async a => ({
      target: await this.providerTarget(a),
      refresh: async (failed: (status: number) => void, save: HubProviderWrites["save"]) => {
        try {
          if (await this.exchange(a, client, "before", 0, false, failed)) await save(a.credentials)
        } catch (e) {
          if (!(e instanceof ConnectorError)) throw e
          // Keep the stored token. The GitHub call reports any failure.
        }
      },
    })))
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

  /** Recheck the actual saved account after obtaining its database lease. */
  async providerDispatchFacts({ kind, id, version }: HubProviderTarget, check?: HubProviderCheck) {
    await this.load()
    const account = kind === "saved" ? this.savedShareAccounts().get(id) : this.db[kind][id]
    return { kind, present: !!account, same_version: !!account && await hash(JSON.stringify(account)) === version,
      shared: !!check, ...(account && check?.(this, account)) }
  }

  async keepProviderAccount(target: HubProviderTarget, credentials?: Data) {
    await this.load()
    const records: Record<string, Account> | undefined = this.db[target.kind]
    const account = records && Object.hasOwn(records, target.id) ? records[target.id] : undefined
    const change = decide("connectorProviderWrite", { kind: target.kind, present: !!account, replacement: !!credentials,
      same_generation: !!account && await this.credentialVersion(account) === target.credentialVersion })
    if (change === "replace" && account && credentials) account.credentials = credentials
    else if (change === "remove" && records) delete records[target.id]
    else throw new RequestEffectChanged()
    await this.save()
    return change === "replace" && account ? this.providerTarget(account, target.kind) : undefined
  }

  private credentialVersion({ account_label, updated_at, health, ...credential }: Account) {
    // A label edit or health update can commit while an OAuth provider rotates a single-use refresh token.
    return hash(JSON.stringify(credential, (_, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value))
  }

  private async providerTarget(a: Account, kind: HubProviderTarget["kind"] = a.type ? "custom" : "accounts"): Promise<HubProviderTarget> {
    return { user: this.current, kind, id: a.id,
      version: await hash(JSON.stringify(a)), credentialVersion: await this.credentialVersion(a) }
  }

  private async dispatchProvider<T>(a: Account, evidence: unknown, work: (writes: HubProviderWrites) => Promise<T>,
      scope?: HubProviderScope) {
    return this.providerEffects!.run(await this.providerTarget(a, scope?.kind), await hash(JSON.stringify(evidence)), work, scope?.check)
  }

  private savedShareAccounts() {
    const rows = new Map<string, Account>()
    for (const a of this.fleet.connections("", this.current).accounts) {
      const fields = Object.values(a.env)
      const mapping = (shareFields as Record<string, Record<string, string>>)[a.provider]
      if (!sharePermits("saved", { global: a.projects.includes("*"), single: fields.length === 1,
        mapped: !!mapping, provider: a.provider })) continue
      const id = "saved-" + a.id
      const credentials = mapping ? Object.fromEntries(Object.entries(mapping)
        .filter(([key]) => Object.hasOwn(a.env, key)).map(([key, field]) => [field, a.env[key]])) :
        { token: a.env.GITHUB_TOKEN || a.env.GH_TOKEN || fields[0] }
      const account = { id, provider: a.provider, account_label: a.account_label, updated_at: a.updated_at,
        credentials, email: a.env.EMAIL ?? "", auth_mode: "api_key" }
      try {
        this.details(account, { credentials })
        rows.set(id, account)
      } catch (error) {
        if (!(error instanceof ConnectorError)) throw error
      }
    }
    return rows
  }

  private async sharing(url: URL, method: Method, d: Data, lang: Language, manage: boolean, delegated: boolean, scoped: boolean) {
    const actor = this.current, owner = manage ? actor : d.owner ?? "owner"
    const users = usersOf(this.fleet)
    const denied = () => json({ error: t("share_denied", lang) }, 403)
    const open = (people: ReturnType<typeof usersOf>) => typeof owner === "string" && sharePermits("open", { manage, delegated,
      scoped, method, active: people[actor]?.active, ownerActive: people[owner]?.active, role: people[owner]?.core_role })
    if (!open(users)) return denied()
    const hub = new Hub(this.fleet, this.env, owner, undefined, this.providerEffects)
    await hub.load()
    const saved = hub.savedShareAccounts(), rows = new Map<string, Account>()
    for (const a of [...Object.values<Account>(hub.db.accounts), ...Object.values<Account>(hub.db.custom)]) rows.set(a.id, a)
    for (const [id, account] of saved) rows.set(id, account)
    const grants: Data = hub.db.shares ??= {}, history: Data[] = hub.db.share_history ??= []
    const audit = async (event: string, g: Data) => {
      history.push({ time: new Date().toISOString(), actor, event, ...g })
      hub.db.share_history = history.slice(-200)
      await hub.save()
    }
    const live = (g: Data, people: ReturnType<typeof usersOf>, a?: Account) => {
      const u = people[g.user_id]
      return sharePermits("live", { same: g.user_id === actor, active: u?.active, joined: u?.created_at === g.joined,
        version: a?.updated_at === g.version, provider: a?.provider === g.provider })
    }
    if (method === "GET") {
      const list = Object.values<Data>(grants).filter(g => manage || live(g, users, rows.get(g.account_id)))
      return json({ grants: list, ...(manage && { history, accounts: [...rows.values()]
        .filter(a => Object.hasOwn(shareActions, a.provider)).map(a => ({ id: a.id, label: a.account_label,
          provider: a.provider, actions: Object.keys((shareActions as Data)[a.provider]) })) }) })
    }
    if (manage) {
      if ("revoke" in d) {
        if (!Object.hasOwn(grants, d.revoke)) return denied()
        const grant = grants[d.revoke]
        delete grants[d.revoke]
        await audit("revoke", grant)
        return json({ ok: true })
      }
      const a = rows.get(d.account_id), user = users[d.user_id], scope = d.scope ?? ""
      if (!a || typeof d.action !== "string" || !sharePermits("grant", { scope, provider: a.provider,
        active: user?.active, self: user?.id === actor, space: Object.keys(grants).length < 256,
        supported: Object.hasOwn((shareActions as Data)[a.provider] ?? {}, d.action) })) return denied()
      const id = crypto.randomUUID()
      const grant = grants[id] = { id, account_id: a.id, provider: a.provider, action: d.action, scope,
        user_id: user.id, joined: user.created_at, label: a.account_label, version: a.updated_at }
      await audit("grant", grant)
      return json({ grant })
    }
    if (!Object.hasOwn(grants, d.id) || !live(grants[d.id], users, rows.get(grants[d.id].account_id))) return denied()
    const g = grants[d.id], a = rows.get(g.account_id)!, input = d.input ?? {}
    const [verb, route] = (shareActions as Data)[a.provider][g.action]
    if (!sharePermits("invoke", { route, input: Array.isArray(input) ? null : typeof input === "object" ? {} : null,
      confirm: input.confirm_send })) return denied()
    const client = a.auth_mode === "oauth" ? oauthClient(this.env, url.origin, a.provider, this.fleet.githubApp())
      : a.auth_mode === "oauth2_pkce" ? hub.customClient(a, url.origin) : undefined
    if (hub.providerEffects) await hub.providerEffects.admit(() => audit("request", g))
    else await audit("request", g)
    try {
      const result = await hub.attempt(a, client, false, async () => {
        if (route === "github") return sharedGithub(a, g, input)
        if (route === "custom" && a.type !== "mail_dav")
          return custom(a, false, { action: g.scope || undefined, input }, this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1")
        const args: Data = { action: g.action }
        for (const k of ["title", "list_id", "project_id", "calendar_id", "to", "subject", "body"])
          if (typeof input[k] === "string") args[k] = input[k]
        if (a.auth_mode === "device_bridge") return hub.db.snapshot?.[({ tasks: "reminders", "calendar/events": "events" } as Data)[route] ?? route] ?? []
        return hub.adapter(a, a.type === "mail_dav" ? g.action : route, a.type === "mail_dav" ? "GET" : verb, args)
      }, [actor, g, input], {
        kind: saved.has(a.id) ? "saved" : a.type ? "custom" : "accounts",
        check: (fresh, account) => {
          const people = usersOf(fresh.fleet), grant = fresh.db.shares?.[g.id]
          return { recipient_allowed: open(people), grant_live: !!grant && live(grant, people, account),
            grant_unchanged: JSON.stringify(grant) === JSON.stringify(g) }
        },
      })
      await audit("completed", g)
      const safe = clean(result, a.credentials)
      return json(["github", "custom", "actions/invoke"].includes(route) ? { result: safe } : normalize(safe))
    } catch (e) {
      if (isRequestEffectPause(e) || e instanceof RequestEffectChanged || e instanceof Conflict || e instanceof StorageUnavailable) throw e
      await audit("failed", g)
      if (isBlastoRuntimeError(e)) throw e
      return denied()
    }
  }

  private async run(url: URL, m: Method, d: Data, lang: Language, delegated: boolean, scoped: boolean): Promise<Response> {
    const path = url.pathname.split("/").slice(3).join("/")
    if (path === "shared" || path === "shares") return this.sharing(url, m, d, lang, path === "shares", delegated, scoped)
    const parts = path.split("/"),
      [kind, id, action] = parts
    const env = this.env,
      local = env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1"
    const client = (p: string) => oauthClient(env, url.origin, p, this.fleet.githubApp())
    const clientOf = (a: Account) =>
      a.auth_mode === "oauth" ? client(a.provider) : a.auth_mode === "oauth2_pkce" ? this.customClient(a, url.origin) : undefined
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
      const pending: Record<string, HubOAuthPending> = this.db.pending
      const flow = action === "callback" ? this.oauthEffects?.pending(d.state) ?? pending[d.state] : undefined
      const customAccount = id === "custom" ? this.db.custom[action === "callback" ? flow?.custom ?? "" : d.account_id] : null
      let c = client(id)
      if (customAccount) {
        validateCustom(customAccount, local)
        c = this.customClient(customAccount, url.origin)
        check(c?.callback.startsWith("https://"))
      }
      check(c)
      c.callback = c.callback.replace("/connections/", "/connectors/")
      if (!c.broker) c.redirect_uri = c.callback
      const clientDigest = this.oauthEffects ? await hash(JSON.stringify([c, customAccount])) : undefined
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
          client_digest: clientDigest,
        }
        await this.save()
        return m === "GET"
          ? redirect(start.url)
          : json({ authorize_url: start.url, state, oauth_mode: c.broker ? "broker" : "direct" })
      }
      if (action === "callback") {
        if (this.oauthEffects && flow) {
          const users = usersOf(this.fleet)
          check(allows("connectionCallback", { active: Object.hasOwn(users, this.current) && users[this.current].active,
            same_client: flow.client_digest === undefined || flow.client_digest === clientDigest }))
        }
        if (m === "GET" && flow && (d.error || !d.code) && (flow.owner_user_id ?? "owner") === this.current &&
            flow.provider === id && flow.exp > Date.now() && flow.redirect === c.redirect_uri) {
          delete pending[d.state]
          await this.save()
          return redirect("/?oauth=connect#settings")
        }
        check((flow?.owner_user_id ?? "owner") === this.current && flow?.provider === id && flow.exp > Date.now() && d.code && flow.redirect === c.redirect_uri)
        const consume = async () => {
          delete pending[d.state]
          await this.save()
        }
        const perform = () => exchangeGrant(c, d.code, flow.verifier)
        const credentials = this.oauthEffects ? await this.oauthEffects.exchange(d.state, flow,
          await hash(JSON.stringify([d.state, this.current, clientDigest, d.code])), consume, perform) : await consume().then(perform)
        if (customAccount) {
          Object.assign(customAccount.credentials, credentials)
          await this.save()
          this.oauthEffects?.saved(this.current)
          return json({ connector: metadata(customAccount) })
        }
        const answer = await this.edit("accounts", "POST", {
          provider: id,
          credentials,
          auth_mode: "oauth",
          account_label: flow.label || catalog.find((x) => x.provider === id)!.display_name,
          scopes: c.oauth.scope.split(/[, ]+/).filter(Boolean),
          // QuickBooks names the company only in this redirect.
          ...(allows("callbackCompany", { provider: id, realm_id: d.realmId ?? null }) ? { settings: { realm_id: d.realmId } } : {}),
        })
        this.oauthEffects?.saved(this.current)
        return answer
      }
      if (customAccount) {
        const credentials = customAccount.credentials
        if (action === "revoke") {
          delete credentials.access_token
          delete credentials.refresh_token
          delete credentials.expires_at
          await this.save()
          this.providerEffects?.changed(this.current)
        } else {
          check(action === "refresh")
          check(await this.explicitRenewal(customAccount, c, d))
        }
        return json({ connector: metadata(customAccount) })
      }
      const a = accounts[d.account_id]
      if (!a && action === "revoke" && this.providerEffects?.removed(this.current, d.account_id)) return json({ ok: true })
      check(a?.provider === id && a.auth_mode === "oauth")
      if (action === "revoke") {
        const configured = c
        const revoke = async () => {
          if (configured.oauth.revoke) await http(configured.oauth.revoke, "POST",
            { "Content-Type": "application/x-www-form-urlencoded" }, new URLSearchParams({
              token: a.credentials.access_token,
              ...(id === "discord" ? { client_id: configured.id, client_secret: configured.secret } : {}),
            }).toString())
        }
        if (this.providerEffects) {
          await this.dispatchProvider(a, ["revoke", c, d], async writes => {
            await revoke()
            await writes.remove()
          })
        } else {
          await revoke()
          delete accounts[a.id]
          await this.save()
        }
        return json({ ok: true })
      }
      check(action === "refresh")
      check(await this.explicitRenewal(a, c, d))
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
        const test = action === "test"
        const result = await this.attempt(a, clientOf(a), test, () =>
          kind === "custom" && a.type !== "mail_dav"
            ? custom(a, test, d, local)
            : this.adapter(a, test ? "test" : d.action, "GET", d), [m, path, d])
        if (!test) return json({ result })
        a.health = "ok"
        await this.save()
        return json({ ok: true, health: "ok", ...(result instanceof Note ? { note: t(result.key, lang) } : {}), account: metadata(a) })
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
    const result = await this.attempt(a, clientOf(a), false, () => this.adapter(a, route, m, d), [m, path, d])
    return json(route === "actions/invoke" ? { result } : normalize(result))
  }
  /** The OAuth client that a custom connection describes. */
  private customClient(a: Account, origin: string): ReturnType<typeof oauthClient> {
    const { client_id, client_secret, authorize_url, token_url } = a.credentials
    check(a.auth_mode === "oauth2_pkce" && client_id && authorize_url && new URL(token_url).protocol === "https:")
    const callback = new URL("/api/connectors/oauth/custom/callback",
      this.env.BLASTO_PUBLIC_URL || this.env.FOREMAN_PUBLIC_URL || origin).href
    return { provider: "custom", id: client_id, secret: client_secret || "", callback, redirect_uri: callback, broker: "",
      oauth: { authorize: authorize_url, token: token_url, pkce: true, scope: a.scopes.join(" "), env_var: "CUSTOM_TOKEN" } }
  }
  /** Renew a sign-in when the policy says so for this stage of a request. Returns whether it changed. */
  private explicitRenewal(a: Account, client: ReturnType<typeof oauthClient>, input: Data) {
    return this.providerEffects ? this.dispatchProvider(a, ["refresh", client, input], ({ save }) =>
      this.renew(a, client, "asked", 0, false, save)) : this.renew(a, client, "asked")
  }
  private async renew(a: Account, client: ReturnType<typeof oauthClient>, stage: string, status = 0, retried = false,
      save?: HubProviderWrites["save"]) {
    if (!await this.exchange(a, client, stage, status, retried)) return false
    await (save ? save(a.credentials) : this.save())
    return true
  }
  /** The renewal without saving it. `failed` hears the status of a refusal, 0 when nobody answered. */
  private async exchange(a: Account, client: ReturnType<typeof oauthClient>, stage: string, status: number, retried: boolean, failed?: (status: number) => void) {
    const c = a.credentials
    const next = (failed: boolean) => decide("connectorRefresh", { auth_mode: a.auth_mode, refresh_token: !!c.refresh_token,
      client: !!client, expires_at: typeof c.expires_at === "number" ? c.expires_at : null, now: Date.now() / 1000,
      stage, status, retried, failed })
    const step = next(false)
    if (step === "none") return false
    if (step === "reconnect") throw new ConnectorError("hub_reconnect")
    if (a.type) validateCustom(a, this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1")
    try {
      const grant = await refreshGrant(client!, c as Grant)
      delete c.expires_at
      Object.assign(c, grant)
    } catch (e) {
      if (!(e instanceof GrantError)) throw e
      failed?.(e.status)
      if (next(true) === "none") return false
      throw this.explain(a, new HttpError(e.status, {}, "refresh"))
    }
    return true
  }
  private explain(a: Account, e: HttpError, test = false) {
    const { ok, key } = verdict<{ ok: boolean; key: MessageKey }>("connectorOutcome", { provider: a.provider, cause: e.step,
      status: e.status, code: e.code, message: e.detail, test, oauth: ["oauth", "oauth2_pkce"].includes(a.auth_mode),
      exchanged: e.exchanged })
    return ok ? new Note(key) : new ConnectorError(key, e.status)
  }
  /** Send a request with a current sign-in and explain a refusal. */
  private async attempt<T>(a: Account, client: ReturnType<typeof oauthClient>, test: boolean, work: () => Promise<T>,
      evidence?: unknown, scope?: HubProviderScope) {
    if (!this.providerEffects) return this.tryProvider(a, client, test, work)
    const answer = await this.dispatchProvider(a, [client, evidence], async ({ save }) => {
      const result = await this.tryProvider(a, client, test, work, save)
      return result instanceof Note ? { note: result.key } : { result }
    }, scope)
    return answer.note ? new Note(answer.note) : answer.result
  }
  private async tryProvider<T>(a: Account, client: ReturnType<typeof oauthClient>, test: boolean, work: () => Promise<T>,
      save?: HubProviderWrites["save"]) {
    await this.renew(a, client, "before", 0, false, save)
    for (let retried = false; ; retried = true)
      try {
        return await work()
      } catch (e) {
        if (!(e instanceof HttpError)) throw e
        if (await this.renew(a, client, e.step || "service", e.status, retried, save)) continue
        const outcome = this.explain(a, e, test)
        if (outcome instanceof ConnectorError) throw outcome
        return outcome
      }
  }
  private async adapter(a: Account, route: string, method: string, d: Data) {
    if (!["apple", "imap_smtp", "mail_dav"].includes(a.provider))
      return operation({ ...a, tenant: a.tenant || this.env[`BLASTO_OAUTH_${a.provider.toUpperCase()}_TENANT`] }, route, method, d,
        a.provider === "origin" ? this.env.ORIGIN_API_URL?.replace(/\/+$/, "") : "", this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1")
    if (a.auth_mode === "device_bridge" && route === "test") {
      check(this.db.snapshot)
      return {}
    }
    const service = this.env.MAIL_ADAPTER
    if (!service) throw new HttpError(0, {}, "mail")
    if (a.provider !== "apple")
      validateCustom({ ...a, type: "mail_dav" }, this.env.BLASTO_ALLOW_LOCAL_CONNECTORS === "1")
    if (route === "mail/send") check(d.confirm_send === true)
    const response = await service.fetch("https://adapter.internal/mail", {
      method: "POST",
      redirect: "manual",
      body: JSON.stringify({ account: a, route, method, input: d }),
    })
    if (!response.ok) throw new HttpError(response.status)
    return clean(await response.json(), a.credentials)
  }
  private async edit(kind: string, m: Method, d: Data, old?: Account) {
    const p = old?.provider || (kind === "accounts" ? d.provider : d.type)
    const spec = entryOf(p)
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
      created_at: new Date().toISOString(),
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
    const saved = a.credentials, given: Data = { ...d.credentials }
    for (const k of ["token", "api_key", "access_token", "password", "app_password", "headers", "hmac_secret", ...secretsOf(p)])
      if (k in d) given[k] = d[k]
    a.credentials = { ...saved, ...given }
    // An empty account ID removes the saved one, so read it before the empty values go.
    const idFields: string[] = JSON.parse(ask("accountIdFields", p))
    const ids = [a.credentials, d].flatMap((source) => idFields.filter((k) => k in source).map((k) => source[k]))
    for (const k of idFields) delete a.credentials[k]
    if (kind === "accounts") {
      // The secret moves to the name in the catalog, and a new one also replaces a secret saved under another name.
      const { field, source, name, drop } = mainSecret(a, saved, given)
      for (const k of drop) delete a.credentials[k]
      if (source) a.credentials[field] = (source === "given" ? given : saved)[name]
      tidy(a)
      this.details(a, d)
    }
    if (ids.length) {
      const { account_id, advice } = verdict<{ account_id: string; advice: MessageKey | "" }>("accountIdChoice", ids)
      if (advice) throw new ConnectorError(advice)
      a.account_id = account_id || undefined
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
    a.updated_at = new Date().toISOString()
    this.db[kind][a.id] = a
    await this.save()
    return json({ [kind === "accounts" ? "account" : "connector"]: metadata(a) })
  }
  /** Keep the details that are not secret, such as a region, apart from the credentials. */
  private details(a: Account, d: Data) {
    const names: string[] = JSON.parse(ask("connectorDetails", a.provider))
    const values: Data = {}
    for (const source of [d.credentials, d.settings, d])
      for (const k of names) if (source && k in source) values[k] = typeof source[k] === "number" ? String(source[k]) : source[k]
    for (const k of names) delete a.credentials[k]
    if (!Object.keys(values).length) return
    const { settings, invalid } = verdict<{ settings: Data; invalid: string }>("connectorSettings", { provider: a.provider, values })
    if (invalid) throw new ConnectorError("hub_detail_invalid", 0, labelOf(a.provider, invalid))
    a.settings = Object.fromEntries(Object.entries({ ...a.settings, ...settings }).filter(([, v]) => v))
    if ("email" in settings) a.email = settings.email
  }
}
