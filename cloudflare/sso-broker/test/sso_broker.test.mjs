import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildSync } from "esbuild"
import { readFileSync } from "node:fs"
import { replay } from "../../test/fixtures/blasto_tests.mjs"

const { outputFiles } = buildSync({
  alias: { "#blasto-program": new URL("../src/blasto-node.mjs", import.meta.url).href,
    "#blasto-services": new URL("../src/blasto-services-node.mjs", import.meta.url).href },
  external: ["file:*"],
  stdin: { contents: ["index","keys","policy","sessions","instances","codes","validate","logout","blasto-policy","blasto-runtime","i18n","providers/index"]
    .map(name=>'export * from "./'+name+'"').join("\n")+'\nexport { config } from "./providers/saml"', resolveDir:fileURLToPath(new URL("../src/",import.meta.url)) },
  bundle:true, format:"esm", write:false,
})
const api = await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"))

class Store {
  rows = new Map()
  time = 0
  put(key,value,ttl=Infinity) { this.rows.set(key,{ value:structuredClone(value), until:this.time+ttl }) }
  get(key) { const row=this.rows.get(key); if (row?.until>this.time) return structuredClone(row.value) }
  take(key) { const value=this.get(key); this.rows.delete(key); return value }
}

const env = { APPS:JSON.stringify({ github:{ client_id:"app",client_secret:"test" } }) }
const redirect_uri = "https://app.example.com/api/auth/sso/callback"
const client = { client_id:"alpha",org_id:"org",instance_id:"one",providers:["github"],redirect_uris:[redirect_uri],
  verified:true, revision:"first" }
const verifier = api.random()
const params = { client_id:"alpha", redirect_uri, response_type:"code", scope:"openid email profile", state:"state",
  nonce:"nonce", code_challenge_method:"S256", code_challenge:await api.digest(verifier) }
const grant = { grant_type:"authorization_code", client_id:"alpha", redirect_uri, code_verifier:verifier }
const get = (db,path,query={},cookie="")=>api.handle(new Request(api.issuer+path+"?"+new URLSearchParams(query),
  { headers:{ Cookie:cookie } }),env,db)
const post = (db,path,body,headers={})=>api.handle(new Request(api.issuer+path,{
  method:"POST",body:new URLSearchParams(body),headers }),env,db)
const location = r=>new URL(r.headers.get("Location"))
const cookie = r=>r.headers.get("Set-Cookie").split(";")[0]

test("broker messages, locale negotiation and provider policies",()=>{
  assert.deepEqual(Object.keys(api.en).sort(),Object.keys(api.es).sort())
  for (const k in api.en) {
    assert.ok(api.en[k] && api.es[k])
    assert.deepEqual(api.en[k].match(/\{\w+\}/g),api.es[k].match(/\{\w+\}/g))
  }
  assert.equal(api.language(new Request(api.issuer,{headers:{"Accept-Language":"en;q=.1,es-MX"}})),"es")
  api.validatePolicy({providers:[...api.social,"oidc-work","saml-work"]},api.allows)
  assert.throws(()=>api.validatePolicy({providers:["origin"]},api.allows))
  const c = {...client, provider_domains:{github:["example.org"]},require_mfa:true,members:["id"]}
  assert.equal(api.realm(c,"me@example.org"),"github")
  const user = {idp:"github",domain:"example.org",email_verified:true,amr:["mfa"],sub:"id"}
  api.enforce(c,user)
  for (const change of [{idp:"apple"},{domain:"other"},{email_verified:false},{amr:[]},{sub:"other"}])
    assert.throws(()=>api.enforce(c,{...user,...change}))
})

test("authority is restricted to verified provider domains and signed tenant evidence",()=>{
  const profile = {sub:"123",email:"me@customer.example",email_verified:true}
  for (const idp of api.social) {
    const p = api.identity(idp,"issuer",profile)
    assert.equal(p.email_authoritative,false,idp)
    if (api.linkOnly.includes(idp)) assert.equal(p.email,"")
  }
  for (const [name,extra] of [["google",{hd:"customer.example"}],["microsoft",{xms_edov:true}],
    ["apple",{email:"test@privaterelay.appleid.com"}]]) {
    assert.equal(api.identity(name,"i",{...profile,...extra}).email_authoritative,true)
  }
})

