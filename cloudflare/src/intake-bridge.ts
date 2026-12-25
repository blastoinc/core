// HTTP, WASI and object storage adapters. The module owns the request schema,
// event selection, signatures, queue mutations, responses and task intents.
import policy from "../../blasto_node/intake.json"
import keys from "../../blasto_node/ai_keys.json"
import { hash } from "./auth"
import { invoke } from "./blasto-runtime"
import { t } from "./i18n"
import type { Language } from "./languages"
import { scrub } from "./redaction"
import { Reject } from "./trust"

type Data = Record<string, any>
type Field = { key: string; text: string; kind: string }
const pii = new RegExp(policy.pii, "gi")
const sensitive = new RegExp(policy.sensitive, "i")
const clean = (s: string) => scrub(s).replace(pii, "[REDACTED]")

// WASI JSON.parse needs closed record types. Transfer arbitrary input as
// JSON pointers instead, including array lengths and scalar types.
function fields(data: Data) {
  const entries: Field[] = []
  function visit(key: string, value: any, depth: number) {
    if (depth > 16 || entries.length >= 8000) throw new Reject()
    const array = Array.isArray(value)
    const kind = array ? "array" : typeof value
    const text = array ? String(value.length) : kind === "object" ? "" : String(value)
    const attribute = key.match(/\/attributes\/([^/]+)$/)?.[1]
    if (key) entries.push({ key: attribute ? clean(key) : key, kind,
      text: attribute && sensitive.test(attribute) ? "[REDACTED]" : text })
    if (value && typeof value === "object")
      for (const [name, child] of Object.entries(value))
        visit(key + "/" + name.replaceAll("~", "~0").replaceAll("/", "~1"), child, depth + 1)
  }
  visit("", data, 0)
  return entries
}

export async function intakeBody(request: Request) {
  const type = request.headers.get("content-type") || ""
  const raw = await request.arrayBuffer()
  if (raw.byteLength > 16_000_000) throw new Reject()
  if (type.startsWith("multipart/form-data")) {
    const parts = await new Response(raw, { headers: { "Content-Type": type } }).formData()
    const body: Data = Object.create(null)
    const files = []
    for (const [name, part] of parts as Iterable<[string, string | File]>) {
      if (typeof part === "string") body[name] = part
      else files.push({ name: part.name, type: part.type, bytes: new Uint8Array(await part.arrayBuffer()) })
    }
    return { ...body, attachments: files }
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw) || "{}")
}

function transfer(file: Data, prefix: string) {
  if (typeof file === "string") file = { url: file }
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Reject()
  const input = file.base64 ?? file.data_base64 ?? file.data
  let bytes = file.bytes instanceof Uint8Array ? file.bytes : null
  if (!bytes && input !== undefined) {
    if (typeof input !== "string") throw new Reject()
    const binary = atob(input)
    bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  }
  const head = bytes ? [...bytes.slice(0, 12)].map(b => b.toString(16).padStart(2, "0")).join("") : ""
  const url = typeof file.url === "string" ? file.url.trim() : ""
  const info = { head, name: clean(String(file.name ?? file.filename ?? "")),
    type: clean(String(file.content_type ?? file.mime_type ?? file.type ?? "")),
    size: bytes?.length ?? Number(file.size ?? file.size_bytes ?? 0),
    key: bytes ? prefix + crypto.randomUUID() : "", url }
  if (!Number.isSafeInteger(info.size)) throw new Reject()
  return { info, bytes }
}

function run(op: string, input: Data) {
  return JSON.parse(invoke(op, JSON.stringify(input), 16 * 1024 * 1024))
}

export async function intakePlan(url: URL, method: string, body: Data, current: string,
    role: string, dev: boolean, bearer: boolean, lang: Language, saved: Data, store: Data, jobs: Data[]) {
  const path = url.pathname
  const prefix = "intake/" + await hash(current) + "/"
  const { attachments = [], ...rest } = body
  if (!Array.isArray(attachments)) throw new Reject()
  const uploads = attachments.map(file => transfer(file, prefix))
  const data = method === "GET" ? Object.fromEntries(url.searchParams) : rest
  // Call the shared redaction binding before serializing any values to Wasm.
  const input = JSON.parse(JSON.stringify(data, function (key, v) {
    if (Array.isArray(v) && v.every(x => typeof x === "string")) {
      return clean(v.join("\n")).split("\n")
    }
    if (key === "value" && sensitive.test(this.key)) return { stringValue: "[REDACTED]" }
    if (key === "api_key" || key === "password" || key === "token") return "[REDACTED]"
    return typeof v === "string" ? clean(v) : v
  }))
  const common = { path, method, policy, fields: fields(input) }
  const decoded = run("decodeIntake", { ...common, role, dev, bearer, saved: fields(saved),
    files: uploads.map(u => u.info), providers: Object.keys(keys.providers), synthetic: t("intake_synthetic", lang) })
  if (!decoded.events) return decoded
  const events = await Promise.all(decoded.events.map(async (e: Data) => {
    const detail = JSON.parse(e.detail)
    if (Array.isArray(detail.attachments))
      detail.attachments = detail.attachments.map((file: Data) => ({ ...file, url: clean(String(file.url ?? "")) }))
    return { ...e, detail: JSON.stringify(detail),
      fingerprint: await hash(JSON.stringify([current, JSON.parse(e.fingerprint)])),
      user: e.user && await hash(prefix + e.user), session: e.session && await hash(prefix + e.session) }
  }))
  const copy = { missing: t("intake_missing", lang), problem: t("intake_problem", lang),
    expected: t("intake_expected", lang), target: t("intake_target", lang), criteria: t("intake_criteria", lang),
    build: t("intake_build", lang), triage: t("intake_triage", lang) }
  const plan = run("applyIntake", { ...common, current, now: Date.now(), nonce: crypto.randomUUID(),
    cfg: fields(decoded.settings), events, store, copy, jobs: jobs.map(j => ({
      id: j.task_id, status: j.status, merge: j.merge_status ?? "", pr: !!j.pr })) })
  return { ...plan, uploads }
}

export async function writeUploads(plan: Data, bucket?: R2Bucket) {
  const written: string[] = []
  const cleanup = async () => { if (written.length) await bucket!.delete(written) }
  try {
    for (const { info, bytes } of plan.uploads ?? []) {
      if (bytes && plan.response?.item?.attachments.some((file: Data) => file.key === info.key)) {
        if (!bucket) throw Error()
        await bucket.put(info.key, bytes, { httpMetadata: { contentType: info.type } })
        written.push(info.key)
      }
    }
    return cleanup
  } catch {
    await cleanup()
    return null
  }
}

export function intakeReply(plan: Data, lang: Language) {
  const status = plan.status ?? 200
  const ok = status < 400
  return Response.json({ ok, api_version: "v1", ...plan.response, ...(plan.settings && { settings: plan.settings }),
    ...(!ok && { code: plan.code, error: t(status === 403 ? "trust_forbidden" : status === 404 ? "trust_not_found" :
      status === 503 ? "storage_unavailable" : status === 400 ? "invalid_request" : "trust_cap_exceeded", lang) }) },
    { status, headers: { "Cache-Control": "no-store" } })
}
