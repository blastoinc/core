import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const { outputFiles } = buildSync({
  stdin:{ contents:'export * from "./src/sso"; export * from "./sso-broker/src/keys"; export {Access} from "./src/access"; export {databaseSso} from "./src/db/sso"',
    resolveDir:fileURLToPath(new URL("../",import.meta.url)) },bundle:true,write:false,format:"esm", alias,
})
const moduleURL="data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64")
const api=await import(moduleURL)
const config={...api.defaults,sso_broker_enabled:true,providers:["google","github","x"],client_id:"app",
  instance_id:"one",org_id:"org",revision:"v1",client_secret:"test"}
const claims={sub:"abc",aud:"app",azp:"app",instance_id:"one",org_id:"org",nonce:"nonce",sid:"session",
  idp:"google",upstream_iss:"https://accounts.google.com",upstream_sub:"123",email:"sam@example.com",
  email_verified:true,email_authoritative:true,amr:["mfa"],groups:["dev"]}

function fixture(runtime=api) {
  const state={sso:config,owner:{username:"owner",key:api.random()},users:{
    sam:{id:"sam",active:true,email:claims.email},jane:{id:"jane",active:true,email:"jane@example.com"},
  },connections:{sam:["work"]}}
  const fleet={get:k=>structuredClone(state[k]),put:(k,v)=>state[k]=structuredClone(v),guardAuthFlow:()=>{},
    checkSeats:()=>{},ssoTenants:()=>({users:{},shares:{},provision:data=>state.provision=data})}
  const access=new runtime.Access(fleet)
  const request=(path,init,caller=null,effects)=>runtime.route(fleet,access,new Request("https://app.example.com"+runtime.prefix+path,init),caller,"error",effects)
  return {state,fleet,access,request}
}

test("only asymmetrically signed IDs for this organization, client, instance and flow",async()=>{
  const {fleet}=fixture()
  const keys=async ()=>(await api.jwks(fleet)).keys
  const token=await api.sign(fleet,claims)
  assert.equal((await api.verify(token,config,"nonce",keys)).sub,claims.sub)
  for (const change of [{client_id:"other"},{instance_id:"two"},{org_id:"other"}])
    await assert.rejects(api.verify(token,{...config,...change},"nonce",keys))
  await assert.rejects(api.verify(token,config,"another",keys))
  await assert.rejects(api.verify(token,config,null,keys))
  await assert.rejects(api.verify(await api.sign(fleet,{...claims,azp:"other"}),config,"nonce",keys))
  for (const alg of ["none","HS256"]) {
    const bad=Buffer.from(JSON.stringify({alg,kid:"a"})).toString("base64url")+"."+token.split(".").slice(1).join(".")
    await assert.rejects(api.verify(bad,config,"nonce",keys))
  }
})

test("explicit linking, collision refusal and opt-in matching",()=>{
  const {fleet,access,state}=fixture()
  const match=(c,p=claims,uid)=>api.match(fleet,access,c,p,uid)
  assert.equal(config.matching, "verified_email")
  assert.equal(match(config),"sam")
  for (const change of [{email_verified:false},{email_authoritative:false},{idp:"github"}])
    assert.throws(()=>match(config,{...claims,...change,sub:"fresh"}))
  assert.throws(()=>match({...config,domains:["other.com"]}))
  assert.equal(match(config),"sam")
  assert.equal(match(config),"sam")
  assert.throws(()=>match(config,{...claims,email:""},"jane"))
  assert.throws(()=>match(config,{...claims,sub:"other"}))
  assert.equal(match(config,{...claims,sub:"other"},"sam"),"sam")
  assert.deepEqual(state.connections,{sam:["work"]})
})

test("new users need an invitation and keep the viewer role",()=>{
  const {fleet,access,state}=fixture()
  const p={...claims,email:"new@example.com"}
  const c={...config,domains:["example.com"]}
  assert.throws(()=>api.match(fleet,access,config,p))
  assert.throws(()=>api.match(fleet,access,c,{...p,idp:"x"}))
  fleet.ssoTenants=()=>({users:{},shares:{project:{"\0new@example.com":{pending:true,role:"viewer"}}},provision:data=>state.provision=data})
  fleet.checkSeats=()=>{ throw Error("seats exhausted") }
  assert.throws(()=>api.match(fleet,access,c,p), /seats exhausted/)
  assert.equal(state.provision,undefined)
  fleet.checkSeats=()=>{}
  const uid=api.match(fleet,access,c,p)
  assert.equal(state.users[uid].core_role,"viewer")
  assert.equal(state.provision.user_id,uid)
  assert.equal(api.match(fleet,access,c,p),uid)
})

