// Run in CI with jsdom. Exercise the dashboard's actual script, translated markup and the shared UI kit.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { JSDOM, VirtualConsole } from "jsdom"

const read = path => readFileSync(process.cwd() + "/" + path, "utf8")
const apps = JSON.parse(read("../blasto_node/switcher.json")).map(app => ({ ...app, web_url: "https://" + app.id + ".test/" }))
const ids = apps.map(app => app.id)
const kit = JSON.parse(read("../blasto_node/blasto_ui.json")).js
const source = read("src/ui.ts")
const fragment = text => text.match(/function appSwitcher\(\)[\s\S]*?const switcherUI=appSwitcher\(\)/)[0]
// The top bar, navigation sheet and quick jump of the dashboard, then the top bar and sheet of the sign-in page.
const dashboardBar = text => text.match(/<header class="blasto-topbar">(?:(?!<header)[\s\S])*?<dialog id="appJump"[\s\S]*?<\/dialog>/)[0]
const signInBar = text => text.match(/<header class="blasto-topbar">(?:(?!<header|id="signOut")[\s\S])*?<div id="navSheet"[\s\S]*?\n(?=<main\b)/)[0]
const tick = () => new Promise(resolve => setTimeout(resolve))
const answer = list => ({ ok: true, status: 200, json: async () => ({ switcher: { entitled_apps: list } }) })

async function page(t, { bar = dashboardBar, reply = async () => answer(apps), lang = "en", host = "core.test" } = {}) {
  const messages = JSON.parse(read("../blasto_node/locales/" + lang + ".json"))
  const render = text => text.replace(/\[\[(\w+)\]\]/g, (_, key) => messages[key])
  // jsdom reports each page load instead of doing it.
  const loads = [], virtualConsole = new VirtualConsole()
  virtualConsole.on("jsdomError", error => { assert.match(error.message, /navigation/); loads.push(error) })
  const { window } = new JSDOM(`<html lang="${lang}"><body>${render(bar(source))}<article id="license"><p id="licenseStatus"></p></article><a hidden id="vibeLink"></a></body></html>`,
    { url: "https://" + host, runScripts: "outside-only", virtualConsole })
  t.after(() => window.close())
  const { document } = window
  const get = selector => document.querySelector(selector)
  const key = (key, options = {}) => document.activeElement.dispatchEvent(
    new window.KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }))
  const listed = selector => [...document.querySelectorAll(selector + " [data-blasto-app]")].map(row => row.dataset.blastoApp)
  const opened = []
  window.open = (...args) => opened.push(args)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  window.CSS = { escape: String } // missing in jsdom
  window.fetch = reply
  window.t = key => messages[key]
  window.$ = id => document.getElementById(id)
  window.openPage = name => assert.equal(name, "general")
  window.eval(kit)
  window.eval("BlastoUI.initNavSheet($('navSheet'))")
  if (bar === dashboardBar) window.eval(render(fragment(source)) + "\nwindow.ui=switcherUI")
  else window.eval(source.match(/^const described=.*\nconst switcher=.*$/m)[0])
  await tick()
  return { window, document, get, key, listed, opened, loads, messages }
}

test("Python and Worker share the top bar, sheet, quick jump and interaction logic", () => {
  const python = read("../blasto_node/ui.py")
  for (const part of [dashboardBar, signInBar, fragment]) assert.equal(part(source), part(python))
})

test("signed out, refused, failed and empty answers list all 6 apps for the environment", async t => {
  const replies = [async () => ({ ok: false, status: 401 }), async () => ({ ok: false, status: 503 }),
    async () => { throw new TypeError("Failed to fetch") }, async () => answer([])]
  for (const [host, domain] of [["core.blasto.dev", "blasto.dev"], ["core.dev.blasto.dev", "dev.blasto.dev"]]) {
    const urls = ["command", "core", "vibe", "pulse", "bots", "admin"].map(name => "https://" + name + "." + domain)
    for (const options of [{ bar: signInBar }, ...replies.map(reply => ({ reply }))]) {
      const { document, get, listed } = await page(t, { ...options, host })
      assert.equal(get("#appSwitch").hidden, false)
      for (const list of [".blasto-app-menu", "[data-blasto-app-list]"]) {
        assert.deepEqual(listed(list), ids)
        assert.deepEqual([...document.querySelectorAll(list + " a")].map(row => new URL(row.href).origin), urls)
      }
    }
  }
})

