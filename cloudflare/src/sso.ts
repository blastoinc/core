// Keep the local account and session rules in sync with blasto_node/sso.py.
import type { Access, Caller } from "./access"
import { clearSession, cookie, equal, SESSION_COOKIE, sessionCookie, setCookie } from "./auth"
import type { Fleet } from "./fleet"
import { saveUser } from "./rbac"
import { digest, issuer, random, verifyJWT } from "../sso-broker/src/keys"
import { check, now, required, type Data } from "../sso-broker/src/store"
import { validatePolicy } from "../sso-broker/src/policy"

export const prefix = "/api/auth/sso/", adminPath = "/api/admin/sso/config"
const event = "http://schemas.openid.net/event/backchannel-logout"
export const defaults: Data = {
  sso_broker_enabled:false, client_id:"", instance_id:"", org_id:"", providers:[], domains:[], members:[],
  provider_domains:{}, require_mfa:false, sso_only:false, matching:"strict_link_only", provisioning:"invited_only",
  default_role:"viewer", group_role_mapping:{}, native_redirects:[],
}
const headers = { "Cache-Control":"no-store", "Referrer-Policy":"no-referrer" }
const json = (data: Data, cookie?: string) => Response.json(data,{ headers:{ ...headers, ...(cookie && {"Set-Cookie":cookie}) } })
const redirect = (Location: string, cookie?: string) => new Response(null,{ status:302,
  headers:{ ...headers, Location, ...(cookie && { "Set-Cookie":cookie }) } })

async function broker(path: string, body?: string | URLSearchParams) {
  const result = await fetch(issuer+path,{ redirect:"error", signal:AbortSignal.timeout(8000),
    ...(body && { method:"POST", body }), ...(typeof body === "string" && { headers:{ "Content-Type":"application/json" } }) })
  check(result.ok)
  return result.json<Data>()
}

async function discovery() {
  const meta = await broker("/.well-known/openid-configuration")
  check(meta.issuer === issuer && meta.jwks_uri === issuer+"/.well-known/jwks.json" &&
    meta.token_endpoint === issuer+"/token" && meta.authorization_endpoint === issuer+"/authorize")
  return meta
}

let cached: Data[] = [], expires = 0, retry = 0
async function keys(kid: string) {
  if (expires <= now() || !cached.some(k=>k.kid === kid)) {
    check(retry <= now())
    retry = now()+10
    await discovery()
    cached = (await broker("/.well-known/jwks.json")).keys
    expires = now()+600
  }
  return cached
}

export async function verify(token: string, c: Data, nonce: string | null, getKeys = keys) {
  const { header, claims:p } = await verifyJWT(token,getKeys)
  check(p.iss === issuer && p.aud === c.client_id && p.azp === c.client_id && p.instance_id === c.instance_id &&
    p.org_id === c.org_id && p.iat >= now()-330 && p.exp <= p.iat+300 && required(p.sid))
  if (nonce === null) {
    check(header.typ === "logout+jwt" && p.jti && !("nonce" in p) && JSON.stringify(p.events) === JSON.stringify({ [event]:{} }))
  } else {
    check((header.typ ?? "JWT") === "JWT" && nonce && p.nonce === nonce && !("events" in p))
    for (const key of ["sub","idp","upstream_iss","upstream_sub"]) required(p[key])
  }
  return p
}

