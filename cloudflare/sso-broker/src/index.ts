import { invoke, isBlastoRuntimeError, logBlastoRuntimeError } from "./blasto-runtime"
import { Records, check, required, type Data, type Store } from "./store"
import { digest, issuer, jwks, keyring, random, sign, bytes } from "./keys"
import { authenticate, configure, register, verifyDomain } from "./instances"
import { authorize, issue, redeem } from "./codes"
import { audit } from "./audit"
import { logout } from "./logout"
import { realm } from "./policy"
import * as sessions from "./sessions"
import * as providers from "./providers/index"
import * as saml from "./providers/saml"
import { en, es, language } from "./i18n"
import { csp, verifyTurnstile, widget, type TurnstileEnv } from "./turnstile"

type Env = providers.Env & TurnstileEnv & { BROKER: DurableObjectNamespace }
const discovery = {
  issuer, authorization_endpoint:issuer+"/authorize", token_endpoint:issuer+"/token",
  jwks_uri:issuer+"/.well-known/jwks.json", userinfo_endpoint:issuer+"/userinfo",
  end_session_endpoint:issuer+"/logout", revocation_endpoint:issuer+"/revoke", introspection_endpoint:issuer+"/introspect",
  response_types_supported:["code"], subject_types_supported:["pairwise"], scopes_supported:["openid","profile","email"],
  grant_types_supported:["authorization_code","refresh_token"], id_token_signing_alg_values_supported:["RS256"],
  code_challenge_methods_supported:["S256"], token_endpoint_auth_methods_supported:["client_secret_post"],
  backchannel_logout_supported:true, backchannel_logout_session_supported:true,
}
const headers = { "Cache-Control":"no-store", "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff" }
const json = (data: Data, status=200) => Response.json(data,{ status, headers })
const redirect = (Location: string, cookie?: string) => new Response(null,{ status:302,
  headers:{ ...headers, Location, ...(cookie && { "Set-Cookie":cookie }) } })
const q_login = (input: Data) => typeof input.login_hint === "string" && !!input.login_hint
const oauthErrors = new Set(["access_denied","consent_required","login_required","interaction_required",
  "temporarily_unavailable","server_error","invalid_request"])
const safeError = (value: unknown) => typeof value === "string" && oauthErrors.has(value) ? value : "access_denied"
function params(p: URLSearchParams): Data {
  const obj = Object.fromEntries(p)
  for (const key of Object.keys(obj)) check(p.getAll(key).length === 1)
  return obj
}

async function claims(db: Store, env: Env, client: Data, grant: Data) {
  const session = db.get(grant.session)
  check(session && client.revision === grant.revision)
  const connection = await providers.connection(env,client,session.identity.idp)
  const user = await sessions.allow(db,client,grant.session,connection)
  return { ...user, aud:client.client_id, azp:client.client_id, instance_id:client.instance_id,
    org_id:client.org_id, nonce:grant.nonce }
}

async function tokens(db: Store, env: Env, c: Data, input: Data) {
  let grant: Data
  if (input.grant_type === "refresh_token") {
    const key = "refresh:"+await digest(required(input.refresh_token))
    const saved = db.get(key)
    check(saved && c.refresh && saved.client_id === c.client_id)
    db.take(key)
    grant = saved
  } else grant = await redeem(db,c,input)
  const user = await claims(db,env,c,grant)
  const id_token = await sign(db,user)
  const access_token = random(), refresh_token = c.refresh ? random() : undefined
  db.put("access:"+await digest(access_token),grant,300)
  if (refresh_token) db.put("refresh:"+await digest(refresh_token),grant,86400)
  audit(db,"token",c.client_id)
  return json({ id_token, access_token, refresh_token, token_type:"Bearer", expires_in:300 })
}

