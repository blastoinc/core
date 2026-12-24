// Limits on submitted jobs: the model context ceiling and attachment metadata.
// Keep in sync with blasto_node/context_limit.py. The windows and the token estimate match Blasto Bots.
import { ask, verdict, wellFormed } from "./blasto-policy"
import { Reject } from "./trust"

type Data = Record<string, any>

/** Provider options that state the window, in order. */
export const contextOptions = ["context_window", "max_context_tokens"]
export const MAX_ATTACHMENTS = 64
export const MAX_ATTACHMENT_CHARS = 128_000 // JSON metadata of one attachments list
interface Limits {
  context_window: number
  reply_budget: number
  estimated_tokens: number
  max_input_tokens: number
  allowed: boolean
}

/** Judge a prompt by its ASCII and other UTF-16 unit counts. The prompt itself stays here. */
export function contextLimits(prompt: string, model?: string | null, kind = "", options: Data = {}): Limits {
  let ascii = 0
  for (let i = 0; i < prompt.length; i++) if (prompt.charCodeAt(i) < 128) ascii++
  const stated = contextOptions.map(k => options[k]).find(Boolean)
  return verdict("contextLimits", { stated, subject: kind + "/" + (model ?? ""), ascii, other: prompt.length - ascii })
}

/** Reject a prompt that leaves the model no room to reply. Never shorten it. */
export function enforceContext(prompt: string, model?: string | null, kind = "", options: Data = {}) {
  const { allowed, estimated_tokens, max_input_tokens, context_window, reply_budget } = contextLimits(prompt, model, kind, options)
  if (!allowed) throw new Reject("CONTEXT_LIMIT_EXCEEDED",
    { model: model || "default", estimated_tokens, max_input_tokens, context_window, reply_budget })
}

/** Which of these paths are plain paths or service routes. */
function safePaths(paths: unknown[]): boolean[] {
  const flags: boolean[] = []
  let batch: string[] = [], size = 0
  const flush = () => {
    if (batch.length) flags.push(...Array.from(ask("safePaths", JSON.stringify(batch)), flag => flag === "1"))
    batch = []
    size = 0
  }
  for (const path of paths) {
    // A path that is not text, or too long to keep, is refused like one that names another host.
    const text = typeof path === "string" && path.length <= MAX_ATTACHMENT_CHARS ? wellFormed(path) : "//"
    if (batch.length >= 500 || size + text.length > MAX_ATTACHMENT_CHARS) flush()
    batch.push(text)
    size += text.length
  }
  flush()
  return flags
}

/** Bound item's attachment metadata in place and count the files left out. */
export function boundAttachments(item: Data) {
  const files = item.attachments
  delete item.attachments
  if (files == null) return
  if (!Array.isArray(files) || !files.every(file => file && typeof file === "object" && !Array.isArray(file)))
    throw Error("attachments must be a list of objects")
  delete item.attachments_omitted
  const kept: Data[] = []
  let room = MAX_ATTACHMENT_CHARS
  // Inline image data does not belong in durable job state.
  const safe = safePaths((files as Data[]).map(({ download_path = "" }) => download_path))
  for (const [i, { image_data_url, ...file }] of (files as Data[]).entries()) {
    const size = JSON.stringify(file).length
    if (kept.length < MAX_ATTACHMENTS && size <= room && safe[i]) {
      kept.push(file)
      room -= size
    }
  }
  if (files.length) item.attachments = kept
  if (kept.length < files.length) item.attachments_omitted = files.length - kept.length
}

/** Return the attachment fields of the most specific level that has any. */
export function jobAttachments(...levels: Data[]): Data {
  const level: Data = levels.find(level => level.attachments) ?? {}
  const { attachments, attachments_omitted } = level
  return { ...(attachments && { attachments }), ...(attachments && attachments_omitted && { attachments_omitted }) }
}
