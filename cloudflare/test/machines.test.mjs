import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const en = JSON.parse(readFileSync(new URL("../../blasto_node/locales/en.json", import.meta.url)))
const t = (key, values = {}) => en[key].replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])
const element = (tag, textContent = "") => ({ tag, textContent, children: [],
  replaceChildren(...items) { this.children = items }, get childElementCount() { return this.children.length } })

// Run the page's own code from both dashboards, with the API and the shared UI kit replaced.
function machines(file, nodes, permissions) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8")
  const code = source.match(/let machineRows=[\s\S]*?(?=\nasync function refresh\(\))/)[0]
  const elements = {}, calls = [], asked = [], opened = []
  const context = { Intl, locale: "en-US", t, nodes, agree: true, location: { origin: "https://core.test" },
    navigator: { clipboard: { writeText: async text => calls.push(["copy", text]) } },
    $: id => elements[id] ??= element("div"), openPage: page => opened.push(page),
    add(parent, tag, text) { const item = element(tag, text); parent.children.push(item); return item },
    rowAction(row, label, work, style, { ask } = {}) {
      row.children.push({ tag: "button", textContent: label, style, click: async () => { if (!ask || await ask()) await work() } })
    },
    confirmDanger: async (...question) => { asked.push(question); return context.agree },
    onAction: (button, work) => { button.onclick = work },
    async api(path, body) {
      calls.push([path, body && JSON.stringify(body)])
      return path === "auth/me" ? { user: { permissions } } : { nodes: context.nodes }
    } }
  runInNewContext(code, context)
  const rows = () => elements.machineList.children
  const texts = item => [item.tag !== "button" && item.textContent, ...(item.children ?? []).flatMap(texts)].filter(Boolean)
  const buttons = row => row.children.at(-1).children.filter(item => item.tag === "button")
  return { context, elements, calls, asked, opened, rows, texts, buttons }
}

const fleet = [
  { node_id: "mac", role: "worker", status: "online", hostname: "studio", max_concurrency: 2, active_leases: [{}],
    telemetry: { disk_free_pct: 5, disk_free_bytes: 2 ** 30, disk_total_bytes: 2 ** 34 } },
  { node_id: "old", role: "worker", status: "offline", revoked: true, active_leases: [] },
  { node_id: "gpu", role: "model_server", status: "stale", paused: true, max_concurrency: 4, active_requests: 1, active_leases: [],
    // A machine without a disk reading reports null, which is not low disk space.
    telemetry: { disk_free_pct: null, disk_free_bytes: null, disk_total_bytes: null } },
  { node_id: "part", role: "worker", status: "online", active_leases: [], telemetry: { disk_free_pct: 5, disk_free_bytes: null, disk_total_bytes: null } },
]

for (const [runtime, file] of [["Worker", "../src/ui.ts"], ["Python", "../../blasto_node/ui.py"]]) {
  test(runtime + " Machines page offers the actions that each state allows", async () => {
    const page = machines(file, fleet, ["fleet:manage"])
    await page.context.loadMachines()
    assert.deepEqual(page.rows().map(page.texts), [
      ["mac", "studio", "Active: 1 of 2", "Low disk space: 1 GiB free of 16 GiB", "Online"],
      ["old", "Offline", "Revoked"], ["gpu", "Model server", "Active: 1 of 4", "Not responding", "Paused"], ["part", "Online"]])
    assert.deepEqual(page.rows().map(row => page.buttons(row).map(item => item.textContent)),
      [["Pause", "Revoke"], ["Delete"], ["Resume", "Revoke"], ["Pause", "Revoke"]])
    assert.equal(page.elements.addMachine.hidden, false)
    assert.equal(page.elements.machinesReadOnly.hidden, true)
    // An unchanged list keeps its rows, so a poll never replaces a button in use.
    const first = page.rows()[0]
    await page.context.loadMachines()
    assert.equal(page.rows()[0], first)

    page.calls.length = 0
    await page.buttons(first)[0].click()
    assert.deepEqual(page.calls, [["nodes/mac/pause", "{}"], ["nodes", undefined]])
    assert.deepEqual(page.asked, [])
    // Revoking and deleting ask first, and saying no changes nothing.
    page.calls.length = 0
    page.context.agree = false
    await page.buttons(first)[1].click()
    assert.deepEqual(page.calls, [])
    page.context.agree = true
    await page.buttons(first)[1].click()
    await page.buttons(page.rows()[1])[0].click()
    assert.deepEqual(page.calls.map(([path]) => path), ["nodes/mac/revoke", "nodes", "nodes/old/delete", "nodes"])
    assert.deepEqual(page.asked.at(-1), ["Delete revoked machine old?", "Delete"])

    page.context.nodes = []
    await page.context.loadMachines()
    assert.deepEqual(page.rows().map(page.texts), [[en.machine_none]])
  })

  test(runtime + " Machines page is read-only without fleet:manage", async () => {
    const page = machines(file, fleet, ["tasks:read"])
    await page.context.loadMachines()
    assert.equal(page.rows().length, fleet.length)
    assert.doesNotMatch(JSON.stringify(page.rows()), /"button"/)
    assert.equal(page.elements.addMachine.hidden, true)
    assert.equal(page.elements.machinesReadOnly.hidden, false)
  })

  test(runtime + " dashboard shows its own address and opens Machines from a link", async () => {
    const page = machines(file, [], [])
    assert.equal(page.elements.coreAddress.textContent, "https://core.test")
    await page.elements.copyAddress.onclick()
    assert.deepEqual(page.calls, [["copy", "https://core.test"]])
    page.elements.machinesLink.onclick({ preventDefault() {} })
    assert.deepEqual(page.opened, ["machines"])

    const source = readFileSync(new URL(file, import.meta.url), "utf8")
    const code = source.match(/function openHash\(\)[\s\S]*?\nopenHash\(\)/)[0]
    for (const [hash, expected] of [["#machines", ["machines", "machines"]], ["#settings", []], ["", []]]) {
      const opened = []
      runInNewContext(code, { location: { hash }, openPage: name => opened.push(name),
        window: { addEventListener: (name, listener) => { assert.equal(name, "hashchange"); listener() } } })
      assert.deepEqual(opened, expected)
    }
  })
}
