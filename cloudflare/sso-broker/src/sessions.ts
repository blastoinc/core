import { digest, random } from "./keys"
import { check, now, type Data, type Store } from "./store"
import { enforce, pairwise } from "./policy"

export const cookieName = "__Host-blasto"
export const cookie = (value: string, name=cookieName, ttl=86400) =>
  name+"="+value+"; Path=/; Secure; HttpOnly; SameSite="+(name === cookieName ? "Lax" : "None")+"; Max-Age="+ttl
export const read = (r: Request, name=cookieName) => r.headers.get("Cookie")?.split(/;\s*/)
  .find(v=>v.startsWith(name+"="))?.slice(name.length+1) ?? ""

export async function create(db: Store, identity: Data, connection: string, slo?: Data) {
  const raw = random(), key = "session:"+await digest(raw)
  db.put(key, { identity, connection, slo, sid:random(), auth_time:now(), clients:[] },86400)
  return { key, header:cookie(raw) }
}

export async function allow(db: Store, client: Data, key: string, connection: string) {
  const session = db.get(key)
  check(session && session.connection === connection)
  const { identity, auth_time, sid } = session
  // Certificate rotation invalidates session reuse, but the signed IdP entity and NameID stay stable.
  const subjectScope = identity.idp.startsWith("saml") ? identity.idp : connection
  const sub = await pairwise(db,client.org_id,identity,subjectScope)
  const user = { ...identity, sub, auth_time, sid }
  enforce(client,user)
  const live = db.get(key)
  check(live && db.get("client:"+client.client_id)?.revision === client.revision)
  if (!live.clients.includes(client.client_id)) {
    live.clients.push(client.client_id)
    db.put(key,live,Math.max(1,auth_time+86400-now()))
  }
  return user
}
