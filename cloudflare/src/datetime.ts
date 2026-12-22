import { atTimeWord, localeFor, resolveLanguage } from "./languages"
import { format, type DateValue } from "./locale-format"

type Style = "short" | "medium" | "long" | "full"
type Clock = "12h" | "24h"

export function formatDate(value: DateValue, lang: string, style: Style = "medium") {
  return format(value, lang, { dateStyle: style })
}

export function formatTime(value: DateValue, lang: string, clock?: Clock) {
  return format(value, lang, { hour: "numeric", minute: "2-digit", hour12: clock ? clock === "12h" : undefined })
}

export function formatDateTime(value: DateValue, lang: string, opts: { dateStyle?: Style, timeFormat?: Clock } = {}) {
  const date = formatDate(value, lang, opts.dateStyle)
  if (!date || (typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value))) return date
  return [date, atTimeWord[resolveLanguage(lang)], formatTime(value, lang, opts.timeFormat)].join(" ")
}

export function formatRelativeTime(value: DateValue, lang: string, now = Date.now()) {
  const seconds = (new Date(value).getTime() - now) / 1000
  if (!Number.isFinite(seconds)) return ""
  const units = [["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]] as const
  const [unit, scale] = units.find(([, size]) => Math.abs(seconds) >= size) ?? units[3]
  return new Intl.RelativeTimeFormat(localeFor(lang), { numeric: "auto" }).format(Math.round(seconds / scale), unit)
}
