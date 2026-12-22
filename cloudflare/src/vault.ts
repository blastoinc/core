const encode = (s: string) => new TextEncoder().encode(s)
export function b64(data: Uint8Array) {
  let s = ""
  for (let i = 0; i < data.length; i += 8192) s += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(s)
}
const decode = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0))

async function key(secret?: string) {
  if (!secret) throw Error("Missing vault key")
  return crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", encode(secret)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  )
}
export async function seal(document: unknown, secret?: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await key(secret),
    encode(JSON.stringify(document)),
  )
  return { iv: b64(iv), data: b64(new Uint8Array(data)) }
}
export async function unseal(saved: { iv: string; data: string }, secret?: string) {
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(saved.iv) },
    await key(secret),
    decode(saved.data),
  )
  return JSON.parse(new TextDecoder().decode(raw))
}
