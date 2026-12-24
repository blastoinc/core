// TOTP and WebAuthn verification, and the MFA policy. Keep in sync with blasto_node/mfa.py.
import { equal } from "./auth"
import { CORE_ROLES, check, type User } from "./rbac"

type Data = Record<string, any>

export interface Method {
  id: string
  type: string
  label: string
  created_at: string
  last_used_at: string | null
  // TOTP
  secret?: string
  algorithm?: string
  last_counter?: number
  // WebAuthn
  credential_id?: string
  public_key?: string
  sign_count?: number
  transports?: string[]
}
export interface Policy {
  mode: string
  required_roles: string[]
  allowed_methods: string[]
  required_methods: string[]
}

export const METHODS = ["totp", "security_key", "passkey"]
const ISSUER = "Blasto"
const UP = 0x01, UV = 0x04, BE = 0x08, AT = 0x40 // authenticator data flags

const encoder = new TextEncoder()
export const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
export const decode = (text: string) => {
  check(typeof text === "string" && /^[\w-]*={0,2}$/.test(text), "Invalid base64url")
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
}
export const random = (size: number) => encode(crypto.getRandomValues(new Uint8Array(size)))
const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data))
const number = (bytes: Uint8Array) => bytes.reduce((n, b) => n * 256 + b, 0)

// Policy

/** Validate a policy and fill in its defaults. */
export function resolvePolicy(data?: Data | null): Policy {
  const policy = { mode: "optional", required_roles: [], allowed_methods: METHODS, required_methods: [], ...data }
  check(Object.keys(policy).length === 4, "Invalid MFA policy")
  const list = (values: unknown, known: string[]) => {
    check(Array.isArray(values) && values.every((v) => known.includes(v)), "Invalid MFA policy")
    return [...new Set<string>(values)]
  }
  const mode: string = policy.mode
  check(["optional", "required", "required_for_roles"].includes(mode), "Invalid MFA mode")
  const required_roles = list(policy.required_roles, Object.keys(CORE_ROLES))
  const allowed_methods = list(policy.allowed_methods, METHODS)
  const required_methods = list(policy.required_methods, METHODS)
  check(allowed_methods.length, "Allow at least one MFA method")
  check(required_methods.every((m) => allowed_methods.includes(m)), "Required methods must be allowed")
  check(mode !== "required_for_roles" || required_roles.length, "Choose the roles that need MFA")
  return { mode, required_roles, allowed_methods, required_methods }
}

export const mfaRequiredForUser = (user: User, policy: Policy) =>
  policy.mode === "required" || (policy.mode === "required_for_roles" && policy.required_roles.includes(user.core_role))

const accepted = (policy: Policy) => policy.required_methods.length ? policy.required_methods : policy.allowed_methods

/** The enrolled methods the policy accepts. Any one of required_methods is enough. */
export const qualifyingMethods = (user: User, policy: Policy) =>
  user.mfa.filter((m) => accepted(policy).includes(m.type))

/** Whether the user is enrolled well enough. It says nothing about the current session. */
export const userSatisfiesMfaPolicy = (user: User, policy: Policy) =>
  !mfaRequiredForUser(user, policy) || qualifyingMethods(user, policy).length > 0

/** Decide whether a user may continue. verified is the ID or type of a method they just used.
 * When the policy is optional, the user may continue even if no method is enrolled. */
export function enforceMfaPolicy(user: User, policy: Policy, verified?: string | null) {
  const required = mfaRequiredForUser(user, policy), methods = qualifyingMethods(user, policy)
  const method_accepted = !!verified && methods.some((m) => m.id === verified || m.type === verified)
  const permitted = !required || method_accepted
  return {
    user_id: user.id, required, enrolled: methods.length > 0, enrollment_required: required && !methods.length,
    method_accepted, permitted, accepted_methods: accepted(policy),
    reason: permitted ? "permitted" : methods.length ? "verification_required" : "enrollment_required",
  }
}

// TOTP (RFC 6238)

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

export const totpSecret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => BASE32[b & 31]).join("")

export function totpUri(secret: string, account: string, algorithm = "SHA1", step = 30, issuer = ISSUER) {
  const query = Object.entries({ secret, issuer, algorithm, digits: 6, period: step })
    .map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&")
  return "otpauth://totp/" + encodeURIComponent(issuer + ":" + account) + "?" + query
}

