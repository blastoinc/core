/** Short-lived, single-use QR login. Keep in sync with blasto_node/qr_login.py. */

import { profile } from "./access"
import { equal, hash, startSession, type Session } from "./auth"
import { ask, holds } from "./blasto-policy"
import type { Fleet } from "./fleet"
import { qrTokens, type Context } from "./idp"
import { svg } from "./qr_svg"
import { usersOf, type User } from "./rbac"

type Data = Record<string, any>
export const TTL_S = 180
const STORE = "qr_challenges"
const PUBLIC = new Set(["POST /api/auth/qr/create", "POST /api/auth/qr/redeem", "GET /api/auth/qr/status"])
const SIGNED = new Set(["POST /api/auth/qr/create", "POST /api/auth/qr/approve"])

export const handles = (method: string, path: string) => ask("qrRoute", method + " " + path) !== ""
export const isPublic = (method: string, path: string) => PUBLIC.has(method + " " + path)

const iso = (stamp: number) => new Date(stamp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
const coreUrl = (base: string) => (base || "").replace(/\/+$/, "")
const random = (size: number) => {
  const bytes = crypto.getRandomValues(new Uint8Array(size))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function prune(fleet: Fleet, now: number) {
  const live = Object.fromEntries(Object.entries<Data>(fleet.get(STORE) ?? {}).filter(([, item]) =>
    item.expires > now && !item.consumed))
  fleet.put(STORE, live)
  return live
}

function qrUri(base: string, mode: string, query: Record<string, string>) {
  const params = new URLSearchParams({ v: "1", core: coreUrl(base), mode, ...query })
  return "blasto://qr-login?" + params.toString()
}

function userOf(fleet: Fleet, user_id: string) {
  const found = usersOf(fleet)[user_id]
  return found?.active ? found : null
}

async function payload(c: Context, base: string, user: User, session: Session, surface: string) {
  const who = profile(c.fleet, user)
  const tokens = await qrTokens(c, user, session, surface)
  const url = coreUrl(base)
  return {
    baseUrl: url, coreUrl: url, email: who.email || "",
    displayName: who.display_name || who.username || who.email || "",
    avatarUrl: "", tokens,
  }
}

const json = (body: unknown, status = 200, cookie = "") =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...(cookie && { "Set-Cookie": cookie }) } })

export async function create(c: Context, data: Data, user: User | null, session: Session | null, now: number) {
  const mode = data?.mode
  if (!holds("qrMode", typeof mode === "string" ? mode : "")) return json({ error: "invalid_request" }, 400)
  prune(c.fleet, now)
  const ttl = Number(ask("qrTtl", "v1")) || TTL_S
  const challengeId = random(24), expires = now + ttl
  if (mode === "link") {
    if (!user) return json({}, 401)
    const code = random(32)
    c.fleet.put(STORE, { ...c.fleet.get(STORE), [challengeId]: {
      mode: "link", expires, user_id: user.id, code: await hash(code), core: coreUrl(c.origin),
      consumed: false, amr: session?.amr ?? ["qr"],
    } })
    const qrUriValue = qrUri(c.origin, "link", { code })
    return json({ challengeId, qrUri: qrUriValue, qrSvg: svg(qrUriValue), expiresAt: iso(expires) })
  }
  if (mode === "approve") {
    const pollToken = random(32)
    c.fleet.put(STORE, { ...c.fleet.get(STORE), [challengeId]: {
      mode: "approve", expires, poll: await hash(pollToken), core: coreUrl(c.origin), consumed: false, approved: false,
    } })
    const qrUriValue = qrUri(c.origin, "approve", { challenge: challengeId })
    return json({ challengeId, pollToken, qrUri: qrUriValue, qrSvg: svg(qrUriValue), expiresAt: iso(expires) })
  }
  return json({ error: "invalid_request" }, 400)
}

export async function redeem(c: Context, data: Data, now: number) {
  const code = data?.code
  if (typeof code !== "string" || !code) return json({ error: "invalid_request" }, 400)
  const hashed = await hash(code)
  const live = prune(c.fleet, now)
  const found = Object.entries(live).find(([, item]) => item.mode === "link" && equal(item.code, hashed))
  if (!found) return json({ error: "invalid_or_expired" }, 400)
  const [key, item] = found
  const user = userOf(c.fleet, item.user_id)
  const next = { ...live }
  delete next[key]
  c.fleet.put(STORE, next)
  if (!user) return json({ error: "invalid_or_expired" }, 400)
  const { session, cookie } = await startSession(c.fleet, user.id, item.amr ?? ["qr"])
  return json(await payload(c, item.core || c.origin, user, session, "mobile"), 200, cookie)
}

export async function approve(c: Context, data: Data, user: User | null, session: Session | null, now: number) {
  const challengeId = data?.challengeId
  if (!user) return json({}, 401)
  if (typeof challengeId !== "string" || !challengeId) return json({ error: "invalid_request" }, 400)
  const live = prune(c.fleet, now), item = live[challengeId]
  if (!item || item.mode !== "approve" || item.approved) return json({ error: "invalid_or_expired" }, 400)
  live[challengeId] = { ...item, approved: true, user_id: user.id, amr: session?.amr ?? ["qr"] }
  c.fleet.put(STORE, live)
  return json({ ok: true })
}

export async function status(c: Context, challengeId: string, poll: string, now: number) {
  if (!challengeId || !poll) return json({ error: "unauthorized" }, 401)
  const saved: Record<string, Data> = c.fleet.get(STORE) ?? {}
  const item = saved[challengeId]
  if (!item || item.mode !== "approve" || !equal(item.poll, await hash(poll))) return json({ error: "unauthorized" }, 401)
  if (item.consumed || item.expires <= now) {
    const { [challengeId]: _, ...rest } = saved
    c.fleet.put(STORE, rest)
    return json({ status: "expired" })
  }
  if (!item.approved) return json({ status: "pending" })
  const user = userOf(c.fleet, item.user_id)
  const { [challengeId]: _, ...rest } = saved
  c.fleet.put(STORE, rest)
  if (!user) return json({ status: "expired" })
  const { session, cookie } = await startSession(c.fleet, user.id, item.amr ?? ["qr"])
  return json({ status: "approved", ...await payload(c, item.core || c.origin, user, session, "web") }, 200, cookie)
}

export async function route(c: Context, request: Request, body: Data, user: User | null, session: Session | null) {
  const url = new URL(request.url), path = url.pathname, now = Math.floor(Date.now() / 1000)
  const action = ask("qrRoute", request.method + " " + path)
  if (action === "create") {
    if (body?.mode === "link" && !user) return json({}, 401)
    return create(c, body, user, session, now)
  }
  if (action === "redeem") return redeem(c, body, now)
  if (action === "approve") return approve(c, body, user, session, now)
  if (action === "status")
    return status(c, url.searchParams.get("challengeId") || "", request.headers.get("X-QR-Poll-Token") || "", now)
  return new Response(null, { status: 405 })
}
