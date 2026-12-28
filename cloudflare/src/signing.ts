// Request signatures that need key material. The Blasto policies choose when to use them.

const bytes = new TextEncoder()
const hex = (data: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(data), (x) => x.toString(16).padStart(2, "0")).join("")
const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", bytes.encode(text)))
const base64url = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")

async function hmac(key: Uint8Array, text: string) {
  const secret = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", secret, bytes.encode(text)))
}

export interface AwsKeys {
  access_key_id: string
  secret_access_key: string
  session_token?: string
}

/** AWS Signature Version 4 headers for a GET request without a body. The query must already be sorted and encoded. */
export async function awsHeaders(address: string, service: string, region: string, keys: AwsKeys, now = new Date()) {
  const url = new URL(address)
  const time = now.toISOString().replace(/[:-]|\.\d+/g, "")
  const scope = [time.slice(0, 8), region, service, "aws4_request"].join("/")
  const signed: Record<string, string> = { host: url.host }
  // Storage also wants the hash of the body, in alphabetical order with the others.
  if (service === "s3") signed["x-amz-content-sha256"] = await sha256("")
  signed["x-amz-date"] = time
  if (keys.session_token) signed["x-amz-security-token"] = keys.session_token
  const names = Object.keys(signed).join(";")
  const request = ["GET", url.pathname, url.search.slice(1),
    ...Object.entries(signed).map(([name, value]) => name + ":" + value), "", names, await sha256("")].join("\n")
  let key: Uint8Array = bytes.encode("AWS4" + keys.secret_access_key)
  for (const step of scope.split("/")) key = await hmac(key, step)
  const signature = hex(await hmac(key, ["AWS4-HMAC-SHA256", time, scope, await sha256(request)].join("\n")))
  const { host, ...headers } = signed
  return { ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${keys.access_key_id}/${scope}, SignedHeaders=${names}, Signature=${signature}` }
}

export interface ServiceAccount {
  client_email: string
  private_key: string
  private_key_id?: string
}

/** The service account in a pasted key file, and what the file has. The connectorPlan policy decides whether that is enough. */
export function serviceAccount(text: unknown) {
  let account: Partial<ServiceAccount> | null = null
  try {
    account = JSON.parse(String(text))
  } catch {}
  const { client_email, private_key } = account ?? {}
  const key = typeof private_key === "string"
  return { account: account as ServiceAccount,
    has: { client_email: typeof client_email === "string" && !!client_email, private_key: key, pem: key && private_key.includes("PRIVATE KEY") } }
}

/** A Google service account assertion: a JWT signed with RS256 and valid for an hour. */
export async function googleAssertion(account: ServiceAccount, scope: string, audience: string, now = Date.now()) {
  const body = account.private_key.replace(/-----[^-]+-----|\s/g, "")
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(body), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
  const iat = Math.floor(now / 1000)
  const part = (value: unknown) => base64url(bytes.encode(JSON.stringify(value)))
  const unsigned = part({ alg: "RS256", typ: "JWT", kid: account.private_key_id }) + "." +
    part({ iss: account.client_email, scope, aud: audience, iat, exp: iat + 3600 })
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, bytes.encode(unsigned))
  return unsigned + "." + base64url(new Uint8Array(signature))
}

/** One DER value of less than 64 KiB. */
function der(tag: number, ...parts: Uint8Array[]) {
  const body = parts.flatMap((part) => [...part]), size = body.length
  return Uint8Array.from([tag, ...(size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255]), ...body])
}
// ecPublicKey with the curve P-256.
const P256 = Uint8Array.from([0x30, 0x13, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 3, 1, 7])

/** Sign with the P-256 key in a file from Apple or openssl. The result is two numbers of 32 bytes. */
async function ecdsa(pem: string, text: string) {
  const [, old, body] = /-----BEGIN (EC )?PRIVATE KEY-----([^-]+)-----END/.exec(pem) || []
  if (!body) throw new Error("not a private key")
  const raw = Uint8Array.from(atob(body.replace(/\s/g, "")), (c) => c.charCodeAt(0))
  // WebCrypto reads only PKCS #8, so a key from openssl gets its wrapping here.
  const key = await crypto.subtle.importKey("pkcs8", old ? der(0x30, der(2, Uint8Array.of(0)), P256, der(4, raw)) : raw,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes.encode(text)))
}

/** A JWT for an Apple service, signed with ES256. The App Store also wants an audience, a bundle and an end within an hour. */
export async function appleToken(pem: string, kid: string, iss: string, aud?: string, bid?: string, now = Date.now()) {
  const part = (value: unknown) => base64url(bytes.encode(JSON.stringify(value)))
  const iat = Math.floor(now / 1000)
  const unsigned = part({ alg: "ES256", kid, typ: "JWT" }) + "." + part({ iss, iat, ...(aud ? { exp: iat + 1200, aud, bid } : {}) })
  return unsigned + "." + base64url(await ecdsa(pem, unsigned))
}

/** The headers of a CloudKit GET request without a body, signed with a server-to-server key. */
export async function cloudkitHeaders(address: string, key: string, pem: string, now = new Date()) {
  const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data))
  const time = now.toISOString().replace(/\.\d+/, "")
  const empty = base64(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array())))
  const pair = await ecdsa(pem, [time, empty, new URL(address).pathname].join(":"))
  // Apple wants the two numbers in DER, without leading zeros and with one when the first bit is set.
  const whole = (data: Uint8Array) => {
    const start = data.findIndex((x) => x > 0), kept = data.slice(start < 0 ? 31 : start)
    return der(2, kept[0] > 127 ? Uint8Array.of(0) : new Uint8Array(), kept)
  }
  return { "X-Apple-CloudKit-Request-KeyID": key, "X-Apple-CloudKit-Request-ISO8601Date": time,
    "X-Apple-CloudKit-Request-SignatureV1": base64(der(0x30, whole(pair.slice(0, 32)), whole(pair.slice(32)))) }
}
