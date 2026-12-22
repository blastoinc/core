import { issuer, random, sign } from "./keys"
import { audit } from "./audit"
import type { Store } from "./store"

export const logoutEvent = "http://schemas.openid.net/event/backchannel-logout"
export async function logout(db: Store, key: string) {
  const session = db.take(key)
  if (!session) return
  for (const id of session.clients) {
    const client = db.get("client:"+id)
    if (!client?.verified || !client.logout_uri) continue
    try {
      const logout_token = await sign(db, { iss:issuer, aud:id, azp:id, instance_id:client.instance_id,
        org_id:client.org_id, sid:session.sid, jti:random(), events:{ [logoutEvent]:{} } }, "logout+jwt")
      const response = await fetch(client.logout_uri,{ method:"POST", redirect:"error",
        signal:AbortSignal.timeout(5000), body:new URLSearchParams({ logout_token }) })
      if (!response.ok) throw Error()
      audit(db,"logout",id)
    } catch {
      audit(db,"logout_failed",id)
    }
  }
  return session.slo
}
