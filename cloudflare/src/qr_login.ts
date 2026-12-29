/** Short-lived, single-use QR login. Keep in sync with blasto_node/qr_login.py. */

import { profile, type Access } from "./access"
import { equal, hash, startSession, type Session } from "./auth"
import { ask, decide, holds } from "./blasto-policy"
import type { Fleet } from "./fleet"
import { qrTokens, type Context } from "./idp"
import { svg } from "./qr_svg"
import { usersOf, type User } from "./rbac"

type Data = Record<string, any>
export const TTL_S = 180
const STORE = "qr_challenges"
const PUBLIC = new Set(["POST /api/auth/qr/create", "POST /api/auth/qr/redeem", "GET /api/auth/qr/status"])

export const handles = (method: string, path: string) => ask("qrRoute", method + " " + path) !== ""
export const isPublic = (method: string, path: string) => PUBLIC.has(method + " " + path)

const iso = (stamp: number) => new Date(stamp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
const coreUrl = (base: string) => (base || "").replace(/\/+$/, "")
const random = (size: number) => {
  const bytes = crypto.getRandomValues(new Uint8Array(size))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
const clientOf = (data: Data | null, url?: URL) => {
  const value = data?.clientId || data?.client_id || url?.searchParams.get("clientId") || url?.searchParams.get("client_id") || ""
  return typeof value === "string" ? value : ""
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

function provenAmr(access: Access, user: User | null, session: Session | null, verified: string) {
  const amr = [...(session?.amr ?? ["qr"])]
  if (user && access.status(user, verified).verified && !amr.includes("mfa")) amr.push("mfa")
  return amr
}

async function payload(c: Context, base: string, user: User, session: Session, surface: string, client_id: string) {
  const who = profile(c.fleet, user)
  const tokens = await qrTokens(c, user, session, surface, client_id)
  const url = coreUrl(base)
  return {
    baseUrl: url, coreUrl: url, email: who.email || "",
    displayName: who.display_name || who.username || who.email || "",
    avatarUrl: "", tokens,
  }
}

const json = (body: unknown, status = 200, cookie = "") =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...(cookie && { "Set-Cookie": cookie }) } })

export async function create(c: Context, data: Data, user: User | null, session: Session | null, verified: string, now: number) {
  const mode = typeof data?.mode === "string" ? data.mode : ""
  const decision = decide("qrCreate", { mode, signed: !!user })
  if (decision === "401") return json({}, 401)
  if (decision !== "ok" || !holds("qrMode", mode)) return json({ error: "invalid_request" }, 400)
  prune(c.fleet, now)
  const ttl = Number(ask("qrTtl", "v1")) || TTL_S
  const challengeId = random(24), expires = now + ttl
  if (mode === "link") {
    const code = random(32), hashed = await hash(code)
    // Read the saved codes after hashing, so a code redeemed meanwhile stays used.
    c.fleet.put(STORE, { ...c.fleet.get(STORE), [challengeId]: {
      mode: "link", expires, user_id: user!.id, code: hashed, core: coreUrl(c.origin),
      consumed: false, amr: provenAmr(c.access, user, session, verified),
    } })
    const qrUriValue = qrUri(c.origin, "link", { code })
    return json({ challengeId, qrUri: qrUriValue, qrSvg: svg(qrUriValue), expiresAt: iso(expires) })
  }
  const pollToken = random(32), poll = await hash(pollToken)
  c.fleet.put(STORE, { ...c.fleet.get(STORE), [challengeId]: {
    mode: "approve", expires, poll, core: coreUrl(c.origin), consumed: false, approved: false,
  } })
  const qrUriValue = qrUri(c.origin, "approve", { challenge: challengeId })
  return json({ challengeId, pollToken, qrUri: qrUriValue, qrSvg: svg(qrUriValue), expiresAt: iso(expires) })
}

