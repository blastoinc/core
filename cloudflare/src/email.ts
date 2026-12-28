import { allows, ask, decide, holds } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { endSessions, hash, passwordHash, random, type Owner } from "./auth"
import type { Fleet } from "./fleet"
import { databaseChoice, metadata } from "./contract"
import catalog from "../../blasto_node/catalog.json"
import { seal, unseal } from "./secrets_vault"
import { OWNER_ID, usersOf } from "./rbac"

type Payload = { to: string, from: { email: string, name: string }, replyTo: string,
  subject: string, html: string, text: string }
export interface MailEnv {
  EMAIL?: { send(message: Payload): Promise<unknown> }
  EMAIL_FROM?: string
  EMAIL_FROM_NAME?: string
  EMAIL_REPLY_TO?: string
  EMAIL_PROVIDER?: string
  EMAIL_USERNAME?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
  GOOGLE_TOKEN?: string
  GMAIL_TOKEN?: string
  MICROSOFT_TOKEN?: string
  APP_PASSWORD?: string
  SMTP_HOST?: string
  SMTP_PORT?: string
  SMTP_USERNAME?: string
  SMTP_PASSWORD?: string
  BLASTO_CONNECTOR_KEY?: string
  CORE_SECRET_KEY?: string
  FOREMAN_SECRET_KEY?: string
  BLASTO_ALLOW_LOCAL_CONNECTORS?: string
}
type Code = { digest: string, expires: number, issued: number }
type Progress = { dismissed: boolean, completed: string[], clients: string[] }
export interface MailState {
  email?: string
  verified?: boolean
  tested?: boolean
  password_reset?: Code
  email_verification?: Code
  preferences?: Record<string, boolean>
  progress?: Progress
}
type Catalog = { provider: string, endpoints?: { smtp?: string }, operations?: Record<string, string> }
const providersCatalog = catalog as Catalog[]
const subjects = {
  welcome_signup: "Welcome to Blasto Core", email_verification: "Verify your email",
  password_reset: "Reset your password", security_alert: "Security alert",
  invite: "Workspace invitation", notification: "Workspace update",
}
const events = new Map([
  ["project_invite", ["invite", "You are invited to a shared Blasto project."]],
  ["space_invite", ["invite", "You are invited to a shared space with people and Blasto Bots."]],
  ["worksheet", ["human_needed", "A Planning Worksheet is awaiting your input."]],
  ["milestone", ["activity", "Blasto Bots reached a milestone. Review activity in Blasto Core."]],
  ["rollout", ["worker_health", "Check worker health and rollout status in Blasto Core."]],
  ["2fa_enabled", ["security", "Two-factor authentication was enabled."]],
  ["2fa_disabled", ["security", "Two-factor authentication was disabled."]],
])
const categories = ["invite", "human_needed", "activity", "worker_health"]
export const PROVIDERS = ["cloudflare", "gmail", "microsoft", "apple", "smtp"] as const
const features = { api_version: 1, capabilities: { guided_setup: true, cloudflare_email: true, multi_provider_email: true,
  invite_only_signup: true, invite_codes: true,
  password_reset: true, email_verification: true } }
const titles = { owner: "Owner account & auth", storage: "Storage & database", email: "Email delivery",
  worker: "Worker connection", services: "Blasto Bots & Blasto Vibe", mobile: "Mobile app pairing" }
const SECRETS = ["token", "password", "app_password", "api_token"]
const PUBLIC = ["provider", "from", "from_name", "reply_to", "username", "smtp_host", "smtp_port", "transport", "account_id"]
const CONTEXT = "system_email"
export const outbox: (Payload & { kind: string })[] = []
export const transport = {
  smtp: smtpDeliver as (config: Record<string, any>, payload: Payload) => Promise<boolean>,
}
export function address(value: unknown) {
  if (typeof value === "string" && value.length <= 20_000 && holds("mailAddress", value))
    return value.trim().toLowerCase()
}

function catalogEntry(provider: string) {
  return providersCatalog.find(item => item.provider === provider)
}

