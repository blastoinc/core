import { invoke } from "./blasto-runtime"
export const en = {
  title:"Sign in with Blasto", email:"Work email", continue:"Continue", error:"Sign-in failed. Return to your app and try again.",
  logout:"Sign out of Blasto", done:"You’re signed out.", google:"Google", microsoft:"Microsoft", apple:"Apple",
  facebook:"Facebook", linkedin:"LinkedIn", github:"GitHub", gitlab:"GitLab", bitbucket:"Bitbucket", slack:"Slack",
  discord:"Discord", x:"X", instagram:"Instagram", tiktok:"TikTok", enterprise:"Organization",
}
export const es: typeof en = {
  title:"Iniciar sesión con Blasto", email:"Correo de trabajo", continue:"Continuar", error:"No se pudo iniciar sesión. Vuelva a la aplicación e inténtelo de nuevo.",
  logout:"Cerrar sesión en Blasto", done:"Ha cerrado la sesión.", google:"Google", microsoft:"Microsoft", apple:"Apple",
  facebook:"Facebook", linkedin:"LinkedIn", github:"GitHub", gitlab:"GitLab", bitbucket:"Bitbucket", slack:"Slack",
  discord:"Discord", x:"X", instagram:"Instagram", tiktok:"TikTok", enterprise:"Organización",
}
// Negotiate the saved preference (or ui_locales) first, then Accept-Language.
// Each whole value goes to Blasto once, capped at 512 characters, so a request
// starts at most two Wasm instances however long or malformed the header is.
// Blasto reads at most the first 512 characters and 16 non-empty entries.
const maxLanguageChars = 512
export function language(r: Request, preferred?: string) {
  for (const field of [preferred, r.headers.get("Accept-Language")]) {
    if (!field) continue
    const lang = invoke("language", field.slice(0, maxLanguageChars).replaceAll("\0", "_"))
    if (lang === "es" || lang === "en") return lang
  }
  return "en"
}