export async function totpCode(secret: string, counter: number, algorithm = "SHA1") {
  check(["SHA1", "SHA256"].includes(algorithm), "Invalid TOTP algorithm")
  const bits = Array.from(secret, (c) => BASE32.indexOf(c).toString(2).padStart(5, "0")).join("")
  const raw = Uint8Array.from(bits.match(/.{8}/g)!, (byte) => parseInt(byte, 2))
  const hash = algorithm === "SHA1" ? "SHA-1" : "SHA-256"
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash }, false, ["sign"])
  const message = new DataView(new ArrayBuffer(8))
  message.setBigUint64(0, BigInt(counter))
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message.buffer))
  const offset = mac[mac.length - 1] & 15
  const value = new DataView(mac.buffer).getUint32(offset) & 0x7fffffff
  return String(value % 1000000).padStart(6, "0")
}

/** The time step a code matches, or null. Steps up to last were already used. */
export async function verifyTotp(secret: string, code: unknown,
  { now = Date.now() / 1000, algorithm = "SHA1", step = 30, window = 1, last = -1 } = {}) {
  if (typeof code !== "string") return null
  const digits = code.replace(/\s/g, ""), current = Math.floor(now / step)
  let matched: number | null = null
  for (let counter = Math.max(0, current - window); counter <= current + window; counter++) {
    const same = equal(digits, await totpCode(secret, counter, algorithm))
    if (same && counter > last) matched = counter
  }
  return matched
}

// WebAuthn (ES256 only)

const rpId = (origin: string) => new URL(origin).hostname
const descriptors = (user: User) => user.mfa.filter((m) => m.type !== "totp")
  .map((m) => ({ type: "public-key", id: m.credential_id, transports: m.transports }))

export function creationOptions(challenge: string, origin: string, user: User, kind: string) {
  const passkey = kind === "passkey", name = user.email || user.username
  return {
    challenge, rp: { id: rpId(origin), name: ISSUER },
    user: { id: encode(encoder.encode(user.id)), name, displayName: user.display_name || name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: 300000, attestation: "none",
    excludeCredentials: descriptors(user),
    authenticatorSelection: {
      residentKey: passkey ? "required" : "discouraged", requireResidentKey: passkey,
      userVerification: passkey ? "required" : "preferred",
      ...(passkey ? {} : { authenticatorAttachment: "cross-platform" }),
    },
  }
}

export function requestOptions(challenge: string, origin: string, user: User) {
  const passkeys = user.mfa.every((m) => m.type === "totp" || m.type === "passkey")
  return { challenge, rpId: rpId(origin), timeout: 300000, allowCredentials: descriptors(user),
    userVerification: passkeys ? "required" : "preferred" }
}

// Decode the CBOR subset authenticators use. Returns the value and the next offset.
function cbor(data: Uint8Array, at = 0, depth = 0): [any, number] {
  check(at < data.length && depth < 8, "Invalid CBOR")
  const major = data[at] >> 5
  let info = data[at++] & 31
  if (major === 7) {
    check(info >= 20 && info <= 22, "Invalid CBOR")
    return [[false, true, null][info - 20], at]
  }
  if (info >= 24) {
    check(info < 28, "Invalid CBOR")
    const size = 1 << (info - 24)
    check(at + size <= data.length, "Invalid CBOR")
    info = number(data.subarray(at, at += size))
  }
  if (major < 2) return [major ? -1 - info : info, at]
  check(major < 6 && info <= data.length, "Invalid CBOR")
  if (major < 4) {
    check(at + info <= data.length, "Invalid CBOR")
    const value = data.slice(at, at += info)
    return [major === 2 ? value : new TextDecoder().decode(value), at]
  }
  const items: any[] = []
  for (let i = 0; i < info * (major - 3); i++) {
    const [item, next] = cbor(data, at, depth + 1)
    items.push(item)
    at = next
  }
  if (major === 4) return [items, at]
  const map = new Map<unknown, unknown>()
  for (let i = 0; i < items.length; i += 2) map.set(items[i], items[i + 1])
  return [map, at]
}

function clientData(response: Data, kind: string, challenge: string, origin: string) {
  const raw = decode(response.clientDataJSON), client: Data = JSON.parse(new TextDecoder().decode(raw))
  check(client.type === kind, "Wrong WebAuthn operation")
  check(typeof client.challenge === "string" && equal(client.challenge, challenge), "Wrong challenge")
  check(client.origin === origin && !client.crossOrigin, "Wrong origin")
  return raw
}

async function authenticatorData(data: Uint8Array, origin: string, verified: boolean) {
  const expected = await sha256(encoder.encode(rpId(origin)))
  check(data.length >= 37 && equal(encode(data.subarray(0, 32)), encode(expected)), "Wrong relying party")
  check(data[32] & UP, "User presence is required")
  check(data[32] & UV || !verified, "User verification is required")
  return { flags: data[32], sign_count: number(data.subarray(33, 37)) }
}

const publicKey = (point: Uint8Array) =>
  crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])

