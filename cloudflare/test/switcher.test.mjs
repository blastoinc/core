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

test("menu decisions keep Core current, show every app without a list and offer jump for two or more", () => {
  assert.deepEqual(switcherMenu([]), { jump: true, rows: ids.map(id => ({ id, current: id === "core" })) }) // signed out
  assert.deepEqual(switcherMenu(["core"]), { jump: false, rows: [{ id: "core", current: true }] })
  assert.deepEqual(switcherMenu(["vibe", "core"]), {
    jump: true, rows: [{ id: "vibe", current: false }, { id: "core", current: true }],
  })
})

test("Worker icon bundle matches every original SVG byte", () => {
  const icons = JSON.parse(readFileSync("src/icons.json", "utf8"))
  for (const id of ids) assert.deepEqual(Buffer.from(icons[id]), readFileSync("../blasto_node/repo-icons/" + id + ".svg"))
})

// The shared kit, which draws the switcher in the browser. It also loads without a page.
const kit = (() => {
  const module = { exports: {} }
  new Function("module", JSON.parse(readFileSync("../blasto_node/blasto_ui.json", "utf8")).js)(module)
  return module.exports
})()
const hosts = { "core.blasto.dev": ".blasto.dev", "core.dev.blasto.dev": ".dev.blasto.dev" }

test("signed-out defaults list all 6 apps for the same environment, as the Worker resolves them", () => {
  for (const [hostname, domain] of Object.entries(hosts)) {
    const apps = kit.getDefaultApps({ hostname })
    assert.deepEqual(apps.map(app => app.id), ids)
    assert.deepEqual(apps.map(app => app.web_url), ids.map(id => siblingOrigin(hostname, id)))
    assert.ok(apps.every(app => app.web_url.endsWith(domain) && app.web_url.includes(".dev.") === domain.includes(".dev.")))
  }
})

test("every app has a plain description in English and Spanish", () => {
  for (const lang of ["en", "es"])
    for (const app of kit.getDefaultApps({ hostname: "core.blasto.dev", lang })) {
      assert.ok(app.description && app.description.length <= 40, app.id)
      assert.doesNotMatch(app.description, /\u2014|RBAC|RPC|API|\btu\b|\btus\b/, app.id)
    }
})

// The dashboard's own switcher code, with a stand-in for the drawing that the kit does. CI also runs it on a page.
function dashboard(source, hostname, reply) {
  const code = source.match(/function appSwitcher\(\)\{[\s\S]*?\nconst switcherUI=appSwitcher\(\)/)[0]
  const element = () => ({ addEventListener() {}, setAttribute() {}, removeAttribute() {}, closest: () => null, scrollIntoView() {} })
  const elements = {}, $ = id => elements[id] ??= element()
  const switcher = { apps: kit.getDefaultApps({ hostname }), close() {},
    update({ apps }) { this.apps = apps.length ? kit.sortSwitcherApps(apps) : kit.getDefaultApps({ hostname }) } }
  const page = { addEventListener() {} }
  const ui = new Function("$", "BlastoUI", "fetch", "window", "document", "location", "navigator", "t", "openPage",
    code + "\nreturn switcherUI")($, { initAppSwitcher: () => switcher, getDefaultApps: () => kit.getDefaultApps({ hostname }) }, async () => reply.next(), page, page,
    { origin: "https://" + hostname }, { platform: "" }, key => key, () => {})
  return { ui, link: $("vibeLink"), shown: () => switcher.apps.map(app => app.id), urls: () => switcher.apps.map(app => app.web_url) }
}

test("the coding link opens Blasto Vibe, and hides without that app", async () => {
  const answer = apps => () => ({ ok: true, status: 200, json: async () => ({ switcher: { entitled_apps: apps } }) })
  for (const source of [readFileSync("src/ui.ts", "utf8"), readFileSync("../blasto_node/ui.py", "utf8")]) {
    const core = { id: "core", web_url: "https://core.test" }
    const reply = { next: answer([core, { id: "vibe", web_url: "https://vibe.test" }]) }
    const { ui, link } = dashboard(source, "core.blasto.dev", reply)
    await ui.refresh(true)
    assert.equal(link.hidden, false)
    assert.equal(link.href, "https://vibe.test/vibe/")
    reply.next = answer([core])
    await ui.refresh(true)
    assert.equal(link.hidden, true)
  }
})

test("signed out, refused, failed and empty answers never collapse to Core", async () => {
  const answer = apps => () => ({ ok: true, status: 200, json: async () => ({ switcher: { entitled_apps: apps } }) })
  const status = status => () => ({ ok: false, status })
  const offline = () => { throw TypeError("Failed to fetch") }
  const app = id => ({ id, web_url: "https://" + id + ".test" })
  for (const source of [readFileSync("src/ui.ts", "utf8"), readFileSync("../blasto_node/ui.py", "utf8")])
    for (const [hostname, domain] of Object.entries(hosts)) {
      for (const next of [status(401), status(500), status(503), offline, answer([])]) {
        const { ui, shown, urls } = dashboard(source, hostname, { next })
        await ui.refresh(true)
        assert.deepEqual(shown(), ids)
        assert.ok(urls().every(url => url.endsWith(domain)))
      }
      const reply = { next: answer([app("vibe"), app("core")]) }, { ui, shown } = dashboard(source, hostname, reply)
      await ui.refresh(true)
      assert.deepEqual(shown(), ["core", "vibe"])
      reply.next = status(503) // keeps the last list
      await ui.refresh(true)
      assert.deepEqual(shown(), ["core", "vibe"])
      reply.next = answer([app("vibe")]) // the page's own app is always listed
      await ui.refresh(true)
      assert.deepEqual(shown(), ["core", "vibe"])
      reply.next = status(401) // the session ended
      await ui.refresh(true)
      assert.deepEqual(shown(), ids)
      reply.next = status(402) // a suspended license lists nothing else
      await ui.refresh(true)
      assert.deepEqual(shown(), ["core"])
      ui.logout()
      assert.deepEqual(shown(), ids)
    }
})

test("managed Core lists only exact, signed workspace origins", () => {
  const instance_urls = { core: "https://alpha.core.blasto.dev", "command-center": "https://alpha.command.blasto.dev",
    admin: "https://admin.blasto.dev", bots: "https://beta.bots.blasto.dev" }
  const cloud = { ...state, entitlements: { products: ["*"], instance_urls } }
  const response = switcher(cloud, { ...user, core_role: "owner" }, env, "alpha.core.blasto.dev")
  assert.deepEqual(response.switcher.entitled_apps.map(app => app.id), ["command-center", "core"])
})
