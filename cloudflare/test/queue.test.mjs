import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const html = readFileSync(new URL("../../blasto_node/dashboard.js", import.meta.url), "utf8")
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
function dashboard(source = script, prepare = () => {}) {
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
  prepare(context)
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

test("Dashboard opens Connections and says so once after a provider sign-in", () => {
  for (const [query, expected] of [["?oauth=connected", ["connections", en.connection_saved, "/#settings"]], ["", []]]) {
    const seen = []
    dashboard(script, context => {
      context.location = new URL("https://dashboard.test/" + query + "#settings")
      context.history = { replaceState: (state, title, url) => seen.push(url) }
      context.BlastoUI.toast = message => seen.push(message)
      const get = context.document.getElementById
      context.document.getElementById = id => id === "nav"
        ? { ...get(id), querySelector: selector => ({ click: () => seen.push(selector.slice(11, -1)) }) } : get(id)
    })
    assert.deepEqual(seen, expected)
  }
})

// Exercise the dashboard's actual event handlers and request payloads without a browser.
const submit = { preventDefault() {} }
const memory = (id, scope = "user") => ({ id, scope, content: "Memory " + id, category: "preference",
  active: true, source_service: "core", status: "approved", pinned: false })
async function memoryPanel(source, overrides = {}) {
  const ui = dashboard(source), calls = []
  function node(tag) {
    return { tag, children: [], dataset: {}, files: [], focus() {}, reset() {}, setAttribute() {},
      append(...items) {
        for (const item of items) if (typeof item !== "string") {
          if (item.parentElement) item.parentElement.children = item.parentElement.children.filter(c => c !== item)
          item.parentElement = this
          this.children.push(item)
        }
      },
      replaceChildren(...items) { this.children = []; this.append(...items) },
      showModal() { this.open = true }, close() { this.open = false; this.onclose?.() } }
  }
  ui.context.document.createElement = node
  ui.context.FormData = FormData
  for (const [id, el] of Object.entries(ui)) if (id.startsWith("ctx")) Object.assign(el, node(id))
  const data = { entries: [memory("one")], can_edit_global: true, multi_user: false, auto_learn: true,
    peers: { vibe_url: "https://vibe.example" }, peer_auth: {}, ...overrides }
  const replies = {}
  ui.context.api = async (path, body, method = "POST") => {
    if (!body) {
      assert.equal(path, "context/system?scope=all&include_inactive=true&include_suggested=true")
      return data
    }
    calls.push({ path, method, body: body instanceof FormData ? body : JSON.parse(JSON.stringify(body)) })
    const reply = replies[path]
    if (reply instanceof Error) throw reply
    return reply || {}
  }
  await ui.context.contextAction(null, true)
  const find = (parent, tag) => (parent.children || []).flatMap(el => el.tag === tag ? [el] : find(el, tag))
  const buttons = (parent = ui.ctxList) => find(parent, "button")
  const advanced = open => { ui.ctxAdvanced.open = open; ui.ctxAdvanced.ontoggle() }
  return { ...ui, data, calls, replies, find, buttons, advanced }
}

test("Memory keeps advanced controls collapsed and offers an input-only quick add bar", () => {
  const panel = html.split('<article id="systemContext">')[1].split("</article>")[0]
  const quick = panel.split('id="ctxForm">')[1].split("</form>")[0]
  assert.equal(quick.match(/<input/g).length, 1)
  assert.doesNotMatch(quick, /<select/)
  const advanced = panel.split('<details id="ctxAdvanced">')[1].split('id="ctxSimpleRows"')[0]
  for (const id of ["ctxSearch", "ctxSource", "ctxGroup", "ctxForgotten", "ctxGlobalAuto", "ctxSuggested",
    "ctxAdvancedRows", "ctxExport", "ctxPeers", "ctxSync", "ctxPeerStatus"]) assert.ok(advanced.includes('id="' + id + '"'))
  assert.doesNotMatch(script.split("const ctxPath=")[1].split("async function showGuide")[0], /prompt\(/)
})

test("Solo memory uses inline edits, confirms forget and scopes clear", async () => {
  const ui = await memoryPanel(script)
  assert.ok(ui.ctxTabs.hidden && !ui.ctxLearning.hidden && !ui.ctxForm.hidden)
  assert.equal(ui.ctxSearch.parentElement, ui.ctxSearchMore)
  assert.deepEqual(ui.buttons().map(b => b.textContent), [en.edit, en.delete_alt])
  ui.ctxContent.value = "Prefer compact examples"
  await ui.ctxForm.onsubmit(submit)
  assert.deepEqual(ui.calls.pop().body, { scope: "user", explicit: true,
    entry: { category: "preference", content: "Prefer compact examples" } })
  ui.buttons()[0].onclick()
  ui.buttons()[1].onclick() // Cancel
  assert.equal(ui.calls.length, 0)
  ui.buttons()[0].onclick()
  const [form] = ui.find(ui.ctxList, "form")
  ui.find(form, "textarea")[0].value = "Ship on time"
  ui.find(form, "select")[0].value = "goal"
  await form.onsubmit(submit)
  assert.deepEqual(ui.calls.pop(), { path: "context/system/one?scope=user", method: "PATCH",
    body: { content: "Ship on time", category: "goal" } })
  ui.buttons()[1].onclick()
  assert.ok(ui.ctxConfirm.open)
  assert.equal(ui.ctxConfirmMessage.textContent, en.memory_forget)
  assert.equal(ui.calls.length, 0)
  await ui.buttons(ui.ctxConfirmAction)[0].onclick()
  assert.equal(ui.calls.pop().method, "DELETE")
  ui.ctxClear.onclick()
  assert.equal(ui.calls.length, 0)
  assert.equal(ui.ctxConfirmMessage.textContent, en.memory_clear_one)
  ui.ctxStop.checked = true
  await ui.buttons(ui.ctxConfirmAction)[0].onclick()
  assert.deepEqual(ui.calls.pop().body, { scope: "user", confirm: "CLEAR", disable_auto_learn: true })
  ui.data.entries = Array.from({ length: 9 }, (_, i) => memory(String(i)))
  ui.context.drawContext()
  assert.equal(ui.ctxSearch.parentElement, ui.ctxSearchTop)
})

test("Company visibility, member read-only view and advanced admin controls", async () => {
  const member = await memoryPanel(script, { multi_user: true, can_edit_global: false })
  assert.equal(member.ctxTabs.hidden, false)
  member.data.entries.push(memory("team", "global"))
  member.ctxCompany.onclick()
  member.advanced(true)
  assert.ok(member.ctxForm.hidden && member.ctxFooter.hidden && member.ctxAdmin.hidden && member.ctxPeerSettings.hidden)
  assert.equal(member.ctxReadOnly.hidden, false)
  assert.equal(member.ctxExportScope.value, "global")
  assert.equal(member.buttons().length, 0)
  const ui = await memoryPanel(script, { entries: [memory("team", "global"),
    { ...memory("past", "global"), active: false }, { ...memory("idea", "global"), status: "suggested" }] })
  assert.equal(ui.ctxTabs.hidden, false)
  ui.ctxCompany.onclick()
  assert.equal(ui.buttons().length, 2)
  ui.advanced(true)
  assert.equal(ui.ctxList.parentElement, ui.ctxAdvancedRows)
  ui.ctxForgotten.checked = true
  ui.ctxForgotten.onchange()
  const [required] = ui.find(ui.ctxList, "input")
  required.checked = true
  await required.onchange()
  assert.deepEqual(ui.calls.pop().body, { required: true })
  ui.ctxGlobalAuto.checked = true
  await ui.ctxGlobalAuto.onchange()
  assert.deepEqual(ui.calls.pop().body, { global_auto_learn: true })
  await ui.buttons().find(b => b.textContent === en.memory_restore).onclick()
  assert.deepEqual(ui.calls.pop(), { path: "context/system/past?scope=global", method: "PATCH", body: { active: true } })
  await ui.buttons(ui.ctxSuggested)[0].onclick()
  assert.deepEqual(ui.calls.pop().body, { ids: ["idea"] })
  ui.ctxClear.onclick()
  assert.equal(ui.ctxConfirmMessage.textContent, en.memory_clear_company_message.replace("{{count}}", "2"))
  assert.ok(ui.ctxStopLearning.hidden)
  await ui.buttons(ui.ctxConfirmAction)[0].onclick()
  assert.deepEqual(ui.calls.pop().body, { scope: "global", confirm: "CLEAR", disable_auto_learn: false })
  ui.replies["context/system/sync"] = { scope: "global", peer_status: { vibe: { ok: true } } }
  ui.ctxSync.onclick()
  await ui.buttons(ui.ctxConfirmAction)[0].onclick()
  assert.deepEqual(ui.calls.pop().body, { scope: "global" })
  assert.ok(ui.ctxPeerStatus.textContent.includes(en.memory_synced))
})

test("Import previews before writing and submits only checked edited candidates", async () => {
  const ui = await memoryPanel(script)
  ui.ctxImport.onclick()
  ui.ctxImportScope.value = "global"
  ui.ctxImportSource.value = "cursor"
  ui.ctxText.value = "Our coding rules"
  ui.replies["context/system/import/preview"] = { scope: "global", preview_id: "imp_123", counts: {}, items:
    ["new", "new", "forgotten_before", "dropped_secret"].map((status, index) =>
      ({ index, status, content: "Rule " + index, category: "convention", selected: status === "new" })) }
  await ui.ctxUpload.onsubmit(submit)
  assert.deepEqual(ui.calls.pop().body, { scope: "global", source: "cursor", text: "Our coding rules" })
  assert.equal(ui.ctxText.value, "")
  assert.ok(ui.ctxUpload.hidden && !ui.ctxReview.hidden)
  const boxes = ui.find(ui.ctxItems, "input")
  assert.deepEqual(boxes.map(b => b.checked), [true, true, false, false])
  assert.ok(boxes[3].disabled)
  boxes[0].checked = false
  boxes[0].onchange()
  const [commit] = ui.buttons(ui.ctxCommitBar)
  assert.equal(commit.textContent, en.memory_commit_one)
  ui.find(ui.ctxItems, "textarea")[1].value = "Focus on quality"
  ui.find(ui.ctxItems, "select")[1].value = "goal"
  await commit.onclick()
  assert.deepEqual(ui.calls.pop().body, { scope: "global", preview_id: "imp_123", sync: true,
    items: [{ index: 1, category: "goal", content: "Focus on quality" }] })
  assert.ok(!ui.ctxImportDialog.open && !ui.ctxItems.children.length)
})

test("File drop uses multipart and an expired preview returns to upload", async () => {
  const ui = await memoryPanel(script, { can_edit_global: false })
  ui.ctxImport.onclick()
  assert.ok(ui.ctxDestination.hidden)
  ui.ctxImportSource.value = "auto"
  ui.ctxDrop.ondrop({ ...submit, dataTransfer: { files: [new File(["data"], "example.zip")] } })
  ui.replies["context/system/import/preview"] = { scope: "user", preview_id: "imp_expired", counts: {},
    items: [{ index: 0, content: "Use tabs", category: "convention", selected: true, status: "new" }] }
  await ui.ctxUpload.onsubmit(submit)
  const { body } = ui.calls.pop()
  assert.equal(body.get("file").name, "example.zip")
  assert.equal(body.get("scope"), "user")
  ui.replies["context/system/import/commit"] = Object.assign(Error("not_found"), { status: 404 })
  await ui.buttons(ui.ctxCommitBar)[0].onclick()
  assert.ok(ui.ctxReview.hidden && !ui.ctxUpload.hidden && ui.ctxImportDialog.open)
  assert.equal(ui.ctxImportError.textContent, en.memory_expired)
})

test("Header, mobile menu and Access sign out with feedback", async () => {
  for (const id of ["signOut", "sheetLogout", "logout"]) {
    const ui = dashboard(script)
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

test("Dashboard opens on system configuration without coding requests", () => {
  const { posts, reads } = dashboard(script)
  assert.ok(reads.includes("/api/projects"))
  assert.ok(reads.includes("/api/app-switcher"))
  for (const path of ["/api/state", "/api/events", "/api/github/repos"]) assert.ok(!reads.includes(path), path)
  assert.ok(!posts.some(({ path }) => path === "/api/tasks/submit" || path === "/api/control"))
})

test("The user form suggests a Vibe role that follows the Core role", () => {
  const ui = dashboard(script)
  const list = (...names) => Object.fromEntries(names.map(name => [name, []]))
  runInNewContext("roles=" + JSON.stringify({ core: list("owner", "admin", "member", "viewer", "none"),
    vibe: list("admin", "developer", "viewer", "none"), project: {}, apps: {} }), ui.context)
  ui.context.checkboxes = () => {}
  ui.userDialog.showModal = () => {}
  const pick = role => { ui.userCore.value = role; ui.userCore.onchange(); return ui.userVibe.value }
  ui.newUser.onclick()
  assert.deepEqual([ui.userCore.value, ui.userVibe.value], ["member", "developer"])
  assert.deepEqual(["viewer", "admin", "none", "member"].map(pick), ["none", "developer", "none", "developer"])
  ui.userVibe.value = "viewer" // A choice made by hand stays.
  assert.equal(pick("admin"), "viewer")
  ui.context.openUser({ id: "pat", username: "pat", core_role: "member", vibe_role: "none", apps: {}, projects: {} })
  assert.equal(ui.userVibe.value, "none")
  assert.equal(pick("admin"), "none")
})

test("Only owners see the defaults for new people, and the form for a new user starts with them", async () => {
  for (const core_role of ["owner", "admin"]) {
    const ui = dashboard(script), shown = []
    const answers = { "rbac/roles": { core: {}, vibe: {}, project: { viewer: [], contributor: [] }, apps: {} },
      "mfa/policy": { policy: { mode: "optional", required_roles: [], allowed_methods: [], required_methods: [] }, status: { user_id: "a" } },
      users: { users: [{ id: "a", core_role, username: "a", apps: {}, projects: { site: "viewer" }, mfa_methods: [], active: true }] },
      "rbac/defaults": { projects: { site: "contributor" }, sso_role: "member" } }
    ui.context.api = async path => answers[path] ?? { sessions: [], nodes: [] }
    ui.context.checkboxes = ui.context.userRow = ui.context.appRow = () => {}
    ui.context.projectSelects = (id, grants) => shown.push([id, grants.site])
    ui.userDialog.showModal = () => {}
    await ui.context.loadAccess()
    assert.deepEqual([ui.newUserDefaults.hidden, ui.defaultSsoRole.value], [core_role !== "owner", "member"])
    ui.newUser.onclick()
    ui.context.openUser(answers.users.users[0])
    assert.deepEqual(shown, [["defaultProjects", "contributor"], ["userProjects", "contributor"], ["userProjects", "viewer"]])
  }
})

test("Only owners see and load sharing, vault, 1Password and remote sessions", async () => {
  for (const [core_role, hidden] of [["owner", false], ["admin", true], ["member", true]]) {
    const ui = dashboard(script), asked = []
    ui.context.refreshRemote = async () => { asked.push("remote-sessions") }
    ui.context.api = async path => {
      asked.push(path)
      return path === "auth/me" ? { user: { core_role } } : { sessions: [], secrets: [] }
    }
    await ui.context.ownerConnections()
    const ownerOnly = asked.filter(path => /^(connectors|remote-sessions|secrets)/.test(path)).sort()
    assert.deepEqual([ui.sharingPanel.hidden, ui.ownerConnections.hidden], [hidden, hidden], core_role)
    assert.deepEqual(ownerOnly, hidden ? []
      : ["connectors/1password/status", "remote-sessions", "secrets?provider=core_secrets"], core_role)
  }
})

test("Schedule form saves the chosen project once", async () => {
  const ui = dashboard(script)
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

test("Asks in the kit's dialog before it acts, and saying no sends nothing", async () => {
  assert.doesNotMatch(script, /(?<![\w.$])(?:window\.)?(?:confirm|prompt|alert)\(/)
  const ui = dashboard(script), asked = []
  let answer = null
  ui.context.BlastoUI.promptDialog = ui.context.BlastoUI.confirmDialog = async (message, options) => {
    asked.push([message, { ...options }])
    return answer
  }
  const settled = () => new Promise(done => setImmediate(done))
  const reason = [en.trust_reason, { required: true, confirmLabel: en.trust_resume }]
  await ui.resumeTrust.onclick()
  answer = "  "
  await ui.resumeTrust.onclick()
  assert.deepEqual([asked, ui.posts.length], [[reason, reason], 0])
  answer = "Checked"
  const resumed = ui.resumeTrust.onclick()
  await settled()
  assert.equal(ui.posts[0].path, "/api/trust/kill-switch/resume")
  assert.deepEqual(ui.posts[0].body, { scope: "tenant", surface: "admin", reason: "Checked" })
  assert.ok(ui.resumeTrust.disabled)
  ui.posts[0].resolve(Response.json({}, { status: 400 }))
  await resumed

  // The button stays idle while the question is open, a no leaves it alone and a retry asks again.
  const button = {}, log = []
  let task
  ui.context.BlastoUI.runAction = async (pressed, work) => { task = work; return { ok: true, value: await work() } }
  ui.context.onAction(button, async value => { log.push(value); return "sent" }, { ask: async () => answer })
  answer = false
  await button.onclick()
  assert.deepEqual([log, task], [[], undefined])
  answer = true
  assert.equal((await button.onclick()).value, "sent")
  answer = false
  await assert.rejects(task(), { message: en.action_canceled })
  answer = true
  assert.equal(await task(), "sent")
  assert.deepEqual(log, [true, true])
})

test("Asks before it sends an email from a shared account", async () => {
  const ui = dashboard(script), rows = [], sent = [], asked = []
  let answer = false
  ui.context.api = async (path, body) => {
    if (body) sent.push(body)
    return body ? { result: {} } : { grants: [{ id: "g1", action: "mail/send", label: "Mail" }, { id: "g2", action: "read", label: "Repo" }] }
  }
  ui.context.brand = () => {}
  ui.context.add = () => ({ style: {}, value: "" })
  ui.context.rowAction = (row, label, work, style, opts) => {
    const button = {}
    ui.context.onAction(button, work, opts)
    rows.push({ label, style, button })
  }
  ui.context.BlastoUI.confirmDialog = async (message, options) => { asked.push([message, { ...options }]); return answer }
  ui.context.BlastoUI.runAction = async (pressed, work) => ({ ok: true, value: await work() })
  await ui.context.loadShared()
  assert.deepEqual(rows.map(row => [row.label, row.style]), [[en.share_mail_send, undefined], [en.share_read, undefined]])
  await rows[0].button.onclick()
  assert.equal(sent.length, 0)
  answer = true
  await rows[0].button.onclick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].input.confirm_send, true)
  const question = [en.share_confirm, { confirmLabel: en.share_mail_send }]
  assert.deepEqual(asked, [question, question])
  await rows[1].button.onclick()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].input.confirm_send, undefined)
  assert.equal(asked.length, 2)
})

test("every delete, removal and revoke uses the red dialog with its own button label", () => {
  assert.deepEqual([...script.matchAll(/confirmDanger\(t\('(\w+)'.*?,t\('(\w+)'\)\)/g)].map(match => match.slice(1)), [
    ["schedule_delete", "delete_alt"], ["confirm_credentials", "delete_alt"], ["remove_alt", "remove"], ["idp_revoke_confirm", "idp_revoke"],
    ["rotate_the_api_token_the_current", "rotate_token"], ["revoke_the_api_token_of", "revoke_token"], ["remove_alt", "remove"], ["remove_alt", "remove"]])
})
