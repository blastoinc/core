import en from "../../blasto_node/locales/en.json"
import es from "../../blasto_node/locales/es.json"
import kit from "../../blasto_node/blasto_ui.json"
import { DEFAULT_LANGUAGE, localeFor, type Language } from "./languages"

const catalogs: Record<Language, typeof en> = { en, es }

export function t(key: keyof typeof en, lang: Language = DEFAULT_LANGUAGE, values: Record<string, string> = {}) {
  return catalogs[lang][key].replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])
}

export type MessageKey = keyof typeof en
export const isMessage = (key: string): key is MessageKey => Object.hasOwn(en, key)

export function render(template: string, lang: Language) {
  const messages = JSON.stringify(catalogs[lang]).replaceAll("<", "\\u003c")
  return template.replace("__LANG__", lang).replace("__LOCALE__", localeFor(lang))
    .replace(/\[\[(\w+)\]\]/g, (_, key: keyof typeof en) => t(key, lang)
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;").replaceAll("'", "&#x27;"))
    .replace("__THEME_HEAD__", () => kit.head)
    .replace("__MESSAGES__", () => messages)
}
