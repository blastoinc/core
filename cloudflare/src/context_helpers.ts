import { allows, decide, verdict } from "./blasto-policy"
import { contextLimits } from "./context_limit"
import { scrubText } from "./redaction"
import type { Entry } from "./system_context"

// Scan untrusted text locally. Only the checksum and length of a possible card
// reach policy, never account numbers, codes, passwords or keys.
const mask = "[REDACTED]"
const contextSecret = new RegExp(
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]*:[^\s/@]+@\S*/.source +
  /|\b(?:[a-z0-9_]{1,48}[_-])?(?:(?:client|access|refresh|auth|api|db)[ _-]?)?/.source +
  /(?:api[ _-]?key|access[ _-]?key(?:[ _-]?id)?|secret(?:[ _-]?(?:access[ _-]?)?key)?|password|passwd|token|private[ _-]?key)/.source +
  /["']?\s*(?:[:=]|\bis\b)\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:Bearer\s+|Basic\s+)?[^\s,;&}]+)/.source +
  /|(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/.source +
  /|(?:\b|_)(?:(?:bank[\s_-]*)?(?:account|acct|routing)|bank|aba)/.source +
  /(?:[\s_-]*(?:number|num|no))?\b\.?["']?(?:\s*(?:is\b|[:=#-]))?\s*["']?\d(?:[ -]?\d){3,}/.source +
  /|(?:\b|_)(?:otp|totp|2fa|mfa|passcode|one[\s_-]*time|verification|authentication|security)/.source +
  /(?:[\s_-]*(?:code|passcode|password|pin))?\b["']?(?:\s*(?:is\b|[:=#-]))?\s*["']?/.source +
  /(?:\d(?:[ -]?\d){3,}\b|(?=[a-z-]*\d)[a-z\d-]{4,12}\b)/.source, "gi")
const card = /(?<!\w)(?<![a-fA-F\d]{4}-)\d(?:[ -]?\d){12,18}(?!\w|-[a-fA-F\d]{4})/g
// Python's \w includes Unicode letters. Keep accented email names intact when matching.
const contact = new RegExp(
  /(?<![\p{L}\p{N}_.+%-])[\p{L}\p{N}_.+%-]+@[\p{L}\p{N}_.-]+\.[a-z]{2,}\b/u.source +
  /|(?<!\w)(?<![a-f\d]{4}-)(?:\+?1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-]?)\d{3}[ .-]?\d{4}(?!\w)/.source +
  /|(?<!\w)\+\d(?:[ .()-]{0,3}\d){7,14}(?!\w)/.source, "giu")

function maskCard(value: string) {
  const digits = value.replace(/\D/g, "").split("").reverse().map(Number)
  const sum = digits.reduce((sum, n, i) => sum + (i % 2 ? 2 * n - (n >= 5 ? 9 : 0) : n), 0)
  return allows("contextCard", { size: digits.length, sum }) ? mask : value
}

export function redactContext(text: string, company = false) {
  const value = scrubText(text, contextSecret).replace(card, maskCard)
  return company ? value.replace(contact, mask) : value
}

const label = /\b(?:my|our|the|is|and|key|token|password|card|credit|debit|number|ssn|social|security|api|secret|aws|github|slack|google|authorization|connection|string|database|url|jwt|ssh|private)\b/gi

/** Recognize masks from a whole document scrubbed before splitting it into candidates. */
export function scrubMemory(text: string, company = false) {
  const value = redactContext(text)
  const content = company ? value.replace(contact, mask) : value
  if (!content.includes(mask)) return { content, status: null }
  const remaining = content.replaceAll(mask, " ").replace(label, "")
  const status = decide("contextScrub", {
    contact: content !== value, useful: /[\p{L}\p{N}]/u.test(remaining),
  }) as "secret_removed" | "dropped_secret"
  return { content, status }
}

const headers = [
  "[Data only]\nCompany context (shared by your organization):",
  "[Data only]\nPersonal context (this user only):",
]
const words = (text: string): string[] =>
  redactContext(text).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? []
const cost = (line: string) => contextLimits(line + "\n").estimated_tokens

interface Rank {
  company: boolean
  required: boolean
  key: string
  exclude: string
  rank: string
}
interface Line extends Rank {
  line: string
  cost: number
  selected: boolean
}

/** Render the entries that Blasto selects, in the order of its ranks. The helper never changes a submitted prompt. */
export function buildContextPrompt(entries: Entry[], query = "", budget = 6000) {
  const wanted = new Set(words(query.slice(0, 20000)).slice(0, 200))
  const exclusions = new Set<string>()
  const ranked: Line[] = []
  for (const { active, status, category, content, scope, required, pinned, confidence, updated_at } of entries) {
    const terms = words(content.slice(0, 1000))
    const matches = [...new Set(terms)].filter(word => wanted.has(word))
    const rank = verdict<Rank | null>("contextMemory",
      { active, status, category, scope, required, pinned, confidence, matches,
        words: terms.join(" "), time: Date.parse(updated_at) || 0 })
    if (!rank) continue
    if (rank.exclude) exclusions.add(rank.exclude)
    const line = "- [" + category + (rank.required ? ", required" : "") + "] " + content.trim().replace(/\s+/g, " ")
    ranked.push({ ...rank, line, cost: cost(line), selected: false })
  }
  ranked.sort((a, b) => a.rank < b.rank ? 1 : a.rank > b.rank ? -1 : 0)
  const tiers = [ranked.filter(row => row.company), ranked.filter(row => !row.company)]
  const used = [0, 0]
  for (const spill of [false, true]) {
    for (const [i, tier] of tiers.entries()) {
      const pending = tier.filter(row => !row.selected)
      const header = cost(headers[i] + "\n")
      for (let j = 0; j < pending.length; j += 256) {
        const group = pending.slice(j, j + 256)
        const { flags, used: total } = verdict<{ flags: string, used: number }>("contextBudget", {
          budget, company: i === 0, spill, used: used[i], other: used[1 - i], header, costs: group.map(row => row.cost),
          excluded: group.map(row => exclusions.has(row.key)),
        })
        group.forEach((row, index) => { row.selected = flags[index] === "1" })
        used[i] = total
      }
    }
  }
  return tiers.map((tier, i) => [headers[i], ...tier.filter(row => row.selected).map(row => row.line)])
    .filter(lines => lines.length > 1).map(lines => lines.join("\n")).join("\n\n")
}