test("verified registration, exact URI and limited loopback exception",async t=>{
  const db=new Store()
  const data={...client,origin:"https://app.example.com",redirect_uris:[redirect_uri,"http://127.0.0.1:*/auth/callback"]}
  const result=await api.register(db,data)
  const c=await api.authenticate(db,result)
  assert.equal(api.redirectAllowed(c,redirect_uri),false)
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.equal(url,data.origin+"/.well-known/blasto-sso-verification")
    assert.equal(opts.redirect,"manual")
    return new Response(result.verification+"\n")
  })
  await api.verifyDomain(db,c)
  const verified=await api.authenticate(db,result)
  assert.ok(api.redirectAllowed(verified,redirect_uri))
  assert.ok(api.redirectAllowed(verified,"http://127.0.0.1:54000/auth/callback"))
  for (const bad of [redirect_uri+"/",redirect_uri+"?x", "http://localhost:7777/auth/callback","http://127.0.0.1:4/"])
    assert.ok(!api.redirectAllowed(verified,bad))
  await assert.rejects(api.register(db,{...data,redirect_uris:["https://other.example/path"]}))
  await assert.rejects(api.authenticate(db,{...result,client_secret:"wrong"}))
})

test("only code with S256, state and nonce. Grants expire and only one redemption wins",async()=>{
  for (const change of [{response_type:"token"},{nonce:""},{state:""},{code_challenge_method:"plain"},
    {scope:"profile"},{code_challenge:"bad"},{idp:"apple"}]) assert.throws(()=>api.authorize(client,{...params,...change}))
  const db=new Store(), code=await api.issue(db,client,params,"session")
  for (const change of [{redirect_uri:redirect_uri+"/"},{code_verifier:api.random()},{grant_type:"password"}])
    await assert.rejects(api.redeem(db,client,{...grant,code,...change}))
  await assert.rejects(api.redeem(db,{...client,client_id:"beta"},{...grant,code}))
  const results=await Promise.allSettled([1,2].map(()=>api.redeem(db,client,{...grant,code})))
  assert.equal(results.filter(v=>v.status==="fulfilled").length,1)
  const stale=await api.issue(db,client,params,"session")
  db.time+=60
  await assert.rejects(api.redeem(db,client,{...grant,code:stale}))
})