test("disabled by default and admin secrets stay private",async t=>{
  const {fleet,access,state,request}=fixture()
  delete state.sso
  assert.equal((await (await request("providers")).json()).sso_broker_enabled,false)
  assert.equal((await request("start")).status,404)
  t.mock.method(globalThis,"fetch",async ()=>Response.json({ok:true}))
  const req=new Request("https://app.example.com"+api.adminPath,{method:"PUT",body:JSON.stringify({...config,sso_only:true})})
  const reply=await api.route(fleet,access,req,access.identify("",false,true),"error")
  assert.equal(reply.status,200)
  const saved=await reply.json()
  assert.equal(saved.matching,"verified_email")
  assert.equal(saved.sso_only,undefined)
  assert.doesNotMatch(JSON.stringify(saved),/secret|recovery|break_glass/)
})

test("a callback binds browser, nonce, verifier and local session. Logout works during an outage",async t=>{
  const {request,state,fleet,access}=fixture()
  state.sso={...config,matching:"verified_email"}
  const discovery={issuer:api.issuer,jwks_uri:api.issuer+"/.well-known/jwks.json",
    token_endpoint:api.issuer+"/token",authorization_endpoint:api.issuer+"/authorize"}
  const mock=t.mock.method(globalThis,"fetch",async ()=>Response.json(discovery))
  const start=await request("start")
  const q=new URL(start.headers.get("Location")).searchParams
  const path="callback?code=grant&state="+q.get("state")
  assert.equal((await request(path)).headers.get("Location"),"/?sso=error")
  const cancelStart=await request("start")
  const cancelQ=new URL(cancelStart.headers.get("Location")).searchParams
  const cancelHeaders={Cookie:cancelStart.headers.get("Set-Cookie").split(";")[0]}
  assert.equal((await request("callback?error=access_denied&state="+cancelQ.get("state"),{headers:cancelHeaders})).headers.get("Location"),"/?sso=denied")
  const token=await api.sign(fleet,{...claims,nonce:q.get("nonce")})
  mock.mock.mockImplementation(async (url,opts)=>{
    if (url.endsWith("/token")) {
      assert.equal(await api.digest(opts.body.get("code_verifier")),q.get("code_challenge"))
      return Response.json({id_token:token})
    }
    if (url.endsWith("/jwks.json")) return Response.json(await api.jwks(fleet))
    return Response.json(discovery)
  })
  const headers={Cookie:start.headers.get("Set-Cookie").split(";")[0]}
  const response=await request(path,{headers})
  assert.equal(response.headers.get("Location"),"/")
  assert.equal((await request(path,{headers})).headers.get("Location"),"/?sso=error")
  const cookie=response.headers.get("Set-Cookie").split(";")[0], raw=cookie.split("=")[1]
  mock.mock.mockImplementation(async()=>{throw Error()})
  assert.equal((await api.identify(fleet,access,raw)).user.id,"sam")
  assert.equal((await request("logout",{method:"POST",headers:{Cookie:cookie}},await api.identify(fleet,access,raw))).status,200)
  assert.equal(await api.identify(fleet,access,raw),null)
})

test("native handoffs require the verifier, expire and cannot be repeated",async()=>{
  const {request,fleet,access,state}=fixture()
  const code=api.random(),verifier=api.random()
  state.sso_handoffs={ [await api.digest(code)]:{ user:"sam", key:await api.digest(state.owner.key),
    state:"mobile", challenge:await api.digest(verifier), expires:Date.now()/1000+60, sid:"session" } }
  const redeem=v=>request("handoff",{method:"POST",body:JSON.stringify({code,verifier:v,state:"mobile"})})
  assert.equal((await redeem(api.random())).status,400)
  const response=await redeem(verifier)
  assert.equal(response.status,200)
  const session=await response.json()
  assert.equal((await api.identify(fleet,access,session.token)).user.id,"sam")
  assert.equal((await redeem(verifier)).status,400)
})

