// Typed evidence for Blasto policies. It never loads a program, so every Worker can share it.

// The compiler limits a map to 1,024 entries. Reject larger evidence as a bad
// request instead of letting the program stop, which would report a 503.
const MAX_FACTS = 1000
const MAX_FACT_BYTES = 900_000
/** A larger list or object reaches a policy only as its size, so checks on it refuse it. */
export const MAX_ENTRIES = 256
/** Longer text reaches a policy only as its length. */
export const MAX_TEXT = 20_000

const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1")

/** The program reads UTF-8, which has no lone surrogates. */
export const wellFormed = (value: string) => value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")

function textFact(value: string) {
  if (value.length > MAX_TEXT) return "l" + value.length + ":"
  const safe = wellFormed(value)
  return (safe === value ? "s" : "S") + value.length + ":" + safe
}

function numberFact(value: number) {
  if (!Number.isFinite(value)) return "x"
  if (Number.isSafeInteger(value)) return "i" + (value || 0)
  const text = String(value)
  return "n" + (text.includes("e") ? value.toFixed(20) : text)
}

/** Flatten one JSON value into the typed evidence that blasto/facts.blasto reads. */
export function facts(value: unknown): string {
  const map: Record<string, string> = Object.create(null)
  let count = 0
  const add = (key: string, fact: string) => {
    if (++count > MAX_FACTS) throw Error("Invalid request")
    map[key] = fact
  }
  const walk = (key: string, item: unknown) => {
    if (item === undefined) return
    if (item === null) add(key, "z")
    else if (typeof item === "string") add(key, textFact(item))
    else if (typeof item === "number") add(key, numberFact(item))
    else if (typeof item === "boolean") add(key, item ? "t" : "f")
    else if (Array.isArray(item) && item.length > MAX_ENTRIES) add(key, "A" + item.length)
    else if (Array.isArray(item)) {
      add(key, "a" + item.length)
      item.forEach((entry, i) => walk(key + "/" + i, entry === undefined ? null : entry))
    } else if (typeof item === "object") {
      const entries = Object.entries(item)
      if (entries.length > MAX_ENTRIES) return add(key, "O" + entries.length)
      add(key, "o" + entries.length)
      for (const [name, entry] of entries) walk(key + "/" + escape(name), entry)
    } else add(key, "x")
  }
  walk("", value)
  const text = JSON.stringify(map)
  if (text.length > MAX_FACT_BYTES) throw Error("Invalid request")
  return text
}

/** The kinds of the items in a list of any length, for rules that only ask whether they are all text. */
export const textKinds = (value: unknown) => !Array.isArray(value) ? value
  : [...new Set(value.map(item => typeof item !== "string" ? "other" : item ? "text" : "empty"))]

/** The parts of a URL that policies judge, or null when it is not one. */
export function urlFacts(value: unknown) {
  try {
    const url = new URL(value as string)
    const { protocol, hostname, port, pathname, search, hash, origin, username, password } = url
    return { protocol, hostname, port, pathname, origin, credentials: !!(username || password), search: !!search,
      hash: !!hash, bare: url.href === origin + "/" }
  } catch {
    return null
  }
}