test("interactive OAuth, browser binding, silent SSO, token lifecycle and signed logout",async t=>{
  const db=new Store(), client_secret=api.random()
  db.put("client:alpha",{...client,secret:await api.digest(client_secret),refresh:true,logout_uri:"https://app.example.com/logout"})
  const silent={...params,prompt:"none"}
  assert.equal(location(await get(db,"/authorize",silent)).searchParams.get("error"),"login_required")
  const picker=await (await get(db,"/authorize",{...params,ui_locales:"es"})).text()
  assert.match(picker,/Iniciar sesión/)
  assert.match(picker,/GitHub/)
  assert.doesNotMatch(picker,/Google/)
  const start=await get(db,"/authorize",{...params,idp:"github"})
  const state=location(start).searchParams.get("state")
  const callback={code:"upstream",state}
  const failed = await get(db,"/callback/github",callback)
  assert.equal(failed.status,400)
  const failedPage = await failed.text()
  assert.match(failedPage,/id="loginError"/)
  assert.match(failedPage,/role="alert"/)
  assert.match(failedPage,/aria-live="assertive"/)
  assert.match(failedPage,/login-error/)
  let logout
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    if (url==="https://github.com/login/oauth/access_token") return Response.json({ access_token:"provider" })
    if (url==="https://api.github.com/user") return Response.json({id:123})
    if (url==="https://api.github.com/user/emails") return Response.json([{primary:true,verified:true,email:"a@example.org"}])
    if (url==="https://app.example.com/logout") {
      logout=new URLSearchParams(opts.body).get("logout_token")
      return Response.json({})
    }
    throw Error()
  })
  const result=await get(db,"/callback/github",callback,cookie(start))
  assert.equal(result.status,302)
  assert.equal(location(result).searchParams.get("state"),params.state)
  assert.doesNotMatch(result.headers.get("Set-Cookie"),/Domain=/i)
  assert.equal((await get(db,"/callback/github",callback,cookie(start))).status,400)
  const browser=cookie(result)
  const code=location(await get(db,"/authorize",silent,browser)).searchParams.get("code")
  assert.ok(code)
  const auth={ client_id:"alpha",client_secret }
  const tokens=await (await post(db,"/token",{...auth,...grant,code})).json()
  const keys=async ()=>(await api.jwks(db)).keys
  const {claims,header}=await api.verifyJWT(tokens.id_token,keys,api.allows)
  assert.equal(header.alg,"RS256")
  assert.equal(claims.nonce,"nonce")
  assert.equal(claims.instance_id,"one")
  assert.equal(claims.aud,"alpha")
  assert.equal(claims.email_authoritative,false)
  const info=await api.handle(new Request(api.issuer+"/userinfo",{headers:{Authorization:"Bearer "+tokens.access_token}}),env,db)
  assert.equal((await info.json()).sub,claims.sub)
  const introspect=async()=> (await (await post(db,"/introspect",{...auth,token:tokens.access_token})).json()).active
  assert.ok(await introspect())
  await post(db,"/revoke",{...auth,token:tokens.access_token})
  assert.ok(!await introspect())
  const refresh={...auth,grant_type:"refresh_token",refresh_token:tokens.refresh_token}
  assert.equal((await post(db,"/token",refresh)).status,200)
  assert.equal((await post(db,"/token",refresh)).status,400)
  await post(db,"/logout",{},{Origin:api.issuer,Cookie:browser})
  const signed=await api.verifyJWT(logout,keys,api.allows)
  assert.equal(signed.header.typ,"logout+jwt")
  assert.equal(signed.claims.sid,claims.sid)
  assert.equal(location(await get(db,"/authorize",silent,browser)).searchParams.get("error"),"login_required")
  for (const [key,row] of db.rows) if (key.startsWith("audit:")) {
    assert.ok(!JSON.stringify(row).includes(client_secret))
    assert.ok(!JSON.stringify(row).includes(claims.email))
  }
})

test("pairwise subjects and overlapping key rotation",async()=>{
  const db=new Store(), user=api.identity("github","i",{sub:"23"})
  const sub=org=>api.pairwise(db,org,user,"app")
  assert.equal(await sub("org"),await sub("org"))
  assert.notEqual(await sub("org"),await sub("other"))
  const jwt=await api.sign(db,{sub:"test"})
  const initial=await api.jwks(db)
  assert.equal(initial.keys.length,2)
  assert.ok(initial.keys.every(k=>k.kid && !k.d))
  await api.keyring(db,true)
  const rotated=await api.jwks(db)
  assert.equal(rotated.keys[0].kid,initial.keys[1].kid)
  await api.verifyJWT(jwt,async()=>rotated.keys,api.allows)
  await api.verifyJWT(await api.sign(db,{}),async()=>initial.keys,api.allows)
})

test("Apple form_post, enterprise discovery, SP metadata and fail-closed ACS",async t=>{
  t.mock.method(globalThis,"fetch",async url=>{
    const issuer=url.split("/.well-known")[0]
    return Response.json({issuer,authorization_endpoint:issuer+"/auth"})
  })
  const flow={q:{},nonce:"n",state:"s",verifier}
  const apple=new URL(await api.start("apple",{client_id:"a"},flow))
  assert.equal(apple.searchParams.get("response_mode"),"form_post")
  const oidc=new URL(await api.start("oidc-hr",{issuer:"https://hr.example.com",client_id:"a"},flow))
  assert.equal(oidc.searchParams.get("code_challenge_method"),"S256")
  const db=new Store()
  db.put("client:alpha",{...client,providers:["saml-hr"], connections:{"saml-hr":{
    sso_url:"https://hr.example.com/sso",certs:["pin"],entity_id:"work"}}})
  assert.match(await (await get(db,"/saml/alpha.saml-hr/metadata")).text(),/WantAssertionsSigned="true"/)
  const result=await get(db,"/authorize",{...params,idp:"saml-hr"})
  const relay=(await result.text()).match(/name="RelayState" value="([^"]+)"/)[1]
  const failed=await post(db,"/saml/alpha.saml-hr/acs",{RelayState:relay,SAMLResponse:"bad"},{Cookie:cookie(result)})
  assert.equal(failed.status,302)
  assert.equal(location(failed).searchParams.get("error"),"server_error")
  assert.equal(location(failed).searchParams.get("state"),params.state)
})