function mailKey(env: MailEnv, fleet?: Fleet | { get(id: string): any, put(id: string, value: unknown): void }) {
  const key = env.BLASTO_CONNECTOR_KEY || env.CORE_SECRET_KEY || env.FOREMAN_SECRET_KEY
  if (key) return key
  if (!fleet) return "local-email-key"
  if (!fleet.get("email_local_key")) fleet.put("email_local_key", crypto.randomUUID() + crypto.randomUUID())
  return fleet.get("email_local_key")
}

async function savedSecrets(env: MailEnv, fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  const saved = fleet?.get("email_provider") ?? {}
  if (!saved.sealed) return {}
  try {
    return await unseal(mailKey(env, fleet), saved.sealed, CONTEXT)
  } catch {
    return {}
  }
}

export async function publicConfig(env: MailEnv, fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  const saved = fleet?.get("email_provider") ?? {}
  const secrets = saved.sealed ? await savedSecrets(env, fleet) : {}
  const shown: Record<string, unknown> = {}
  for (const key of PUBLIC) if (saved[key] !== undefined && saved[key] !== "") shown[key] = saved[key]
  shown.has_token = !!(secrets.token || secrets.api_token)
  shown.has_password = !!(secrets.password || secrets.app_password)
  return shown
}

function fromEnv(env: MailEnv) {
  return { from: env.EMAIL_FROM, from_name: env.EMAIL_FROM_NAME, reply_to: env.EMAIL_REPLY_TO }
}

function envConfig(env: MailEnv): Record<string, any> {
  const google = env.GMAIL_TOKEN || env.GOOGLE_TOKEN, from = fromEnv(env)
  const provider = decide("mailSelect", { provider: env.EMAIL_PROVIDER, google_token: !!google, app_password: !!env.APP_PASSWORD,
    microsoft_token: !!env.MICROSOFT_TOKEN, smtp_password: !!env.SMTP_PASSWORD, smtp_host: !!env.SMTP_HOST,
    username: !!env.EMAIL_USERNAME, from: !!env.EMAIL_FROM, binding: bound(env), account_id: !!env.CLOUDFLARE_ACCOUNT_ID,
    cloudflare_token: !!env.CLOUDFLARE_EMAIL_API_TOKEN })
  const username = env.EMAIL_USERNAME || env.SMTP_USERNAME, password = env.APP_PASSWORD || env.SMTP_PASSWORD
  if (provider === "gmail") return { provider, token: google, username, password,
    transport: transportFor(provider, env.APP_PASSWORD, google), ...from }
  if (provider === "microsoft") return { provider, token: env.MICROSOFT_TOKEN, username, password,
    transport: transportFor(provider, password, env.MICROSOFT_TOKEN), ...from }
  if (provider === "apple") return { provider, username: env.EMAIL_USERNAME || env.EMAIL_FROM, password: env.APP_PASSWORD, ...from }
  if (provider === "smtp") return { provider, smtp_host: env.SMTP_HOST, smtp_port: env.SMTP_PORT || "587",
    username: env.SMTP_USERNAME || env.EMAIL_USERNAME, password: env.SMTP_PASSWORD || env.APP_PASSWORD, ...from }
  if (provider) return { provider, account_id: env.CLOUDFLARE_ACCOUNT_ID, api_token: env.CLOUDFLARE_EMAIL_API_TOKEN, ...from }
  return {}
}

const bound = (env: MailEnv) => !!env.EMAIL && typeof env.EMAIL === "object"
const transportFor = (provider: string, password: unknown, token: unknown) =>
  decide("mailTransport", { provider, password: !!password, token: !!token })

/** The policy learns which settings exist, never a credential. */
function ready(config: Record<string, any>, env: MailEnv) {
  const has = Object.fromEntries(["account_id", "api_token", "token", "password", "app_password", "username", "from", "smtp_host"]
    .map(key => [key, !!config[key]]))
  return allows("mailReady", { ...has, provider: config.provider, binding: bound(env), default_from: !!env.EMAIL_FROM })
}

export async function resolve(env: MailEnv, fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  const saved = fleet?.get("email_provider") ?? {}
  if (typeof saved.provider === "string" && holds("mailProvider", saved.provider)) {
    const config = { ...saved, ...await savedSecrets(env, fleet), from: saved.from || env.EMAIL_FROM }
    if (ready(config, env)) return config
  }
  const fallback = envConfig(env)
  return ready(fallback, env) || fallback.provider === "cloudflare" && bound(env) ? fallback : {}
}

