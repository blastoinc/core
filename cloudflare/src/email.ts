import { endSessions, hash, passwordHash, random, type Owner } from "./auth"
import type { Fleet } from "./fleet"
import { databaseChoice, metadata } from "./contract"

type Payload = { to: string, from: { email: string, name: string }, replyTo: string,
  subject: string, html: string, text: string }
export interface MailEnv {
  EMAIL?: { send(message: Payload): Promise<unknown> }
  EMAIL_FROM?: string
  EMAIL_FROM_NAME?: string
  EMAIL_REPLY_TO?: string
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
const features = { api_version: 1, capabilities: { guided_setup: true, cloudflare_email: true,
  invite_only_signup: true, invite_codes: true, waitlist: true, waitlist_enabled: true,
  password_reset: true, email_verification: true } }
const titles = { owner: "Owner account & auth", storage: "Storage & database", email: "Cloudflare Email Sending",
  worker: "Worker connection", services: "Blasto Bots & Blasto Vibe", mobile: "Mobile app pairing" }
export const outbox: (Payload & { kind: string })[] = []
export function address(value: unknown) {
  if (typeof value === "string" && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value.trim()))
    return value.trim().toLowerCase()
}

export async function send(env: MailEnv, to: string, kind: keyof typeof subjects, message: string) {
  const subject = "Blasto Core · " + subjects[kind]
  const safe = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const email = env.EMAIL_FROM || "hello@blasto.dev"
  const payload = { to, from: { email, name: env.EMAIL_FROM_NAME || "Blasto Core" },
    replyTo: env.EMAIL_REPLY_TO || email, subject, text: subject + "\n\n" + message,
    html: '<h2 style="color:#4255ce">' + subject + "</h2><p>" + safe + "</p>" }
  if (!env.EMAIL) {
    outbox.push({ ...payload, kind })
    if (outbox.length > 100) outbox.shift()
    return true
  }
  try {
    await env.EMAIL.send(payload)
    return true
  } catch {
    return false
  }
}

export type Notify = (owner: MailState, kind: keyof typeof subjects, message: string, category?: string) => void
export function notifier(env: MailEnv, defer: (promise: Promise<boolean>) => void): Notify {
  return (owner, kind, message, category) => {
    if (owner.email && (!category || owner.preferences?.[category] !== false))
      defer(send(env, owner.email, kind, message))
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
  const before = JSON.stringify(owner)
  const save = () => {
    if (JSON.stringify(fleet.get("owner")) !== before) return false
    fleet.put("owner", owner)
    return true
  }
  if (method === "POST" && publicMail.includes(path)) {
    const reset = path.endsWith("-password")
    const kind = reset ? "password_reset" : "email_verification"
    if (path.endsWith("forgot-password") || path.endsWith("/request")) {
      if (owner?.email && owner.email === address(data.email) && (reset || !owner.verified)) {
        const message = await issue(owner, kind)
        if (message && save()) notify(owner, kind, message)
      }
      return ok()
    }
    if (!owner || !owner[kind] || owner[kind].expires <= Date.now() ||
        owner[kind].digest !== await hash(String(data.token))) return fail()
    if (reset) {
      owner.salt = random(16)
      owner.password = await passwordHash(data.password, owner.salt)
      owner.key = random(32)
    } else owner.verified = true
    delete owner[kind]
    if (!save()) return fail()
    if (reset) {
      fleet.put("gh_flow", null)
      endSessions(fleet, () => true)
      notify(owner, "security_alert", "Your password was reset. All browser sessions were signed out.")
    }
    return ok()
  }
  const mode = env.EMAIL ? "cloudflare" : "outbox"
  if (method === "GET" && path === "/api/capabilities") return Response.json(features)
  if (method === "GET" && path === "/api/email/status")
    return Response.json({ ...features, configured: !!env.EMAIL, mode, email: owner?.email ?? null,
      verified: !!owner?.verified, tested: owner?.tested ?? null })
  if (method === "POST" && path === "/api/email/event") {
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
  if (method === "POST" && path === "/api/email/test") {
    const to = address(data.to || owner?.email)
    if (!to) return fail()
    const sent = await send(env, to, "notification", "Your Blasto Core test email arrived.")
    if (!owner) return Response.json({ ok: sent, mode })
    owner.tested = !!env.EMAIL && sent
    return save() ? Response.json({ ok: sent, mode }) : fail(409)
  }
  if (path === "/api/notifications/email/preferences" && ["GET", "PUT"].includes(method)) {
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
  if ((method === "GET" && path === "/api/setup/walkthrough") ||
      (method === "POST" && path === "/api/setup/walkthrough/progress" && owner)) {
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
    const checks: Record<string, unknown> = { owner, storage: fleet.storageReady, email: env.EMAIL && owner?.tested,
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
