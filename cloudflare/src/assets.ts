import icons from "./icons.json"
import kit from "../../blasto_node/blasto_ui.json"
import { allows, decide } from "./blasto-policy"
import { hash } from "./auth"

// The shared UI kit, the brand fonts and the app icons. They hold no account data, so they need no Durable Object.
const assets = new Map<string, { body: string | Uint8Array<ArrayBuffer>; type: string; hash?: Promise<string> }>([
  ["/blasto-ui.css", { body: kit.css, type: "text/css; charset=utf-8" }],
  ["/blasto-ui.js", { body: kit.js, type: "text/javascript; charset=utf-8" }],
  ...Object.entries(kit.fonts).map(([name, font]) =>
    ["/fonts/" + name, { body: Uint8Array.from(atob(font), char => char.charCodeAt(0)), type: "font/woff2" }] as const),
  ...Object.entries(icons).map(([id, body]) => ["/repo-icons/" + id + ".svg", { body, type: "image/svg+xml" }] as const),
])

/** The first characters of the SHA-256 of a file. Each file is hashed once per isolate. */
const version = (asset: { body: string | Uint8Array<ArrayBuffer>; hash?: Promise<string> }) =>
  asset.hash ??= hash(asset.body).then(digest => digest.slice(0, 16))

/** Answer a public file, or nothing for any other request. Blasto decides which files count and how long they stay. */
export async function publicAsset(request: Request) {
  const { pathname, searchParams } = new URL(request.url)
  const asset = assets.get(pathname)
  if (!asset) return
  const current = await version(asset), etag = '"' + current + '"'
  const cache = decide("assetCache", { method: request.method, path: pathname, current: searchParams.get("v") === current })
  if (!cache) return
  const fresh = allows("assetSeen", { seen: request.headers.get("If-None-Match") ?? "", etag })
  return new Response(fresh ? null : asset.body, { status: fresh ? 304 : 200,
    headers: { "Cache-Control": cache, "Content-Type": asset.type, ETag: etag } })
}

/** Name the content of every public file that a page loads, so a browser can keep the file until it changes. */
export async function versioned(page: string) {
  const versions = new Map(await Promise.all([...assets].map(async ([path, asset]) => [path, await version(asset)] as const)))
  return page.replace(/\b(href|src)="(\/[\w./-]+)(?:\?v=[^"]*)?"/g, (match, name, path) =>
    versions.has(path) ? `${name}="${path}?v=${versions.get(path)}"` : match)
}