test("a shared browser can reach a sibling app only through its own policy and grant",async()=>{
  const db=new Store()
  const second={...client,client_id:"beta",instance_id:"two",redirect_uris:["https://second.example.org/callback"]}
  db.put("client:alpha",client)
  db.put("client:beta",second)
  const profile=api.identity("github","https://api.github.com",{sub:"123"})
  const connection=await api.connection(env,client,"github")
  const session=await api.create(db,profile,connection)
  const browser=session.header.split(";")[0]
  const a=await api.allow(db,client,session.key,connection)
  const b=await api.allow(db,second,session.key,connection)
  assert.equal(a.sub,b.sub)
  const request={...params,client_id:"beta",redirect_uri:second.redirect_uris[0],prompt:"none"}
  const code=location(await get(db,"/authorize",request,browser)).searchParams.get("code")
  await assert.rejects(api.redeem(db,client,{...grant,code}))
  assert.equal((await api.redeem(db,second,{...grant,code,redirect_uri:request.redirect_uri})).client_id,"beta")
  db.put("client:beta",{...second,domains:["restricted.example"]})
  assert.equal(location(await get(db,"/authorize",request,browser)).searchParams.get("error"),"login_required")
})

test("SAML ACS binds the verified assertion to the original request and pinned certificates",async()=>{
  const db=new Store()
  const app={entity_id:"idp",certs:["current","next"],sso_url:"https://hr.example.com/sso"}
  db.put("client:alpha",{...client,providers:["saml"],connections:{saml:app}})
  const flow=await get(db,"/authorize",{...params,idp:"saml"})
  const relay=(await flow.text()).match(/name="RelayState" value="([^"]+)"/)[1]
  const endpoint=api.issuer+"/saml/alpha.saml/acs"
  const request=()=>new Request(endpoint,{method:"POST",headers:{Cookie:cookie(flow)},
    body:new URLSearchParams({RelayState:relay,SAMLResponse:"fixture"})})
  let calls=0
  const binding={SAML:{fetch:async (_,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.request_id,"_"+relay)
    assert.equal(body.acs,endpoint)
    assert.equal(body.entity_id,"idp")
    assert.deepEqual(body.certs,app.certs)
    calls++
    return Response.json({sub:"persistent",groups:["work"]})
  }}}
  assert.equal((await api.handle(request(),binding,db)).status,302)
  assert.equal((await api.handle(request(),binding,db)).status,400)
  assert.equal(calls,1)
})

test("custom OIDC accepts only signed upstream claims for the configured issuer, client and nonce",async t=>{
  const db=new Store(), app={issuer:api.issuer,client_id:"enterprise",client_secret:"fixture",group_claim:"roles"}
  const flow={verifier,nonce:"request"}
  let token
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if (url.endsWith("/token")) {
      assert.equal(init.body.get("code_verifier"),verifier)
      return Response.json({id_token:token})
    }
    if (url.endsWith("/keys")) return Response.json(await api.jwks(db))
    return Response.json({issuer:app.issuer,token_endpoint:api.issuer+"/token",jwks_uri:api.issuer+"/keys"})
  })
  const claims={aud:app.client_id,nonce:flow.nonce,sub:"user",roles:["team"]}
  token=await api.sign(db,claims)
  const result=await api.finish("oidc-work",app,flow,"code")
  assert.deepEqual(result.groups,["team"])
  assert.equal(result.upstream_sub,"user")
  for (const change of [{nonce:"incorrect"},{aud:"elsewhere"},{azp:"elsewhere"}]) {
    token=await api.sign(db,{...claims,...change})
    await assert.rejects(api.finish("oidc-work",app,flow,"code"))
  }
  token=await api.sign(db,claims)
  await assert.rejects(api.finish("oidc-work",{...app,issuer:"https://other.example.org"},flow,"code"))
  token=token.slice(0,token.lastIndexOf(".")+1)+"AA"
  await assert.rejects(api.finish("oidc-work",app,flow,"code"))
})

