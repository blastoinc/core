import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const html = readFileSync(new URL("../src/ui.ts", import.meta.url), "utf8")
const en = JSON.parse(readFileSync(new URL("../../agent_foreman/locales/en.json", import.meta.url)))
const script = html.replace("__MESSAGES__", () => JSON.stringify(en)).replace("__LOCALE__", "en-US").match(/<script>([\s\S]*?)<\/script>/)[1]

// Run the dashboard with just enough DOM for startup and hold each POST until the test resolves it.
function dashboard(source = script) {
  const elements = {}
  for (const [, id] of html.matchAll(/ id="(\w+)"/g)) {
    elements[id] = { value: "", children: [], dataset: {}, append() {}, replaceChildren() {}, querySelector: () => ({ textContent: "" }), setAttribute(k, v) { this[k] = String(v) } }
  }
  const posts = []
  elements.workPick.children = [elements.taskProvider, elements.taskModel, elements.taskModels]
  const context = {
    Option: function(text, value) { return { text, value } },
    document: { addEventListener() {},
      getElementById: id => elements[id], createElement: () => ({}),
      createElementNS: () => ({ setAttribute() {}, append() {} }), querySelectorAll: () => [], querySelector: () => ({ querySelector() {}, textContent: "" }), documentElement: { classList: { toggle() {} } },
    },
    window: {}, localStorage: {}, sessionStorage: {}, matchMedia: () => ({}), setInterval() {},
    URL, URLSearchParams, location: new URL("https://dashboard.test/"),
    fetch: (url, options) => new Promise(resolve => {
      if (options.method === "POST") posts.push({ path: url.pathname, body: JSON.parse(options.body), resolve })
    }),
  }
  runInNewContext(source, context)
  return { ...elements, posts, context }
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

test("Queue work submits once and confirms the accepted task count", async () => {
  const { spec, kind, send, queueStatus, posts } = dashboard()
  const tasks = [{ prompt: "First" }, { prompt: "Second" }]
  spec.value = JSON.stringify(tasks)
  spec.oninput()
  const pending = send.onclick()
  assert.equal(send.disabled, true)
  assert.equal(send["aria-busy"], "true")
  assert.match(send.textContent, /Queueing/)
  assert.ok(spec.readOnly && kind.disabled)
  await send.onclick()
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body.tasks, tasks)
  posts[0].resolve(Response.json({ task_ids: ["a", "b"] }))
  await pending
  assert.match(queueStatus.textContent, /2 tasks queued/)
  assert.equal(spec.value, "")
  assert.equal(send.disabled, true)
  await send.onclick()
  assert.equal(posts.length, 1)
  spec.value = "Next"
  spec.oninput()
  assert.equal(queueStatus.textContent, "")
  assert.equal(send.disabled, false)
})

test("Queue work preserves the draft on failure and allows retry", async () => {
  const { spec, kind, send, queueStatus, posts } = dashboard()
  spec.value = "Review this change"
  spec.oninput()
  const pending = send.onclick()
  posts[0].resolve(Response.json({}, { status: 400 }))
  await pending
  assert.match(queueStatus.textContent, /Could not queue/)
  assert.equal(spec.value, "Review this change")
  assert.ok(!spec.readOnly && !kind.disabled && !send.disabled)
  const retry = send.onclick()
  assert.deepEqual(posts[1].body, posts[0].body)
  posts[1].resolve(Response.json({ task_ids: ["a"] }))
  await retry
  assert.match(queueStatus.textContent, /1 task queued/)
})

const python = readFileSync(new URL("../../agent_foreman/ui.py", import.meta.url), "utf8")
  .split("DASHBOARD_TEMPLATE = ")[1].split("<script>")[1].split("</script>")[0]
  .replace("__MESSAGES__", () => JSON.stringify(en)).replace("__LOCALE__", "en-US").replace("__PRESETS__", "[]")

for (const [runtime, source] of [["Worker", script], ["Python", python]]) {
  test(runtime + " picker edits cannot submit a pending draft twice", async () => {
    const { context, spec, taskProvider, taskModel, send, posts } = dashboard(source)
    context.picker("workPick", "", { provider: "codex", model: "first" })
    spec.value = "Work"
    spec.oninput()
    const pending = send.onclick()
    taskProvider.value = "model_server"
    taskProvider.onchange()
    taskModel.value = "second"
    taskModel.oninput?.()
    assert.equal(send.disabled, true)
    await send.onclick()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.model, "first")
    posts[0].resolve(Response.json({ task_ids: ["one"] }))
    await pending
  })
}
