import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const worker = readFileSync("src/ui.ts", "utf8")
const python = readFileSync("../blasto_node/ui.py", "utf8")
const kit = JSON.parse(readFileSync("../blasto_node/blasto_ui.json", "utf8"))
// The top bar and navigation sheet of the dashboard and the sign-in page, in either order.
const bars = text => text.match(/<header class="blasto-topbar">[\s\S]*?<\/header>\n<div id="navSheet"[\s\S]*?\n(?=<dialog|<main)/g)
const find = (text, part) => bars(text).find(bar => bar.includes(part))
const dashboard = text => find(text, 'id="signOut"'), signIn = text => bars(text).find(bar => !bar.includes('id="signOut"'))
const inOrder = (markup, parts) => {
  const found = parts.map(part => markup.indexOf(part))
  parts.forEach((part, i) => assert.ok(found[i] >= 0, part))
  assert.deepEqual(found, [...found].sort((a, b) => a - b))
}

test("Python and Worker share the unified top bar on both pages", () => {
  for (const text of [worker, python]) assert.equal(bars(text).length, 2)
  assert.equal(dashboard(worker), dashboard(python))
  assert.equal(signIn(worker), signIn(python))
})

test("the 9-dot switcher comes first, then the brand, title, actions and Sign out", () => {
  inOrder(dashboard(worker), ["blasto-topbar-menu", "data-blasto-app-switcher", "/repo-icons/core.svg", "[[blasto_core]]",
    'id="pageTitle"', "blasto-topbar-spacer", "blasto-topbar-actions", "blasto-topbar-account", 'id="signOut"', "</header>"])
  inOrder(signIn(worker), ["blasto-topbar-menu", "data-blasto-app-switcher", "/repo-icons/core.svg", "[[blasto_core]]",
    "blasto-topbar-spacer", "blasto-topbar-actions", 'id="language"', "</header>"])
  for (const markup of bars(worker)) {
    // An empty button gets the 9-dot icon from the kit. The brand is a link, not a second switcher.
    assert.match(markup, /<button type="button" id="appSwitch" class="blasto-app-switcher-btn"[^>]*aria-haspopup="menu"[^>]*><\/button>/)
    assert.match(markup, /<a class="blasto-topbar-brand" href="\/">/)
    assert.doesNotMatch(markup, /<path d="m3 5 4 4 4-4"/)
  }
})

test("both pages reach the window edges and show the Core icon in the browser tab", () => {
  for (const source of [worker, python]) {
    assert.equal(source.split('<link rel="icon" type="image/svg+xml" href="/repo-icons/core.svg">').length, 3)
    assert.equal(source.split("<style>\nbody{margin:0}\n").length, 3)
  }
})

test("the menu button opens a sheet with the app list above the pages", () => {
  for (const markup of bars(worker)) {
    assert.match(markup, /id="menu"[^>]*aria-controls="navSheet"/)
    inOrder(markup.split("</header>")[1], ['id="navSheet"', "data-blasto-nav-close", "data-blasto-app-list"])
  }
  inOrder(dashboard(worker), ["data-blasto-app-list", 'id="sheetPages"', 'id="sheetTools"', 'id="sheetLogout"'])
  for (const source of [worker, python]) assert.equal(source.split("BlastoUI.initNavSheet($('navSheet'))").length, 3)
})

test("the kit sets the 56px bar, its border and the 280px menu, and no page overrides them", () => {
  assert.equal(kit.version, "2.5.0")
  assert.match(kit.css, /--blasto-topbar-h: 56px;/)
  const rule = selector => kit.css.slice(kit.css.indexOf(selector + " {")).split("}")[0]
  assert.match(rule(".blasto-topbar, .blasto-header"), /border-bottom: 1px solid var\(--blasto-topbar-line\)/)
  assert.match(rule(".blasto-app-menu"), /width: 280px/)
  for (const source of [worker, python]) {
    assert.doesNotMatch(source, /--blasto-topbar-h:|\.blasto-topbar[^"]*\{|\.appBar|#appMenu/)
    assert.equal(source.split("/blasto-ui.css?v=" + kit.version + '"').length, 3)
    assert.equal(source.split("/blasto-ui.js?v=" + kit.version + '"').length, 3)
    assert.doesNotMatch(source, /blasto-ui\.(css|js)\?v=(?!2\.5\.0)/)
  }
})

test("sign-in uses the kit's card with the form, main button, other ways to sign in and links in order", () => {
  assert.match(kit.css, /\.blasto-signin-card \{/)
  const cards = [worker, python].map(source => source.match(/<main class="blasto-signin"><section class="blasto-signin-card"[\s\S]*?<\/section><\/main>/)[0])
  assert.equal(cards[0], cards[1])
  const [card] = cards
  inOrder(card, ['<h1 id="title">', 'id="loginError"', 'id="message"', '<form id="account" method="post" action="/auth/login">', 'id="submit"',
    'id="ssoSign"', 'id="signin"', 'id="qrBox"', 'id="qrSignIn"', 'id="authLinks" class="blasto-signin-links"', 'id="resetRequest"', 'id="resetConfirm"', 'id="verifyEmail"'])
  // Password managers and the bot check depend on these.
  assert.match(card, /id="username" name="username" autocomplete="username" required/)
  assert.match(card, /id="password" name="password" type="password" required autocomplete="current-password"/)
  assert.match(card, /id="replacement" type="password" autocomplete="new-password"/)
  assert.equal(card.match(/autocomplete="one-time-code"/g).length, 2)
  assert.deepEqual([...card.matchAll(/class="cf-turnstile" data-action="(\w+)"/g)].map(match => match[1]), ["login", "recovery", "recovery"])
  for (const view of card.split('<section id="').slice(1).filter(part => /^(resetRequest|resetConfirm|verifyEmail)"/.test(part)))
    assert.equal(view.split("</section>")[0].match(/btn-primary/g).length, 1)
})