test("every upstream provider redirects cancel and completes a bound callback",async t=>{
  const names=[...api.social,"oidc-work"]
  const apps=Object.fromEntries(names.map(name=>[name,{client_id:"app",client_secret:"test",
    issuer:name==="oidc-work"?"https://hr.example.com":undefined}]))
  const db=new Store(), keysDb=new Store()
  await api.jwks(keysDb)
  db.put("client:alpha",{...client,providers:[...names,"saml-hr"],connections:{
    "oidc-work":{client_id:"app",client_secret:"test",issuer:"https://hr.example.com"},
    "saml-hr":{sso_url:"https://hr.example.com/sso",certs:["pin"],entity_id:"work"}}})
  const envApps={APPS:JSON.stringify(apps)}
  const go=(path,query={},cookie="")=>api.handle(new Request(api.issuer+path+"?"+new URLSearchParams(query),
    {headers:{Cookie:cookie}}),envApps,db)
  t.mock.method(globalThis,"fetch",async url=>{
    const href=String(url)
    if (href.includes("/.well-known/openid-configuration")) {
      const issuer=href.includes("microsoftonline.com")?"https://login.microsoftonline.com/{tenantid}/v2.0":href.split("/.well-known")[0]
      return Response.json({issuer,authorization_endpoint:href.split("/.well-known")[0]+"/auth",
        token_endpoint:href.split("/.well-known")[0]+"/token",jwks_uri:href.split("/.well-known")[0]+"/keys"})
    }
    if (href.endsWith("/token") || href.includes("access_token") || href.includes("/oauth/token") || href.includes("/oauth2/token"))
      return Response.json({access_token:"provider",id_token:token})
    if (href.endsWith("/keys") || href.endsWith("/certs")) return Response.json(await api.jwks(keysDb))
    if (href.includes("/user/emails") || href.endsWith("/emails"))
      return Response.json(href.includes("bitbucket")?{values:[{is_primary:true,is_confirmed:true,email:"a@example.org"}]}:
        [{primary:true,verified:true,email:"a@example.org"}])
    if (href.includes("tiktok")) return Response.json({data:{user:{open_id:"oid"}}})
    if (href.includes("instagram")) return Response.json({user_id:"ig"})
    if (href.includes("/2/users/me")) return Response.json({data:{id:"x"}})
    if (href.includes("bitbucket.org/2.0/user")) return Response.json({uuid:"bb"})
    return Response.json({id:"123",email:"a@example.org",verified:true})
  })
  const ring=await api.keyring(keysDb)
  const signing=await crypto.subtle.importKey("jwk",ring.current.private,
    {name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"])
  const upstream=async claims=>{
    const iat=Math.floor(Date.now()/1000)
    return api.jwt({alg:"RS256",kid:ring.current.public.kid,typ:"JWT"},{...claims,iat,exp:iat+300},signing)
  }
  let token
  for (const name of names) {
    const started=await go("/authorize",{...params,idp:name})
    assert.equal(started.status,302,name)
    const state=location(started).searchParams.get("state")
    const cancelled=await go("/callback/"+name,{error:"access_denied",error_description:"denied",state},cookie(started))
    assert.equal(cancelled.status,302,name)
    assert.equal(location(cancelled).origin+location(cancelled).pathname,redirect_uri)
    assert.equal(location(cancelled).searchParams.get("error"),"access_denied")
    assert.equal(location(cancelled).searchParams.get("state"),params.state)
    const again=await go("/authorize",{...params,idp:name,state:params.state+name})
    const next=location(again).searchParams.get("state")
    if (name==="apple") continue
    const flow=[...db.rows.keys()].find(k=>k==="flow:"+next)
    const nonce=db.get(flow).nonce
    const issuer=name==="google"?"https://accounts.google.com":
      name==="microsoft"?"https://login.microsoftonline.com/{tenantid}/v2.0":
      name==="oidc-work"?"https://hr.example.com":
      name==="linkedin"?"https://www.linkedin.com/oauth":
      name==="gitlab"?"https://gitlab.com":
      name==="slack"?"https://slack.com":""
    token=issuer?await upstream({iss:name==="microsoft"?issuer.replace("{tenantid}","aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"):issuer,
      aud:"app",nonce,sub:"user",tid:"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",email:"a@example.org",email_verified:true}):undefined
    const ok=await go("/callback/"+name,{code:"upstream",state:next},cookie(again))
    assert.equal(ok.status,302,name+" "+(await ok.clone().text()))
    assert.ok(location(ok).searchParams.get("code"),name)
  }
  const samlStart=await go("/authorize",{...params,idp:"saml-hr"})
  const relay=(await samlStart.text()).match(/name="RelayState" value="([^"]+)"/)[1]
  const denied=await api.handle(new Request(api.issuer+"/saml/alpha.saml-hr/acs",{method:"POST",
    headers:{Cookie:cookie(samlStart)},body:new URLSearchParams({RelayState:relay})}),envApps,db)
  assert.equal(denied.status,302)
  assert.equal(location(denied).searchParams.get("error"),"access_denied")
})

test("optional Turnstile protects the broker email form",async t=>{
  const db=new Store()
  db.put("client:alpha",{ ...client, provider_domains:{ github:["example.org"] } })
  const open={ ...env, TURNSTILE_SITE_KEY:"site-key", TURNSTILE_SECRET_KEY:"secret-key" }
  const page=await (await api.handle(new Request(api.issuer+"/authorize?"+new URLSearchParams(params)),open,db)).text()
  assert.match(page,/cf-turnstile/)
  assert.match(page,/data-action="sso"/)
  const post=(body,status,bindings=open)=>{
    return api.handle(new Request(api.issuer+"/authorize",{ method:"POST", body:new URLSearchParams(body),
      headers:{ Origin:api.issuer, "Content-Type":"application/x-www-form-urlencoded" } }),bindings,db)
      .then(async response=>{ assert.equal(response.status,status); return response })
  }
  await post({ ...params, login_hint:"me@example.org" },400)
  t.mock.method(globalThis,"fetch",async url=>{
    assert.equal(url,"https://challenges.cloudflare.com/turnstile/v0/siteverify")
    return Response.json({ success:true, hostname:"auth.blasto.dev", action:"sso" })
  })
  const started=await post({ ...params, login_hint:"me@example.org", "cf-turnstile-response":"ok" },302)
  assert.equal(new URL(started.headers.get("Location")).origin,"https://github.com")
  await api.handle(new Request(api.issuer+"/authorize",{ method:"POST", body:new URLSearchParams({ ...params, login_hint:"me@example.org" }),
    headers:{ Origin:api.issuer } }),{ ...env, TURNSTILE_SITE_KEY:"site-key" },db).then(response=>assert.equal(response.status,503))
  const disabled=await (await api.handle(new Request(api.issuer+"/authorize?"+new URLSearchParams(params)),env,db)).text()
  assert.doesNotMatch(disabled,/cf-turnstile/)
})

test("long Accept-Language and ui_locales values start a bounded number of Wasm instances", async t => {
  const Original = WebAssembly.Instance
  let count = 0
  WebAssembly.Instance = class extends Original { constructor(...args) { super(...args); count++ } }
  t.after(() => { WebAssembly.Instance = Original })
  const commas = ",".repeat(4096)
  const db = new Store()
  db.put("client:alpha", client)
  const before = process.memoryUsage().arrayBuffers
  const started = performance.now()
  count = 0
  assert.equal(api.language(new Request(api.issuer, { headers: { "Accept-Language": commas } })), "en")
  assert.ok(count <= 1, "Accept-Language started " + count + " instances")
  count = 0
  assert.equal(api.language(new Request(api.issuer + "/?ui_locales=" + commas, { headers: { "Accept-Language": commas } }), commas), "en")
  assert.ok(count <= 2, "ui_locales started " + count + " instances")
  count = 0
  const commasResponse = await api.handle(new Request(api.issuer + "/authorize?" + new URLSearchParams({ ...params, ui_locales: commas }),
    { headers: { "Accept-Language": commas } }), env, db)
  assert.equal(commasResponse.status, 200)
  assert.match(await commasResponse.text(), /<html lang="en"/)
  const longCount = count
  count = 0
  await api.handle(new Request(api.issuer + "/authorize?" + new URLSearchParams({ ...params, ui_locales: "fr" }),
    { headers: { "Accept-Language": "fr" } }), env, db)
  assert.equal(longCount, count, "long headers started " + longCount + " instances, short ones " + count)
  assert.ok(longCount <= 6, "request started " + longCount + " instances")
  // Spanish still wins when it is inside the bounded prefix, and a huge tail cannot add work.
  assert.equal(api.language(new Request(api.issuer, { headers: { "Accept-Language": "en;q=.1,es-MX" } })), "es")
  assert.equal(api.language(new Request(api.issuer, { headers: { "Accept-Language": "fr" } }), "es"), "es")
  count = 0
  const junk = "x".repeat(60000)
  assert.equal(api.language(new Request(api.issuer, { headers: { "Accept-Language": junk } }), junk), "en")
  assert.ok(count <= 2)
  const many = Array.from({ length: 3000 }, (_, i) => "l" + i).join(",") + ",es"
  assert.equal(api.language(new Request(api.issuer, { headers: { "Accept-Language": many } })), "en")
  const elapsed = performance.now() - started
  const grown = process.memoryUsage().arrayBuffers - before
  assert.ok(elapsed < 5000, "took " + elapsed + " ms")
  assert.ok(grown < 64 * 1024 * 1024, "array buffers grew by " + grown)
})

test("calls add a token only to the connection and refuse anything but a plain answer",async t=>{
  const flow={verifier,nonce:"request"}, app={client_id:"app",client_secret:"test"}
  const profile=[]
  let answer=()=>Response.json({id:123})
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if (url==="https://github.com/login/oauth/access_token") return Response.json({access_token:"provider-token"})
    profile.push({url,auth:new Headers(init.headers).get("Authorization"),agent:new Headers(init.headers).get("User-Agent"),redirect:init.redirect})
    return url.endsWith("/emails") ? Response.json([{primary:true,verified:true,email:"a@example.org"}]) : answer()
  })
  const seen=[], Original=WebAssembly.Instance
  WebAssembly.Instance=class extends Original {
    constructor(program,imports) {
      const { args_get }=imports.wasi_snapshot_preview1
      let instance
      super(program,{...imports,wasi_snapshot_preview1:{...imports.wasi_snapshot_preview1,args_get(...at) {
        const result=args_get(...at)
        seen.push(new TextDecoder().decode(new Uint8Array(instance.exports.memory.buffer,at[1],2000)))
        return result
      }}})
      instance=this
    }
  }
  t.after(()=>{ WebAssembly.Instance=Original })
  const user=await api.finish("github",app,flow,"code")
  WebAssembly.Instance=Original
  assert.equal(user.upstream_sub,"123")
  assert.equal(user.email_verified,true)
  assert.deepEqual(profile.map(call=>call.url),["https://api.github.com/user","https://api.github.com/user/emails"])
  for (const call of profile) assert.deepEqual([call.auth,call.agent,call.redirect],["Bearer provider-token","Blasto","manual"])
  assert.ok(seen.some(text=>text.includes("https://api.github.com/user") || text.includes("api.github.com")),"the check sees the program's input")
  assert.ok(seen.every(text=>!text.includes("provider-token")))
  for (const refusal of [()=>new Response("<html>"),()=>Response.json({id:1},{status:401}),
    ()=>new Response(null,{status:302,headers:{Location:"https://evil.example/"}}),()=>{ throw Error("offline") }]) {
    answer=refusal
    await assert.rejects(api.finish("github",app,flow,"code"),error=>!api.isBlastoRuntimeError(error))
  }
})

