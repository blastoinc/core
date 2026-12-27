import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { ForemanState } from "./src/index"
    export default worker
    export class Fixture extends ForemanState {
      async fetch(request) {
        const response = await super.fetch(request)
        response.headers.set("X-From-State", "1")
        return response
      }
    }` },
  bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"], alias,
  external: ["cloudflare:workers"],
}).outputFiles[0].text
const kit = JSON.parse(readFileSync("../blasto_node/blasto_ui.json", "utf8"))
const icons = JSON.parse(readFileSync("src/icons.json", "utf8"))
const files = { "/blasto-ui.css": [kit.css, "text/css; charset=utf-8"], "/blasto-ui.js": [kit.js, "text/javascript; charset=utf-8"],
  ...Object.fromEntries(Object.entries(kit.fonts).map(([name, font]) => ["/fonts/" + name, [Buffer.from(font, "base64"), "font/woff2"]])),
  ...Object.fromEntries(Object.entries(icons).map(([id, body]) => ["/repo-icons/" + id + ".svg", [body, "image/svg+xml"]])) }
const version = body => createHash("sha256").update(body).digest("hex").slice(0, 16)
const forever = "public, max-age=31536000, immutable", brief = "public, max-age=300, stale-while-revalidate=86400"

function server(t, options = {}) {
  const mf = new Miniflare({ modules: true, script, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { CORE_STATE: { className: "Fixture", useSQLite: true } }, ...options,
    bindings: { CORE_API_TOKEN: "delivery-token", ...options.bindings } })
  t.after(() => mf.dispose())
  return (path, headers = {}, method = "GET", body) => mf.dispatchFetch("https://core.test" + path, { headers, method, body })
}

test("the current version of a public file stays in the browser, any other address is checked again", async t => {
  const get = server(t)
  for (const [path, [body, type]] of Object.entries(files)) {
    const etag = '"' + version(body) + '"'
    for (const [query, cache] of [["?v=" + version(body), forever], ["", brief], ["?v=2.2.0", brief], ["?v=", brief]]) {
      const response = await get(path + query)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("Cache-Control"), cache, path + query)
      assert.equal(response.headers.get("Content-Type"), type)
      assert.equal(response.headers.get("ETag"), etag)
      assert.equal(response.headers.get("X-From-State"), null, "a public file needs no Durable Object")
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(body))
    }
    for (const seen of [etag, "W/" + etag, '"old", ' + etag]) {
      const response = await get(path, { "If-None-Match": seen })
      assert.equal(response.status, 304)
      assert.equal(await response.text(), "")
    }
    assert.equal((await get(path, { "If-None-Match": '"old"' })).status, 200)
  }
})

test("the stylesheet names every brand font by its content, next to itself", () => {
  const named = [...kit.css.matchAll(/font-family: "([^"]+)"; src: url\("(fonts\/[\w-]+\.woff2)\?v=(\w+)"\)/g)]
  assert.deepEqual(named.map(([, family, path, hash]) => [family, path, hash]), [["Outfit", "outfit"], ["Geist", "geist"], ["Geist Mono", "geist-mono"]]
    .map(([family, name]) => [family, `fonts/${name}.woff2`, version(files[`/fonts/${name}.woff2`][0])]))
  assert.deepEqual(Object.keys(files).filter(path => path.startsWith("/fonts/")).length, 3)
})

test("pages name their files by content and stay out of every cache with the API", async t => {
  const get = server(t, { bindings: { BLASTO_INVITE_CODES: "TEST" } })
  const setup = await get("/auth/setup", { "Content-Type": "application/json", Origin: "https://core.test" }, "POST",
    JSON.stringify({ username: "owner", password: "owner-password", invite_code: "TEST", setup_token: "delivery-token" }))
  const owner = { Cookie: setup.headers.get("Set-Cookie").split(";")[0] }
  for (const [headers, signedIn] of [[{}, false], [owner, true]]) {
    const response = await get("/", headers), page = await response.text()
    assert.equal(page.includes('id="signOut"'), signedIn)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    for (const path of ["/blasto-ui.css", "/blasto-ui.js", "/repo-icons/core.svg"])
      assert.ok(page.includes(`="${path}?v=${version(files[path][0])}"`), path)
    assert.doesNotMatch(page, /blasto-ui\.(css|js)\?v=2\.1\.0/)
  }
  const current = "?v=" + version(kit.css)
  for (const path of ["/api/projects", "/api/users", "/api/config", "/api/preferences", "/repo-icons/other.svg", "/security"])
    for (const headers of [{}, owner]) {
      const cache = (await get(path + current, headers)).headers.get("Cache-Control") ?? ""
      assert.doesNotMatch(cache, /public|immutable|max-age/, path)
    }
  assert.doesNotMatch((await get("/blasto-ui.css" + current, {}, "POST")).headers.get("Cache-Control") ?? "", /public/)
})

test("Core safety still checks public files", async t => {
  const get = server(t, { verifySafety: true })
  const response = await get("/blasto-ui.css?v=" + version(kit.css))
  assert.equal(response.status, 403)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
})

test("the Python server follows the same caching rule", () => {
  const python = readFileSync("../blasto_node/ui.py", "utf8")
  assert.ok(python.includes(`return "${forever}" if current else "${brief}"`))
})
