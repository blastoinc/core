import { allows, textKinds } from "./blasto-policy"

export type Data = Record<string, any>
export function check(v: unknown): asserts v {
  if (!v) throw Error("Invalid request")
}
const enc = new TextEncoder()
function base64(bytes: Uint8Array) {
  let s = ""
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s)
}
async function key(secret: string) {
  check(secret)
  return crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", enc.encode(secret)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  )
}
export async function seal(secret: string, value: unknown, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(context) },
    await key(secret),
    enc.encode(JSON.stringify(value)),
  )
  const bytes = new Uint8Array(data.byteLength + 12)
  bytes.set(iv)
  bytes.set(new Uint8Array(data), 12)
  return base64(bytes)
}
export async function unseal(secret: string, value: string, context: string) {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: enc.encode(context) },
        await key(secret),
        bytes.slice(12),
      ),
    ),
  )
}
export async function totp(seed: string, timestamp = Date.now() / 1000) {
  if (seed.startsWith("otpauth://")) seed = new URL(seed).searchParams.get("secret")!
  let bits = ""
  for (const c of seed.toUpperCase().replace(/\s/g, "").replace(/=+$/, "")) {
    const n = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c)
    check(n >= 0)
    bits += n.toString(2).padStart(5, "0")
  }
  const bytes = Uint8Array.from(bits.match(/.{8}/g) ?? [], (s) => parseInt(s, 2))
  const k = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"])
  const counter = new ArrayBuffer(8)
  new DataView(counter).setBigUint64(0, BigInt(Math.floor(timestamp / 30)))
  const d = new DataView(await crypto.subtle.sign("HMAC", k, counter))
  return String((d.getUint32(d.getUint8(19) & 15) & 0x7fffffff) % 1000000).padStart(6, "0")
}
export function host(url: string) {
  return url ? new URL(url.includes("://") ? url : "https://" + url).hostname.replace(/\.$/, "") : ""
}
export function matches(i: Data, url: string) {
  const h = host(url)
  const domains = [...new Set([...(i.domains ?? []), ...(i.urls ?? [])].map(host))].filter(Boolean)
  return !!domains.length && allows("secretHost", { host: h, domains })
}
function metadata({
  id,
  label,
  kind,
  domains,
  urls,
  username = "",
  workspace,
  updated_at,
  password,
  totp_secret,
}: Data) {
  return {
    id,
    label,
    kind,
    domains,
    urls,
    username,
    workspace,
    updated_at,
    provider: "core_secrets",
    has_password: !!password,
    has_totp: !!totp_secret,
  }
}
export function vault(
  items: Data,
  method: string,
  path: string,
  b: Data,
  q: Data,
  workspace: string,
  now: number,
) {
  if (method === "GET") {
    const app = q.app?.toLowerCase()
    const secrets = Object.values(items)
      .filter(
        (i) =>
          (!q.kind || q.kind === i.kind) &&
          JSON.stringify(metadata(i))
            .toLowerCase()
            .includes(q.query?.toLowerCase() ?? "") &&
          (path === "secrets" ||
            (i.kind === "login" &&
              (matches(i, q.url || q.domain) ||
                (app && [i.label, i.app_name].some((x) => x?.toLowerCase() === app))))),
      )
      .map(metadata)
    return path === "secrets" ? { secrets } : { secrets, matches: secrets }
  }
  if (method === "DELETE") {
    const id = path.split("/")[1]
    check(items[id])
    delete items[id]
    return {}
  }
  const id = b.id || "core-" + crypto.randomUUID()
  check(!b.id || Object.hasOwn(items, id))
  const item = { domains: [], urls: [], ...items[id], ...b, id, workspace, updated_at: now }
  check(allows("secretItem",
    { kind: item.kind, label: item.label, domains: textKinds(item.domains), urls: textKinds(item.urls) }))
  items[id] = item
  return { secret: metadata(item) }
}
