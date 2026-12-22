import { localeFor } from "./languages"

export type DateValue = Date | number | string

export function format(value: DateValue, lang: string, options: Intl.DateTimeFormatOptions) {
  if (typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)) {
    value += "T12:00:00Z"
    options = { ...options, timeZone: "UTC" }
  } else if (typeof value === "string" && /^\d\d:\d\d$/.test(value)) {
    value = "2000-01-01T" + value + ":00Z"
    options = { ...options, timeZone: "UTC" }
  }
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? "" : new Intl.DateTimeFormat(localeFor(lang), options).format(date)
}
