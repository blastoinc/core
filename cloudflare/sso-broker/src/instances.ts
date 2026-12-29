import { random, digest } from "./keys"
import { check, required, usable, type Data, type Store } from "./store"
import { validatePolicy } from "./validate"
import { allows, urlFacts } from "./blasto-policy"
import { callService } from "./services"

const loopback = "http://127.0.0.1:*/auth/callback"

export function https(value: string) {
  const url = new URL(required(value))
  check(allows("upstreamUrl",urlFacts(value)))
  return url
}

export function redirectAllowed(client: Data, uri: string) {
  return allows("redirectAllowed",{ uri, verified:!!client.verified, registered:client.redirect_uris.includes(uri),
    loopback:client.redirect_uris.includes(loopback) })
}

export async function register(db: Store, data: Data) {
  const origin = https(data.origin).origin
  check(data.origin === origin && Array.isArray(data.redirect_uris) && data.redirect_uris.length)
  for (const uri of data.redirect_uris) {
    const url = urlFacts(uri)
    check(allows("registerUri",{ uri, origin, url, exact:!!url && new URL(uri).href === uri }))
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
  const proof = await callService("page",{ url:client.origin+"/.well-known/blasto-sso-verification" })
  check(typeof proof === "string" && proof.trim() === client.verification)
  db.put("client:"+client.client_id, { ...db.get("client:"+client.client_id), verified:true })
}

export function configure(db: Store, client: Data, data: Data) {
  check(client.verified)
  validatePolicy(data,allows)
  check((!data.instance_id || data.instance_id === client.instance_id) && (!data.org_id || data.org_id === client.org_id))
  const { providers, domains, provider_domains, require_mfa, members, refresh } = data
  const connections = data.connections ?? client.connections ?? {}
  check(typeof connections === "object" && !Array.isArray(connections))
  for (const name of providers) {
    const app = connections[name]
    check(allows("connectionReady",{ name, configured:!!app, ...(app && { metadata:!!(app.metadata_xml || app.metadata_url),
      entity:!!app.entity_id, sso:!!app.sso_url, certs:!!app.certs?.length, client_id:usable(app.client_id),
      client_secret:usable(app.client_secret), private_key:usable(app.private_key) }) }))
    if (!app) continue
    if (name.startsWith("saml")) {
      for (const url of [app.metadata_url, app.sso_url, app.slo_url]) if (url) https(url)
    } else if (name.startsWith("oidc")) https(app.issuer)
  }
  db.put("client:"+client.client_id, { ...client, providers, domains, provider_domains, require_mfa,
    members, refresh:refresh ?? client.refresh, connections, revision:random() })
}