export async function handle(r: Request, env: Env, db: Store): Promise<Response> {
  const url = new URL(r.url), path = url.pathname, post = r.method === "POST"
  let lang = "en"
  const page = (content: string, status=200, cookie?: string) => new Response(
    '<!doctype html><html lang="'+lang+'" dir="ltr"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
    '<title>Blasto</title><style>body{max-width:460px;margin:6vh auto;padding:0 20px;font:16px/1.5 system-ui}'+
    '.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:#9b1c1c;color:#fff;border:3px solid #5c1010;border-radius:10px;font-size:1.2rem;font-weight:700;line-height:1.4}'+
    '.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:#fff;color:#9b1c1c;display:inline-flex;align-items:center;justify-content:center;font-size:1.15em;font-weight:800}'+
    '.login-error strong{font-weight:800}</style><main>'+
    (status >= 400 ? '<div id="loginError" class="login-error" role="alert" aria-live="assertive"><span class="login-error-icon" aria-hidden="true">!</span><strong>'+content+'</strong></div>' : content)+
    '</main></html>',{ status, headers:{ ...headers,
      "Content-Type":"text/html; charset=utf-8", "Content-Security-Policy":csp(env),
      ...(cookie && { "Set-Cookie":cookie }) } })
  const samlForm = (target: string, xml: string, state: string, cookie: string) =>
    page('<form method="post" action="'+saml.escape(target)+'"><input type="hidden" name="SAMLRequest" value="'+
      btoa(String.fromCharCode(...bytes(xml)))+'"><input type="hidden" name="RelayState" value="'+state+
      '"><button>'+t.continue+'</button></form>',200,cookie)
  let recover: Data | undefined
  let t = en
  try {
    lang = language(r,sessions.read(r,"blasto_language") || url.searchParams.get("ui_locales") || undefined)
  } catch (error) {
    // Language selection runs before routing and authentication. A Blasto runtime
    // failure must not crash the Durable Object or look like a bad request.
    logBlastoRuntimeError(error)
    return json({ error:"server_error" },503)
  }
  t = lang === "es" ? es : en
  const target = (q: Data, result: Record<string,string>) => q.redirect_uri+"?"+
    new URLSearchParams({ state:q.state, ...result }).toString()
  try {
    const route = invoke("route", r.method + " " + path)
    check(url.origin === issuer && route !== "invalid")
    if (route === "discovery") return json(discovery)
    if (route === "jwks") return json(await jwks(db))
    const type = r.headers.get("Content-Type") ?? ""
    const input: Data = !post ? params(url.searchParams) : type.startsWith("application/json") ?
      await r.json<Data>() : params(new URLSearchParams(await r.text()))
    if (route === "admin") {
      check(env.ADMIN_TOKEN && r.headers.get("Authorization") === "Bearer "+env.ADMIN_TOKEN)
      audit(db,path)
      if (path.endsWith("register")) return json(await register(db,input))
      await keyring(db,true,input.emergency === true)
      return json(await jwks(db))
    }
    if (route === "client") {
      const client = await authenticate(db,input)
      if (path === "/verify") await verifyDomain(db,client)
      else if (path === "/policy") configure(db,client,input)
      else if (path === "/token") return await tokens(db,env,client,input)
      else {
        const hash = await digest(required(input.token))
        for (const prefix of ["access:","refresh:"]) {
          const grant = db.get(prefix+hash)
          if (!grant || grant.client_id !== client.client_id) continue
          if (path === "/revoke") db.take(prefix+hash)
          else if (db.get(grant.session) && grant.revision === client.revision)
            return json({ active:true, client_id:grant.client_id, scope:grant.scope })
        }
        if (path === "/introspect") return json({ active:false })
      }
      audit(db,path,client.client_id)
      return json({ ok:true })
    }
    if (route === "userinfo") {
      const auth = required(r.headers.get("Authorization"))
      check(auth.startsWith("Bearer "))
      const grant = db.get("access:"+await digest(auth.slice(7)))
      check(grant)
      const client = db.get("client:"+grant.client_id)
      check(client)
      const user: Data = await claims(db,env,client,grant)
      return json({ sub:user.sub, ...(grant.scope.split(" ").includes("email") &&
        { email:user.email,email_verified:user.email_verified }) })
    }
    const session = "session:"+await digest(sessions.read(r))
    if (route === "logout") {
      if (!post) return page('<form method="post"><button>'+t.logout+'</button></form>')
      check(r.headers.get("Origin") === issuer)
      const slo = await logout(db,session), clear = sessions.cookie("",sessions.cookieName,0)
      if (slo) return samlForm(slo.url,saml.request(slo.base,slo.url,random(),slo),random(),clear)
      return page(t.done,200,clear)
    }
    if (route === "authorize") {
      if (post) check(r.headers.get("Origin") === issuer)
      if (post && q_login(input)) {
        const blocked = await verifyTurnstile(input["cf-turnstile-response"], env, r.headers.get("CF-Connecting-IP") || "",
          "sso", url.hostname)
        if (blocked) return page(t.error, blocked)
      }
      const q = input, c = db.get("client:"+required(q.client_id))
      check(c)
      authorize(c,q)
      const live = db.get(session)
      if (live && q.prompt !== "login" && (!q.idp || q.idp === live.identity.idp)) {
        try {
          await sessions.allow(db,c,session,await providers.connection(env,c,live.identity.idp))
          return redirect(target(q,{ code:await issue(db,c,q,session) }))
        } catch { audit(db,"session_denied",c.client_id) }
      }
      if (q.prompt === "none") return redirect(target(q,{ error:"login_required" }))
      const name = q.idp || (q.login_hint && realm(c,q.login_hint))
      if (!name) {
        const fields = Object.entries(q).filter(([k])=>!["idp","login_hint"].includes(k))
          .map(([k,v])=>'<input type="hidden" name="'+saml.escape(k)+'" value="'+saml.escape(required(v))+'">').join("")
        const buttons = c.providers.filter((id: string)=>c.connections?.[id] || JSON.parse(env.APPS ?? "{}")[id])
          .map((id: string)=>'<button name="idp" value="'+id+'">'+(t[id as keyof typeof t] || t.enterprise+" "+id)+'</button>')
        return page('<h1>'+t.title+'</h1><form>'+fields+buttons.join(" ")+'</form><form method="post">'+fields+
          '<label>'+t.email+'<input type="email" required name="login_hint"></label>'+widget(env)+
          '<button>'+t.continue+'</button></form>')
      }
      const app = providers.appFor(env,c,name)
      const state = random(), binding = random()
      const flow = { q, state, name, binding:await digest(binding), nonce:random(), verifier:random(), revision:c.revision }
      db.put("flow:"+state,flow,600)
      const cookie = sessions.cookie(binding,"__Host-upstream",600)
      if (name.startsWith("saml")) {
        const idp = await saml.config(env,app)
        return samlForm(idp.sso_url,saml.request(saml.sp(c,name),idp.sso_url,state),state,cookie)
      }
      return redirect(await providers.start(name,app,flow),cookie)
    }
    const sp = path.match(/^\/saml\/([\w-]+)\.([\w-]+)\/(acs|metadata)$/)
    if (sp && sp[3] === "metadata" && !post) {
      const c = db.get("client:"+sp[1])
      check(c && c.verified && c.providers.includes(sp[2]))
      return new Response(saml.metadata(saml.sp(c,sp[2])),{ headers:{ "Content-Type":"application/samlmetadata+xml" } })
    }
    const callback = path.match(/^\/callback\/([\w-]+)$/)
    if (callback || sp && sp[3] === "acs" && post) {
      const key = "flow:"+required(sp ? input.RelayState : input.state)
      const binding = await digest(sessions.read(r,"__Host-upstream"))
      const flow = db.get(key)
      check(flow && flow.binding === binding && flow.name === (sp ? sp[2] : callback?.[1]) &&
        !!sp === flow.name.startsWith("saml") && (!sp || sp[1] === flow.q.client_id))
      db.take(key)
      const { q,name } = flow, c = db.get("client:"+q.client_id)
      check(c && c.revision === flow.revision)
      authorize(c,q)
      recover = q
      if (input.error || !(sp ? input.SAMLResponse : input.code)) {
        audit(db,"denied",c.client_id,name)
        return redirect(target(q,{ error:safeError(input.error) }))
      }
      const app = providers.appFor(env,c,name)
      const { user,slo } = sp ? await saml.consume(env,saml.sp(c,name),app,flow,input.SAMLResponse) :
        { user:await providers.finish(name,app,flow,input.code), slo:undefined }
      const connection = await providers.connection(env,c,name)
      const fresh = await sessions.create(db,user,connection,slo)
      await sessions.allow(db,c,fresh.key,connection)
      audit(db,"authenticated",c.client_id,name)
      return redirect(target(q,{ code:await issue(db,c,q,fresh.key) }),fresh.header)
    }
    return json({ error:"invalid_request" },404)
  } catch (error) {
    if (isBlastoRuntimeError(error)) {
      logBlastoRuntimeError(error)
      audit(db,"runtime_error")
      return json({ error:"server_error" },503)
    }
    audit(db,"denied")
    if (recover?.redirect_uri && recover.state) {
      try { return redirect(target(recover,{ error:"server_error" })) } catch { /* Fall through to the local error page. */ }
    }
    return /^\/(authorize|saml|callback|logout)/.test(path) ? page(t.error,400) :
      json({ error:path === "/token" ? "invalid_grant" : "invalid_request" },400)
  }
}

export class Broker {
  private db: Records
  private env: Env
  constructor(state: DurableObjectState, env: Env) {
    this.db = new Records(state.storage.sql)
    this.env = env
  }
  fetch(request: Request) {
    this.db.purge()
    return handle(request,this.env,this.db)
  }
}

export default {
  fetch(request: Request, env: Env) {
    return env.BROKER.get(env.BROKER.idFromName("identity")).fetch(request)
  },
} satisfies ExportedHandler<Env>
