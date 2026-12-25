// Run in CI with jsdom. Exercise the dashboard's actual script and translated markup.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { JSDOM } from "jsdom"

const read = path => readFileSync(process.cwd() + "/" + path, "utf8")
const apps = JSON.parse(read("../blasto_node/switcher.json")).map(app => ({ ...app, web_url: "https://" + app.id + ".test" }))
const source = read("src/ui.ts")
const fragment = text => text.match(/function appSwitcher\(\)[\s\S]*?const switcherUI=appSwitcher\(\)/)[0]
const header = text => text.match(/<header class="appBar blasto-topbar">[\s\S]*?<\/header>/)[0]
const tick = () => new Promise(resolve => setImmediate(resolve))

async function dashboard(t, count, lang = "en") {
  const messages = JSON.parse(read("../blasto_node/locales/" + lang + ".json"))
  const render = text => text.replace(/\[\[(\w+)\]\]/g, (_, key) => messages[key])
  const { window } = new JSDOM(render(header(source)) + '<article id="license"><p id="licenseStatus"></p></article>',
    { url: "https://core.test", runScripts: "outside-only" })
  t.after(() => window.close())
  const { document } = window
  const get = selector => document.querySelector(selector)
  const key = (key, options = {}) => document.activeElement.dispatchEvent(
    new window.KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }))
  const opened = []
  window.open = (...args) => opened.push(args)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const entitled = count <= 0 ? [] : count === 1 ? [apps[1]] : apps.slice(0, count)
  window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ switcher: { entitled_apps: entitled } }) })
  window.t = key => messages[key]
  window.$ = id => document.getElementById(id)
  window.openPage = name => assert.equal(name, "general")
  window.eval(render(fragment(source)) + "\nwindow.ui=switcherUI")
  await tick()
  return { window, document, get, key, opened, messages }
}

test("Python and Worker share trigger markup and interaction logic", () => {
  const python = read("../blasto_node/ui.py")
  assert.equal(header(source), header(python))
  assert.equal(fragment(source), fragment(python))
})

test("unified top bar keeps the switcher, product slot and far-right Sign out", () => {
  const markup = header(source)
  assert.match(markup, /class="blasto-topbar-nav"/)
  assert.match(markup, /aria-haspopup="menu"/)
  assert.match(markup, /Blasto Core|\[\[blasto_core\]\]/)
  assert.ok(markup.indexOf('id="apps"') < markup.indexOf("blasto-topbar-nav"))
  assert.ok(markup.indexOf("blasto-topbar-nav") < markup.indexOf('id="signOut"'))
  assert.equal(markup.trim().endsWith('id="signOut">[[sign_out]]</button></header>'), true)
  assert.match(source, /--blasto-topbar-h:56px/)
})

test("zero and one app keep the dropdown and skip the quick jump", async t => {
  for (const count of [0, 1]) {
    const { get, key } = await dashboard(t, count)
    const button = get("#apps button")
    assert.equal(button.querySelector("span").textContent, "Blasto Core")
    assert.equal(button.getAttribute("aria-haspopup"), "menu")
    assert.equal(button.getAttribute("aria-expanded"), "false")
    button.click()
    assert.equal(button.getAttribute("aria-expanded"), "true")
    assert.equal(get("#appMenu").hidden, false)
    assert.equal(get("[aria-current=page] span").textContent, "Blasto Core")
    assert.equal(get("#appJump"), null)
    assert.equal(key("k", { ctrlKey: true }), true)
    key("Escape")
    assert.equal(get("#appMenu").hidden, true)
  }
})

