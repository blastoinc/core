// Keep unregistered secret patterns aligned with the Python event sink.
const mask = "[REDACTED]"
const key = /(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-]?access[_-]?key)?|password|passwd|authorization|private[_-]?key|credentials?|(?:access[_-]?|refresh[_-]?|lease[_-]?|id[_-]?)?token)/
const field = new RegExp("(?:^|[_-])" + key.source + "$", "i")
const secret = new RegExp(
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/.source +
  /|\b(?:Bearer|Basic)\s+[\w.+/=-]+|(?:AKIA|ASIA)[A-Z0-9]{16}/.source +
  /|bt_[a-f0-9-]{64,}|(?<![a-z0-9])(?:sk[-_]|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[\w-]{6,}/.source +
  /|eyJ[\w-]+\.[\w-]+\.[\w-]+/.source +
  /|(?:\b|_)/.source + key.source + /["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:Bearer\s+|Basic\s+)?[^\s,;&}]+)/.source, "gi")

export function scrub<T>(value: T): T {
  if (typeof value === "string") return value.replace(secret, mask) as T
  if (Array.isArray(value)) return value.map(scrub) as T
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), field.test(k) ? mask : scrub(v)])) as T
  return value
}
