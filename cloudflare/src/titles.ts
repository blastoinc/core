function urlLabel(value: string) {
  try {
    const url = new URL(value)
    const filename = url.pathname.split("/").filter(Boolean).pop() ?? ""
    return [url.hostname, decodeURIComponent(filename)].filter(Boolean).join("/")
  } catch {
    return ""
  }
}

// Keep in sync with agent_foreman.models.task_title.
export function taskTitle(prompt: string, taskId: string, title?: string | null) {
  const limit = 72
  let text = title?.trim() ?? ""
  if (!text) {
    for (const [raw] of prompt.matchAll(/[^\r\n]+/g)) {
      const line = raw.trim()
      if (line.startsWith("```") || line.startsWith("~~~") || ["---", "***", "___", "..."].includes(line)) continue
      text = line
        .replace(/^(?:#{1,6}|>|[-+*]|\d+[.)])(?:\s+|$)/, "")
        .replace(/^\[[ xX]\]\s+/, "")
        .replaceAll("**", "").replaceAll("`", "")
        .replace(/https?:\/\/\S+/gi, urlLabel)
        .split(/(?<=[.!?])\s+/, 1)[0].replace(/\.$/, "")
      if (text) break
    }
  }
  text = text.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim()
  // Count Unicode code points without allocating an array for the entire spec.
  const chars = Array.from(text.slice(0, limit * 2 + 1))
  if (chars.length > limit) {
    const end = chars.lastIndexOf(" ", limit - 1)
    text = chars.slice(0, end >= limit / 2 ? end : limit - 1).join("") + "…"
  }
  return text || taskId
}
