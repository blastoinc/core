import { check, now, required, type Data, type Store } from "./store"

export const issuer = "https://auth.blasto.dev"
const encoder = new TextEncoder()
export const bytes = (s: string) => encoder.encode(s)
export const b64 = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)))
  .replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "")
export const decode = (s: string) => Uint8Array.from(atob(s.replaceAll("-","+").replaceAll("_","/")), c=>c.charCodeAt(0))
export const random = () => b64(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer)
export const digest = async (s: string) => b64(await crypto.subtle.digest("SHA-256", bytes(s)))
const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
const ec = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }
const encode = (value: Data) => b64(bytes(JSON.stringify(value)).buffer as ArrayBuffer)
const parse = (s: string) => JSON.parse(new TextDecoder().decode(decode(s)))

export async function verifyJWT(jwt: string, keys: (kid: string) => Promise<Data[]>, upstream = false) {
  const parts = jwt.split(".")
  check(parts.length === 3 && parts.every(p=>/^[\w-]+$/.test(p)))
  const header = parse(parts[0]), kid = required(header.kid), alg = header.alg
  check(!("crit" in header) && (alg === "RS256" || alg === "EdDSA" || upstream && alg === "ES256"))
  const matches = (await keys(kid)).filter(k=>k.kid === kid && (!k.use || k.use === "sig") && (!k.alg || k.alg === alg))
  check(matches.length === 1)
  const jwk = matches[0]
  const algorithm = alg === "RS256" ? rsa : alg === "ES256" ? ec : { name: "Ed25519" }
  check(alg === "RS256" ? jwk.kty === "RSA" : jwk.crv === (alg === "ES256" ? "P-256" : "Ed25519"))
  const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, algorithm, false, ["verify"])
  check(await crypto.subtle.verify(algorithm, key, decode(parts[2]), bytes(parts[0]+"."+parts[1])))
  const claims = parse(parts[1]), time = now()
  check(Number.isSafeInteger(claims.exp) && claims.exp > time && Number.isSafeInteger(claims.iat) &&
    claims.iat <= time+30 && claims.iat < claims.exp &&
    (claims.nbf === undefined || Number.isSafeInteger(claims.nbf) && claims.nbf <= time+30))
  return { header, claims }
}

async function generate() {
  const pair = await crypto.subtle.generateKey({ ...rsa, publicExponent: new Uint8Array([1,0,1]), modulusLength: 2048 },
    true, ["sign","verify"]) as CryptoKeyPair
  const kid = random()
  return { public: { ...await crypto.subtle.exportKey("jwk", pair.publicKey), kid, use: "sig", alg: "RS256" },
    private: await crypto.subtle.exportKey("jwk", pair.privateKey) }
}

export async function keyring(db: Store, rotate = false, emergency = false): Promise<Data> {
  const old = db.get("keys")
  if (old && !rotate && old.until > now()) return old
  const current = old?.next ?? await generate(), next = await generate()
  const latest = db.get("keys")
  if (latest && latest.current.public.kid !== old?.current.public.kid) return latest
  const ring = { current, next, previous: emergency ? undefined : old?.current.public, until: now()+30*86400 }
  db.put("keys", ring)
  return ring
}

export async function jwks(db: Store) {
  const ring = await keyring(db)
  return { keys: [ring.current.public, ring.next.public, ring.previous].filter(Boolean) }
}

export async function jwt(header: Data, claims: Data, key: CryptoKey) {
  const data = encode(header)+"."+encode(claims)
  return data+"."+b64(await crypto.subtle.sign(header.alg === "ES256" ? ec : rsa, key, bytes(data)))
}

export async function sign(db: Store, claims: Data, typ = "JWT") {
  const { current } = await keyring(db)
  const key = await crypto.subtle.importKey("jwk", current.private, rsa, false, ["sign"])
  const iat = now()
  return jwt({ alg:"RS256", kid:current.public.kid, typ }, { ...claims, iss:issuer, iat, exp:iat+300 }, key)
}

export async function appleSecret(app: Data) {
  const key = await crypto.subtle.importKey("pkcs8", decode(required(app.private_key).replace(/-----[^-]+-----|\s/g,"")),
    ec, false, ["sign"])
  return jwt({ alg:"ES256", kid:required(app.key_id) }, { iss:required(app.team_id), aud:"https://appleid.apple.com",
    sub:app.client_id, iat:now(), exp:now()+600 }, key)
}
