import { decide } from "../blasto-policy"
import { chunks } from "../fleet_state"
import { limits, sha256 } from "./legacy"
import { readFrozenLegacySnapshot, reverseAuxiliaryTables, type ReverseFreeze, type ReverseSnapshot } from "./reverse"
import { StorageUnavailable, type Store } from "./store"
import type { Tools } from "./unit"

export type ImportRow = Record<string, unknown>
const legacyTables = ["fleet", "credentials", "workers", "jobs", "events", "pending", "cutover_live", "kv"] as const
const sidecarTables = ["foreman_checkpoints", "core_checkpoints", "core_object_chunks", ...reverseAuxiliaryTables] as const
export type ReverseDestination = { kind: "legacy"; table: typeof legacyTables[number] } | { kind: "sidecar"; table: typeof sidecarTables[number] }
type Target = ReverseDestination
type Span = Target & { from: number; count: number }
type Page = Span & { sha256: string }
type Manifest = { version: 1; freeze: ReverseFreeze; forward_frozen_at: number; checks: ReverseSnapshot["checks"]; pages: Page[] }
export type ReverseEnvelope = { id: string; salt: Uint8Array<ArrayBuffer>; manifest: Uint8Array<ArrayBuffer> }
export type ReverseReceipt = { plan_id: string; next_page: number; last_sha256: string | null }
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
// TextEncoder creates a new ArrayBuffer on each call.
const utf8 = (text: string) => encoder.encode(text) as Uint8Array<ArrayBuffer>
const info = "blasto-core-cutover-reverse-v1"
const nonceLength = 12, tagLength = 16
export const reversePacketLimit = () => limits().file + nonceLength + tagLength
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const invalid = () => new StorageUnavailable("invalid frozen reverse import plan")

function* numbered(text: string) {
  let part = 0
  for (const data of chunks(text)) yield { part: part++, data }
}

function* named(values: Record<string, unknown>, field: "credentials" | "kv") {
  for (const key of Object.keys(values).sort()) yield field === "kv" ? { key, value: values[key] }
    : { id: key, data: JSON.stringify(values[key]) }
}

/** Keep the legacy table layout and command order. Sidecar rows retain their physical origin and raw data. */
function* collections({ source, sidecar }: ReverseSnapshot): Generator<[Target, Iterable<ImportRow>]> {
  const legacy: Record<typeof legacyTables[number], Iterable<ImportRow>> = {
    fleet: numbered(JSON.stringify(source.doc)), credentials: named(source.credentials, "credentials"),
    workers: source.workers ?? [], jobs: source.jobs ?? [], events: source.events ?? [], pending: source.pending ?? [],
    cutover_live: numbered(JSON.stringify({ partials: source.live?.partials ?? {}, synced: source.live?.synced ?? {} })),
    kv: named(source.kv ?? {}, "kv"),
  }
  for (const table of legacyTables) yield [{ kind: "legacy", table }, legacy[table]]
  yield [{ kind: "sidecar", table: "foreman_checkpoints" }, sidecar.legacyCheckpoints]
  yield [{ kind: "sidecar", table: "core_checkpoints" }, sidecar.unownedCheckpoints]
  yield [{ kind: "sidecar", table: "core_object_chunks" }, [...sidecar.unownedCheckpointParts, ...sidecar.auxiliaryParts]]
  for (const table of reverseAuxiliaryTables) yield [{ kind: "sidecar", table }, sidecar.auxiliary.get(table) ?? []]
}

function* plaintext(snapshot: ReverseSnapshot) {
  const { rows, file } = limits()
  for (const [target, records] of collections(snapshot)) {
    let encoded: string[] = [], length = 2, from = 0
    const page = () => ({ span: { ...target, from, count: encoded.length }, bytes: utf8("[" + encoded.join(",") + "]") })
    for (const record of records) {
      const line = JSON.stringify(record), bytes = utf8(line).length
      if (bytes + 2 > file) throw invalid()
      if (encoded.length && (encoded.length === rows || length + bytes + 1 > file)) {
        yield page()
        from += encoded.length
        encoded = []
        length = 2
      }
      length += bytes + (encoded.length ? 1 : 0)
      encoded.push(line)
    }
    if (encoded.length) yield page()
  }
}

async function keyFor(secret: string, salt: Uint8Array<ArrayBuffer>) {
  if (salt.length !== 16 || decide("cutoverGate", { kind: "request", method: "POST", path: "/api/migration/export",
    configured: secret.length, match: true, frozen: true }) !== "export") throw invalid()
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) },
    await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
}

const aad = (id: string, index: "manifest" | number) => utf8(JSON.stringify([info, id, index]))

async function encrypt(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>, binding: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(nonceLength))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: binding }, key, bytes))
  const packet = new Uint8Array(iv.length + cipher.length)
  packet.set(iv)
  packet.set(cipher, iv.length)
  return packet
}

async function decrypt(key: CryptoKey, packet: Uint8Array<ArrayBuffer>, binding: Uint8Array<ArrayBuffer>) {
  if (packet.length < nonceLength + tagLength || packet.length > reversePacketLimit()) throw invalid()
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: packet.subarray(0, nonceLength), additionalData: binding },
      key, packet.subarray(nonceLength)))
  } catch { throw invalid() }
}

/** Build a deterministic plan and encrypt its pages. Neither the source nor a destination is written. */
export async function planFrozenReverse(store: Store, freeze: ReverseFreeze, tools: Tools, secret: string,
    salt?: Uint8Array<ArrayBuffer>) {
  return sealReverseSnapshot(await readFrozenLegacySnapshot(store, freeze, tools, true), freeze, secret, salt)
}

