import { equal } from "../auth"
import { decide } from "../blasto-policy"
import type { Env } from "../index"
import { b64 } from "../vault"
import { serviceTools } from "./request"
import type { ReverseFreeze } from "./reverse"
import { freezeDirect, inspectDirectFreeze, type ForwardIdentity } from "./reverse_freeze"
import { planFrozenReverse } from "./reverse_plan"
import { openStore, StorageUnavailable, type Store } from "./store"

const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
const invalid = () => reply({ error: "invalid_request" }, 400)
const named = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 191
const stamp = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0

function identity(value: unknown): value is ForwardIdentity {
  const candidate = value as Partial<ForwardIdentity> | undefined
  return named(candidate?.object_id) && stamp(candidate.frozen_at)
}

async function selectors(request: Request, url: URL): Promise<Record<string, unknown> | undefined> {
  if (request.method === "GET") {
    const q = url.searchParams
    return { backend: q.get("backend"), id: q.get("id") ?? undefined,
      expected: { object_id: q.get("object_id"), frozen_at: Number(q.get("forward_frozen_at")) } }
  }
  const reader = request.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let input = "", bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4096) { await reader.cancel(); return }
      input += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(input + decoder.decode())
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { return undefined }
  finally { reader.releaseLock() }
}

function saltFrom(value: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(value)) return
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0))
  if (bytes.length === 16 && b64(bytes) === value) return bytes
}

/** Verify the actual original object for every call, independent of the cached serving decision. */
async function original(env: Env, expected: ForwardIdentity) {
  const namespace = env.CORE_STATE ?? env.FOREMAN_STATE
  const id = namespace?.idFromName("default")
  if (!namespace || !id || id.toString() !== expected.object_id) throw new StorageUnavailable("original Durable Object is unavailable")
  const state = await namespace.get(id).moved().catch(error => {
    throw new StorageUnavailable("cannot check the original Durable Object freeze", error)
  })
  if (!state.frozen || state.frozen_at !== expected.frozen_at) throw new StorageUnavailable("original Durable Object freeze changed")
}

async function requireFrozen(store: Store, expected: ForwardIdentity, freeze: ReverseFreeze) {
  const held = await inspectDirectFreeze(store, expected, freeze.id)
  if (held.state !== "frozen" || held.frozen_at !== freeze.frozen_at || held.object_id !== freeze.object_id)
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

  const data = await selectors(request, url), expected = data?.expected
  const backend = data?.backend
  if (!data || (backend !== "d1" && backend !== "mysql") || !identity(expected)) return invalid()

  const store = await openStore(env)
  try {
    if (backend !== store.dialect) throw new StorageUnavailable("reverse source database does not match the requested backend")
    await original(env, expected)
    if (step === "reverse-freeze") {
      const id = data.id
      if (request.method === "GET") {
        if (id !== undefined && !named(id)) return invalid()
        return reply(await inspectDirectFreeze(store, expected, id))
      }
      if (!named(id)) return invalid()
      return reply(await freezeDirect(store, expected, id))
    }

    const freeze = data.freeze as ReverseFreeze | undefined
    if (!identity(freeze) || !named(freeze.id) || freeze.object_id !== expected.object_id) return invalid()
    const page = step === "reverse-page", { index, plan_id } = data, salt = page ? saltFrom(data.salt) : undefined
    if (page && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
        typeof plan_id !== "string" || !/^[a-f0-9]{64}$/.test(plan_id) || !salt)) return invalid()
    await requireFrozen(store, expected, freeze)
    const plan = await planFrozenReverse(store, freeze, serviceTools(env, store), secret, salt)
    const { id, salt: actualSalt, manifest } = plan.envelope
    if (page && (plan_id !== id || Number(index) >= plan.pageCount)) return invalid()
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
