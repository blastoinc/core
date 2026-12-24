// Limits on submitted jobs: the model context ceiling and attachment metadata.
// Keep in sync with blasto_node/context_limit.py. The windows and the token estimate match Blasto Bots.
import { Reject } from "./trust"

type Data = Record<string, any>

/** Provider options that state the window, in order. */
export const contextOptions = ["context_window", "max_context_tokens"]
const DEFAULT_WINDOW = 128_000
const windows: [RegExp, number][] = [
  [/claude|anthropic/i, 200_000],
  [/llama|mistral|mixtral|qwen|gemma|deepseek|local|model_server|(?:^|[/-])phi-?\d|@cf\//i, 32_000],
  [/gpt-4\.1|gpt-[56]|(?:^|\/)o[34](?![a-z\d])|gemini-(?:2\.[05]|3\.5|4)/i, 200_000],
  [/grok/i, 128_000],
]

export const MAX_ATTACHMENTS = 64
export const MAX_ATTACHMENT_CHARS = 128_000 // JSON metadata of one attachments list
// A path or service route. No scheme, other host or parent folder.
const safePath = /^(?![/\\]{2}|[a-z][a-z\d+.-]*:)(?!(?:.*[/\\])?\.\.(?:[/\\]|$))/is

/** Return the configured window, else the one known for the model or its provider type. */
export function contextWindow(model?: string | null, kind = "", options: Data = {}): number {
  const stated = contextOptions.map(k => options[k]).find(Boolean)
  return stated ?? windows.find(([pattern]) => pattern.test(kind + "/" + (model ?? "")))?.[1] ?? DEFAULT_WINDOW
}

// A tiny configured window still needs room for the question.
export const replyBudget = (window: number) =>
  Math.min(Math.max(4_096, Math.min(16_384, Math.floor(window / 5))), Math.floor(window / 2))

/** Count four ASCII characters or one other UTF-16 unit per token, plus 10%. */
export function estimateTokens(text: string) {
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return Math.ceil(11 * (ascii + 4 * (text.length - ascii)) / 40)
}

/** Reject a prompt that leaves the model no room to reply. Never shorten it. */
export function enforceContext(prompt: string, model?: string | null, kind = "", options: Data = {}) {
  const context_window = contextWindow(model, kind, options), reply_budget = replyBudget(context_window)
  const estimated_tokens = estimateTokens(prompt), max_input_tokens = context_window - reply_budget
  if (estimated_tokens > max_input_tokens)
    throw new Reject("CONTEXT_LIMIT_EXCEEDED",
      { model: model || "default", estimated_tokens, max_input_tokens, context_window, reply_budget })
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
  for (const { image_data_url, ...file } of files as Data[]) {
    const { download_path = "" } = file, size = JSON.stringify(file).length
    if (kept.length < MAX_ATTACHMENTS && size <= room && typeof download_path === "string" && safePath.test(download_path)) {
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
