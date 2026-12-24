import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const source = buildSync({
  entryPoints: ["src/switcher.ts"], bundle: true, format: "esm", write: false, platform: "node",
  alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
}).outputFiles[0].text
const { switcher, origin, siblingOrigin, switcherMenu } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
const ids = ["command-center", "core", "vibe", "pulse", "bots", "admin"]
const env = Object.fromEntries(ids.map(id => [id.toUpperCase().replace("-", "_") + "_PUBLIC_URL", "https://" + id + ".test"]))
const state = { valid: true, status: "active", entitlements: { products: [...ids].reverse().concat("bots") } }
const user = { active: true, core_role: "admin", vibe_role: "none" }

test("closed schema, canonical order and stable revision", () => {
  const owner = { ...user, core_role: "owner" }
  const result = switcher(state, owner, env).switcher
  assert.deepEqual(Object.keys(result).sort(), ["current_app", "entitled_apps", "revision"])
  assert.equal(result.current_app, "core")
  assert.ok(Number.isSafeInteger(result.revision) && result.revision >= 0)
  assert.deepEqual(result.entitled_apps, ids.map(id => ({
    id, name: id === "command-center" ? "Command Center" : "Blasto " + id[0].toUpperCase() + id.slice(1),
    web_url: "https://" + id + ".test", icon_key: id, sso_handoff: true,
    uri_scheme: ["admin", "core"].includes(id) ? null : "blasto-" + id + "://",
  })))
  assert.deepEqual(switcher({ ...state, entitlements: { products: ["*"] } }, owner, env).switcher, result)
  assert.notEqual(switcher(state, owner, { ...env, CORE_PUBLIC_URL: "" }).switcher.revision, result.revision)
})

test("scopes narrow products, admin requires independent authorization, suspension wins", () => {
  const list = (apps, license = state, config = env) =>
    switcher(license, { ...user, apps }, config).switcher.entitled_apps.map(app => app.id)
  assert.deepEqual(list({}), ids.slice(0, -1))
  const grants = { command_center: { scopes: { product_scopes: ["core", "bots"] } },
    core: { scopes: { product_scopes: ["bots"] } }, admin: { allow: ["admin:operate"] } }
  assert.deepEqual(list(grants), ["bots", "admin"])
  assert.deepEqual(list(grants, { ...state, entitlements: { products: ["core"] } }), ["admin"])
  assert.deepEqual(list(grants, state, { ...env, ADMIN_PUBLIC_URL: "" }), ["bots"])
  assert.deepEqual(list(grants, { ...state, status: "suspended_unpaid" }), [])
  assert.deepEqual(list(grants, { ...state, valid: false }), [])
  assert.deepEqual(list({ core: { scopes: { product_scopes: [] } } }), [])
})

test("blasto.dev hosts fall back to sibling origins when explicit URLs are unset", () => {
  const owner = { ...user, core_role: "owner" }
  const entitled = { ...state, entitlements: { products: ["*"] } }
  const prod = switcher(entitled, owner, {}, "core.blasto.dev").switcher.entitled_apps
  assert.deepEqual(prod.map(app => [app.id, app.web_url]), [
    ["command-center", "https://command.blasto.dev"],
    ["core", "https://core.blasto.dev"],
    ["vibe", "https://vibe.blasto.dev"],
    ["pulse", "https://pulse.blasto.dev"],
    ["bots", "https://bots.blasto.dev"],
    ["admin", "https://admin.blasto.dev"],
  ])
  const dev = switcher(entitled, owner, {}, "core.dev.blasto.dev").switcher.entitled_apps
  assert.deepEqual(dev.map(app => app.web_url), [
    "https://command.dev.blasto.dev", "https://core.dev.blasto.dev", "https://vibe.dev.blasto.dev",
    "https://pulse.dev.blasto.dev", "https://bots.dev.blasto.dev", "https://admin.dev.blasto.dev",
  ])
  assert.equal(switcher(entitled, owner, { CORE_PUBLIC_URL: "https://core.tenant.test" }, "core.blasto.dev")
    .switcher.entitled_apps.find(app => app.id === "core").web_url, "https://core.tenant.test")
  assert.equal(switcher({ ...entitled, entitlements: { products: ["*"], instance_urls: { vibe: "https://vibe.tenant.test" } } },
    owner, {}, "core.blasto.dev").switcher.entitled_apps.find(app => app.id === "vibe").web_url, "https://vibe.tenant.test")
  assert.deepEqual(switcher(entitled, owner, {}, "core.customer.test").switcher.entitled_apps, [])
  assert.equal(siblingOrigin("core.blasto.dev", "command-center"), "https://command.blasto.dev")
  assert.equal(siblingOrigin("localhost", "core"), null)
})

test("only validated origins, local HTTP is opt-in", () => {
  for (const value of ["http://localhost:8765", "http://127.0.0.1"]) {
    assert.equal(origin(value, false), null)
    assert.equal(origin(value, true), value)
  }
  for (const value of ["http://127.1", "http://host.test", "https://bad.test/path", "https://u@host.test",
    "https://a?", "https://a#", "https://a:65536", "https://a:0", "https://example.com", "https://a..test",
    "https://placeholder.test", "https://-a", "https://bad\\host", "javascript:alert(1)", null])
    assert.equal(origin(value, true), null, value)
  assert.equal(origin("https://CORE.test:443/", false), "https://core.test")
})

test("menu decisions keep Core current and offer jump only for two or more apps", () => {
  assert.deepEqual(switcherMenu([]), { jump: false, rows: [{ id: "core", current: true }] })
  assert.deepEqual(switcherMenu(["core"]), { jump: false, rows: [{ id: "core", current: true }] })
  assert.deepEqual(switcherMenu(["vibe", "core"]), {
    jump: true, rows: [{ id: "vibe", current: false }, { id: "core", current: true }],
  })
})

test("Worker icon bundle matches every original SVG byte", () => {
  const icons = JSON.parse(readFileSync("src/icons.json", "utf8"))
  for (const id of ids) assert.deepEqual(Buffer.from(icons[id]), readFileSync("../blasto_node/repo-icons/" + id + ".svg"))
})
