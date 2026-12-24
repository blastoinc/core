import { allows } from "./blasto-policy"
import { digest, random } from "./keys"
import { check, type Store, type Data, required } from "./store"
import { redirectAllowed } from "./instances"

export function authorize(client: Data, q: Data) {
  check(q.client_id === client.client_id && redirectAllowed(client,required(q.redirect_uri)))
  const { response_type, scope, code_challenge, code_challenge_method, state, nonce, prompt, idp } = q
  check(allows("signInRequest",{ response_type, scope, code_challenge, code_challenge_method, state, nonce, prompt, idp,
    listed:!!idp && client.providers.includes(idp) }))
}

export async function issue(db: Store, client: Data, q: Data, session: string) {
  authorize(client,q)
  const code = random()
  db.put("code:"+await digest(code), { client_id:client.client_id, revision:client.revision,
    redirect_uri:q.redirect_uri, challenge:q.code_challenge, nonce:q.nonce, session, scope:q.scope },60)
  return code
}

export async function redeem(db: Store, client: Data, input: Data) {
  // The PKCE verifier stays here. The policy gets only its length and whether it uses allowed characters.
  const verifier = input.code_verifier
  check(allows("exchangeRequest",{ grant_type:input.grant_type,
    verifier_length:typeof verifier === "string" ? verifier.length : 0,
    verifier_charset:typeof verifier === "string" && /^[A-Za-z0-9_\-.~]+$/.test(verifier) }))
  const challenge = await digest(input.code_verifier)
  const key = "code:"+await digest(required(input.code))
  const grant = db.get(key)
  check(grant && grant.client_id === client.client_id && grant.revision === client.revision &&
    grant.redirect_uri === input.redirect_uri && grant.challenge === challenge && redirectAllowed(client,input.redirect_uri))
  db.take(key)
  return grant
}
