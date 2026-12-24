import { invoke } from "./blasto-runtime"
import { digest, random } from "./keys"
import { check, type Store, type Data, required } from "./store"
import { redirectAllowed } from "./instances"

export function authorize(client: Data, q: Data) {
  check(q.client_id === client.client_id && redirectAllowed(client,required(q.redirect_uri)))
  check(q.response_type === "code" && typeof q.scope === "string" && invoke("scope", q.scope.replaceAll("\0", "_")) === "true" &&
    q.code_challenge_method === "S256" && invoke("challenge", required(q.code_challenge)) === "true" &&
    required(q.state) && required(q.nonce) && [undefined,"none","login"].includes(q.prompt))
  if (q.idp) check(client.providers.includes(q.idp))
}

export async function issue(db: Store, client: Data, q: Data, session: string) {
  authorize(client,q)
  const code = random()
  db.put("code:"+await digest(code), { client_id:client.client_id, revision:client.revision,
    redirect_uri:q.redirect_uri, challenge:q.code_challenge, nonce:q.nonce, session, scope:q.scope },60)
  return code
}

export async function redeem(db: Store, client: Data, input: Data) {
  check(input.grant_type === "authorization_code" && invoke("verifier", required(input.code_verifier)) === "true")
  const challenge = await digest(input.code_verifier)
  const key = "code:"+await digest(required(input.code))
  const grant = db.get(key)
  check(grant && grant.client_id === client.client_id && grant.revision === client.revision &&
    grant.redirect_uri === input.redirect_uri && grant.challenge === challenge && redirectAllowed(client,input.redirect_uri))
  db.take(key)
  return grant
}
