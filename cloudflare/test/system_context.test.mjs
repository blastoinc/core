import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const source = readFileSync(new URL("../src/system_context.ts", import.meta.url), "utf8")
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
const { systemContext, autoLearnFromJob } = await import("data:text/javascript," + encodeURIComponent(outputText))

function context() {
  const storage = new Map()
  const store = { get: k => storage.get(k), put: (k, v) => storage.set(k, v) }
  return async (method = "GET", path = "", body, status = 200) => {
    const response = systemContext(store, method, new URL("https://core.test/api/context/system" + path), body)
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    assert.equal(result.api_version, "2026-12-22")
    assert.equal(result.ok, status === 200)
    return result
  }
}

test("mobile source IDs survive upgrades", async () => {
  const api = context()
  for (const client of ["bots-mobile", "vibe-mobile", "bots-app", "vibe-app"]) {
    const entry = { content: client, source_service: client }
    assert.equal((await api("POST", "/learn", { entry })).learned[0].source_service, client)
  }
})

test("settings gate automatic learning and preserve explicit normalized upserts", async () => {
  const api = context()
  const entry = { category: "goal", content: "Ship today" }
  await api("PUT", "/settings", { auto_learn: false, vibe_url: "https://vibe.test" })
  assert.equal((await api()).peers.vibe_url, "https://vibe.test")
  assert.equal((await api("POST", "/learn", { entry })).skipped, true)
  const result = await api("POST", "/learn", { explicit: true, entry, entries: [{ ...entry, content: " ship   TODAY " }] })
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].version, 2)
  assert.equal((await api("GET", "?q=ship&category=goal")).entries.length, 1)
  assert.equal((await api("GET", "?category=interest")).entries.length, 0)
})

test("sync keeps pins, propagates forgets and rejects stale resurrection", async () => {
  const api = context()
  const { learned: [first] } = await api("POST", "/learn", { entry: { content: "Run tests" } })
  const path = "/" + first.id
  const { entry } = await api("PATCH", path, { pinned: true })
  const incoming = { ...entry, id: "peer", version: 3, pinned: false }
  const merged = await api("POST", "/sync", { entries: [incoming], revision: 2 })
  assert.equal(merged.delta[0].id, first.id)
  assert.equal(merged.delta[0].pinned, true)
  const deleted = await api("DELETE", path)
  assert.equal(deleted.entry.pinned, false)
  assert.equal(deleted.forgotten, true)
  assert.deepEqual((await api("GET", "?include_forgotten=true")).entries, [deleted.entry])
  const stale = await api("POST", "/sync", { entries: [entry], revision: 4 })
  assert.equal(stale.merged_count, 0)
  assert.deepEqual(stale.delta, [])
  assert.deepEqual((await api()).entries, [])
  const peer = context()
  await peer("POST", "/sync", { entries: [entry] })
  await peer("POST", "/sync", { entries: stale.entries })
  assert.deepEqual((await peer()).entries, [])
})

test("invalid batches do not partially apply", async () => {
  const api = context()
  await api("POST", "/learn", { entries: [{ content: "valid" }, { content: "invalid", confidence: 2 }] }, 400)
  await api("PATCH", "/missing", {}, 404)
  assert.equal((await api()).revision, 0)
})

test("only successful routing choices are learned, with no prompts or reports", async () => {
  const store = { get() { return this.state }, put(key, value) { this.state = value } }
  const job = { task_id: "T", status: "blocked", result_provider: "local", prompt: "private" }
  assert.equal(autoLearnFromJob(store, job), undefined)
  job.status = "review"
  const { learned } = await autoLearnFromJob(store, job).json()
  assert.equal(learned[0].content, "Use local for code tasks")
  assert.equal(learned[0].source_ref, "T")
  store.state.auto_learn = false
  assert.equal((await autoLearnFromJob(store, job).json()).skipped, true)
})