test("both lists describe every app and check the current one in English and Spanish", async t => {
  for (const [lang, current, core] of [["en", "Current app", "Settings and connections"], ["es", "Aplicación actual", "Configuración y conexiones"]])
    for (const options of [{}, { bar: signInBar }, { reply: async () => ({ ok: false, status: 401 }) }]) {
      const { document, listed } = await page(t, { ...options, lang })
      const texts = list => [...document.querySelectorAll(list + " .blasto-app-item-desc")].map(item => item.textContent)
      assert.deepEqual(listed("[data-blasto-app-list]"), ids)
      assert.ok(texts(".blasto-app-menu").every(Boolean))
      assert.deepEqual(texts(".blasto-app-menu"), texts("[data-blasto-app-list]"))
      assert.equal(texts(".blasto-app-menu")[1], core)
      const checks = [...document.querySelectorAll(".blasto-app-item-check")]
      assert.deepEqual(checks.map(check => check.closest("a").dataset.blastoApp), ["core", "core"])
      assert.ok(checks.every(check => check.textContent === current && check.closest("[aria-current=page]")))
    }
})

test("the menu keeps the order, wraps, closes and stays on the page for Core", async t => {
  const { window, document, get, key, listed, opened, loads } = await page(t)
  const button = get("#appSwitch"), menu = get(".blasto-app-menu")
  assert.equal(button.querySelectorAll("svg circle, svg rect").length, 9)
  button.click()
  assert.equal(button.getAttribute("aria-expanded"), "true")
  assert.equal(menu.hidden, false)
  assert.deepEqual(listed(".blasto-app-menu"), ids)
  const rows = [...menu.querySelectorAll("[role=menuitem]")]
  assert.ok(rows.every(row => row.querySelector("img").alt === ""))
  key("ArrowUp")
  assert.equal(document.activeElement, rows[5])
  key("Home")
  key("ArrowDown")
  assert.equal(document.activeElement, rows[1])
  rows[1].click()
  await tick()
  assert.equal(loads.length, 0)
  assert.equal(menu.hidden, true)
  assert.equal(document.activeElement, button)
  button.click()
  rows[2].click()
  assert.equal(loads.length, 1)
  button.click()
  key("Escape")
  assert.equal(menu.hidden, true)
  button.click()
  document.body.click()
  assert.equal(button.getAttribute("aria-expanded"), "false")
  assert.deepEqual(opened, [])
  assert.ok(window.ui)
})

test("on phones the menu button opens a sheet whose app links navigate", async t => {
  for (const bar of [dashboardBar, signInBar]) {
    const { document, get, listed, loads } = await page(t, { bar })
    const sheet = get("#navSheet")
    assert.equal(sheet.hidden, true)
    get("#menu").click()
    assert.equal(sheet.hidden, false)
    assert.equal(get("#menu").getAttribute("aria-expanded"), "true")
    assert.deepEqual(listed("#navSheet"), ids)
    get("#navSheet [data-blasto-app=vibe]").click()
    assert.equal(loads.length, 1) // the page load starts within the tap
    assert.equal(sheet.hidden, true)
    get("#menu").click()
    get("#navSheet [data-blasto-app=core]").click()
    await tick()
    assert.equal(loads.length, 1)
    assert.equal(sheet.hidden, true)
    get("#menu").click()
    document.querySelector("#navSheet [data-blasto-nav-close]").click()
    assert.equal(sheet.hidden, true)
  }
})

test("quick jump traps focus, filters locally, wraps and restores focus", async t => {
  const { window, get, key, opened, loads, messages } = await page(t, { lang: "es" })
  get("#menu").focus()
  assert.equal(key("k", { metaKey: true }), false)
  const input = get("#appSearch"), jump = get("#appJump")
  assert.equal(window.document.activeElement, input)
  assert.equal(key("Tab", { shiftKey: true }), false)
  input.value = "missing"
  input.dispatchEvent(new window.Event("input"))
  assert.equal(get("#appNoResults").textContent, messages.switcher_no_results)
  assert.equal(input.hasAttribute("aria-activedescendant"), false)
  input.value = " bLaStO "
  input.dispatchEvent(new window.Event("input"))
  key("ArrowUp")
  assert.equal(input.getAttribute("aria-activedescendant"), "jump-admin")
  assert.equal(get("#jump-admin").getAttribute("aria-selected"), "true")
  assert.equal(get("#jump-core .blasto-app-item-desc").textContent, "Configuración y conexiones")
  key("Enter", { ctrlKey: true })
  assert.deepEqual(opened, [[apps[5].web_url, "_blank", "noopener,noreferrer"]])
  assert.equal(window.document.activeElement, get("#menu"))
  key("k", { ctrlKey: true })
  key("Escape")
  assert.equal(jump.open, false)
  key("k", { ctrlKey: true })
  key("End")
  key("Enter")
  await tick() // jsdom follows a plain link in a later task
  assert.equal(loads.length, 1)
  assert.equal(jump.open, true) // iPhone Safari drops a link that is hidden during the tap
})

