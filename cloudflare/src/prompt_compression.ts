// Shorter provider copies of prompts, and the full text back in replies. The rules are in
// blasto/limits.blasto. Keep in sync with blasto_node/prompt_compression.py.
// Compression is never a gate, so any failure here sends or returns the original text.
import { invoke, logBlastoRuntimeError } from "./blasto-runtime"

type Data = Record<string, any>
const MAX_BYTES = 1_048_576 // The most text that a Blasto program returns

function run(op: string, input: string[]) {
  try {
    return invoke(op, JSON.stringify(input), MAX_BYTES)
  } catch (e) {
    logBlastoRuntimeError(e)
    return ""
  }
}

/** Return the messages to send and the text behind each alias. The input stays as it is. */
export function compressMessages<T extends Data>(messages: T[]): { messages: T[], aliases: string[] } {
  // Content that is not text counts as fixed.
  const reply = run("compressPrompt", messages.flatMap(m => typeof m?.content === "string"
    ? [typeof m.role === "string" ? m.role : "", m.content] : ["system", JSON.stringify(m?.content) ?? ""]))
  if (!reply) return { messages, aliases: [] }
  const [names, ...texts] = reply.split("~0~")
  return {
    messages: messages.map((m, i) => typeof m?.content === "string" ? { ...m, content: texts[i] } : m),
    aliases: names ? names.split(" ") : [],
  }
}

function expand(mode: "all" | "part", text: string, aliases: string[]) {
  const reply = aliases.length && text.includes("~") ? run("expandReply", [mode, text, ...aliases]) : ""
  const cut = reply.indexOf("\n")
  return reply ? { held: reply.slice(0, cut), text: reply.slice(cut + 1) } : { held: "", text }
}

export const expandText = (text: string, aliases: string[]) => expand("all", text, aliases).text

/** Expand every text in a reply message, including tool calls. Aliased names need no JSON escapes. */
export function expandMessage<T extends Data>(message: T, aliases: string[]): T {
  try {
    return aliases.length ? JSON.parse(expandText(JSON.stringify(message), aliases)) : message
  } catch {
    return message
  }
}

/** Expand a streamed reply. A marker can be split anywhere between two chunks. */
export class StreamExpander {
  private held = ""
  constructor(private aliases: string[]) {}

  feed(chunk: string) {
    const text = this.held + chunk
    // Half of a surrogate pair cannot cross into the program, so it waits for the other half.
    const end = text.length - (/[\ud800-\udbff]$/.test(text) ? 1 : 0)
    const next = expand("part", text.slice(0, end), this.aliases)
    this.held = next.held + text.slice(end)
    return next.text
  }

  flush() {
    const text = this.held
    this.held = ""
    return text
  }
}
