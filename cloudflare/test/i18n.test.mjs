import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Script } from "node:vm"
import { buildSync } from "esbuild"

const { outputFiles } = buildSync({
  stdin: { contents: ["languages", "datetime", "i18n", "ui"].map(name => 'export * from "./src/' + name + '"').join("\n"),
    resolveDir: process.cwd() },
  bundle: true, write: false, format: "esm",
})
const api = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))
const catalog = lang => JSON.parse(readFileSync("../blasto_node/locales/" + lang + ".json", "utf8"))

test("catalog and template parity", () => {
  const en = catalog("en"), es = catalog("es")
  const placeholders = text => (text.match(/\{\{\s*[\w.]+\s*\}\}|\{\s*[\w.]+\s*\}/g) ?? []).sort()
  assert.deepEqual(Object.keys(en).sort(), Object.keys(es).sort())
  for (const key of Object.keys(en)) {
    assert.ok(en[key].trim() && es[key].trim(), key)
    assert.deepEqual(placeholders(en[key]), placeholders(es[key]), key)
  }
  // A saved key without a label would show its raw name, such as SHOP_URL.
  const services = JSON.parse(readFileSync("../blasto_node/catalog.json", "utf8"))
  for (const key of services.flatMap(item => item.env_vars)) assert.ok(en["key_" + key] || /_(TOKEN|KEY)$/.test(key), key)
  assert.match(api.loginPage, /id="loginError"/)
  assert.match(api.loginPage, /role="alert"/)
  assert.match(api.loginPage, /aria-live="assertive"/)
  assert.match(api.loginPage, /showLoginError/)
  assert.match(api.loginPage, /sso_denied/)
  assert.match(api.loginPage, /id="forgotToggle"/)
  assert.match(api.loginPage, /\[\[forgot_password\]\]/)
  assert.match(api.loginPage, /id="verifyToggle"/)
  assert.match(api.loginPage, /id="resetPassword"/)
  assert.match(api.loginPage, /id="resetRequest" hidden/)
  assert.match(api.loginPage, /id="resetConfirm" hidden/)
  assert.match(api.loginPage, /id="verifyEmail" hidden/)
  assert.match(api.loginPage, /\[\[already_have_a_code\]\]/)
  assert.match(api.loginPage, /\[\[resend_code\]\]/)
  assert.match(api.loginPage, /showAuthView/)
  assert.doesNotMatch(api.loginPage, /id="recovery"/)
  assert.doesNotMatch(api.loginPage, /<details hidden id="recovery">/)
  assert.equal([...api.loginPage.matchAll(/data-action="recovery"/g)].length, 2)
  assert.match(api.loginPage, /request\('\/api\/auth\/reset-password',\{token:/)
  assert.match(api.html, /connectError/)
  assert.match(api.html, /id="mfaError"/)
  assert.match(api.html, /aria-live="assertive"/)
  for (const template of [api.html, api.loginPage]) {
    for (const [, key] of template.matchAll(/\bt\(\s*['"]([\w.:-]+)['"]\s*[,)]/g)) assert.ok(en[key], key)
    for (const lang of api.SUPPORTED_LANGUAGES) {
      const page = api.render(template, lang)
      assert.ok(page.includes('<html lang="' + lang + '" dir="ltr"'))
      assert.ok(page.includes('aria-label="' + catalog(lang).language + '"'))
      assert.doesNotMatch(page, /__MESSAGES__|__LOCALE__|\[\[\w+\]\]/)
      const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      assert.equal(scripts.length, 2)
      for (const [, script] of scripts) new Script(script)
      // The theme must apply before the first stylesheet loads.
      assert.match(page, /<head>\s*(<!--[\s\S]*?-->\s*)?<script>/)
      assert.ok(page.indexOf("<script>") < page.indexOf("<link"))
      assert.match(page, /data-blasto-module="core"/)
    }
  }
})

test("language resolution", () => {
  assert.deepEqual(api.SUPPORTED_LANGUAGES, ["en", "es"])
  assert.equal(api.localeFor("ES-419"), "es-ES")
  assert.equal(api.localeFor("en-GB"), "en-US")
  assert.equal(api.normalizeLanguage("de"), null)
  assert.equal(api.languageFromAcceptLanguage("fr, es;q=0, en;q=bad"), null)
  assert.equal(api.languageFromAcceptLanguage("fr, es;q=.7, en;q=.7"), "es")
  assert.equal(api.resolveLanguage(null, "en;q=.3, es"), "es")
  assert.equal(api.resolveLanguage("en", "es"), "en")
  assert.equal(api.resolveLanguage(null, "ja"), "en")
})

test("localized dates, wall clocks and relative time", () => {
  for (const zone of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
    process.env.TZ = zone
    assert.match(api.formatDate("2026-03-14", "es", "long"), /14 de marzo de 2026/)
    assert.match(api.formatDate("2026-03-14", "en", "long"), /March 14, 2026/)
    assert.match(api.formatTime("16:05", "en"), /4:05\s*PM/)
    assert.equal(api.formatTime("16:05", "es"), "16:05")
    const instant = new Date(2026, 2, 14, 16, 5)
    assert.match(api.formatDateTime(instant, "es"), /a las 16:05/)
    assert.match(api.formatDateTime(instant, "en"), /at 4:05\s*PM/)
    assert.equal(api.formatRelativeTime(0, "es", 86400000), "ayer")
    assert.equal(api.formatRelativeTime(0, "en", 86400000), "yesterday")
  }
})