test("a suspended license lists no other app, and signing out ignores a pending refresh", async t => {
  const { window, get, key, listed, messages } = await page(t)
  window.fetch = async () => ({ status: 402, ok: false })
  window.dispatchEvent(new window.Event("blasto:entitlements"))
  await tick()
  assert.equal(get("#licenseStatus").textContent, messages.license_suspended)
  assert.equal(get("#appSwitch").hidden, true)
  assert.equal(get("[data-blasto-app-list]").hidden, true)
  assert.equal(key("k", { ctrlKey: true }), true)
  window.fetch = async () => answer(apps.slice(0, 3))
  const pending = window.ui.refresh(true)
  window.ui.logout()
  await pending
  assert.deepEqual(listed(".blasto-app-menu"), ids)
  assert.equal(get("#appSwitch").hidden, false)
})

test("refresh applies new access, keeps the list after a failure and ignores stale answers", async t => {
  const { window, get, key, listed } = await page(t)
  let finish
  window.fetch = () => new Promise(resolve => { finish = resolve })
  const older = window.ui.refresh(true)
  window.fetch = async () => answer(apps.slice(0, 3))
  await window.ui.refresh(true)
  finish(answer(apps.slice(0, 2)))
  await older
  assert.deepEqual(listed(".blasto-app-menu"), ids.slice(0, 3))
  window.fetch = async () => ({ ok: false, status: 503 })
  await window.ui.refresh(true)
  assert.deepEqual(listed(".blasto-app-menu"), ids.slice(0, 3))
  window.fetch = async () => answer(apps.slice(0, 2))
  window.dispatchEvent(new window.Event("focus")) // retries at once after the failure
  await tick()
  assert.deepEqual(listed(".blasto-app-menu"), ids.slice(0, 2))
  // An unchanged revision leaves an open menu alone.
  const same = { ok: true, status: 200, json: async () => ({ switcher: { revision: 7, entitled_apps: apps } }) }
  window.fetch = async () => same
  await window.ui.refresh(true)
  get("#appSwitch").click()
  await window.ui.refresh(true)
  assert.equal(get(".blasto-app-menu").hidden, false)
  key("Escape")
  window.fetch = async () => answer([apps[1]])
  await window.ui.refresh(true)
  assert.equal(get("#appSwitch").hidden, true)
  assert.equal(key("k", { ctrlKey: true }), true)
})

async function connections(t, lang = "en", listed, accounts, tested) {
  const messages = JSON.parse(read("../blasto_node/locales/" + lang + ".json"))
  const markup = source.match(/<article id="blastoHub">[\s\S]*?<\/dialog>\n<\/article>/)[0].replace(/\[\[(\w+)\]\]/g, (_, key) => messages[key])
  const { window } = new JSDOM(markup, { url: "https://core.test", runScripts: "outside-only" })
  t.after(() => window.close())
  const calls = []
  const provider = (provider, display_name, category, more) => ({ provider, display_name, category, auth_modes: ["oauth", "api_key"],
    env_vars: [], oauth_available: false, ...more })
  const replies = {
    providers: { categories: ["Hosting & Cloud", "Code & Ops"], providers: [
      provider("github", "GitHub", "Code & Ops", { oauth_available: true }),
      provider("cloudflare", "Cloudflare", "Hosting & Cloud", { env_vars: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] }),
      provider("vercel", "Vercel", "Hosting & Cloud")] },
    accounts: { accounts: [{ id: "cf", provider: "cloudflare", account_label: "Work", auth_mode: "api_key", health: "unknown" }] },
    custom: { custom: [] },
  }
  if (listed) replies.providers = listed
  if (accounts) replies.accounts = { accounts }
  if (tested) replies["accounts/cf/test"] = tested
  const notices = []
  Object.assign(window, { messages, locale: lang, calls, t: key => messages[key] ?? key, notice: text => notices.push(text), $: id => window.document.getElementById(id),
    api: async (path, body, method) => { calls.push([path, body, method]); return replies[path.replace("connectors/", "")] ?? {} } })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const helper = name => source.match(new RegExp("\\nfunction " + name + "\\([\\s\\S]*?\\n}"))[0]
  const hub = source.match(/const categoryNames=[\s\S]*?(?=const opPath=)/)[0]
  window.eval([helper("add"), helper("rowAction"), "const providerLogos={}", helper("brand"),
    "function onAction(button,work){button.onclick=work}",
    "function onSave(form,task){form.onsubmit=event=>{event.preventDefault();return task()}}",
    hub, "window.ready=loadHub()"].join("\n"))
  await window.ready
  return { window, document: window.document, calls, messages, notices }
}

