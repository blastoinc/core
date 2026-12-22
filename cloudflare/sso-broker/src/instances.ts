import { random, digest } from "./keys"
import { check, required, type Data, type Store } from "./store"
import { validatePolicy } from "./policy"

export function https(value: string) {
  const url = new URL(required(value))
  check(url.protocol === "https:" && !url.username && !url.password && !url.hash &&
    /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) && !url.hostname.endsWith(".local"))
  return url
}

export function redirectAllowed(client: Data, uri: string) {
  if (!client.verified) return false
  const loop = uri.match(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/auth\/callback$/)
  if (loop) return +loop[1] > 0 && +loop[1] <= 65535 && client.redirect_uris.includes("http://127.0.0.1:*/auth/callback")
  return uri.startsWith("https://") && client.redirect_uris.includes(uri)
}

export async function register(db: Store, data: Data) {
  const origin = https(data.origin).origin
  check(data.origin === origin && Array.isArray(data.redirect_uris) && data.redirect_uris.length)
  for (const uri of data.redirect_uris) {
    if (uri === "http://127.0.0.1:*/auth/callback") continue
    check(https(uri).href === uri && !uri.includes("*") && https(uri).origin === origin && !uri.includes("?") && !uri.includes("#"))
  }
  if (data.logout_uri) check(https(data.logout_uri).origin === origin)
  const client_id = random(), client_secret = random(), verification = random()
  const client = { client_id, secret:await digest(client_secret), origin, org_id:required(data.org_id),
    instance_id:required(data.instance_id), verification, redirect_uris:data.redirect_uris,
    logout_uri:data.logout_uri, verified:false, providers:[], revision:random() }
  db.put("client:"+client_id,client)
  return { client_id, client_secret, verification }
}

export async function authenticate(db: Store, input: Data) {
  const secret = await digest(required(input.client_secret))
  const client = db.get("client:"+required(input.client_id))
  check(client && client.secret === secret)
  return client
}

export async function verifyDomain(db: Store, client: Data) {
  const response = await fetch(client.origin+"/.well-known/blasto-sso-verification", { redirect:"error" })
  check(response.ok && (await response.text()).trim() === client.verification)
  db.put("client:"+client.client_id, { ...db.get("client:"+client.client_id), verified:true })
}

export function configure(db: Store, client: Data, data: Data) {
  check(client.verified)
  validatePolicy(data)
  check((!data.instance_id || data.instance_id === client.instance_id) && (!data.org_id || data.org_id === client.org_id))
  const { providers, domains, provider_domains, require_mfa, members, refresh } = data
  const connections = data.connections ?? client.connections ?? {}
  check(typeof connections === "object" && !Array.isArray(connections))
  for (const name of providers) {
    if (/^(oidc|saml)(-|$)/.test(name)) check(connections[name])
    const app = connections[name]
    if (!app) continue
    if (name.startsWith("saml")) {
      check(app.metadata_xml || app.metadata_url || app.entity_id && app.sso_url && app.certs?.length)
      for (const url of [app.metadata_url, app.sso_url, app.slo_url]) if (url) https(url)
    } else {
      required(app.client_id)
      if (name.startsWith("oidc")) https(app.issuer)
      if (name === "apple") required(app.private_key)
      else required(app.client_secret)
    }
  }
  db.put("client:"+client.client_id, { ...client, providers, domains, provider_domains, require_mfa,
    members, refresh:refresh ?? client.refresh, connections, revision:random() })
}