/** Check a new credential and return the fields to store. The authenticator's make is not attested. */
export async function verifyRegistration(credential: Data, challenge: string, origin: string, kind: string) {
  const { response } = credential
  clientData(response, "webauthn.create", challenge, origin)
  const attestation = cbor(decode(response.attestationObject))[0]
  check(attestation instanceof Map, "Invalid attestation")
  const data = attestation.get("authData")
  check(data instanceof Uint8Array, "Invalid attestation")
  const bytes = new Uint8Array(data)
  const { flags, sign_count } = await authenticatorData(bytes, origin, kind === "passkey")
  check(flags & AT && bytes.length > 55, "Missing credential")
  check(kind === "passkey" || !(flags & BE), "Synced credentials must be added as a passkey")
  const end = 55 + number(bytes.subarray(53, 55)), credential_id = encode(bytes.subarray(55, end))
  check(end > 55 && credential_id === credential.id, "Wrong credential")
  const cose = cbor(bytes, end)[0]
  check(cose instanceof Map && cose.get(1) === 2 && cose.get(3) === -7 && cose.get(-1) === 1,
    "Only ES256 credentials are supported")
  const x = cose.get(-2), y = cose.get(-3)
  check(x instanceof Uint8Array && y instanceof Uint8Array && x.length === 32 && y.length === 32, "Invalid public key")
  const point = new Uint8Array([4, ...x, ...y])
  await publicKey(point)
  const transports = response.transports ?? []
  check(Array.isArray(transports) && transports.length <= 8 &&
    transports.every((t) => typeof t === "string" && t.length <= 32), "Invalid transports")
  return { credential_id, public_key: encode(point), sign_count, transports: transports as string[] }
}

// WebAuthn signs in DER. Web Crypto wants the two numbers as 64 bytes.
function rawSignature(der: Uint8Array) {
  check(der[0] === 0x30 && der[1] === der.length - 2, "Invalid signature")
  const raw = new Uint8Array(64)
  let at = 2
  for (const end of [32, 64]) {
    check(der[at] === 2 && at + 2 + der[at + 1] <= der.length, "Invalid signature")
    let value = der.subarray(at + 2, at += 2 + der[at + 1])
    while (value.length > 32 && value[0] === 0) value = value.subarray(1)
    check(value.length && value.length <= 32, "Invalid signature")
    raw.set(value, end - value.length)
  }
  check(at === der.length, "Invalid signature")
  return raw
}

/** Check a signed challenge against a stored method and return the new signature count. */
export async function verifyAssertion(credential: Data, challenge: string, origin: string, method: Method) {
  check(credential.id === method.credential_id, "Wrong credential")
  const { response } = credential
  const client = clientData(response, "webauthn.get", challenge, origin)
  const data = decode(response.authenticatorData)
  const { sign_count } = await authenticatorData(data, origin, method.type === "passkey")
  const signed = new Uint8Array([...data, ...await sha256(client)])
  check(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await publicKey(decode(method.public_key!)),
    rawSignature(decode(response.signature)), signed), "Invalid signature")
  // Authenticators without a counter always send 0. Otherwise a repeated count means a cloned key.
  check(sign_count > method.sign_count! || (sign_count === 0 && method.sign_count === 0), "Signature count did not increase")
  return sign_count
}
