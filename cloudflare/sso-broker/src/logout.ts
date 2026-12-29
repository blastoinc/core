import { issuer, random, sign } from "./keys"
import { audit } from "./audit"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { callService } from "./services"
import type { Store } from "./store"

export const logoutEvent = "http://schemas.openid.net/event/backchannel-logout"
export async function logout(db: Store, key: string) {
  const session = db.take(key)
  if (!session) return
  let stopped: Error | undefined
  for (const id of session.clients) {
    const client = db.get("client:"+id)
    if (!client?.verified || !client.logout_uri) continue
    try {
      const logout_token = await sign(db, { iss:issuer, aud:id, azp:id, instance_id:client.instance_id,
        org_id:client.org_id, sid:session.sid, jti:random(), events:{ [logoutEvent]:{} } }, "logout+jwt")
      await callService("logout",{ url:client.logout_uri },{ LOGOUT_TOKEN:logout_token })
      audit(db,"logout",id)
    } catch (error) {
      audit(db,"logout_failed",id)
      if (isBlastoRuntimeError(error)) stopped = error
    }
  }
  // The session has ended and every app was tried. A program that stopped is still a server error.
  if (stopped) throw stopped
  return session.slo
}
