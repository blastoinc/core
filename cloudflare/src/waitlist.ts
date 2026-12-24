/** Owner waitlist review. Public joins still forward to Admin. */

import { address, configured, send, type MailEnv } from "./email"
import { t } from "./i18n"
import { normalizeLanguage, type Language } from "./languages"

export const PAGE_SIZE = 20
const MAX_PAGE = 100
const MAX_BULK = 100
const APPROVE = /^\/api\/waitlist\/([\w.-]+)\/approve$/

export type WaitlistEntry = {
  id: string
  name: string
  email: string
  company: string
  use_case: string
  language: Language
  source: string
  status: string
  created_at: string
  updated_at: string
}

type Store = { get(id: string): any, put(id: string, value: unknown): void }

const now = () => new Date().toISOString()

function rows(store: Store): WaitlistEntry[] {
  const saved = store.get("waitlist")
  return Array.isArray(saved) ? saved : []
}

export function record(store: Store, data: Record<string, unknown>, requestId: string) {
  const email = address(data.email)
  const name = typeof data.name === "string" ? data.name.trim() : ""
  if (!requestId || !email || !name) return null
  const list = rows(store)
  const stamp = now()
  const language = normalizeLanguage(typeof data.language === "string" ? data.language : null) ?? "en"
  let current = list.find(row => row.id === requestId)
    ?? list.find(row => row.email === email && row.status === "pending")
  const fields = {
    name, email, language, updated_at: stamp,
    company: typeof data.company === "string" ? data.company : current?.company ?? "",
    use_case: typeof data.use_case === "string" ? data.use_case : current?.use_case ?? "",
    source: typeof data.source === "string" ? data.source : current?.source ?? "",
  }
  if (current) {
    if (current.status !== "pending") return current
    Object.assign(current, fields, { id: requestId })
  } else {
    current = { id: requestId, status: "pending", created_at: stamp, ...fields }
    list.push(current)
  }
  store.put("waitlist", list)
  return current
}

function pageOf(url: URL) {
  const paginate = url.searchParams.has("page") || url.searchParams.has("limit")
  const page = Math.max(1, Number(url.searchParams.get("page") || 1))
  const limit = Number(url.searchParams.get("limit") || PAGE_SIZE)
  if (!Number.isInteger(page) || !Number.isInteger(limit) || limit < 1) throw Error("invalid pagination")
  return { paginate, page, limit: Math.min(limit, MAX_PAGE) }
}

export function listing(store: Store, url: URL) {
  let list = rows(store).slice().sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
  const status = url.searchParams.get("status")
  if (status) list = list.filter(row => row.status === status)
  const { paginate, page, limit } = pageOf(url)
  const total = list.length
  const size = paginate ? limit : Math.max(total, 1)
  const current = paginate ? page : 1
  const sliced = paginate ? list.slice((current - 1) * size, current * size) : list
  const pages = paginate ? Math.max(1, Math.ceil(total / size) || 1) : 1
  return {
    ok: true, requests: sliced, total, page: current, page_size: paginate ? size : total,
    total_pages: pages, has_next: current < pages, has_prev: current > 1,
  }
}

async function notify(env: MailEnv, store: Store, entry: WaitlistEntry, origin: string) {
  if (!await configured(env, store)) return "skipped"
  const lang = normalizeLanguage(entry.language) ?? "en"
  const message = t("waitlist_approved_email", lang, { name: entry.name || "", link: origin.replace(/\/+$/, "") + "/" })
  try {
    return await send(env, entry.email, "waitlist_approved", message, store) ? "sent" : "error"
  } catch {
    return "error"
  }
}

export async function approve(env: MailEnv, store: Store, id: string, origin: string) {
  const list = rows(store)
  const row = list.find(item => item.id === id)
  if (!row) return Response.json({ ok: false, error: "Not found" }, { status: 404 })
  if (row.status === "approved")
    return Response.json({ ok: true, request: row, email: "skipped", already_approved: true })
  if (row.status !== "pending") return Response.json({ ok: false, error: "Invalid input" }, { status: 409 })
  row.status = "approved"
  row.updated_at = now()
  store.put("waitlist", list)
  return Response.json({ ok: true, request: row, email: await notify(env, store, row, origin) })
}

export async function bulk(env: MailEnv, store: Store, data: Record<string, unknown>, origin: string) {
  const ids = data.ids
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BULK || ids.some(item => typeof item !== "string" || !item))
    return Response.json({ ok: false, error: "Invalid input" }, { status: 400 })
  const approved: string[] = [], already: string[] = [], failed: string[] = []
  let emails_sent = 0, email_errors = 0
  const seen = new Set<string>()
  for (const id of ids as string[]) {
    if (seen.has(id)) continue
    seen.add(id)
    const response = await approve(env, store, id, origin)
    const body = await response.json() as Record<string, any>
    if (response.status === 404 || response.status !== 200) failed.push(id)
    else if (body.already_approved) already.push(id)
    else {
      approved.push(id)
      if (body.email === "sent") emails_sent++
      else if (body.email === "error") email_errors++
    }
  }
  return Response.json({
    ok: true, approved, already_approved: already, skipped: already, failed,
    emails_sent, email_errors,
  })
}

export async function route(env: MailEnv, store: Store, method: string, url: URL, data: Record<string, any>) {
  const path = url.pathname
  if (method === "GET" && path === "/api/waitlist") {
    try {
      return Response.json(listing(store, url))
    } catch {
      return Response.json({ ok: false, error: "Invalid input" }, { status: 400 })
    }
  }
  if (method === "POST" && path === "/api/waitlist/bulk-approve") return bulk(env, store, data, url.origin)
  const match = path.match(APPROVE)
  if (method === "POST" && match) return approve(env, store, match[1], url.origin)
  return Response.json({ ok: false, error: "Not found" }, { status: 404 })
}
