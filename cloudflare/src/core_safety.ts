import { allows, holds, textKinds } from "./blasto-policy"
import { isBlastoRuntimeError, logBlastoRuntimeError } from "./blasto-runtime"
import { t } from "./i18n"
import { resolveLanguage } from "./languages"

export interface SafetyEnv {
  BLASTO_CORE_SAFETY_PUBLIC_KEY?: string
  CORE_SAFETY_PUBLIC_KEY?: string
  BLASTO_CORE_SAFETY_REQUIRED?: string
  CORE_SAFETY_REQUIRED?: string
}

function encode(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function decode(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error()
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0))
  if (encode(bytes.buffer) !== value) throw Error()
  return bytes
}

export async function publicKey(value: string) {
  if (value.startsWith("-----BEGIN PUBLIC KEY-----")) {
    const pem = value.match(/^-----BEGIN PUBLIC KEY-----([\s\S]+)-----END PUBLIC KEY-----$/)
    if (!pem) throw Error()
    const der = Uint8Array.from(atob(pem[1].replace(/\s/g, "")), c => c.charCodeAt(0))
    return crypto.subtle.importKey("spki", der, "Ed25519", true, ["verify"])
  }
  if (value.startsWith("{")) {
    const jwk = JSON.parse(value)
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || "d" in jwk) throw Error()
    value = jwk.x
  }
  return crypto.subtle.importKey("raw", decode(value), "Ed25519", true, ["verify"])
}

const seen = new Map<string, number>()
let lastCleanup = 0

function consume(nonce: string, issued: number, expiry: number) {
  const now = Math.floor(Date.now() / 1000)
  if (issued > now || expiry <= now) return false
  if (now !== lastCleanup) {
    for (const [key, end] of seen) if (end <= now) seen.delete(key)
    lastCleanup = now
  }
  if (seen.has(nonce) || seen.size >= 65536) return false
  seen.set(nonce, expiry)
  return true
}

async function verify(request: Request, key: string, token: string) {
  const parts = token.split(".")
  if (parts.length !== 3) return false
  const [head, payload, signature] = parts
  const pub = await publicKey(key)
  const data = new TextEncoder().encode(head + "." + payload)
  if (!await crypto.subtle.verify("Ed25519", pub, decode(signature), data)) return false
  const parse = (part: string) => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decode(part)))
  const kid = encode(await crypto.subtle.exportKey("raw", pub) as ArrayBuffer), c = parse(payload)
  const url = new URL(request.url)
  const { method, path, iat, exp, screened, path_type, decision, decision_id, nonce } = c
  return allows("attestation", { header: parse(head), kid, method: request.method, path: url.pathname + url.search,
    claims: { method, path, iat, exp, screened, path_type, decision, decision_id, nonce, categories: textKinds(c.categories) } }) &&
    c.body_hash === encode(await crypto.subtle.digest("SHA-256", await request.clone().arrayBuffer())) &&
    consume(c.nonce, c.iat, c.exp)
}

export async function safetyFailure(request: Request, env: SafetyEnv) {
  const key = (env.BLASTO_CORE_SAFETY_PUBLIC_KEY || env.CORE_SAFETY_PUBLIC_KEY || "").trim()
  const flag = (env.BLASTO_CORE_SAFETY_REQUIRED || env.CORE_SAFETY_REQUIRED || "").trim()
  const token = request.headers.get("X-Core-Safety-Attestation")
  try {
    if (flag && holds("safetyExempt", flag)) return
    if (key && token && await verify(request, key, token)) return
  } catch (error) {
    if (isBlastoRuntimeError(error)) {
      logBlastoRuntimeError(error)
      return Response.json({ error: "Blasto runtime unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
    // Malformed keys and tokens share the same public failure.
  }
  const cookie = request.headers.get("Cookie")?.match(/(?:^|;\s*)blasto_language=([^;]+)/)?.[1]
  const lang = resolveLanguage(cookie, request.headers.get("Accept-Language"))
  return Response.json({ ok: false, api_version: "v1", code: "safety_attestation_required",
    error: t("safety_attestation_required", lang) }, { status: 403, headers: { "Cache-Control": "no-store" } })
}