/** Serialize the already-verified snapshot using the same plan for each encryption attempt. */
export async function sealReverseSnapshot(snapshot: ReverseSnapshot, freeze: ReverseFreeze, secret: string,
    salt = crypto.getRandomValues(new Uint8Array(16))) {
  const forward = snapshot.source.credentials.cutover
  if (forward?.frozen !== true || forward.frozen_at !== snapshot.forwardFrozenAt) throw invalid()
  const key = await keyFor(secret, salt)
  const pages: Page[] = []
  for (const { span, bytes } of plaintext(snapshot)) pages.push({ ...span, sha256: await sha256(bytes) })
  const manifest: Manifest = { version: 1, freeze: { id: freeze.id, object_id: freeze.object_id, frozen_at: freeze.frozen_at },
    forward_frozen_at: snapshot.forwardFrozenAt, checks: snapshot.checks, pages }
  const bytes = utf8(JSON.stringify(manifest))
  if (bytes.length > limits().file) throw invalid()
  const id = await sha256(bytes)
  const envelope: ReverseEnvelope = { id, salt, manifest: await encrypt(key, bytes, aad(id, "manifest")) }
  async function sealPage(index: number, value: Uint8Array<ArrayBuffer>) {
    if (pages[index]?.sha256 !== await sha256(value)) throw invalid()
    return encrypt(key, value, aad(id, index))
  }
  async function* sealedPages() {
    let index = 0
    for (const { bytes } of plaintext(snapshot)) yield await sealPage(index++, bytes)
    if (index !== pages.length) throw invalid()
  }
  async function page(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= pages.length) throw invalid()
    let at = 0
    for (const { bytes } of plaintext(snapshot)) if (at++ === index) return sealPage(index, bytes)
    throw invalid()
  }
  return { envelope, pages: sealedPages(), page, pageCount: pages.length }
}

function parsed(bytes: Uint8Array): unknown {
  try { return JSON.parse(decoder.decode(bytes)) } catch { throw invalid() }
}

function manifestFor(value: unknown, expected: ReverseFreeze): Manifest {
  const manifest = value as Manifest
  if (!expected?.id || !expected.object_id || !Number.isSafeInteger(expected.frozen_at) || expected.frozen_at <= 0 ||
      manifest?.version !== 1 || manifest.freeze?.id !== expected.id || manifest.freeze.object_id !== expected.object_id ||
      manifest.freeze.frozen_at !== expected.frozen_at || !Number.isSafeInteger(manifest.forward_frozen_at) ||
      manifest.forward_frozen_at <= 0 || manifest.forward_frozen_at > expected.frozen_at ||
      !Array.isArray(manifest.checks) || !Array.isArray(manifest.pages)) throw invalid()
  let prior = -1, from = 0
  const present = new Set<number>()
  for (const page of manifest.pages) {
    const order = page?.kind === "legacy" ? legacyTables.indexOf(page.table)
      : page?.kind === "sidecar" && sidecarTables.includes(page.table) ? legacyTables.length + sidecarTables.indexOf(page.table) : -1
    if (order > prior) from = 0
    if (order < 0 || order < prior || page.from !== from || !Number.isSafeInteger(page.count) || page.count < 1 ||
        page.count > limits().rows || !digest(page.sha256)) throw invalid()
    prior = order
    present.add(order)
    from += page.count
  }
  if (!present.has(legacyTables.indexOf("fleet")) || !present.has(legacyTables.indexOf("cutover_live"))) throw invalid()
  return manifest
}

/** Verify the manifest and prepare each page together with the receipt a future writer must commit atomically. */
export async function openReverseImport(envelope: ReverseEnvelope, secret: string, expected: ReverseFreeze) {
  if (!digest(envelope.id)) throw invalid()
  const key = await keyFor(secret, envelope.salt), id = envelope.id
  const bytes = await decrypt(key, envelope.manifest, aad(id, "manifest"))
  if (await sha256(bytes) !== id) throw invalid()
  const manifest = manifestFor(parsed(bytes), expected)
  return {
    manifest: structuredClone(manifest),
    async page(index: number, ciphertext: Uint8Array<ArrayBuffer>, receipt?: ReverseReceipt, salt?: Uint8Array<ArrayBuffer>) {
      const page = Number.isSafeInteger(index) && index >= 0 ? manifest.pages[index] : undefined
      const next = receipt ? receipt.next_page : 0
      if (!page || index > next || !Number.isSafeInteger(next) || next < 0 || next > manifest.pages.length ||
          receipt && (receipt.plan_id !== id || receipt.last_sha256 !== (next ? manifest.pages[next - 1].sha256 : null)))
        throw invalid()
      const pageKey = salt && (salt.length !== envelope.salt.length || salt.some((byte, i) => byte !== envelope.salt[i]))
        ? await keyFor(secret, salt) : key
      const bytes = await decrypt(pageKey, ciphertext, aad(id, index))
      if (await sha256(bytes) !== page.sha256) throw invalid()
      const rows = parsed(bytes)
      if (!Array.isArray(rows) || rows.length !== page.count || rows.some(row => row == null || typeof row !== "object" || Array.isArray(row)))
        throw invalid()
      if (index < next) return { action: "duplicate" as const,
        receipt: { plan_id: id, next_page: next, last_sha256: receipt!.last_sha256 } }
      return { action: "apply" as const, target: page, from: page.from, rows: rows as ImportRow[],
        receipt: { plan_id: id, next_page: index + 1, last_sha256: page.sha256 } }
    },
  }
}