test("each service is its own card with grouped buttons", async t => {
  for (const lang of ["en", "es"]) {
    const { document, messages } = await connections(t, lang)
    const cards = [...document.querySelectorAll("#hubProviders .provider")]
    assert.deepEqual(cards.map(card => card.querySelector("b").textContent), ["Cloudflare", "Vercel", "GitHub"])
    for (const card of cards) {
      assert.equal(card.querySelectorAll(".action-group").length, 1)
      assert.equal(card.querySelectorAll("button").length, card.querySelectorAll(".action-group button").length)
    }
    const labels = card => [...card.querySelectorAll("button")].map(button => button.textContent)
    assert.deepEqual(labels(cards[0]), [messages.hub_manual])
    assert.deepEqual(labels(cards[2]), [messages.hub_oauth, messages.hub_manual])
    const groups = [...document.querySelectorAll("#hubProviders details")]
    assert.deepEqual(groups.map(group => group.querySelector("summary").textContent.split(" · ")[0]),
      [messages.category_hosting, messages.category_code])
    assert.deepEqual(groups.map(group => group.open), [true, false])
  }
})

test("only Cloudflare asks for an Account ID, and it can be added later", async t => {
  const { window, document, calls } = await connections(t)
  const field = id => document.getElementById(id)
  const [cloudflare, vercel] = document.querySelectorAll("#hubProviders .provider")
  const submit = () => field("hubForm").onsubmit(new window.Event("submit"))
  vercel.querySelector("button").click()
  assert.equal(field("hubAccountRow").hidden, true)
  field("hubPassword").value = "test_token_123"
  await submit()
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(([, body]) => body)[1])),
    { account_label: "Vercel", provider: "vercel", credentials: { token: "test_token_123" } })
  calls.length = 0
  cloudflare.querySelector("button").click()
  assert.equal(field("hubAccountRow").hidden, false)
  assert.equal(field("hubPassword").required, true)
  field("hubPassword").value = "cfat_test_token_123"
  field("hubAccountId").value = " 023e105f4ecef8ad9ca31a8372d0c353 "
  await submit()
  assert.equal(calls[0][0], "connectors/accounts")
  assert.equal(calls[0][1].account_id, "023e105f4ecef8ad9ca31a8372d0c353")
  calls.length = 0
  const edit = [...document.querySelectorAll("#hubAccounts button")].find(button => button.textContent === "Edit")
  edit.click()
  assert.equal(field("hubPassword").required, false)
  assert.equal(field("hubName").value, "Work")
  field("hubAccountId").value = "023e105f4ecef8ad9ca31a8372d0c353"
  await submit()
  assert.deepEqual([calls[0][0], calls[0][2], "credentials" in calls[0][1]], ["connectors/accounts/cf", "PATCH", false])
  field("hubNew").click()
  assert.equal(field("hubAccountRow").hidden, true)
  field("hubType").value = "webhook"
  field("hubType").onchange()
  assert.equal(field("hubPassword").placeholder, "Signing secret")
})

