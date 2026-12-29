import { allows, decide } from "../blasto-policy"
import type { ReverseFreeze } from "./reverse"
import { reverseDigestEvidence, reversePacketLimit, type ReverseEnvelope, type ReverseReceipt } from "./reverse_plan"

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
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
export const reverseWidth = (value: unknown) => typeof value === "string" ? value.length : -1
export const reverseNumber = (value: unknown) => typeof value === "number" ? value : undefined

export function reverseProofEvidence(kind: string, backend: unknown, expected: unknown, freeze: unknown) {
  const a = object(expected) ? expected : {}, b = object(freeze) ? freeze : {}
  return { kind, backend: typeof backend === "string" ? backend.slice(0, 6) : undefined,
    expected_width: reverseWidth(a.object_id), expected_at: reverseNumber(a.frozen_at),
    attempt_width: reverseWidth(b.id), frozen_at: reverseNumber(b.frozen_at), same_object: a.object_id === b.object_id }
}

async function parse(request: Request, max: number): Promise<unknown> {
  const declared = request.headers.get("Content-Length")
  const check = decide("reverseRequestSize", { kind: "header", max, present: declared !== null,
    decimal: declared !== null && /^\d+$/.test(declared), bytes: Number(declared) })
  if (check === "large") throw large()
  if (check !== "ready") throw bad()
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

export function reversePacket(value: unknown, max: number) {
  if (!allows("reverseTransportInput", { kind: "encoded", max, length: reverseWidth(value) })) throw bad()
  let raw: string
  try { raw = atob(value as string) } catch { throw bad() }
  if (!allows("reverseTransportInput", { kind: "decoded", max, length: raw.length })) throw bad()
  return Uint8Array.from(raw, char => char.charCodeAt(0))
}

function proof(value: unknown): Proof {
  if (!object(value)) throw bad()
  const { backend, expected, freeze } = value
  if (!allows("reverseProof", reverseProofEvidence("target", backend, expected, freeze))) throw bad()
  const a = expected as Proof["expected"], b = freeze as Proof["freeze"]
  return { backend: backend as Proof["backend"], expected: { object_id: a.object_id, frozen_at: a.frozen_at },
    freeze: { id: b.id, object_id: b.object_id, frozen_at: b.frozen_at } }
}

export async function readReverseRequest(request: Request, step: ReverseStep, target: Proof["expected"]): Promise<Operation> {
  const packetLimit = reversePacketLimit()
  // Staging carries the manifest and one page. Control calls carry only small receipts and freeze identities.
  const max = Number(decide("reverseRequestSize", { kind: step === "reverse-stage" ? "stage" : "control", max: packetLimit }))
  const value = await parse(request, max)
  const common = proof(value)
  if (!allows("reverseTransportInput", { kind: "target",
    same_object: common.expected.object_id === target.object_id, same_time: common.expected.frozen_at === target.frozen_at })) throw targetChanged()
  const fields = value as Record<string, unknown>
  if (step === "reverse-stage") {
    const { envelope, index, ciphertext } = fields
    if (!object(envelope) || !allows("reverseTransportInput", { kind: "stage",
      digest: reverseDigestEvidence(envelope.id), index: reverseNumber(index) })) throw bad()
    const salt = reversePacket(envelope.salt, 16)
    if (!allows("reverseTransportInput", { kind: "salt", length: salt.length })) throw bad()
    return { ...common, step, envelope: { id: envelope.id as string, salt, manifest: reversePacket(envelope.manifest, packetLimit) },
      index: index as number, ciphertext: reversePacket(ciphertext, packetLimit) }
  }
  if (step === "reverse-apply") {
    const { receipt } = fields
    if (!object(receipt) || !allows("reverseTransportInput", { kind: "apply", digest: reverseDigestEvidence(receipt.plan_id),
      index: reverseNumber(receipt.next_page), last: reverseDigestEvidence(receipt.last_sha256) })) throw bad()
    const { plan_id, next_page, last_sha256 } = receipt as ReverseReceipt
    return { ...common, step, receipt: { plan_id, next_page, last_sha256 } }
  }
  return { ...common, step }
}