export async function configure(old: Data, data: Data) {
  const c: Data = { ...defaults, ...old, revision:random() }
  for (const k of Object.keys(defaults)) if (Object.hasOwn(data,k)) c[k] = data[k]
  if (data.client_secret) c.client_secret = required(data.client_secret)
  if (data.break_glass) {
    check(required(data.break_glass).length >= 24)
    c.recovery = await digest(data.break_glass)
  }
  for (const k of ["sso_broker_enabled","require_mfa","sso_only"]) check(typeof c[k] === "boolean")
  check(["strict_link_only","verified_email"].includes(c.matching) && ["invited_only","jit"].includes(c.provisioning))
  check(c.group_role_mapping && !Array.isArray(c.group_role_mapping) && typeof c.group_role_mapping === "object")
  for (const role of [c.default_role,...Object.values<string>(c.group_role_mapping)]) check(["admin","member","viewer"].includes(role))
  check(c.provider_domains && !Array.isArray(c.provider_domains) && typeof c.provider_domains === "object")
  for (const values of [c.native_redirects,c.providers,c.domains,c.members,...Object.values(c.provider_domains)])
    check(Array.isArray(values) && values.every(v=>typeof v === "string" && v))
  for (const uri of c.native_redirects)
    check(uri === "http://127.0.0.1:*/auth/callback" || /^blasto-[a-z]+:\/\/auth\/callback$/.test(uri))
  if (c.sso_broker_enabled) {
    validatePolicy(c)
    const { client_id, client_secret, providers, domains, provider_domains, members, require_mfa } = c
    check(required(client_id) && required(client_secret) && required(c.org_id) && required(c.instance_id) &&
      (!c.sso_only || c.recovery))
    check((await broker("/policy",JSON.stringify({ client_id, client_secret, instance_id:c.instance_id, org_id:c.org_id, providers, domains, provider_domains,
      members, require_mfa, connections:data.connections }))).ok)
  }
  return c
}

export async function passwordAllowed(c: Data | null, data: Data) {
  return !c?.sso_broker_enabled || !c.sso_only || equal(await digest(String(data.break_glass ?? "")),c.recovery)
}

export function match(fleet: Fleet, access: Access, c: Data, p: Data, explicit?: string) {
  const { idp, upstream_iss, upstream_sub } = p
  check(c.providers.includes(idp) && (!c.require_mfa || (p.amr ?? []).includes("mfa")))
  check(!c.members.length || c.members.includes(p.sub))
  const email = (p.email || "").toLowerCase().trim(), verified = !!email && p.email_verified === true
  for (const domains of [c.domains,c.provider_domains[idp]])
    if (domains?.length) check(verified && email.split("@").length === 2 && domains.includes(email.split("@")[1]))
  const users = access.users(), links: Data = fleet.get("sso_links") ?? {}, tenants = fleet.ssoTenants()
  const key = issuer+"|"+p.sub, linked = links[key]?.user
  check(!linked || !explicit || linked === explicit)
  let uid = linked || explicit
  const matches = new Set<string>()
  if (email) {
    for (const source of [users,tenants.users])
      for (const [id,user] of Object.entries<Data>(source)) if (user.email?.toLowerCase() === email) matches.add(id)
    if (fleet.get("owner")?.email?.toLowerCase() === email) matches.add("owner")
  }
  check(matches.size <= 1 && (!uid || !matches.size || matches.has(uid)))
  const authoritative = verified && p.email_authoritative === true && ["google","microsoft","apple"].includes(idp)
  const auto = c.matching === "verified_email" && authoritative
  if (!uid && matches.size) {
    uid = [...matches][0]
    check(auto && users[uid]?.core_role !== "owner" && !Object.values(links).some(v=>v.user === uid))
  }
  if (!uid) {
    const invited = auto && Object.values<Data>(tenants.shares).some(shares=>Object.hasOwn(shares,"\0"+email))
    check((invited || c.provisioning === "jit") && !["x","instagram","tiktok"].includes(idp))
    uid = "sso-"+crypto.randomUUID()
    const role = Object.entries<string>(c.group_role_mapping).find(([group])=>(p.groups ?? []).includes(group))?.[1] ?? c.default_role
    saveUser(users,uid,{ username:uid, email:authoritative ? email : null, core_role:role },{},new Date().toISOString())
    tenants.provision({ user_id:uid, ...(auto && {email}) })
    fleet.put("users",users)
  }
  check(users[uid]?.active)
  links[key] = { user:uid, idp, upstream_iss, upstream_sub }
  fleet.put("sso_links",links)
  return uid as string
}

function live(fleet: Fleet, name: string): Data {
  return Object.fromEntries(Object.entries<Data>(fleet.get(name) ?? {}).filter(([,v])=>v.expires > now()))
}

