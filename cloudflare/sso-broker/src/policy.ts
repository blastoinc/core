import { bytes, b64, random } from "./keys"
import { check, required, type Data, type Store } from "./store"

export const social = ["google","microsoft","apple","facebook","linkedin","github","gitlab","bitbucket",
  "slack","discord","x","instagram","tiktok"]
export const unsupported = ["origin"]
export const linkOnly = ["x","instagram","tiktok"]
const list = (values: unknown) => Array.isArray(values) && values.every(v=>typeof v === "string" && v.length)
export function validatePolicy(p: Data) {
  check(list(p.providers) && p.providers.length && list(p.domains ?? []) && list(p.members ?? []))
  check(!p.provider_domains || typeof p.provider_domains === "object" && !Array.isArray(p.provider_domains))
  for (const domains of Object.values(p.provider_domains ?? {})) check(list(domains))
  for (const name of p.providers) {
    check(/^[a-z][a-z0-9_-]{0,50}$/.test(name) && !unsupported.includes(name) && !(name in Object.prototype))
    if (!social.includes(name)) check(/^(oidc|saml)(-|$)/.test(name))
    check(list(p.provider_domains?.[name] ?? []))
  }
}

export function realm(p: Data, email: string) {
  const domain = email.toLowerCase().split("@").pop()
  const found = p.providers.filter((name: string)=>p.provider_domains?.[name]?.includes(domain))
  check(found.length === 1)
  return found[0]
}

export function identity(idp: string, upstream_iss: string, profile: Data) {
  const email = linkOnly.includes(idp) ? "" : String(profile.email || "").trim().toLowerCase()
  check(!email || /^[^\s@]+@[^\s@]+$/.test(email))
  const domain = email.split("@")[1] ?? ""
  const truth = (value: unknown) => value === true || value === "true"
  const verified = !!email && (truth(profile.email_verified) || idp === "microsoft" && truth(profile.xms_edov))
  const authority = idp === "google" && (domain === "gmail.com" || domain === profile.hd) ||
    idp === "microsoft" && (truth(profile.xms_edov) || ["outlook.com","hotmail.com","live.com"].includes(domain)) ||
    idp === "apple" && ["icloud.com","me.com","mac.com","privaterelay.appleid.com"].includes(domain)
  const strings = (v: unknown) => list(v) ? v : []
  return { idp, upstream_iss: required(upstream_iss), upstream_sub: required(profile.sub), domain, hd:profile.hd,
    email, email_verified: verified, email_authoritative: verified && authority, groups:strings(profile.groups),
    amr:strings(profile.amr) }
}

export function enforce(p: Data, user: Data) {
  check(p.providers.includes(user.idp) && (!p.require_mfa || user.amr.includes("mfa")))
  for (const domains of [p.domains, p.provider_domains?.[user.idp]])
    if (domains?.length) check(user.email_verified && domains.includes(user.domain))
  if (p.members?.length) check(p.members.includes(user.sub))
}

export async function pairwise(db: Store, org: string, user: Data, connection: string) {
  let seed = db.get("pairwise")?.seed
  if (!seed) {
    seed = random()
    db.put("pairwise",{ seed })
  }
  const key = await crypto.subtle.importKey("raw",bytes(seed),{ name:"HMAC", hash:"SHA-256" },false,["sign"])
  return b64(await crypto.subtle.sign("HMAC", key,
    bytes(JSON.stringify([org, user.idp, connection, user.upstream_iss, user.upstream_sub]))))
}