test("SAML metadata comes from its address and must name the saved identity provider",async t=>{
  let page='<EntityDescriptor entityID="work"/>\n'
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(url,"https://hr.example.com/metadata")
    assert.equal(init.redirect,"manual")
    return new Response(page)
  })
  let sent
  const env={SAML:{fetch:async (_,init)=>{ sent=JSON.parse(init.body); return Response.json({entity_id:"work",certs:["pin"]}) }}}
  const app={metadata_url:"https://hr.example.com/metadata"}
  assert.deepEqual((await api.config(env,app)).certs,["pin"])
  assert.deepEqual(sent,{metadata:page})
  await assert.rejects(api.config(env,{...app,entity_id:"other"}))
  await assert.rejects(api.config(env,{metadata_url:"http://hr.example.com/metadata"}))
  page="x".repeat(1024*1024+1)
  await assert.rejects(api.config(env,app))
})

test("one app that cannot be told about a sign-out does not stop the others",async t=>{
  const db=new Store()
  for (const id of ["one","two"]) db.put("client:"+id,{...client,client_id:id,logout_uri:"https://"+id+".example.com/logout"})
  db.put("session:s",{clients:["one","two"],sid:"sid"})
  const told=[]
  t.mock.method(globalThis,"fetch",async url=>{ told.push(url); return new Response("",{status:url.includes("one")?500:200}) })
  await api.logout(db,"session:s")
  assert.deepEqual(told,["https://one.example.com/logout","https://two.example.com/logout"])
  const audits=JSON.stringify([...db.rows].filter(([key])=>key.startsWith("audit:")))
  assert.match(audits,/logout_failed/)
  // A program that stops is a server error, but the session still ends.
  t.mock.method(console,"error",()=>{})
  db.put("session:s",{clients:["one","two"],sid:"sid"})
  const Original=WebAssembly.Instance, services=new WebAssembly.Module(readFileSync(new URL("../generated/blasto/services/services.wasm",import.meta.url)))
  const sizes=WebAssembly.Module.imports(services).length
  let tried=0
  WebAssembly.Instance=class extends Original {
    constructor(program,imports) {
      if (WebAssembly.Module.imports(program).length===sizes) { tried++; throw new WebAssembly.RuntimeError("boom") }
      super(program,imports)
    }
  }
  t.after(()=>{ WebAssembly.Instance=Original })
  await assert.rejects(api.logout(db,"session:s"),api.isBlastoRuntimeError)
  assert.equal(tried,2)
  assert.equal(db.get("session:s"),undefined)
})