export async function identify(fleet: Fleet, access: Access, token?: string): Promise<Caller | null> {
  if (!token?.startsWith("sso.") || !fleet.get("sso")?.sso_broker_enabled) return null
  const key = await digest(token)
  const item = fleet.get("sso_sessions")?.[key]
  if (!item || item.expires <= now() || item.key !== await digest(fleet.get("owner").key)) return null
  const user = access.users()[item.user]
  return user?.active ? { user, kind:"session" } : null
}

export async function clear(fleet: Fleet, request: Request) {
  const auth = request.headers.get("Authorization")
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : sessionCookie(request)
  if (!token?.startsWith("sso.") || !fleet.get("sso")?.sso_broker_enabled) return
  const key = await digest(token), sessions = live(fleet,"sso_sessions")
  delete sessions[key]
  fleet.put("sso_sessions",sessions)
}

function flag(error?: string) {
  return error === "access_denied" || error === "consent_required" ? "denied" :
    error === "login_required" ? "login_required" : "error"
}

function back(pending: Data | undefined, error?: string) {
  const status = flag(error)
  if (pending?.native) return pending.native.uri+"?"+new URLSearchParams({ error:status === "denied" ? "access_denied" : status, state:pending.native.state })
  if (pending?.next) return pending.next+(pending.next.includes("?") ? "&" : "?")+"sso="+status
  return "/?sso="+status
}

function handoff(c: Data, q: Data, origin: string) {
  const uri = q.native_redirect
  if (!uri) return
  const loop = uri.match(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/auth\/callback$/)
  check(uri === origin+"/auth/callback" || c.native_redirects.includes(uri) && !uri.includes("*") ||
    loop && +loop[1] > 0 && +loop[1] <= 65535 && c.native_redirects.includes("http://127.0.0.1:*/auth/callback"))
  check(q.native_state && /^[\w-]{43}$/.test(q.native_challenge))
  return { uri, state:q.native_state, challenge:q.native_challenge }
}

