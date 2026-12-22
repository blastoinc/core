import { now, type Store } from "./store"

export function audit(db: Store, event: string, client_id?: string, idp?: string) {
  const time = now()
  db.put("audit:"+time+":"+crypto.randomUUID(), { time, event, client_id, idp }, 90*86400)
}