test("services with several details get one labeled input each, in both languages", async t => {
  const catalog = JSON.parse(read("../blasto_node/catalog.json"))
  const several = catalog.filter(item => item.fields)
  for (const lang of ["en", "es"]) {
    const accounts = [{ id: "a1", provider: "aws", account_label: "Work", auth_mode: "api_key", health: "ok", settings: { region: "eu-west-1" },
      credential_fields: ["access_key_id", "secret_access_key", "session_token"] },
      { id: "z1", provider: "azure", account_label: "Cloud", auth_mode: "api_key", health: "ok", settings: { tenant_id: "t", client_id: "c" },
        credential_fields: ["client_secret"] },
      { id: "z2", provider: "azure", account_label: "Pasted", auth_mode: "api_key", health: "ok", settings: { tenant_id: "t", client_id: "c" },
        credential_fields: ["token"] },
      { id: "j1", provider: "jira", account_label: "Tickets", auth_mode: "api_key", health: "ok", credential_fields: ["token"] },
      { id: "s1", provider: "shopify", account_label: "Store", auth_mode: "api_key", health: "ok", credential_fields: ["token"] },
      { id: "d1", provider: "zendesk", account_label: "Support", auth_mode: "api_key", health: "ok", credential_fields: ["token"] }]
    const { window, document, calls, messages } = await connections(t, lang, { categories: [...new Set(several.map(item => item.category))],
      providers: several }, accounts)
    const field = id => document.getElementById(id)
    const inputs = () => Object.fromEntries([...field("hubFields").querySelectorAll("label:not(.row)")].map((label, i) =>
      [label.firstChild.textContent, label.querySelector("input,select,textarea")]))
    const open = (scope, name, button) => [...document.querySelectorAll(scope + " .provider")]
      .find(card => card.querySelector("b").textContent === name).querySelector(button).click()
    const submit = () => field("hubForm").onsubmit(new window.Event("submit"))
    const sent = () => JSON.parse(JSON.stringify(calls.filter(([, body]) => body).at(-1)))

    for (const item of several) {
      open("#hubProviders", item.display_name, "button:last-child")
      assert.equal(field("hubHint").textContent, messages["hint_" + item.provider])
      assert.equal(field("hubPassword").hidden, true)
      const shown = inputs()
      assert.equal(Object.keys(shown).length, item.fields.length)
      for (const label of Object.keys(shown)) assert.doesNotMatch(label, /^field_|_/)
      Object.values(shown).forEach((input, i) => {
        const { secret, multiline } = item.fields[i]
        if (secret && !multiline) assert.equal(input.type, "password")
      })
    }

    // A new connection names what is missing instead of sending it.
    open("#hubProviders", "Jira", "button:last-child")
    calls.length = 0
    await assert.rejects(submit(), error => error.message === messages.hub_field_missing)
    assert.equal(calls.length, 0)
    const [site, email, token] = Object.values(inputs())
    site.value = "acme.atlassian.net"; email.value = "a@example.com"; token.value = "test_token_123"
    await submit()
    assert.deepEqual(sent().slice(0, 2), ["connectors/accounts", { account_label: "Jira", provider: "jira",
      settings: { site: "acme.atlassian.net", email: "a@example.com" }, credentials: { token: "test_token_123" } }])

    // Saved details can be changed later. Blank secrets stay, and optional ones can be removed.
    open("#hubAccounts", "Work", "button:nth-child(2)")
    const [id, secret, region, session] = Object.values(inputs())
    assert.deepEqual([id.value, secret.value, region.value, session.value], ["", "", "eu-west-1", ""])
    assert.equal(id.placeholder, messages.saved_leave_blank_to_keep)
    region.value = ""
    field("hubFields").querySelector("[type=checkbox]").checked = true
    await submit()
    assert.deepEqual(sent(), ["connectors/accounts/a1", { account_label: "Work", provider: "aws", settings: { region: "" },
      credentials: { session_token: null } }, "PATCH"])

    // A pasted access token replaces the app registration.
    open("#hubAccounts", "Cloud", "button:nth-child(2)")
    Object.values(inputs()).at(-1).value = "test_token_123"
    await submit()
    assert.deepEqual(sent()[1].credentials, { client_secret: null, token: "test_token_123" })

    // The saved tenant and client IDs do not turn a pasted token back into an app registration.
    open("#hubAccounts", "Pasted", "button:nth-child(2)")
    field("hubName").value = "Renamed"
    await submit()
    assert.deepEqual(sent(), ["connectors/accounts/z2", { account_label: "Renamed", provider: "azure",
      settings: { tenant_id: "t", client_id: "c" } }, "PATCH"])

    // A Jira access token saved without a site and an email can be renamed. Filling in one of them needs both.
    open("#hubAccounts", "Tickets", "button:nth-child(2)")
    field("hubName").value = "Issues"
    await submit()
    assert.deepEqual(sent(), ["connectors/accounts/j1", { account_label: "Issues", provider: "jira", settings: {} }, "PATCH"])
    open("#hubAccounts", "Tickets", "button:nth-child(2)")
    Object.values(inputs())[0].value = "acme.atlassian.net"
    calls.length = 0
    await assert.rejects(submit(), error => error.message === messages.hub_field_missing)
    assert.equal(calls.length, 0)

    // A store or Zendesk address set on the server stays in use until one is typed here.
    for (const [id, provider, label, name] of [["s1", "shopify", "Store", "domain"], ["d1", "zendesk", "Support", "subdomain"]]) {
      const edit = async (address, token) => {
        open("#hubAccounts", label, "button:nth-child(2)")
        const shown = Object.values(inputs())
        assert.equal(shown[0].value, "")
        field("hubName").value = "Renamed"
        shown[0].value = address; shown.at(-1).value = token
        await submit()
        return sent()
      }
      const body = { account_label: "Renamed", provider, settings: {} }
      assert.deepEqual(await edit("", ""), ["connectors/accounts/" + id, body, "PATCH"])
      assert.deepEqual((await edit("", "test_token_123"))[1], { ...body, credentials: { token: "test_token_123" } })
      assert.deepEqual((await edit("own", ""))[1], { ...body, settings: { [name]: "own" } })
      // A new connection still needs the address.
      open("#hubProviders", several.find(item => item.provider === provider).display_name, "button:last-child")
      Object.values(inputs()).at(-1).value = "test_token_123"
      calls.length = 0
      await assert.rejects(submit(), error => error.message === messages.hub_field_missing)
      assert.equal(calls.length, 0)
    }
  }
})