export async function route(fleet: Fleet, access: Access, request: Request, caller: Caller | null, error: string) {
  const url = new URL(request.url), path = url.pathname, action = path.slice(prefix.length)
  const post = request.method === "POST", get = request.method === "GET"
  let c: Data = { ...defaults, ...fleet.get("sso") }
  const enabled = c.sso_broker_enabled
  let pending: Data | undefined
  try {
    if (path === adminPath) {
      check(caller?.user.core_role === "owner" && fleet.get("owner"))
      if (request.method === "PUT") {
        const next = await configure(c,await request.json<Data>())
        check(c.revision === fleet.get("sso")?.revision)
        fleet.put("sso",c = next)
        fleet.put("sso_flows",{})
        fleet.put("sso_handoffs",{})
        if (!c.sso_broker_enabled) fleet.put("sso_sessions",{})
      } else check(get)
      return json(Object.fromEntries(Object.keys(defaults).map(k=>[k,c[k]])))
    }
    if (get && action === "providers") return json({ sso_broker_enabled:enabled, providers:enabled ? c.providers : [],
      sso_only:enabled && c.sso_only })
    if (!enabled) return Response.json({ error,code:"sso_error" },{ status:404, headers })
    if (post && action === "logout") {
      check(caller)
      await clear(fleet,request)
      return clearSession(json({ ok:true, logout_url:issuer+"/logout" }))
    }
    if (post && action === "backchannel-logout") {
      const token = request.headers.get("Content-Type")?.startsWith("application/json") ?
        (await request.json<Data>()).logout_token : new URLSearchParams(await request.text()).get("logout_token")
      const p = await verify(required(token),c,null)
      fleet.put("sso_revoked",{ ...live(fleet,"sso_revoked"), [p.sid]:{ expires:now()+600 } })
      for (const key of ["sso_sessions","sso_handoffs"])
        fleet.put(key,Object.fromEntries(Object.entries(live(fleet,key)).filter(([,v])=>v.sid !== p.sid)))
      return json({ ok:true })
    }
    const token = "sso."+random(), hash = await digest(token)
    const save = (item: Data) => {
      check(fleet.get("sso")?.revision === c.revision && !live(fleet,"sso_revoked")[item.sid])
      fleet.put("sso_sessions",{ ...live(fleet,"sso_sessions"), [hash]:{ ...item, expires:now()+86400 } })
    }
    if (post && action === "handoff") {
      const data = await request.json<Data>(), key = await digest(required(data.code))
      const challenge = await digest(required(data.verifier)), grants = live(fleet,"sso_handoffs"), grant = grants[key]
      check(grant && grant.state === data.state && grant.challenge === challenge)
      delete grants[key]
      fleet.put("sso_handoffs",grants)
      save(grant)
      return json({ token, expires_in:86400 })
    }
    const callback = url.origin+prefix+"callback", q: Data = Object.fromEntries(url.searchParams)
    check(url.protocol === "https:" && Object.keys(q).every(k=>url.searchParams.getAll(k).length === 1))
    const link = post && action === "link/confirm"
    if (link || get && action === "start") {
      check(!link || caller && caller.kind !== "service")
      check(!q.idp || c.providers.includes(q.idp))
      const state = random(), nonce = random(), verifier = random(), binding = random()
      const params = new URLSearchParams({ client_id:c.client_id, redirect_uri:callback, response_type:"code",
        scope:"openid profile email", state, nonce, code_challenge:await digest(verifier), code_challenge_method:"S256" })
      for (const field of ["prompt","idp","ui_locales"]) if (q[field]) params.set(field,q[field])
      if (link) params.set("prompt","login")
      const endpoint = (await discovery()).authorization_endpoint
      const pending = { nonce, verifier, binding:await digest(binding), expires:now()+600, revision:c.revision,
        explicit:link ? caller?.user.id : undefined, created:link ? caller?.user.created_at : undefined,
        native:link ? undefined : handoff(c,q,url.origin),
        next:!link && q.next?.startsWith("/authorize?") ? q.next : undefined } // back to an app sign-in
      fleet.put("sso_flows",{ ...live(fleet,"sso_flows"), [state]:pending })
      const target = endpoint+"?"+params, header = setCookie("__Host-flow",binding,600)
      return link ? json({ url:target },header) : redirect(target,header)
    }
    check(get && action === "callback")
    const binding = await digest(required(cookie(request,"__Host-flow")))
    const flows = live(fleet,"sso_flows")
    pending = flows[q.state]
    check(pending && pending.binding === binding && pending.revision === c.revision)
    delete flows[q.state]
    fleet.put("sso_flows",flows)
    if (q.error) return redirect(back(pending,q.error))
    const result = await broker("/token",new URLSearchParams({ grant_type:"authorization_code", code:required(q.code),
      client_id:c.client_id, client_secret:c.client_secret, redirect_uri:callback, code_verifier:pending.verifier }))
    const p = await verify(result.id_token,c,pending.nonce)
    const key = await digest(fleet.get("owner").key), code = random(), codeHash = await digest(code)
    check(fleet.get("sso")?.revision === c.revision && !live(fleet,"sso_revoked")[p.sid])
    if (pending.explicit) check(access.users()[pending.explicit]?.created_at === pending.created)
    let user: string
    try {
      user = match(fleet,access,c,p,pending.explicit)
    } catch {
      fleet.put("sso_audit",[...(fleet.get("sso_audit") ?? []),{ event:"match_denied", idp:p.idp, time:now() }].slice(-500))
      return redirect(back(pending,"error"))
    }
    const item = { user, sid:p.sid, key }
    if (pending.native) {
      const native = pending.native
      fleet.put("sso_handoffs",{ ...live(fleet,"sso_handoffs"), [codeHash]:{ ...item,...native,expires:now()+60 } })
      return redirect(native.uri+"?"+new URLSearchParams({ code,state:native.state }))
    }
    save(item)
    return redirect(pending.next ?? "/",setCookie(SESSION_COOKIE,token,86400))
  } catch {
    if (action === "start") return redirect("/?sso=error")
    if (action === "callback") {
      fleet.put("sso_audit",[...(fleet.get("sso_audit") ?? []),{ event:"denied", time:now() }].slice(-500))
      return redirect(back(pending,"error"))
    }
    return Response.json({ code:"sso_error", error },{ status:400, headers })
  }
}