export async function configured(env: MailEnv, fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  const config = await resolve(env, fleet)
  return !!config.provider
}

export async function mode(env: MailEnv, fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  return (await resolve(env, fleet)).provider || "outbox"
}

export async function saveConfig(env: MailEnv, fleet: { get(id: string): any, put(id: string, value: unknown): void },
                                 data: Record<string, any>) {
  const provider = String(data.provider || "").trim().toLowerCase()
  if (!holds("mailProvider", provider)) throw Error("Invalid request")
  const previous = await savedSecrets(env, fleet)
  const creds: Record<string, string> = {}
  for (const key of SECRETS) if (previous[key]) creds[key] = previous[key]
  for (const key of SECRETS) if (typeof data[key] === "string" && data[key].trim()) creds[key] = data[key].trim()
  if (data.password || data.app_password) creds.password = String(data.password || data.app_password).trim()
  const saved = fleet.get("email_provider") ?? {}
  const next: Record<string, any> = { provider }
  for (const key of ["from", "from_name", "reply_to", "username", "smtp_host", "transport", "account_id"]) {
    if (typeof data[key] === "string" && data[key].trim()) next[key] = data[key].trim()
    else if (saved[key]) next[key] = saved[key]
  }
  if (data.smtp_port !== undefined && data.smtp_port !== "") next.smtp_port = Number(data.smtp_port)
  else if (saved.smtp_port) next.smtp_port = saved.smtp_port
  if (next.from && !address(next.from) || next.reply_to && !address(next.reply_to)) throw Error("Invalid request")
  if (provider === "smtp") {
    if (!holds("mailHost", String(next.smtp_host || "")) && env.BLASTO_ALLOW_LOCAL_CONNECTORS !== "1") throw Error("Invalid request")
    const port = Number(next.smtp_port || 587)
    if (!allows("mailPort", port)) throw Error("Invalid request")
    next.smtp_port = port
  }
  if (["gmail", "microsoft"].includes(provider)) next.transport ||= transportFor(provider, creds.password, creds.token)
  if (!ready({ ...next, ...creds, api_token: creds.api_token || creds.token }, env))
    throw Error("Invalid request")
  fleet.put("email_provider", { ...next, sealed: await seal(mailKey(env, fleet), creds, CONTEXT) })
  return publicConfig(env, fleet)
}

function sender(env: MailEnv, config: Record<string, any>) {
  const email = address(config.from || env.EMAIL_FROM || config.username) || "hello@blasto.dev"
  return { email, name: config.from_name || env.EMAIL_FROM_NAME || "Blasto Core",
    replyTo: address(config.reply_to || env.EMAIL_REPLY_TO) || email }
}

function payloadFor(env: MailEnv, to: string, kind: keyof typeof subjects, message: string, config: Record<string, any>) {
  const subject = "Blasto Core · " + subjects[kind]
  const safe = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const from = sender(env, config)
  return { to, from: { email: from.email, name: from.name }, replyTo: from.replyTo, subject,
    text: subject + "\n\n" + message, html: '<h2 style="color:#4255ce">' + subject + "</h2><p>" + safe + "</p>" }
}

function mime(payload: Payload) {
  return "From: " + payload.from.name + " <" + payload.from.email + ">\r\nTo: " + payload.to +
    "\r\nReply-To: " + payload.replyTo + "\r\nSubject: " + payload.subject +
    "\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=blasto\r\n\r\n" +
    "--blasto\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + payload.text +
    "\r\n--blasto\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n" + payload.html + "\r\n--blasto--"
}

function base64(value: string) {
  return btoa(unescape(encodeURIComponent(value)))
}

