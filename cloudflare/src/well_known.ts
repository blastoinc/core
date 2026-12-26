/** Public association files so password managers match this Core URL. Keep in sync with blasto_node/well_known.py. */

export const APPLE_APPS = [
  "4A65AJT797.dev.blasto.botsApp",
  "4A65AJT797.dev.blasto.vibeApp",
  "4A65AJT797.dev.blasto.pulseMobile",
  "4A65AJT797.dev.blasto.command.center.mobile",
]
export const ANDROID_PACKAGES = [
  "dev.blasto.botsApp",
  "dev.blasto.vibeApp",
  "dev.blasto.pulseMobile",
  "dev.blasto.command.center.mobile",
]
const PATHS: Record<string, "apple" | "android"> = {
  "/.well-known/apple-app-site-association": "apple",
  "/.well-known/assetlinks.json": "android",
}

const list = (value: string | undefined, fallback: string[]) => {
  const items = (value ?? "").split(",").map(item => item.trim()).filter(Boolean)
  return items.length ? items : fallback
}

export function apple(env: Record<string, string | undefined> = {}) {
  return { webcredentials: { apps: list(env.BLASTO_APPLE_APP_IDS, APPLE_APPS) } }
}

export function android(env: Record<string, string | undefined> = {}) {
  const packages = list(env.BLASTO_ANDROID_PACKAGES, ANDROID_PACKAGES)
  const prints = list(env.BLASTO_ANDROID_SHA256, [])
  return packages.map(package_name => ({
    relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
    target: { namespace: "android_app", package_name, sha256_cert_fingerprints: prints },
  }))
}

export function association(path: string, env: Record<string, string | undefined> = {}) {
  const kind = PATHS[path]
  if (kind === "apple") return apple(env)
  if (kind === "android") return android(env)
  return null
}
