import { allows, ask, decide } from "../blasto-policy"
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
export const reverseDigestEvidence = (value: unknown) =>
  typeof value === "string" ? value.slice(0, 65).replace(/[^a-f0-9]/g, "?") : undefined
const number = (value: unknown) => typeof value === "number" ? value : undefined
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
  for (const table of ask("reversePlanTables", "legacy").split(" ") as typeof legacyTables[number][])
    yield [{ kind: "legacy", table }, legacy[table]]
  const retained: Record<string, Iterable<ImportRow>> = {
    foreman_checkpoints: sidecar.legacyCheckpoints, core_checkpoints: sidecar.unownedCheckpoints,
    core_object_chunks: [...sidecar.unownedCheckpointParts, ...sidecar.auxiliaryParts], ...Object.fromEntries(sidecar.auxiliary),
  }
  for (const table of ask("reversePlanTables", "sidecar").split(" ") as typeof sidecarTables[number][])
    yield [{ kind: "sidecar", table }, retained[table] ?? []]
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
  if (!allows("reverseTransportInput", { kind: "frozen-target", phase: forward?.frozen === true ? "frozen" : "open",
    same_object: snapshot.source.object_id === freeze.object_id, same_time: forward?.frozen_at === snapshot.forwardFrozenAt })) throw invalid()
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
    if (!allows("reverseTransportInput", { kind: "page", index, count: pages.length, same_plan: true })) throw invalid()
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
  if (decide("reversePlanStep", { kind: "manifest", version: number(manifest?.version),
    forward_at: number(manifest?.forward_frozen_at), frozen_at: number(expected?.frozen_at),
    same_attempt: !!expected?.id && manifest?.freeze?.id === expected.id,
    same_object: !!expected?.object_id && manifest?.freeze?.object_id === expected.object_id,
    same_time: manifest?.freeze?.frozen_at === expected?.frozen_at,
    checks: Array.isArray(manifest?.checks), pages: Array.isArray(manifest?.pages) }) !== "ready") throw invalid()
  const orderOf = new Map(["legacy", "sidecar"].flatMap(kind => ask("reversePlanTables", kind).split(" ")
    .map(table => kind + ":" + table)).map((key, order) => [key, order]))
  const { rows: limit } = limits()
  let prior = -1, from = 0
  const present = new Set<string>()
  for (const page of manifest.pages) {
    const table = typeof page?.kind === "string" && typeof page?.table === "string"
      ? page.kind + ":" + page.table : ""
    const order = orderOf.get(table) ?? -1
    const step = decide("reversePlanStep", { kind: "span", order, prior, next: from, from: number(page?.from),
      count: number(page?.count), limit, digest: reverseDigestEvidence(page?.sha256) })
    if (step === "new-table") from = 0
    else if (step !== "ready") throw invalid()
    prior = order
    present.add(table)
    from += page.count
  }
  if (decide("reversePlanStep", { kind: "tables", fleet: present.has("legacy:fleet"),
    live: present.has("legacy:cutover_live") }) !== "ready") throw invalid()
  return manifest
}

/** Verify the manifest and prepare each page together with the receipt a future writer must commit atomically. */
export async function openReverseImport(envelope: ReverseEnvelope, secret: string, expected: ReverseFreeze) {
  if (decide("reversePlanStep", { kind: "digest", digest: reverseDigestEvidence(envelope.id) }) !== "ready") throw invalid()
  const key = await keyFor(secret, envelope.salt), id = envelope.id
  const bytes = await decrypt(key, envelope.manifest, aad(id, "manifest"))
  if (await sha256(bytes) !== id) throw invalid()
  const manifest = manifestFor(parsed(bytes), expected)
  return {
    manifest: structuredClone(manifest),
    async page(index: number, ciphertext: Uint8Array<ArrayBuffer>, receipt?: ReverseReceipt, salt?: Uint8Array<ArrayBuffer>) {
      const page = manifest.pages[index]
      const next = receipt ? receipt.next_page : 0
      const action = decide("reversePlanStep", { kind: "page", index: number(index), next: number(next), count: manifest.pages.length,
        present: !!page, received: !!receipt, same_plan: receipt?.plan_id === id,
        same_last: receipt?.last_sha256 === (next ? manifest.pages[next - 1]?.sha256 : null) })
      if (action !== "duplicate" && action !== "apply") throw invalid()
      const pageKey = salt && (salt.length !== envelope.salt.length || salt.some((byte, i) => byte !== envelope.salt[i]))
        ? await keyFor(secret, salt) : key
      const bytes = await decrypt(pageKey, ciphertext, aad(id, index))
      if (await sha256(bytes) !== page.sha256) throw invalid()
      const rows = parsed(bytes)
      const list = Array.isArray(rows) ? rows : undefined
      if (decide("reversePlanStep", { kind: "rows", actual: list?.length, count: page.count,
        records: list?.every(row => row != null && typeof row === "object" && !Array.isArray(row)) }) !== "ready")
        throw invalid()
      if (action === "duplicate") return { action: "duplicate" as const,
        receipt: { plan_id: id, next_page: next, last_sha256: receipt!.last_sha256 } }
      return { action: "apply" as const, target: page, from: page.from, rows: rows as ImportRow[],
        receipt: { plan_id: id, next_page: index + 1, last_sha256: page.sha256 } }
    },
  }
}