function b64url(value: string) {
  return base64(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

type Wire = { readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, startTls(): Wire, close(): Promise<void> }
type Connect = (address: { hostname: string, port: number }, options: { secureTransport: "starttls", allowHalfOpen: boolean }) => Wire

export async function smtpDeliver(config: Record<string, any>, payload: Payload, connect?: Connect) {
  const spec = config.provider === "apple" ? catalogEntry("apple")?.endpoints?.smtp || "smtp.mail.me.com:587" :
    config.provider === "gmail" ? catalogEntry("google")?.endpoints?.smtp || "smtp.gmail.com:587" :
    config.provider === "microsoft" ? catalogEntry("microsoft")?.endpoints?.smtp || "smtp.office365.com:587" :
    String(config.smtp_host) + ":" + String(config.smtp_port || 587)
  const [hostname, portText] = spec.split(":")
  const port = Number(portText || 587)
  // Only a Worker has these sockets.
  connect ??= (await import("cloudflare:sockets").catch(() => { throw Error("smtp") })).connect as unknown as Connect
  let socket = connect({ hostname, port }, { secureTransport: "starttls", allowHalfOpen: false })
  let reader = socket.readable.getReader()
  let writer = socket.writable.getWriter()
  let decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  const line = async () => {
    let end: number
    while ((end = buffer.indexOf("\n")) < 0) {
      const { value, done } = await reader.read()
      if (done || buffer.length > 100_000) throw Error("smtp")
      buffer += decoder.decode(value, { stream: true })
    }
    const out = buffer.slice(0, end).replace(/\r$/, "")
    buffer = buffer.slice(end + 1)
    return out
  }
  const lines: Record<string, () => string> = {
    hello: () => "EHLO blasto.core",
    encrypt: () => "STARTTLS",
    "hello again": () => "EHLO blasto.core",
    "sign in": () => "AUTH LOGIN",
    user: () => base64(config.username || config.from || payload.from.email),
    password: () => base64(config.password || config.app_password),
    from: () => "MAIL FROM:<" + payload.from.email + ">",
    to: () => "RCPT TO:<" + payload.to + ">",
    data: () => "DATA",
    // A line with only a dot ends the message, so a line of the text that starts with one gets a second.
    message: () => mime(payload).replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..") + "\r\n.",
    goodbye: () => "QUIT",
  }
  const say = (step: string) => writer.write(encoder.encode(lines[step]() + "\r\n"))
  try {
    // The policy checks each reply and names the next step. "goodbye" comes only after the server accepted the message.
    for (let step = "greeting"; step !== "goodbye";) {
      let next = "more"
      while (next === "more") {
        const answer = (await line()).slice(0, 4)
        next = decide("mailStep", { step, line: answer, early: buffer !== "" })
      }
      if (!next) throw Error("smtp")
      if (step === "encrypt") {
        reader.releaseLock()
        writer.releaseLock()
        socket = socket.startTls()
        reader = socket.readable.getReader()
        writer = socket.writable.getWriter()
        decoder = new TextDecoder()
      }
      await (next === "goodbye" ? say(next).catch(() => {}) : say(next))
      step = next
    }
    return true
  } finally {
    socket.close().catch(() => {})
  }
}

async function post(url: string, token: string, body: unknown) {
  const response = await fetch(url, { method: "POST", redirect: "manual",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body) })
  if (!response.ok) throw Error("send")
  const text = await response.text()
  return text ? JSON.parse(text) : { ok: true }
}

export async function send(env: MailEnv, to: string, kind: keyof typeof subjects, message: string,
                           fleet?: { get(id: string): any, put(id: string, value: unknown): void }) {
  return deliver(env, await resolve(env, fleet), to, kind, message)
}

/** Send one message with a provider configuration that `resolve` answered. It reads no saved state. */
export async function deliver(env: MailEnv, config: Record<string, any>, to: string, kind: keyof typeof subjects, message: string) {
  const payload = payloadFor(env, to, kind, message, config)
  if (!config.provider) {
    outbox.push({ ...payload, kind })
    if (outbox.length > 100) outbox.shift()
    return true
  }
  try {
    if (config.provider === "cloudflare") {
      if (env.EMAIL && typeof env.EMAIL === "object") {
        await env.EMAIL.send(payload)
        return true
      }
      const result = await post(
        "https://api.cloudflare.com/client/v4/accounts/" + config.account_id + "/email/sending/send",
        config.api_token || config.token, { to: [to], from: { address: payload.from.email, name: payload.from.name },
          reply_to: payload.replyTo, subject: payload.subject, text: payload.text, html: payload.html })
      return result.success === true
    }
    if (config.provider === "gmail" && config.transport !== "smtp" && config.token) {
      const url = catalogEntry("google")?.operations?.["mail/send"] ||
        "https://www.googleapis.com/gmail/v1/users/me/messages/send"
      await post(url, config.token, { raw: b64url(mime(payload)) })
      return true
    }
    if (config.provider === "microsoft" && config.transport !== "smtp" && config.token) {
      const url = catalogEntry("microsoft")?.operations?.["mail/send"] ||
        "https://graph.microsoft.com/v1.0/me/sendMail"
      await post(url, config.token, { message: { subject: payload.subject,
        body: { contentType: "HTML", content: payload.html },
        toRecipients: [{ emailAddress: { address: to } }],
        replyTo: [{ emailAddress: { address: payload.replyTo } }] } })
      return true
    }
    return await transport.smtp(config, payload)
  } catch (error) {
    if (isBlastoRuntimeError(error)) throw error
    // Log the failure, but never the recipient, the message, or any code.
    const detail = error instanceof Error ? error.name + ": " + error.message : String(error)
    console.error("Core email delivery failed", { provider: config.provider, kind, detail: detail.replace(/[^\s@]+@[^\s@]+/g, "[address]").slice(0, 300) })
    return false
  }
}

export type Notify = (owner: MailState, kind: keyof typeof subjects, message: string, category?: string) => void
export function notifier(env: MailEnv, defer: (promise: Promise<boolean>) => void,
                         fleet?: { get(id: string): any, put(id: string, value: unknown): void },
                         sender = (to: string, kind: keyof typeof subjects, message: string) => send(env, to, kind, message, fleet)): Notify {
  return (owner, kind, message, category) => {
    if (owner.email && (!category || owner.preferences?.[category] !== false))
      defer(sender(owner.email, kind, message))
  }
}

export async function issue(owner: MailState, kind: "password_reset" | "email_verification") {
  const issued = Date.now()
  if (issued - (owner[kind]?.issued ?? 0) < 60000) return
  const code = crypto.randomUUID()
  owner[kind] = { issued, expires: issued + 1800000, digest: await hash(code) }
  return "Enter this one-time code in Blasto Core within 30 minutes: " + code
}

export const publicMail = ["/api/auth/forgot-password", "/api/auth/reset-password",
  "/api/auth/verify-email/request", "/api/auth/verify-email/confirm"]
export function recipient(fleet: Fleet, owner: Owner | null, current: string): MailState {
  const saved = fleet.get("user_email_preferences") ?? {}
  const user = current === "owner" ? owner : { email: fleet.tenantEmail(current) }
  return { ...user, preferences: Object.hasOwn(saved, current) ? saved[current] :
    current === "owner" ? owner?.preferences : undefined }
}

export async function mailRoute(fleet: Fleet, env: MailEnv, owner: Owner | null, method: string,
                                path: string, data: Record<string, any>, notify: Notify, current = "owner") {
  const ok = () => Response.json({ ok: true })
  const fail = (status = 400) => new Response(null, { status })
  const badCode = () => Response.json({ error: "Invalid or expired code" }, { status: 400 })
  const before = JSON.stringify(owner)
  const save = () => {
    if (JSON.stringify(fleet.get("owner")) !== before) return false
    fleet.put("owner", owner)
    return true
  }
  const route = ask("mailRoute", method + " " + path)
  if (["forgot", "reset", "verify-request", "verify-confirm"].includes(route)) {
    const reset = route === "forgot" || route === "reset"
    const kind = reset ? "password_reset" : "email_verification"
    if (route === "forgot" || route === "verify-request") {
      // The owner signs in with the email on the owner user record, which can differ
      // from the recovery email saved on the owner account. Accept either one.
      const accountEmail = address(usersOf(fleet)[OWNER_ID]?.email)
      const requested = address(data.email)
      const recoveryEmail = address(owner?.email)
      const target = requested && (requested === recoveryEmail || requested === accountEmail) ? requested : undefined
      if (owner && target && (reset || !owner.verified)) {
        const message = await issue(owner, kind)
        if (message && save()) notify({ ...owner, email: target }, kind, message)
      }
      if (route === "forgot")
        return Response.json({ ok: true, mail_configured: await configured(env, fleet),
          recovery_email_set: !!(owner?.email || accountEmail) })
      return ok()
    }
    if (!owner || !owner[kind] || owner[kind].expires <= Date.now() ||
        owner[kind].digest !== await hash(String(data.token))) return badCode()
    if (reset) {
      owner.salt = random(16)
      owner.password = await passwordHash(data.password, owner.salt)
      owner.key = random(32)
    } else owner.verified = true
    delete owner[kind]
    if (!save()) return badCode()
    if (reset) {
      fleet.put("gh_flow", null)
      endSessions(fleet, () => true)
      notify(owner, "security_alert", "Your password was reset. All browser sessions were signed out.")
    }
    return ok()
  }
  const currentMode = await mode(env, fleet)
  const readyMail = await configured(env, fleet)
  if (route === "capabilities") return Response.json(features)
  if (route === "status")
    return Response.json({ ...features, configured: readyMail, mode: currentMode,
      provider: currentMode === "outbox" ? null : currentMode, providers: PROVIDERS,
      config: await publicConfig(env, fleet), email: owner?.email ?? null,
      verified: !!owner?.verified, tested: owner?.tested ?? null })
  if (route === "config")
    return Response.json({ providers: PROVIDERS, config: await publicConfig(env, fleet),
      configured: readyMail, mode: currentMode })
  if (route === "save") {
    try {
      const config = await saveConfig(env, fleet, data)
      return Response.json({ ok: true, config, mode: await mode(env, fleet), configured: await configured(env, fleet) })
    } catch (e) {
      // A policy runtime failure is a service failure, not an invalid configuration.
      if (isBlastoRuntimeError(e)) throw e
      return fail()
    }
  }
  if (route === "event") {
    let target = recipient(fleet, owner, current)
    const event = events.get(data.event)
    if (!event) return fail()
    const [category, message] = event
    if (category === "invite" && data.to) {
      const email = address(data.to)
      if (!email) return fail()
      if (email !== target.email) target = { email }
    }
    if (category === "security") notify(target, "security_alert", message)
    else notify(target, category === "invite" ? "invite" : "notification", message, category)
    return ok()
  }
  if (route === "test") {
    const to = address(data.to || owner?.email)
    if (!to) return fail()
    const sent = await send(env, to, "notification", "Your Blasto Core test email arrived.", fleet)
    if (!owner) return Response.json({ ok: sent, mode: currentMode })
    owner.tested = readyMail && sent
    return save() ? Response.json({ ok: sent, mode: await mode(env, fleet) }) : fail(409)
  }
  if (route === "preferences" || route === "save-preferences") {
    const { preferences } = recipient(fleet, owner, current)
    const prefs = Object.fromEntries(categories.map(k => [k,
      method === "PUT" && typeof data[k] === "boolean" ? data[k] : preferences?.[k] ?? true]))
    if (method === "PUT") {
      if (current === "owner" && owner) {
        owner.preferences = prefs
        if (!save()) return fail(409)
      }
      fleet.put("user_email_preferences", { ...fleet.get("user_email_preferences"), [current]: prefs })
    }
    return Response.json(prefs)
  }
  if (route === "walkthrough" || route === "progress" && owner) {
    const progress: Progress = owner?.progress ?? { dismissed: false, completed: [], clients: [] }
    const { clients } = progress
    const mobileClients = ["bots-mobile", "vibe-mobile", "bots-app", "vibe-app"]
    if (method === "POST" && owner) {
      if (typeof data.dismissed === "boolean") progress.dismissed = data.dismissed
      if (Array.isArray(data.completed)) progress.completed = Object.keys(titles).filter(k => data.completed.includes(k))
      if (["bots", "vibe", ...mobileClients].includes(data.client) && !clients.includes(data.client))
        clients.push(data.client)
      owner.progress = progress
      if (!save()) return fail(409)
    }
    const checks: Record<string, unknown> = { owner, storage: fleet.storageReady, email: readyMail && owner?.tested,
      worker: fleet.connected(), services: clients.includes("bots") && clients.includes("vibe"),
      mobile: clients.some(client => mobileClients.includes(client)) }
    return Response.json({ ...features, progress, backend: "Durable Object SQLite",
      database: databaseChoice(fleet.get("storage") ?? {}), database_options: metadata.capabilities.database_options,
      recommended_database: metadata.capabilities.recommended_database,
      steps: Object.entries(titles).map(([id, title]) => ({ id, title,
        status: checks[id] ? "complete" : ["services", "mobile"].includes(id) ? "optional" : "pending" })) })
  }
  return fail(404)
}