test("a passed test shows its note, and saved keys have everyday labels", async t => {
  const { window, document, messages, notices } = await connections(t, "en", undefined, undefined, { note: "Only sends emails" })
  await document.querySelector("#hubAccounts button").onclick()
  assert.deepEqual(notices, ["Only sends emails"])
  const catalog = JSON.parse(read("../blasto_node/catalog.json"))
  window.eval(source.match(/const keyLabel=.*/)[0].replace("const keyLabel", "window.keyLabel"))
  for (const key of catalog.flatMap(item => item.env_vars)) assert.doesNotMatch(window.keyLabel(key), /_/, key)
  assert.equal(window.keyLabel("AWS_SECRET_ACCESS_KEY"), messages.field_secret_access_key)
})

// The whole dashboard of each runtime. Each request waits until the test answers it.
const quote = text => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
const python = read("../blasto_node/ui.py")
const pages = { Worker: source.match(/export const html = String\.raw`([\s\S]*?)`\n/)[1],
  Python: python.match(/DASHBOARD_TEMPLATE = r"""([\s\S]*?)"""/)[1].replace("__PRESETS__", "[]") }
const user = { id: "ann", username: "Ann", email: null, core_role: "member", vibe_role: "none", active: true, projects: {}, apps: {} }
const idle = { policy: { channel: "stable", rollout_paused: false }, workers: [],
  rollout: { state: "idle", wave_count: 1, channels: {} }, breaker: { enabled: true, state: "closed", samples: 0 } }
const schedule = next => ({ id: "s", name: "Tidy", project: "default", status: "active", source: { kind: "core" }, last_run: null,
  trigger: { kind: "daily", time: "09:00", timezone: "UTC" }, next_run_at: new Date(Date.now() + next).toISOString() })
const answers = {
  "app-switcher": { switcher: { entitled_apps: apps } },
  projects: { projects: [{ id: "default", name: "Default" }] },
  config: { config: { providers: {} }, config_version: 3 },
  nodes: { nodes: [] },
  "voice-models": { default_model: "v", conversation_mode: { enabled: false }, models: [{ id: "v", label: "Clear voice" }] },
  "rbac/roles": { core: { member: [] }, vibe: { none: [] }, project: { viewer: [] }, apps: {} },
  "mfa/policy": { policy: { mode: "optional", required_roles: [], allowed_methods: [], required_methods: [] }, status: { user_id: "owner" } },
  users: { users: [user] },
  "admin/sso/sessions": { sessions: [] },
  "connections/catalog": { catalog: [{ provider: "custom", category: "Custom", display_name: "Custom", env_vars: [] }] },
  connections: { connections: [] },
  "updates/status": idle,
  "health/fleet": { events: [] },
  "v1/schedules": { schedules: [] },
  "update/check": { current_version: "1", latest_version: "1" },
  "update/status": { state: "idle", message: "" },
  "update/stack": { known: false },
}