test("menu preserves order, wraps, closes outside, and activates current without navigation", async t => {
  const { document, get, key, opened } = await dashboard(t, 6)
  const button = get("#apps button")
  button.click()
  const rows = [...document.querySelectorAll("[role=menuitemradio]")]
  assert.deepEqual(rows.map(row => row.querySelector("span").textContent), apps.map(a => a.name))
  assert.ok(rows.every(row => row.querySelector("img").alt === ""))
  assert.equal(rows[1].getAttribute("aria-current"), "page")
  assert.equal(button.getAttribute("aria-expanded"), "true")
  key("ArrowUp")
  assert.equal(document.activeElement, rows[5])
  key("Home")
  key("ArrowDown")
  key("Enter")
  assert.equal(document.activeElement, button)
  assert.equal(get("#appMenu").hidden, true)
  button.click()
  key("End")
  key(" ", { metaKey: true })
  assert.deepEqual(opened, [[apps[5].web_url, "_blank", "noopener,noreferrer"]])
  button.click()
  get("#menu")?.click()
  document.body.click()
  assert.equal(button.getAttribute("aria-expanded"), "false")
  assert.equal(document.activeElement, button)
})

test("quick jump traps focus, filters locally, wraps and restores focus", async t => {
  const { window, document, get, key, opened, messages } = await dashboard(t, 6, "es")
  get("#menu")?.focus()
  document.body.tabIndex = -1
  document.body.focus()
  assert.equal(key("k", { metaKey: true }), false)
  const input = get("[role=combobox]")
  assert.equal(document.activeElement, input)
  assert.equal(key("Tab", { shiftKey: true }), false)
  input.value = "missing"
  input.dispatchEvent(new window.Event("input"))
  assert.equal(get("#appJump [role=status]").textContent, messages.switcher_no_results)
  assert.equal(input.hasAttribute("aria-activedescendant"), false)
  input.value = " bLaStO "
  input.dispatchEvent(new window.Event("input"))
  key("ArrowUp")
  assert.equal(input.getAttribute("aria-activedescendant"), "jump-admin")
  key("Enter", { ctrlKey: true })
  assert.deepEqual(opened, [[apps[5].web_url, "_blank", "noopener,noreferrer"]])
  key("k", { ctrlKey: true })
  key("Escape")
  assert.equal(get("#appJump").open, false)
})

test("suspension keeps the switcher, logout invalidates in-flight refresh", async t => {
  const { window, get, key, messages } = await dashboard(t, 2)
  get("#apps button").click()
  window.fetch = async () => ({ status: 402, ok: false })
  window.dispatchEvent(new window.Event("blasto:entitlements"))
  await tick()
  assert.equal(get("#licenseStatus").textContent, messages.license_suspended)
  assert.ok(get("#apps button"))
  get("#apps button").click()
  assert.equal(get("[aria-current=page] span").textContent, "Blasto Core")
  window.fetch = async () => ({ ok: true, json: async () => ({ switcher: { entitled_apps: apps } }) })
  const pending = window.ui.refresh(true)
  window.ui.logout()
  await pending
  assert.ok(get("#apps button"))
})

test("refresh applies scope changes, retries after transient failure and ignores stale responses", async t => {
  const { window, get, key } = await dashboard(t, 0)
  const response = count => ({ ok: true, json: async () => ({
    switcher: { revision: count, entitled_apps: count <= 0 ? [] : count === 1 ? [apps[1]] : apps.slice(0, count) },
  }) })
  let finish
  window.fetch = () => new Promise(resolve => { finish = resolve })
  const older = window.ui.refresh(true)
  window.fetch = async () => response(3)
  await window.ui.refresh(true)
  finish(response(1))
  await older
  get("#apps button").click()
  await window.ui.refresh(true)
  assert.equal(get("#appMenu").hidden, false)
  key("Escape")
  window.fetch = async () => ({ ok: false, status: 503 })
  await window.ui.refresh(true)
  assert.ok(get("#appMenu"))
  window.fetch = async () => response(2)
  window.dispatchEvent(new window.Event("focus"))
  await tick()
  assert.equal(key("k", { ctrlKey: true }), false)
  window.fetch = async () => response(1)
  await window.ui.refresh(true)
  assert.equal(get("#appJump"), null)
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
  const hub = source.match(/const categoryNames=[\s\S]*?(?=async function recoveryPanel)/)[0]
  window.eval([helper("add"), helper("rowAction"),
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
