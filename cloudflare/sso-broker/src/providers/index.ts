import { appleSecret, digest, issuer, verifyJWT } from "../keys"
import { check, now, required, type Data } from "../store"
import { https } from "../instances"
import { identity, social } from "../policy"
import { allows } from "../blasto-policy"
import { callService } from "../services"

export type Env = { APPS?: string; ADMIN_TOKEN?: string; SAML?: Fetcher }
const oidc: Record<string,string> = {
  google:"https://accounts.google.com", microsoft:"https://login.microsoftonline.com/common/v2.0",
  apple:"https://appleid.apple.com", linkedin:"https://www.linkedin.com/oauth",
  gitlab:"https://gitlab.com", slack:"https://slack.com",
}
const oauth: Record<string,string[]> = {
  github:["https://github.com/login/oauth/authorize","https://github.com/login/oauth/access_token",
    "https://api.github.com/user","read:user user:email"],
  facebook:["https://www.facebook.com/dialog/oauth","https://graph.facebook.com/oauth/access_token",
    "https://graph.facebook.com/me?fields=id,email","email public_profile"],
  discord:["https://discord.com/oauth2/authorize","https://discord.com/api/oauth2/token",
    "https://discord.com/api/users/@me","identify email"],
  bitbucket:["https://bitbucket.org/site/oauth2/authorize","https://bitbucket.org/site/oauth2/access_token",
    "https://api.bitbucket.org/2.0/user",""],
  x:["https://x.com/i/oauth2/authorize","https://api.x.com/2/oauth2/token",
    "https://api.x.com/2/users/me","tweet.read users.read"],
  instagram:["https://www.instagram.com/oauth/authorize","https://api.instagram.com/oauth/access_token",
    "https://graph.instagram.com/me?fields=user_id,username","instagram_business_basic"],
  tiktok:["https://www.tiktok.com/v2/auth/authorize/","https://open.tiktokapis.com/v2/oauth/token/",
    "https://open.tiktokapis.com/v2/user/info/?fields=open_id","user.info.basic"],
}

export function appFor(env: Env, c: Data, name: string): Data {
  check(c.providers.includes(name))
  const custom = c.connections?.[name]
  const app = custom ?? JSON.parse(env.APPS ?? "{}")[name]
  check(app && (social.includes(name) || custom))
  return app
}

// Separate customer-controlled credentials from shared provider identities and sessions.
export function connection(env: Env, c: Data, name: string) {
  const app = appFor(env,c,name)
  const trust = name.startsWith("saml") ?
    [app.entity_id,app.metadata_url,app.metadata_xml,app.sso_url,app.certs] : [app.client_id,app.issuer,app.tenant]
  return digest(JSON.stringify([name,c.connections?.[name] ? c.org_id : null,trust]))
}

const json = (url: string) => callService("document",{ url:https(url).href }) as Promise<Data>

// The answer holds the tokens themselves. A Blasto program never receives a token, so this one call stays here.
async function exchange(url: string, init: RequestInit) {
  const response = await fetch(https(url).href, { ...init, method:"POST", redirect:"error", signal:AbortSignal.timeout(10000) })
  check(response.ok)
  return response.json<Data>()
}

async function endpoints(name: string, app: Data): Promise<Data> {
  if (oauth[name]) {
    const [authorization_endpoint, token_endpoint, profile, scope] = oauth[name]
    return { authorization_endpoint, token_endpoint, profile, scope, issuer:new URL(profile).origin }
  }
  let base = oidc[name] ?? required(app.issuer)
  if (name === "microsoft" && app.tenant) {
    check(/^[\w.-]+$/.test(app.tenant))
    base = base.replace("/common/", "/"+app.tenant+"/")
  }
  const metadata = await json(base.replace(/\/$/,"")+"/.well-known/openid-configuration")
  if (name.startsWith("oidc")) check(metadata.issuer === base)
  const scope = app.scopes ?? (name === "apple" ? "name email" : "openid profile email")
  return { ...metadata, scope }
}

const callback = (name: string) => issuer+"/callback/"+name
const pkce = (name: string) => ["google","microsoft","gitlab","x","github"].includes(name) || name.startsWith("oidc")

export async function start(name: string, app: Data, flow: Data) {
  const meta = await endpoints(name,app)
  const url = https(meta.authorization_endpoint)
  const params = url.searchParams
  params.set(name === "tiktok" ? "client_key" : "client_id",required(app.client_id))
  params.set("redirect_uri",callback(name))
  params.set("response_type","code")
  params.set("state",flow.state)
  if (meta.scope) params.set("scope",meta.scope)
  if (!oauth[name]) {
    params.set("nonce",flow.nonce)
    if (flow.q.prompt === "login" && name !== "apple")
      params.set("prompt",name === "google" ? "select_account" : "login")
  }
  if (name === "apple") params.set("response_mode","form_post")
  if (pkce(name)) {
    params.set("code_challenge",await digest(flow.verifier))
    params.set("code_challenge_method","S256")
  }
  return url.href
}

async function profile(name: string, meta: Data, token: string) {
  const read = (url: string) => callService("profile",{ url:https(url).href },{ ACCESS_TOKEN:required(token) }) as Promise<Data>
  const user = await read(meta.profile)
  if (name === "github" || name === "bitbucket") {
    const github = name === "github"
    const emails = await read(meta.profile+"/emails")
    const primary = (github ? emails : emails.values).find((v: Data)=>github ? v.primary : v.is_primary)
    return { sub:github ? required(user.id?.toString()) : user.uuid, email:primary?.email,
      email_verified:github ? primary?.verified : primary?.is_confirmed }
  }
  if (name === "tiktok") return { sub:user.data.user.open_id }
  if (name === "instagram") return { sub:user.user_id || user.id }
  if (name === "x") return { sub:user.data.id }
  return { sub:user.id, email:user.email, email_verified:name === "discord" && user.verified }
}

export async function finish(name: string, app: Data, flow: Data, code: string) {
  const meta = await endpoints(name,app)
  const headers = new Headers({ Accept:"application/json", "User-Agent":"Blasto" })
  const form = new URLSearchParams({ grant_type:"authorization_code", code:required(code), redirect_uri:callback(name) })
  const secret = name === "apple" ? await appleSecret(app) : required(app.client_secret)
  if (["x","bitbucket"].includes(name) || app.auth_method === "client_secret_basic")
    headers.set("Authorization","Basic "+btoa(app.client_id+":"+secret))
  else {
    form.set(name === "tiktok" ? "client_key" : "client_id",app.client_id)
    form.set("client_secret",secret)
  }
  if (pkce(name)) form.set("code_verifier",flow.verifier)
  const body = name === "instagram" ? new FormData() : form
  if (body !== form) for (const [field,value] of form) body.set(field,value)
  const tokens = await exchange(meta.token_endpoint,{ headers, body })
  if (oauth[name]) return identity(name,meta.issuer,await profile(name,meta,tokens.access_token))
  const { claims:p } = await verifyJWT(tokens.id_token,async ()=>(await json(meta.jwks_uri)).keys,allows,true)
  check(allows("upstreamClaims",{ idp:name, issuer:meta.issuer, client_id:app.client_id, expected_nonce:flow.nonce, now:now(),
    iss:p.iss, aud:Array.isArray(p.aud) ? p.aud : [p.aud], azp:p.azp, nonce:p.nonce, iat:p.iat, tid:p.tid }))
  if (name.startsWith("oidc") && app.group_claim) p.groups = p[required(app.group_claim)]
  return identity(name,p.iss,p)
}