async function dashboard(t, runtime, lang = "en") {
  const messages = JSON.parse(read("../blasto_node/locales/" + lang + ".json"))
  const text = pages[runtime].replace("__LANG__", lang).replace("__LOCALE__", lang).replace("__THEME_HEAD__", "")
    .replace(/\[\[(\w+)\]\]/g, (_, key) => quote(messages[key]))
  const script = text.match(/<script>\n(const messages=__MESSAGES__[\s\S]*?)<\/script>/)[1]
  const { window } = new JSDOM(text.replace(/<script[\s\S]*?<\/script>/g, ""), { url: "https://core.test", runScripts: "outside-only" })
  t.after(() => window.close())
  const waiting = [], ticks = []
  let hidden = false
  Object.defineProperty(window.document, "hidden", { get: () => hidden })
  Object.assign(window, { CSS: { escape: String }, structuredClone, scrollTo() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval: (work, ms) => ticks.push([work, ms]),
    fetch: (url, options = {}) => new Promise(resolve => waiting.push({ path: new URL(url, "https://core.test").pathname.slice(5),
      method: options.method || "GET", resolve })) })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  window.eval(kit)
  // A refused part reaches the page's error handler in a browser. Here it would stop the test.
  assert.ok(script.includes("\nsettings()\n"))
  window.eval(script.replace("\nsettings()\n", "\nsettings().catch(()=>{})\n").replace("__MESSAGES__", () => JSON.stringify(messages)))
  const settle = async () => { for (let i = 0; i < 5; i++) await tick() }
  // An unlisted endpoint is refused, as for an account without that permission.
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, clone() { return this } })
  const release = async (extra = {}) => {
    for (const { path, resolve } of waiting.splice(0)) {
      const body = extra[path] ?? answers[path]
      resolve(body ? reply(body, body.status_code) : reply({ error: "refused" }, 400))
    }
    await settle()
  }
  const finish = async extra => { while (waiting.length) await release(extra) }
  const look = async value => { hidden = !value; window.document.dispatchEvent(new window.Event("visibilitychange")); await settle() }
  const pass = async () => { for (const [work, ms] of ticks) if (ms === 5000) work(); await settle() }
  const paths = () => waiting.map(request => request.path)
  return { window, get: id => window.document.getElementById(id), messages, waiting, paths, release, finish, look, pass,
    open: name => window.document.querySelector("#nav [data-open=" + name + "], #sheetPages [data-open=" + name + "]").click() }
}

