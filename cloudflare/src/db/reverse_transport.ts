import type { ReverseFreeze } from "./reverse"
import { reversePacketLimit, type ReverseEnvelope, type ReverseReceipt } from "./reverse_plan"

export type ReverseStep = "reverse-stage" | "reverse-verify" | "reverse-apply"
type Proof = { backend: "d1" | "mysql"; expected: Omit<ReverseFreeze, "id">; freeze: ReverseFreeze }
type Operation = Proof & ({ step: "reverse-stage"; envelope: ReverseEnvelope; index: number; ciphertext: Uint8Array<ArrayBuffer> } |
  { step: "reverse-verify" } | { step: "reverse-apply"; receipt: ReverseReceipt })

export class ReverseTransportError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

const bad = () => new ReverseTransportError(400, "invalid_reverse_request")
const large = () => new ReverseTransportError(413, "reverse_request_too_large")
const targetChanged = () => new ReverseTransportError(409, "reverse_freeze_changed")
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 191
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const base64Limit = (byteCount: number) => Math.ceil(byteCount / 3) * 4

async function parse(request: Request, max: number): Promise<unknown> {
  const declared = request.headers.get("Content-Length")
  if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) throw bad()
  if (declared !== null && Number(declared) > max) throw large()
  const reader = request.body?.getReader()
  if (!reader) throw bad()
  let bytes = new Uint8Array(declared === null ? Math.min(4096, max) : Number(declared))
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const next = length + value.byteLength
      if (next > max) {
        await reader.cancel().catch(() => {})
        throw large()
      }
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(max, Math.max(next, bytes.length * 2)))
        grown.set(bytes.subarray(0, length))
        bytes = grown
      }
      bytes.set(value, length)
      length = next
    }
  } catch (error) {
    if (error instanceof ReverseTransportError) throw error
    throw bad()
  } finally {
    reader.releaseLock()
  }
  try { return JSON.parse(decoder.decode(bytes.subarray(0, length))) } catch { throw bad() }
}

function packet(value: unknown, max: number) {
  if (typeof value !== "string" || !value.length || value.length > base64Limit(max) || value.length % 4 !== 0) throw bad()
  let raw: string
  try { raw = atob(value) } catch { throw bad() }
  if (!raw.length || raw.length > max) throw bad()
  return Uint8Array.from(raw, char => char.charCodeAt(0))
}

function proof(value: unknown): Proof {
  if (!object(value)) throw bad()
  const { backend, expected, freeze } = value
  if ((backend !== "d1" && backend !== "mysql") || !object(expected) || !object(freeze) ||
      !id(expected.object_id) || !integer(expected.frozen_at) || expected.frozen_at === 0 ||
      !id(freeze.id) || !id(freeze.object_id) || freeze.object_id !== expected.object_id ||
      !integer(freeze.frozen_at) || freeze.frozen_at < expected.frozen_at) throw bad()
  return { backend, expected: { object_id: expected.object_id, frozen_at: expected.frozen_at },
    freeze: { id: freeze.id, object_id: freeze.object_id, frozen_at: freeze.frozen_at } }
}

export async function readReverseRequest(request: Request, step: ReverseStep, target: Proof["expected"]): Promise<Operation> {
  const packetLimit = reversePacketLimit()
  // Staging carries the manifest and one page. Control calls carry only small receipts and freeze identities.
  const value = await parse(request, step === "reverse-stage" ? base64Limit(packetLimit) * 2 + 4096 : 4096)
  const common = proof(value)
  if (common.expected.object_id !== target.object_id || common.expected.frozen_at !== target.frozen_at) throw targetChanged()
  const fields = value as Record<string, unknown>
  if (step === "reverse-stage") {
    const { envelope, index, ciphertext } = fields
    if (!object(envelope) || !digest(envelope.id) || !integer(index)) throw bad()
    const salt = packet(envelope.salt, 16)
    if (salt.length !== 16) throw bad()
    return { ...common, step, envelope: { id: envelope.id, salt, manifest: packet(envelope.manifest, packetLimit) },
      index, ciphertext: packet(ciphertext, packetLimit) }
  }
  if (step === "reverse-apply") {
    const { receipt } = fields
    if (!object(receipt) || !digest(receipt.plan_id) || !integer(receipt.next_page) || receipt.next_page === 0 ||
        !digest(receipt.last_sha256)) throw bad()
    return { ...common, step, receipt: { plan_id: receipt.plan_id, next_page: receipt.next_page, last_sha256: receipt.last_sha256 } }
  }
  return { ...common, step }
}
