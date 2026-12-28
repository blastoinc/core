import { equal } from "../auth"
import { allows, decide } from "../blasto-policy"
import type { Env } from "../index"
import { b64 } from "../vault"
import { serviceTools } from "./request"
import type { ReverseFreeze } from "./reverse"
import { freezeDirect, inspectDirectFreeze, type ForwardIdentity } from "./reverse_freeze"
import { planFrozenReverse, reverseDigestEvidence } from "./reverse_plan"
import { reverseNumber, reversePacket, reverseProofEvidence, ReverseTransportError, reverseWidth } from "./reverse_transport"
import { openStore, StorageUnavailable, type Store } from "./store"

const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
const invalid = () => reply({ error: "invalid_request" }, 400)

async function selectors(request: Request, url: URL): Promise<Record<string, unknown> | undefined> {
  if (request.method === "GET") {
    const q = url.searchParams
    return { backend: q.get("backend"), id: q.get("id") ?? undefined,
      expected: { object_id: q.get("object_id"), frozen_at: Number(q.get("forward_frozen_at")) } }
  }
  const max = Number(decide("reverseRequestSize", { kind: "control" }))
  const reader = request.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let input = "", bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > max) { await reader.cancel(); return }
      input += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(input + decoder.decode())
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { return undefined }
  finally { reader.releaseLock() }
}

function saltFrom(value: unknown): Uint8Array<ArrayBuffer> | undefined {
  try {
    const bytes = reversePacket(value, 16)
    if (b64(bytes) === value) return bytes
  } catch (error) {
    if (!(error instanceof ReverseTransportError)) throw error
  }
}

/** Verify the actual original object for every call, independent of the cached serving decision. */
async function original(env: Env, expected: ForwardIdentity) {
  const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
  const id = namespace?.idFromName("default")
  if (!namespace || !id || id.toString() !== expected.object_id) throw new StorageUnavailable("original Durable Object is unavailable")
  const state = await namespace.get(id).moved().catch(error => {
    throw new StorageUnavailable("cannot check the original Durable Object freeze", error)
  })
  if (!allows("reverseTransportInput", { kind: "frozen-target", phase: state.frozen ? "frozen" : "open",
    same_object: true, same_time: state.frozen_at === expected.frozen_at })) throw new StorageUnavailable("original Durable Object freeze changed")
}

async function requireFrozen(store: Store, expected: ForwardIdentity, freeze: ReverseFreeze) {
  const held = await inspectDirectFreeze(store, expected, freeze.id)
  if (!allows("reverseTransportInput", { kind: "frozen-target", phase: held.state,
    same_object: held.object_id === freeze.object_id, same_time: "frozen_at" in held && held.frozen_at === freeze.frozen_at }))
    throw new StorageUnavailable("direct database freeze changed")
}

/** Internal source transport for an authenticated rollback driver. It never thaws either store. */
export async function reverseSource(request: Request, env: Env) {
  const secret = env.CORE_MIGRATION_SECRET ?? "", url = new URL(request.url)
  const step = decide("cutoverGate", { kind: "request", reverse_source: true, frozen: false, method: request.method, path: url.pathname,
    configured: secret.length, match: !!secret && equal(request.headers.get("X-Blasto-Migration-Secret") ?? "", secret) })
  if (step === "denied") return reply({ error: "forbidden" }, 403)
  if (step !== "reverse-freeze" && step !== "reverse-plan" && step !== "reverse-page") return reply({ error: "not_found" }, 404)
  // Queue deliveries must participate in the same admission gate before this build can drain them.
  if (Reflect.get(env, "CORE_JOBS") || Reflect.get(env, "CORE_TELEMETRY"))
    throw new StorageUnavailable("queue consumers do not participate in this rollback build")

  const data = await selectors(request, url), expected = data?.expected as ForwardIdentity
  const backend = data?.backend
  if (!data || !allows("reverseProof", reverseProofEvidence("source-freeze", backend, expected, undefined))) return invalid()

  const store = await openStore(env)
  try {
    if (backend !== store.dialect) throw new StorageUnavailable("reverse source database does not match the requested backend")
    await original(env, expected)
    if (step === "reverse-freeze") {
      const id = data.id, inspect = request.method === "GET"
      if (!allows("reverseTransportInput", { kind: "freeze-attempt", optional: inspect, present: id !== undefined,
        width: reverseWidth(id) })) return invalid()
      return reply(inspect ? await inspectDirectFreeze(store, expected, id as string | undefined)
        : await freezeDirect(store, expected, id as string))
    }

    const freeze = data.freeze as ReverseFreeze
    if (!allows("reverseProof", reverseProofEvidence("source", backend, expected, freeze))) return invalid()
    const page = step === "reverse-page", { index, plan_id } = data, salt = page ? saltFrom(data.salt) : undefined
    if (page && !allows("reverseTransportInput", { kind: "source-page", index: reverseNumber(index),
      digest: reverseDigestEvidence(plan_id), salt: salt?.length })) return invalid()
    await requireFrozen(store, expected, freeze)
    const plan = await planFrozenReverse(store, freeze, serviceTools(env, store), secret, salt)
    const { id, salt: actualSalt, manifest } = plan.envelope
    if (page && !allows("reverseTransportInput", { kind: "page", index: reverseNumber(index),
      count: plan.pageCount, same_plan: plan_id === id })) return invalid()
    const ciphertext = page ? await plan.page(Number(index)) : undefined
    await original(env, expected)
    await requireFrozen(store, expected, freeze)
    return reply(ciphertext
      ? { plan_id: id, index, ciphertext: b64(ciphertext) }
      : { envelope: { id, salt: b64(actualSalt), manifest: b64(manifest) }, pages: plan.pageCount })
  } finally {
    await store.close()
  }
}
