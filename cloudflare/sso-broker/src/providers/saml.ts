import { issuer } from "../keys"
import { https } from "../instances"
import { check, required, type Data } from "../store"
import { identity } from "../policy"
import { callService } from "../services"
import type { Env } from "./index"

const protocol = "urn:oasis:names:tc:SAML:2.0:protocol"
const assertion = "urn:oasis:names:tc:SAML:2.0:assertion"
const post = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
export const sp = (client: Data, name: string) => issuer+"/saml/"+client.client_id+"."+name
export const metadata = (base: string) =>
  '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="'+base+'/metadata">'+
  '<SPSSODescriptor protocolSupportEnumeration="'+protocol+'" WantAssertionsSigned="true">'+
  '<AssertionConsumerService Binding="'+post+'" Location="'+base+'/acs" index="0"/></SPSSODescriptor></EntityDescriptor>'

// GAP-08: Blasto cannot check a SAML signature yet, so the SAML Worker does. A signed response is a sign-in
// credential, which a Blasto program never receives.
async function companion(env: Env, payload: Data) {
  check(env.SAML)
  const result = await env.SAML.fetch("https://saml.internal/verify",{
    method:"POST",body:JSON.stringify(payload),headers:{"Content-Type":"application/json"},
  })
  check(result.ok)
  return result.json<Data>()
}

export async function config(env: Env, app: Data) {
  let xml = app.metadata_xml
  if (app.metadata_url) xml = await callService("page",{ url:https(app.metadata_url).href })
  if (!xml) return app
  const data = await companion(env,{ metadata:xml })
  check(!app.entity_id || app.entity_id === data.entity_id)
  return { ...data, ...app, certs:app.certs ?? data.certs }
}

export const escape = (s: string) => s.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;")
export function request(base: string, destination: string, id: string, logout?: Data) {
  const tag = logout ? "LogoutRequest" : "AuthnRequest"
  const content = logout ? '<s:NameID>'+escape(logout.sub)+'</s:NameID>'+
    (logout.index ? '<p:SessionIndex>'+escape(logout.index)+'</p:SessionIndex>' : "") : ""
  return '<p:'+tag+' xmlns:p="'+protocol+'" xmlns:s="'+assertion+'" ID="_'+id+'" Version="2.0" IssueInstant="'+
    new Date().toISOString()+'" Destination="'+escape(https(destination).href)+'"'+
    (logout ? "" : ' AssertionConsumerServiceURL="'+base+'/acs" ProtocolBinding="'+post+'"')+
    '><s:Issuer>'+base+'/metadata</s:Issuer>'+content+'</p:'+tag+'>'
}

export async function consume(env: Env, base: string, app: Data, flow: Data, response: string) {
  const idp = await config(env,app)
  const result = await companion(env,{ response:requiredResponse(response), request_id:"_"+flow.state, acs:base+"/acs",
    audience:base+"/metadata", entity_id:required(idp.entity_id), certs:idp.certs, group_claim:idp.group_claim })
  return { user:identity(flow.name,idp.entity_id,result), slo:idp.slo_url ?
    { base, url:https(idp.slo_url).href, index:result.index, sub:result.sub } : undefined }
}

function requiredResponse(response: string) {
  check(response && response.length <= 1000000)
  return response
}
