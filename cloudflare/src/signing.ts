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
  const signed: Record<string, string> = { host: url.host, "x-amz-date": time }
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
