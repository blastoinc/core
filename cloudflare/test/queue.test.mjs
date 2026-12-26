import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const html = readFileSync(new URL("../src/ui.ts", import.meta.url), "utf8")
const en = JSON.parse(readFileSync(new URL("../../blasto_node/locales/en.json", import.meta.url)))
const script = html.replace("__MESSAGES__", () => JSON.stringify(en)).replace("__LOCALE__", "en-US").match(/<script>([\s\S]*?)<\/script>/)[1]

// The parts of the shared UI kit that the dashboard calls, without its rendering.
const BlastoUI = () => ({
  async runAction(button, task, { errorBox, onSuccess, onError } = {}) {
    button.disabled = true
    let result
    try { result = { ok: true, value: await task() } }
    catch (error) { result = { ok: false, error } }
    button.disabled = false
    if (result.ok) onSuccess?.(result.value)
    else {
      if (errorBox) errorBox.textContent = result.error.message
      onError?.(result.error)
    }
    return result
  },
  statusStrip: { create: () => ({}), update() {} },
  toast() {}, setFormDirty(form, state) { form.dataset.formState = state }, initNavSheet() {}, closeNavSheet() {},
  initAppSwitcher: () => ({ apps: [], update() {}, close() {} }), getDefaultApps: () => [],
  initTheme() {}, setPreference() {}, resolveTheme: () => "light",
})

// Run the dashboard with just enough DOM for startup and hold each POST until the test resolves it.
function dashboard(source = script) {
  const elements = {}
  for (const [, id] of html.matchAll(/ id="(\w+)"/g)) {
    elements[id] = { value: "", children: [], dataset: {}, append() {}, replaceChildren() {}, focus() {}, querySelector: () => ({ textContent: "" }), querySelectorAll: () => [], setAttribute(k, v) { this[k] = String(v) } }
  }
  const posts = [], reads = []
  const context = {
    BlastoUI: BlastoUI(),
    Option: function(text, value) { return { text, value } },
    document: { addEventListener() {},
      getElementById: id => elements[id], createElement: () => ({}),
      createElementNS: () => ({ setAttribute() {}, append() {} }), querySelectorAll: () => [], querySelector: () => ({ querySelector() {}, textContent: "" }), documentElement: { classList: { toggle() {} } },
    },
    window: { addEventListener() {} }, navigator: { platform: "" }, localStorage: {}, sessionStorage: {}, matchMedia: () => ({}), setInterval() {},
    URL, URLSearchParams, location: new URL("https://dashboard.test/"),
    fetch: (url, options) => new Promise(resolve => {
      if (options.method === "POST") posts.push({ path: new URL(url, context.location).pathname, body: options.body && JSON.parse(options.body), resolve })
      else reads.push(new URL(url, context.location).pathname)
    }),
  }
  runInNewContext(source, context)
  return { ...elements, posts, reads, context }
}

test("OAuth starts with account scope only, even when a token is already entered", async () => {
  const ui = dashboard()
  ui.service.value = "github"
  ui.accountLabel.value = "Work"
  ui.connectionProjects.value = "app, docs"
  ui.connectionProjects.reportValidity = ui.accountLabel.reportValidity = () => true
  ui.defaultAccount.checked = true
  ui.credentials.querySelectorAll = () => [{ dataset: { key: "GITHUB_TOKEN" }, value: "example-token" }]
  const metadata = { provider: "github", account_label: "Work", projects: ["app", "docs"], is_default: true }
  const oauth = ui.connectionOAuth.onclick()
  assert.equal(ui.posts[0].path, "/api/connections/oauth/github/start")
  assert.deepEqual(ui.posts[0].body, metadata)
  ui.posts[0].resolve(Response.json({}, { status: 400 }))
  await oauth
  assert.ok(!ui.connectionError.textContent.includes("example-token") && !ui.saveConnection.disabled)
  const manual = ui.connectionForm.onsubmit({ preventDefault() {} })
  assert.equal(ui.posts[1].path, "/api/connections")
  assert.deepEqual(ui.posts[1].body, { ...metadata, env: { GITHUB_TOKEN: "example-token" } })
  ui.posts[1].resolve(Response.json({}, { status: 400 }))
  await manual
})

const python = readFileSync(new URL("../../blasto_node/ui.py", import.meta.url), "utf8")
  .split("DASHBOARD_TEMPLATE = ")[1].split("<script>")[1].split("</script>")[0]
  .replace("__MESSAGES__", () => JSON.stringify(en)).replace("__LOCALE__", "en-US").replace("__PRESETS__", "[]")

