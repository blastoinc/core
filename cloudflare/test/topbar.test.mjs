import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"

const files = ["dashboard", "login"].map(name => readFileSync("../blasto_node/" + name + ".js", "utf8"))
const pages = files.join("")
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

test("the Worker serves the shared pages unchanged", async () => {
  const code = buildSync({ entryPoints: ["src/ui.ts"], bundle: true, format: "esm", write: false }).outputFiles[0].contents
  const { html, loginPage } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))
  // The Python server reads the text between the only two backticks of each file.
  const [dashboardPage, signInPage] = files.map(file => {
    const parts = file.split("`")
    assert.equal(parts.length, 3)
    return parts[1]
  })
  const logos = JSON.stringify(JSON.parse(readFileSync("../blasto_node/provider_logos.json", "utf8")))
  assert.equal(html, dashboardPage.replace("/*__LOGOS__*/{}", () => logos))
  assert.equal(loginPage, signInPage)
  assert.equal(bars(pages).length, 2)
})

test("the 9-dot switcher comes first, then the brand, title, actions and Sign out", () => {
  inOrder(dashboard(pages), ["blasto-topbar-menu", "data-blasto-app-switcher", "/repo-icons/core.svg", "[[blasto_core]]",
    'id="pageTitle"', "blasto-topbar-spacer", "blasto-topbar-actions", "blasto-topbar-account", 'id="signOut"', "</header>"])
  inOrder(signIn(pages), ["blasto-topbar-menu", "data-blasto-app-switcher", "/repo-icons/core.svg", "[[blasto_core]]",
    "blasto-topbar-spacer", "blasto-topbar-actions", 'id="language"', "</header>"])
  for (const markup of bars(pages)) {
    // An empty button gets the 9-dot icon from the kit. The brand is a link, not a second switcher.
    assert.match(markup, /<button type="button" id="appSwitch" class="blasto-app-switcher-btn"[^>]*aria-haspopup="menu"[^>]*><\/button>/)
    assert.match(markup, /<a class="blasto-topbar-brand" href="\/">/)
    assert.doesNotMatch(markup, /<path d="m3 5 4 4 4-4"/)
  }
})

test("both pages reach the window edges and show the Core icon in the browser tab", () => {
  assert.equal(pages.split('<link rel="icon" type="image/svg+xml" href="/repo-icons/core.svg">').length, 3)
  assert.equal(pages.split("<style>\nbody{margin:0}\n").length, 3)
})

test("the menu button opens a sheet with the app list above the pages", () => {
  for (const markup of bars(pages)) {
    assert.match(markup, /id="menu"[^>]*aria-controls="navSheet"/)
    inOrder(markup.split("</header>")[1], ['id="navSheet"', "data-blasto-nav-close", "data-blasto-app-list"])
  }
  inOrder(dashboard(pages), ["data-blasto-app-list", 'id="sheetPages"', 'id="sheetTools"', 'id="sheetLogout"'])
  assert.equal(pages.split("BlastoUI.initNavSheet($('navSheet'))").length, 3)
})

test("the kit sets the 56px bar, its border and the 280px menu, and no page overrides them", () => {
  assert.equal(kit.version, "2.4.1")
  assert.match(kit.css, /--blasto-topbar-h: 56px;/)
  const rule = selector => kit.css.slice(kit.css.indexOf(selector + " {")).split("}")[0]
  assert.match(rule(".blasto-topbar, .blasto-header"), /border-bottom: 1px solid var\(--blasto-topbar-line\)/)
  assert.match(rule(".blasto-app-menu"), /width: 280px/)
  assert.doesNotMatch(pages, /--blasto-topbar-h:|\.blasto-topbar[^"]*\{|\.appBar|#appMenu/)
  assert.equal(pages.split("/blasto-ui.css?v=" + kit.version + '"').length, 3)
  assert.equal(pages.split("/blasto-ui.js?v=" + kit.version + '"').length, 3)
  assert.doesNotMatch(pages, /blasto-ui\.(css|js)\?v=(?!2\.4\.1)/)
})

test("sign-in uses the kit's card with the form, main button, other ways to sign in and links in order", () => {
  assert.match(kit.css, /\.blasto-signin-card \{/)
  const [card] = pages.match(/<main class="blasto-signin"><section class="blasto-signin-card"[\s\S]*?<\/section><\/main>/)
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
