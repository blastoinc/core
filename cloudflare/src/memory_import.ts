// Wire decoders for the context import policy. Keep the upload request-local.
// Only scrubbed preview items go to storage, never the document or ZIP.
import { allows, decide, verdict, wellFormed } from "./blasto-policy"
import { redactContext, scrubMemory } from "./context_helpers"
import type { Entry } from "./system_context"
import { userKey } from "./tenants"

type Data = Record<string, any>
type Scope = "user" | "global"
type Document = { type: string, text: string }
type Format = { detected: string, source: string, mode: "messages" | "rows" | "cursor" | "text" }
type Row = { text: string, category?: string, pinned?: boolean, scope?: string, message?: boolean, role?: string }
type Item = {
  index: number, candidate_id: string, content: string, category: string, confidence: number,
  status: string, selected: boolean, pinned: boolean, duplicate_of: string | null,
  redactions: string[], note?: string
}
type Preview = {
  preview_id: string, scope: Scope, source: string, format_detected: string, expires_at: string, items: Item[]
}

export class ImportError extends Error {
  constructor(readonly code: "invalid_request" | "import_too_large" | "not_found" = "invalid_request") { super(code) }
}

function limits(evidence: Data = {}) {
  const result = verdict<{ error?: "import_too_large", ttl: number, length: number }>("importLimits", evidence)
  if (result.error) throw new ImportError(result.error)
  return result
}

export async function importBody(request: Request) {
  const type = request.headers.get("Content-Type") ?? ""
  let body = 0
  const stream = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      body += chunk.length
      limits({ body })
      controller.enqueue(chunk)
    },
  }))
  const input = new Response(stream, { headers: { "Content-Type": type } })
  if (!type.toLowerCase().startsWith("multipart/form-data")) return JSON.parse(await input.text() || "{}")
  const form = await input.formData()
  const files: (string | File)[] = form.getAll("file")
  if (files.length !== 1 || !(files[0] instanceof File) ||
    ["scope", "format", "source"].some(field => form.getAll(field).length > 1)) throw new ImportError()
  return { file: files[0], scope: form.get("scope") ?? undefined,
    format: form.get("format") ?? form.get("source") ?? "auto" }
}

function fileType(name: string, member: boolean, archive = false) {
  const type = decide("importFile", { path: name.toLowerCase().replaceAll("\\", "/"), member, archive, nul: name.includes("\0") })
  if (type === "reject") throw new ImportError()
  return type
}

const utf8 = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })
const zipSignature = (bytes: Uint8Array) => bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4

// Read the ZIP central directory first so skipped members also count toward both
// limits. Decode only allowlisted files, one at a time, with bounded inflation.
async function* archive(bytes: Uint8Array): AsyncGenerator<Document> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (p: number) => view.getUint16(p, true)
  const u32 = (p: number) => view.getUint32(p, true)
  let end = bytes.length - 22
  while (end >= 0 && end >= bytes.length - 65557 &&
    (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--
  if (end < 0 || end < bytes.length - 65557 || u32(end + 4) !== 0 || u16(end + 8) !== u16(end + 10))
    throw new ImportError()
  const files = u16(end + 10)
  limits({ files })
  const start = u32(end + 16)
  if (start + u32(end + 12) !== end) throw new ImportError()
  const members = []
  let offset = start, unpacked = 0
  for (let i = 0; i < files; i++) {
    if (u32(offset) !== 0x02014b50) throw new ImportError()
    const size = u32(offset + 24), packed = u32(offset + 20), local = u32(offset + 42)
    const name = utf8().decode(bytes.subarray(offset + 46, offset + 46 + u16(offset + 28)))
    const type = fileType(name, true)
    const method = u16(offset + 10), encrypted = u16(offset + 8) & 1
    offset += 46 + u16(offset + 28) + u16(offset + 30) + u16(offset + 32)
    unpacked += size
    if (type === "ignore") continue
    if (encrypted || u32(local) !== 0x04034b50 || u16(local + 8) !== method ||
      utf8().decode(bytes.subarray(local + 30, local + 30 + u16(local + 26))) !== name) throw new ImportError()
    const at = local + 30 + u16(local + 26) + u16(local + 28)
    if (at + packed > start || (method !== 0 && method !== 8)) throw new ImportError()
    members.push({ at, packed, size, type, method })
  }
  limits({ unpacked })
  if (offset !== end) throw new ImportError()
  for (const { at, packed, size, type, method } of members) {
    const data = bytes.subarray(at, at + packed)
    const stream = new Response(data).body!
    const reader = (method ? stream.pipeThrough(new DecompressionStream("deflate-raw")) : stream).getReader()
    const decoder = utf8()
    let total = 0, text = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > size) {
        await reader.cancel()
        throw new ImportError("import_too_large")
      }
      text += decoder.decode(value, { stream: true })
    }
    if (total !== size) throw new ImportError()
    text += decoder.decode()
    if (text.startsWith("PK\u0003\u0004")) throw new ImportError()
    yield { type, text }
  }
}

