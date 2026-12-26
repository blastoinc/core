/** Owner waitlist review. Public joins stay here unless the operator configured an Admin. */

import { address, configured, send, type MailEnv } from "./email"
import { allows, ask, decide } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { t } from "./i18n"
import { normalizeLanguage, type Language } from "./languages"

export const PAGE_SIZE = 20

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

interface Page {
  page: number
  page_size: number
  total_pages: number
  has_next: boolean
  has_prev: boolean
}

function pageOf(url: URL, total: number): Page {
  const params = url.searchParams
  const page = decide("waitlistPage", { paginate: params.has("page") || params.has("limit"), total,
    page: Number(params.get("page") || 1), limit: Number(params.get("limit") || PAGE_SIZE) })
  if (!page) throw Error("invalid pagination")
  return JSON.parse(page)
}

export function listing(store: Store, url: URL) {
  let list = rows(store).slice().sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
  const status = url.searchParams.get("status")
  if (status) list = list.filter(row => row.status === status)
  const total = list.length, { page, page_size, ...rest } = pageOf(url, total)
  return { ok: true, requests: list.slice((page - 1) * page_size, page * page_size), total, page, page_size, ...rest }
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
  const decision = decide("waitlistApproval", { found: !!row, status: row?.status })
  if (!row) return Response.json({ ok: false, error: "Not found" }, { status: 404 })
  if (decision === "already")
    return Response.json({ ok: true, request: row, email: "skipped", already_approved: true })
  if (decision !== "approve") return Response.json({ ok: false, error: "Invalid input" }, { status: 409 })
  row.status = "approved"
  row.updated_at = now()
  store.put("waitlist", list)
  return Response.json({ ok: true, request: row, email: await notify(env, store, row, origin) })
}

export function remove(store: Store, id: string) {
  const list = rows(store)
  if (decide("waitlistDeletion", { found: list.some(row => row.id === id) }) !== "delete")
    return Response.json({ ok: false, error: "Not found" }, { status: 404 })
  store.put("waitlist", list.filter(row => row.id !== id))
  return Response.json({ ok: true, id })
}

export async function bulk(env: MailEnv, store: Store, data: Record<string, unknown>, origin: string) {
  const ids = data.ids
  if (!allows("waitlistIds", { ids }))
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
  const [action, id] = ask("waitlistRoute", method + " " + url.pathname).split(" ")
  if (action === "list") {
    try {
      return Response.json(listing(store, url))
    } catch (e) {
      // A policy runtime failure is a service failure, not invalid pagination.
      if (isBlastoRuntimeError(e)) throw e
      return Response.json({ ok: false, error: "Invalid input" }, { status: 400 })
    }
  }
  if (action === "bulk") return bulk(env, store, data, url.origin)
  if (action === "approve") return approve(env, store, id, url.origin)
  if (action === "delete") return remove(store, id)
  return Response.json({ ok: false, error: "Not found" }, { status: 404 })
}