test("database callbacks spend a flow before the broker call and recheck local configuration", async t => {
  const api=await import(moduleURL+"#database-sso")
  const {request,state,fleet}=fixture(api)
  const discovery={issuer:api.issuer,jwks_uri:api.issuer+"/.well-known/jwks.json",
    token_endpoint:api.issuer+"/token",authorization_endpoint:api.issuer+"/authorize"}
  const jwks=await api.jwks(fleet)
  let exchanged=0, duringExchange=()=>{}, claimsToken=""
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    if (url.endsWith("/token")) {
      assert.equal(state.sso_flows[opts.body.get("code")],undefined)
      exchanged++
      duringExchange()
      return Response.json({id_token:claimsToken})
    }
    return Response.json(url.endsWith("/jwks.json") ? jwks : discovery)
  })
  const store={
    async query(_sql,[kind,id]) {
      assert.equal(kind,"sso_flows")
      const item=state.sso_flows?.[id]
      return item ? [{data:JSON.stringify(item),revision:1}] : []
    },
    async run(_sql,[kind,id,revision]) {
      assert.equal(kind,"sso_flows")
      assert.equal(revision,1)
      const changes=Number(!!state.sso_flows?.[id])
      delete state.sso_flows[id]
      return {changes}
    },
  }
  const callback=async () => {
    const start=await request("start"), q=new URL(start.headers.get("Location")).searchParams
    const id=q.get("state"), headers={Cookie:start.headers.get("Set-Cookie").split(";")[0]}
    claimsToken=await api.sign(fleet,{...claims,nonce:q.get("nonce")})
    return () => {
      const broker=api.databaseSso(store)
      return broker.respond(()=>request("callback?code="+id+"&state="+id,{headers},null,broker.effects))
    }
  }
  const redeem=await callback()
  const replies=await Promise.all([redeem(),redeem()])
  assert.deepEqual(replies.map(r=>r.headers.get("Location")).sort(),["/","/?sso=error"])
  assert.equal(exchanged,1)
  assert.equal(Object.keys(state.sso_sessions).length,1)

  const stale=await callback()
  duringExchange=()=>{ state.sso={...state.sso,revision:"updated"} }
  const denied=await stale()
  assert.equal(denied.headers.get("Location"),"/?sso=error")
  assert.equal(denied.headers.get("Set-Cookie"),null)
  assert.equal(exchanged,2)
  assert.equal(Object.keys(state.sso_sessions).length,1)
})

test("policy runtime failures in the SSO dispatcher propagate instead of HTTP 400 or a sign-in error", async () => {
  const loader = "src/.sso-trap-test.mjs"
  writeFileSync(loader, "export default globalThis.BLASTO_PROGRAM\n")
  const program = globalThis.BLASTO_PROGRAM
  // A module whose _start traps with unreachable.
  globalThis.BLASTO_PROGRAM = new WebAssembly.Module(Buffer.from(
    "0061736d01000000010c0260047f7f7f7f017f600000030201010503010002071302066d656d6f72790200065f737461727400000a05010300000b", "hex"))
  try {
    const { outputFiles } = buildSync({
      stdin:{ contents:'export * from "./src/sso"; export {Access} from "./src/access"',
        resolveDir:fileURLToPath(new URL("../",import.meta.url)) },bundle:true,write:false,format:"esm",
      alias:{ ...alias, "#blasto-program":"./" + loader },
    })
    const broken = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))
    const { fleet, access } = fixture()
    const caller = { user:{ id:"owner", core_role:"owner" }, kind:"session" }
    const runtime = error => error.name === "BlastoRuntimeError"
    await assert.rejects(broken.route(fleet, access, new Request("https://app.example.com" + api.adminPath,
      { method:"PUT", body:JSON.stringify({ sso_broker_enabled:false }) }), caller, "error"), runtime)
    // The callback match check also lets a policy runtime failure through.
    assert.throws(() => broken.match(fleet, access, config, claims), runtime)
  } finally {
    rmSync(loader, { force:true })
    globalThis.BLASTO_PROGRAM = program
  }
  // Actual validation failures are still reported as SSO errors.
  const { fleet, access } = fixture()
  const response = await api.route(fleet, access, new Request("https://app.example.com" + api.adminPath,
    { method:"PUT", body:JSON.stringify({ sso_broker_enabled:"no" }) }), { user:{ id:"owner", core_role:"owner" }, kind:"session" }, "error")
  assert.equal(response.status, 400)
})