async function* documents(body: Data): AsyncGenerator<Document> {
  if (body.file instanceof File) {
    limits({ file: true, bytes: body.file.size })
    const bytes = new Uint8Array(await body.file.arrayBuffer())
    const type = fileType(body.file.name, false, zipSignature(bytes))
    if (type === "zip") yield* archive(bytes)
    else yield { type, text: utf8().decode(bytes) }
  } else {
    if (typeof body.text !== "string" || !body.text.trim()) throw new ImportError()
    limits({ bytes: new TextEncoder().encode(body.text).length })
    yield { type: "", text: body.text.replace(/^\uFEFF/, "") }
  }
}

function decode(doc: Document, format: string) {
  let json: any
  if (/^\s*[[{]/u.test(doc.text)) {
    try { json = JSON.parse(doc.text) } catch { /* Plain pasted text can also start with brackets. */ }
  }
  const records: Data[] = Array.isArray(json) ? json : json?.conversations ?? json?.entries ?? [json]
  if (!Array.isArray(records)) throw new ImportError()
  const plan = verdict<Format | null>("importFormat", { format, file: doc.type, json: json !== undefined, array: Array.isArray(json),
    blasto: Array.isArray(json?.entries),
    claude: records.some(r => r?.chat_messages || r?.project_instructions || r?.instructions || r?.sender || r?.messages?.[0]?.sender),
    conversation: records.some(r => r?.mapping || r?.messages || r?.author || r?.role),
    mdc: /^---\s*\r?\n(?:description|globs|alwaysApply):/.test(doc.text),
    markdown: /^#{1,6}\s/m.test(doc.text) })
  if (!plan) throw new ImportError()
  return { ...plan, records }
}

function messageText(message: Data) {
  const parts = message.text ?? message.content?.parts ?? message.content
  return (Array.isArray(parts) ? parts : [parts]).map(p => typeof p === "string" ? p : p?.text)
    .filter(p => typeof p === "string").join("\n")
}

function* rows(doc: Document, { detected, mode, records }: ReturnType<typeof decode>): Generator<Row> {
  if (mode === "messages") {
    for (const record of records) {
      if (!record || typeof record !== "object") continue
      const instructions = record.project_instructions ?? record.instructions ?? record.project?.instructions
      if (detected === "claude" && typeof instructions === "string")
        yield { text: instructions, category: "convention" }
      const messages = record.mapping ? Object.values<Data>(record.mapping).map(node => node?.message)
        : record.chat_messages ?? record.messages ?? [record]
      if (!Array.isArray(messages)) throw new ImportError()
      for (const message of messages) {
        if (!message) continue
        const role = (typeof message.author === "string" ? message.author : message.author?.role) ?? message.role ?? message.sender
        yield { text: messageText(message), role, message: true }
      }
    }
  } else if (mode === "rows") {
    for (const row of records) {
      if (typeof row === "string") yield { text: row }
      else if (typeof row?.content === "string") yield { text: row.content, category: row.category, pinned: row.pinned, scope: row.scope }
    }
  } else {
    const text = mode === "cursor" ? doc.text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "") : doc.text
    yield { text }
  }
}

function unquote(value: string) {
  const quotes = "\"'“”‘’"
  let first = 0, last = value.length
  while (first < last && quotes.includes(value[first])) first++
  while (last > first && quotes.includes(value[last - 1])) last--
  return value.slice(first, last).trim()
}

// Scrub before splitting or clipping so multi-line keys and long tokens stay intact.
function* statements(row: Row, max: number) {
  for (const line of redactContext(wellFormed(row.text)).split(/\r?\n/)) {
    if (!line.trim() || /^\s*#{1,6}\s/.test(line)) continue
    const sentences = row.message || line.length > max ? line.split(/(?<=[.!?])\s+/) : [line]
    for (const sentence of sentences) {
      const text = unquote(sentence.trim().replace(/^(?:[-*•+>]|\d+[.)])\s+/, ""))
      const remember = row.message && /\bremember that\s+/i.exec(text)
      yield { text: remember ? text.slice(remember.index + remember[0].length) : text, remember: !!remember }
    }
  }
}

const clipped = (content: string, length: number) => content.length <= length ? content :
  Array.from(content.slice(0, length * 2)).slice(0, length).join("").trim()
const normalized = (text: string) => text.toLowerCase().trim().replace(/\s+/g, " ")
export const previewKey = (id: string, scope: Scope, user: string) =>
  userKey("memory_import_preview:" + scope + ":" + encodeURIComponent(id), user)

export async function previewImport(body: Data, scope: Scope, entries: Entry[]) {
  const { ttl, length } = limits()
  const company = scope === "global"
  const matches = new Map<string, Map<string, Entry>>()
  for (const e of entries) {
    const key = normalized(e.content)
    if (!matches.has(key)) matches.set(key, new Map())
    matches.get(key)!.set(e.category, e)
  }
  const items: Item[] = []
  const counts: Data = { new: 0, duplicate: 0, forgotten_before: 0, secret_removed: 0, dropped_secret: 0, skipped: 0 }
  const authors = new Map<string, boolean>()
  let first: Format | undefined
  for await (const doc of documents(body)) {
    const decoded = decode(doc, body.format ?? body.source ?? "auto")
    const { detected } = decoded
    first ??= { detected, source: decoded.source, mode: decoded.mode }
    for (const row of rows(doc, decoded)) {
      // An export can contain thousands of replies from the same few roles.
      if (row.message) {
        const role = typeof row.role === "string" ? row.role : ""
        if (!authors.has(role)) authors.set(role, allows("importAuthor", { role }))
        if (!authors.get(role)) { counts.skipped++; continue }
      }
      for (const statement of statements(row, length)) {
        const scrubbed = scrubMemory(statement.text, company)
        const content = clipped(scrubbed.content, length)
        const existing = matches.get(normalized(content))
        const classification = verdict<Pick<Item, "category" | "confidence" | "status" | "selected" | "pinned" | "note"> | null>("importCandidate", {
          company, cursor: detected === "cursor", category: row.category, message: row.message,
          blasto: detected === "blasto", pinned: row.pinned, shared: row.scope === "global",
          remember: statement.remember, prefix: normalized(content).slice(0, 40), length: [...content].length,
          scrub: scrubbed.status, matches: existing && Object.fromEntries([...existing].map(([k, e]) => [k, e.active])),
        })
        if (!classification) { counts.skipped++; continue }
        const index = items.length
        limits({ count: index + 1 })
        counts[classification.status]++
        const old = existing?.get(classification.category)
        items.push({ index, candidate_id: "c" + (index + 1), content, ...classification,
          duplicate_of: old ? redactContext(old.id, company) : null, redactions: scrubbed.status ? ["secret"] : [] })
      }
    }
  }
  if (!first) throw new ImportError()
  const preview: Preview = { preview_id: "imp_" + crypto.randomUUID(), source: first.source, scope, items, format_detected: first.detected,
    expires_at: new Date(Date.now() + ttl).toISOString() }
  counts.previously_forgotten = counts.forgotten_before
  counts.redacted = counts.secret_removed
  return { preview, counts }
}

export function commitImport(body: Data, scope: Scope, preview: Preview | undefined, learn: (entry: Data) => boolean) {
  const items = body.items ?? body.selected_indices
  const check = decide("importCommit", { match: !!preview && preview.scope === scope && preview.preview_id === body.preview_id,
    expires: Date.parse(preview?.expires_at ?? ""), now: Date.now(), list: Array.isArray(items) })
  if (!preview || check !== "accept") throw new ImportError(check === "not_found" ? check : "invalid_request")
  const { length } = limits({ count: items.length })
  const byId = new Map(preview.items.map(item => [item.candidate_id, item]))
  const seen = new Set<number>()
  let imported_count = 0, merged_count = 0, skipped_count = 0
  for (const item of items) {
    const edit = typeof item === "number" ? { index: item } : item
    const original = Number.isInteger(edit?.index) ? preview.items[edit.index] : byId.get(edit?.candidate_id)
    const known = !!original && (edit.index === undefined || edit.index === original.index) &&
      (edit.candidate_id === undefined || edit.candidate_id === original.candidate_id)
    const value = edit?.content === undefined ? original?.content : edit.content
    const category = edit?.category === undefined ? original?.category : edit.category
    const { content: scrubbed, status } = scrubMemory(typeof value === "string" ? wellFormed(value.trim()) : "", scope === "global")
    const content = clipped(scrubbed, length)
    const choice = decide("importChoice", { known, selected: edit?.selected, repeated: seen.has(original?.index ?? -1),
      dropped: original?.status === "dropped_secret" || status === "dropped_secret",
      content: typeof value === "string", category, length: [...content].length,
      unsafe: redactContext(content, scope === "global") !== content })
    if (choice === "skip") { skipped_count++; continue }
    if (!original || choice !== "save") throw new ImportError()
    seen.add(original.index)
    const merged = learn({ content, category, confidence: original.confidence,
      ...(original.pinned && { pinned: true }), source_service: "core", source_ref: "import:" + preview.source + ":" + preview.preview_id })
    if (merged) merged_count++
    else imported_count++
  }
  return { imported_count, merged_count, skipped_count, peers: {}, peer_status: {} }
}