test("a Blasto runtime failure returns 503 instead of a client error", async t => {
  const db = new Store()
  db.put("client:alpha", client)
  const errors = []
  t.mock.method(console, "error", (...args) => errors.push(args.join(" ")))
  const Original = WebAssembly.Instance
  WebAssembly.Instance = class extends Original { constructor() { super(...arguments); throw new WebAssembly.RuntimeError("boom") } }
  t.after(() => { WebAssembly.Instance = Original })
  const page = await api.handle(new Request(api.issuer + "/authorize?" + new URLSearchParams(params)), env, db)
  assert.equal(page.status, 503)
  const token = await api.handle(new Request(api.issuer + "/token", { method: "POST", body: new URLSearchParams(grant) }), env, db)
  assert.equal(token.status, 503)
  assert.deepEqual(await token.json(), { error: "server_error" })
  WebAssembly.Instance = Original
  assert.ok(errors.some(line => line.includes("Blasto runtime failure")), errors.join("\n"))
  // Real client errors still return 400.
  const bad = await api.handle(new Request(api.issuer + "/token", { method: "POST", body: new URLSearchParams({ ...grant, code: "missing" }) }), env, db)
  assert.equal(bad.status, 400)
})

test("the shipped program answers every Blasto test and every operation has one",()=>{
  const { operations,count }=replay(new URL("../",import.meta.url),api.invoke,{
    cases:{ language:[["es-mx","es"],["en;q=.1,es-MX","es"],["fr",""]] } })
  assert.equal(operations.length,18)
  assert.ok(count>100,String(count))
  const read=name=>readFileSync(new URL(name,import.meta.url),"utf8")
  assert.equal(read("../blasto/facts.blasto"),read("../../blasto/facts.blasto"),"Both programs read the same evidence format")
  for (const name of ["answers","turnstile"])
    assert.equal(read("../blasto/services/"+name+".blasto"),read("../../blasto/services/"+name+".blasto"),"Both Workers make the same call")
})
