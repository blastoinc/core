import { bytes, b64, random } from "./keys"
import { check, required, type Data, type Store } from "./store"
import { allows, verdict } from "./blasto-policy"

export const social = ["google","microsoft","apple","facebook","linkedin","github","gitlab","bitbucket",
  "slack","discord","x","instagram","tiktok"]
export const linkOnly = ["x","instagram","tiktok"]
const list = (values: unknown) => Array.isArray(values) && values.every(v=>typeof v === "string" && v.length)
export function realm(p: Data, email: string) {
  const domain = email.toLowerCase().split("@").pop()
  const found = p.providers.filter((name: string)=>p.provider_domains?.[name]?.includes(domain))
  check(found.length === 1)
  return found[0]
}

export function identity(idp: string, upstream_iss: string, profile: Data) {
  const { email_verified, xms_edov, hd } = profile
  const raw = String(profile.email || "").trim().toLowerCase()
  const trust = verdict<{ valid: boolean; email: boolean; verified: boolean; authoritative: boolean }>("identityAuthority",
    { idp, email:raw, email_verified, xms_edov, hd })
  check(trust.valid)
  const email = trust.email ? raw : "", domain = email.split("@")[1] ?? ""
  const strings = (v: unknown) => list(v) ? v : []
  return { idp, upstream_iss: required(upstream_iss), upstream_sub: required(profile.sub), domain, hd:profile.hd,
    email, email_verified: trust.verified, email_authoritative: trust.authoritative, groups:strings(profile.groups),
    amr:strings(profile.amr) }
}

export function enforce(p: Data, user: Data) {
  const owned = p.provider_domains?.[user.idp]
  check(allows("admission",{ provider:p.providers.includes(user.idp), require_mfa:!!p.require_mfa, mfa:user.amr.includes("mfa"),
    email_verified:!!user.email_verified, domains:!!p.domains?.length, domain_listed:!!p.domains?.includes(user.domain),
    provider_domains:!!owned?.length, provider_domain_listed:!!owned?.includes(user.domain),
    members:!!p.members?.length, member:!!p.members?.includes(user.sub) }))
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