for (const runtime of Object.keys(pages)) {
  test(runtime + " dashboard asks for its independent parts at once and says that they are on their way", async t => {
    for (const lang of ["en", "es"]) {
      const { get, messages, paths, finish, window } = await dashboard(t, runtime, lang)
      const parts = ["projects", "config", "nodes", "voice-models", "rbac/roles", "mfa/policy", "users", "admin/sso/sessions",
        "connections/catalog", "connections", "email/status", "notifications/email/preferences", "update/check", "update/status"]
      for (const path of parts) assert.equal(paths().filter(found => found === path).length, 1, path)
      assert.equal(paths().filter(path => path === "app-switcher").length, 1)
      const lists = ["users", "appUsers", "ssoSessions", "voiceModels", "accounts", "hubProviders"]
      for (const id of lists) assert.equal(get(id).textContent, messages.loading, id)
      await finish()
      for (const id of lists) assert.ok(!get(id).textContent.includes(messages.loading), id)
      assert.match(get("users").textContent, /Ann/)
      assert.match(get("voiceModels").textContent, /Clear voice/)
      assert.equal(get("ssoSessions").textContent, messages.idp_no_sessions)
      assert.equal(get("newConnection").disabled, false)
      assert.equal(window.document.querySelector("#projectIds option").value, "default")
    }
  })

  test(runtime + " dashboard keeps the parts that load when another one is refused", async t => {
    const { get, finish } = await dashboard(t, runtime)
    await finish({ "connections/catalog": { error: "refused", status_code: 400 } })
    assert.match(get("users").textContent, /Ann/)
    assert.equal(get("accounts").textContent, "")
    // Without the projects a user form would drop the project roles, so the list stays empty.
    const other = await dashboard(t, runtime)
    await other.finish({ projects: { error: "refused", status_code: 400 } })
    assert.equal(other.get("users").textContent, "")
    assert.match(other.get("voiceModels").textContent, /Clear voice/)
  })

  test(runtime + " dashboard updates an installed stack and keeps looking while Core restarts", async t => {
    const { get, messages, finish, window, waiting, open, pass } = await dashboard(t, runtime)
    // The card looks again after five seconds. A button shows its result for 1.5 seconds, and the page is not read during that time.
    const timers = [], later = window.setTimeout.bind(window)
    window.setTimeout = (work, ms) => ms === 5000 ? -timers.push(work) : later(work, ms === 1500 ? 0 : ms)
    const answerDialog = async choice => {
      const dialog = window.document.querySelector(".blasto-dialog")
      assert.equal(dialog.querySelector(".blasto-dialog-message").textContent, messages.stack_confirm_update.replace("{{version}}", "1.1.0"))
      dialog.querySelector(choice).click()
      await tick()
      assert.equal(window.document.querySelector(".blasto-dialog"), null)
    }
    const stack = { known: true, installed: "1.0.0", target: "cloudflare", offered: "1.1.0", available: true, undo: "", connected: true, state: "idle",
      step: "", problem: "", requested: "", automatic: false }
    const show = extra => finish({ "update/stack": { ...stack, ...extra } })
    // The first look fails, and the page finds the stack with its next read.
    await finish({ "update/stack": { error: "restarting", status_code: 503 } })
    assert.equal(get("stackCard").hidden, true)
    open("system")
    await show()
    assert.deepEqual([get("stackCard").hidden, get("controlPlane").hidden, get("stackUpdate").disabled, get("stackAway").hidden, get("stackUndo").hidden],
      [false, true, false, true, true])
    get("stackUpdate").click()
    await answerDialog(".btn-secondary")
    assert.equal(waiting.length, 0) // canceling asks Core for nothing
    get("stackUpdate").click()
    assert.equal(waiting.length, 0)
    await answerDialog("[type=submit]")
    assert.equal(waiting.at(-1).method, "POST")
    await show({ requested: "update" })
    assert.equal(get("stackStatus").textContent, messages.stack_waiting)
    assert.equal(get("stackUpdate").disabled, true)
    for (let i = 0; i < 3; i++) { timers.pop()(); await finish({ "update/stack": { error: "restarting", status_code: 503 } }) }
    timers.pop()()
    await show({ state: "updating", step: "core" })
    assert.equal(get("stackStatus").textContent, messages.stack_step_app.replace("{{app}}", "Blasto Core"))
    timers.pop()()
    await show({ installed: "1.1.0", available: false, undo: "1.0.0", problem: "" })
    // Without a change the card is read again with the rest of the page, so a computer that comes back shows up.
    for (let i = 0; i < 3; i++) await pass()
    await show({ connected: false, undo: "1.0.0" })
    assert.deepEqual([get("stackAway").hidden, get("stackUndo").disabled], [false, true])
    for (let i = 0; i < 3; i++) await pass()
    await show({ installed: "1.1.0", available: false, undo: "1.0.0" })
    assert.equal(get("stackAway").hidden, true)
    assert.deepEqual([get("stackUndo").hidden, get("stackUndo").disabled, get("stackUndo").textContent],
      [false, false, messages.stack_undo.replace("{{version}}", "1.0.0")])
    get("stackAutomatic").checked = true
    get("stackAutomatic").dispatchEvent(new window.Event("change"))
    assert.equal(waiting.at(-1).method, "PUT")
    await finish({ "update/stack/settings": { error: "refused", status_code: 400 } })
    assert.equal(get("stackAutomatic").checked, false)
  })

  test(runtime + " dashboard polls sooner during a change, never twice at once and never while hidden", async t => {
    const { open, paths, release, finish, pass, look, waiting } = await dashboard(t, runtime)
    await finish()
    const soon = { "updates/status": { ...idle, rollout: { ...idle.rollout, state: "rolling" } } }
    const reads = () => paths().filter(path => path === "updates/status").length
    open("system")
    await finish()
    for (const expected of [0, 0, 1]) { await pass(); assert.equal(reads(), expected) } // idle: every third pass
    for (let i = 0; i < 5; i++) await pass()
    assert.equal(reads(), 1) // a slow answer holds the next read back
    await finish(soon)
    await pass()
    assert.equal(reads(), 1) // changing: every pass
    await finish(soon)
    await look(false)
    for (let i = 0; i < 5; i++) await pass()
    assert.equal(waiting.length, 0)
    await look(true)
    assert.equal(reads(), 1) // back in front: at once
    await finish()
    await pass()
    assert.equal(reads(), 0)
    // A schedule that runs within a minute counts as a change.
    for (const [next, count] of [[30_000, 1], [3_600_000, 0]]) {
      open("schedules")
      await release({ "v1/schedules": { schedules: [schedule(next)] } })
      await pass()
      assert.equal(paths().filter(path => path === "v1/schedules").length, count, String(next))
      await finish()
      // Leave the page, so the next case starts from an idle count.
      open("general")
    }
  })

  test(runtime + " dashboard puts the voice switch back when saving fails", async t => {
    const { get, finish } = await dashboard(t, runtime)
    await finish()
    get("voiceEnabled").checked = true
    const saved = get("voiceEnabled").onchange()
    await Promise.all([finish({ "voice-models": { error: "refused", status_code: 400 } }), assert.rejects(saved, { message: "refused" })])
    assert.equal(get("voiceEnabled").checked, false)
  })
}