for (const [runtime, source] of [["Worker", script], ["Python", python]]) {
  test(runtime + " header, mobile menu and Access sign out with feedback", async () => {
    for (const id of ["signOut", "sheetLogout", "logout"]) {
      const ui = dashboard(source)
      const removed = []
      ui.context.sessionStorage = { "blasto.help.chat": "old", removeItem: key => removed.push(key) }
      let reloaded = false
      ui.context.location.reload = () => { reloaded = true }
      const pending = ui[id].onclick()
      assert.equal(ui[id].disabled, true)
      assert.deepEqual(ui.posts.map(post => post.path), ["/auth/logout"])
      ui.posts[0].resolve(Response.json({}, { status: 503 }))
      assert.equal((await pending).ok, false)
      assert.equal(ui[id].disabled, false)
      assert.equal(reloaded, false)
      assert.deepEqual(removed, [])
      const retry = ui[id].onclick()
      ui.posts[1].resolve(Response.json({}))
      assert.equal((await retry).ok, true)
      assert.deepEqual(removed, ["blasto_core", "foreman", "blasto.help.chat"])
      assert.equal(reloaded, true)
    }
  })

  test(runtime + " dashboard opens on system configuration without coding requests", () => {
    const { posts, reads } = dashboard(source)
    assert.ok(reads.includes("/api/projects"))
    assert.ok(reads.includes("/api/app-switcher"))
    for (const path of ["/api/state", "/api/events", "/api/github/repos"]) assert.ok(!reads.includes(path), path)
    assert.ok(!posts.some(({ path }) => path === "/api/tasks/submit" || path === "/api/control"))
  })

  test(runtime + " waitlist entries can be deleted after confirmation", async () => {
    const ui = dashboard(source), { context } = ui
    const entry = (id, status) => ({ id, status, name: id, email: id + "@example.org", created_at: "2026-01-01T00:00:00Z" })
    let entries = [entry("a", "pending"), entry("b", "approved")], buttons, boxes, failure, answer = false
    const deleted = [], notices = [], prompts = []
    context.document.createElement = tag => {
      const element = { tag, append() {}, setAttribute() {} }
      if (tag === "input") boxes.push(element)
      return element
    }
    context.rowAction = (row, label, action, style) => buttons.push({ label, action, style })
    context.BlastoUI.toast = text => notices.push(text)
    context.confirm = text => { prompts.push(text); return answer }
    context.api = async (path, data, method) => {
      if (method === "DELETE") {
        if (failure) throw failure
        deleted.push(path)
        entries = entries.filter(row => "waitlist/" + row.id !== path)
        return { ok: true }
      }
      buttons = []
      boxes = []
      return { requests: entries, page: 1, total_pages: 1, total: entries.length, has_next: false, has_prev: false }
    }
    const remove = index => buttons.filter(button => button.label === en.delete_alt)[index].action()
    await context.loadWaitlist()
    assert.deepEqual(buttons.map(button => button.label), [en.waitlist_approve, en.delete_alt, en.delete_alt])
    boxes[0].checked = true
    boxes[0].onchange()
    assert.equal(ui.waitlistSelected.textContent, "1 selected")
    assert.equal(remove(0), false)
    assert.deepEqual(prompts, [en.waitlist_delete_confirm])
    assert.deepEqual(deleted, [])
    answer = true
    failure = Object.assign(Error("Not found"), { status: 404 })
    await assert.rejects(remove(0), { message: en.waitlist_delete_failed })
    assert.deepEqual(notices, [])
    failure = undefined
    await remove(0)
    assert.deepEqual(deleted, ["waitlist/a"])
    assert.deepEqual(notices, [en.waitlist_deleted])
    assert.equal(ui.waitlistStatus.textContent, en.waitlist_deleted)
    assert.equal(ui.waitlistSelected.textContent, "0 selected")
    assert.deepEqual(buttons.map(button => button.label), [en.delete_alt])
  })

  test(runtime + " schedule form saves the chosen project once", async () => {
    const ui = dashboard(source)
    ui.scheduleNew.onclick()
    ui.scheduleName.value = "Nightly"
    ui.schedulePrompt.value = "Run the tests"
    ui.scheduleKind.value = "daily"
    ui.scheduleTime.value = "09:00"
    ui.scheduleProject.value = "store"
    const pending = ui.scheduleForm.onsubmit({ preventDefault() {} })
    assert.equal(ui.scheduleSave.disabled, true)
    const [post, ...others] = ui.posts.filter(({ path }) => path === "/api/v1/schedules")
    assert.equal(others.length, 0)
    assert.deepEqual(post.body, { name: "Nightly", task: { prompt: "Run the tests" }, project: "store",
      trigger: { kind: "daily", time: "09:00", timezone: ui.scheduleZone.value || "UTC" } })
    post.resolve(Response.json({}, { status: 400 }))
    await pending
    assert.equal(ui.scheduleError.textContent, en.schedule_invalid)
    assert.equal(ui.scheduleSave.disabled, false)
  })
}
