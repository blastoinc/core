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
export function language(r: Request, preferred?: string) {
  for (const field of [preferred,r.headers.get("Accept-Language")]) {
    const choices = (field ?? "").toLowerCase().split(",").map(part=>{
      const [tag,q="1"] = part.trim().split(/;\s*q=/)
      return { tag, q:Number(q) }
    }).filter(v=>v.q>0 && v.q<=1).sort((a,b)=>b.q-a.q)
    for (const {tag} of choices) {
      const lang = invoke("language", tag.slice(0,3).replaceAll("\0", "_"))
      if (lang) return lang
    }
  }
  return "en"
}