export async function redeem(c: Context, data: Data, now: number) {
  const code = data?.code
  const present = typeof code === "string" && !!code
  const hashed = present ? await hash(code) : ""
  const live = prune(c.fleet, now)
  const found = present ? Object.entries(live).find(([, item]) => item.mode === "link" && equal(item.code, hashed)) : undefined
  const item = found?.[1]
  const user = item ? userOf(c.fleet, item.user_id) : null
  const decision = decide("qrRedeem", {
    present, match: !!found, mode: item?.mode || "", expired: !item || item.expires <= now,
    consumed: !!item?.consumed, active: !!user,
  })
  if (decision === "400") return json({ error: "invalid_request" }, 400)
  if (decision !== "ok" || !found || !user) return json({ error: "invalid_or_expired" }, 400)
  const challenge = found[1]
  const next = { ...live }
  delete next[found[0]]
  c.fleet.guardAuthFlow(STORE, found[0])
  c.fleet.put(STORE, next)
  const { session, cookie } = await startSession(c.fleet, user.id, challenge.amr ?? ["qr"])
  return json(await payload(c, challenge.core || c.origin, user, session, "mobile", clientOf(data)), 200, cookie)
}

export async function approve(c: Context, data: Data, user: User | null, session: Session | null, verified: string, now: number) {
  const challengeId = data?.challengeId
  const present = typeof challengeId === "string" && !!challengeId
  const live = prune(c.fleet, now), item = present ? live[challengeId] : null
  const decision = decide("qrApprove", {
    signed: !!user, present, found: !!item, mode: item?.mode || "", expired: !item || item.expires <= now,
    consumed: !!item?.consumed, approved: !!item?.approved,
  })
  if (decision === "401") return json({}, 401)
  if (decision === "400") return json({ error: "invalid_request" }, 400)
  if (decision !== "ok" || !item || !user) return json({ error: "invalid_or_expired" }, 400)
  live[challengeId] = { ...item, approved: true, user_id: user.id, amr: provenAmr(c.access, user, session, verified) }
  c.fleet.put(STORE, live)
  return json({ ok: true })
}

export async function status(c: Context, challengeId: string, poll: string, now: number, client_id: string) {
  const hashed = poll ? await hash(poll) : ""
  const saved: Record<string, Data> = c.fleet.get(STORE) ?? {}
  const item = challengeId ? saved[challengeId] : null
  const user = item?.user_id ? userOf(c.fleet, item.user_id) : null
  const decision = decide("qrStatus", {
    challenge: !!challengeId, poll: !!poll, found: !!item, mode: item?.mode || "",
    match: !!item && equal(item.poll, hashed), consumed: !!item?.consumed, expired: !!item && item.expires <= now,
    approved: !!item?.approved, active: !!user,
  })
  if (decision === "401") return json({ error: "unauthorized" }, 401)
  if (decision === "expired") {
    if (challengeId) {
      const { [challengeId]: _, ...rest } = saved
      c.fleet.put(STORE, rest)
    }
    return json({ status: "expired" })
  }
  if (decision === "pending") return json({ status: "pending" })
  if (decision !== "approved" || !item || !user) return json({ error: "unauthorized" }, 401)
  const { [challengeId]: _, ...rest } = saved
  c.fleet.guardAuthFlow(STORE, challengeId)
  c.fleet.put(STORE, rest)
  const { session, cookie } = await startSession(c.fleet, user.id, item.amr ?? ["qr"])
  return json({ status: "approved", ...await payload(c, item.core || c.origin, user, session, "web", client_id) }, 200, cookie)
}

export async function route(c: Context, request: Request, body: Data, user: User | null, session: Session | null, verified = "") {
  const url = new URL(request.url), path = url.pathname, now = Math.floor(Date.now() / 1000)
  const action = ask("qrRoute", request.method + " " + path)
  if (action === "create") return create(c, body, user, session, verified, now)
  if (action === "redeem") return redeem(c, body, now)
  if (action === "approve") return approve(c, body, user, session, verified, now)
  if (action === "status")
    return status(c, url.searchParams.get("challengeId") || "", request.headers.get("X-QR-Poll-Token") || "", now, clientOf(null, url))
  return new Response(null, { status: 405 })
}
