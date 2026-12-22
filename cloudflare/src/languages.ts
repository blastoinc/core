export const SUPPORTED_LANGUAGES = ["en", "es"] as const
export type Language = typeof SUPPORTED_LANGUAGES[number]
export const DEFAULT_LANGUAGE = "en"
export const INTL_LOCALES = { en: "en-US", es: "es-ES" } as const
export const atTimeWord = { en: "at", es: "a las" } as const

export function normalizeLanguage(tag: unknown): Language | null {
  if (typeof tag !== "string") return null
  const primary = tag.trim().toLowerCase().split("-")[0]
  return SUPPORTED_LANGUAGES.find(lang => lang === primary) ?? null
}

export function languageFromAcceptLanguage(header?: string | null): Language | null {
  let best: Language | null = null, weight = 0
  for (const entry of (header ?? "").split(",")) {
    const [tag, ...params] = entry.split(";")
    const lang = normalizeLanguage(tag)
    const q = params.length ? params.join(";").match(/^\s*q\s*=\s*(\d+(?:\.\d*)?|\.\d+)\s*$/i) : null
    const score = params.length ? Number(q?.[1]) : 1
    if (lang && score > weight && score <= 1) {
      best = lang
      weight = score
    }
  }
  return best
}

export function resolveLanguage(preference: unknown, header?: string | null) {
  return normalizeLanguage(preference) ?? languageFromAcceptLanguage(header) ?? DEFAULT_LANGUAGE
}

export const localeFor = (tag: string) => INTL_LOCALES[resolveLanguage(tag)]
