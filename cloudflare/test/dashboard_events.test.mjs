import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const { text } = buildSync({ entryPoints: ["src/db/dashboard_events.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0]
const { changeMarkers, projectEvents } = await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))
const decoder = new TextDecoder()
const timing = { pollMs: 10, closeMs: 55 }

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const state = { opened: 0, closed: 0, revisions: new Map(), query() {
    return [...this.revisions].map(([project_id, revision]) => ({ project_id, revision }))
  } }
  const open = async () => {
    state.opened++
    return {
      async query(sql, params) {
        assert.match(sql, /FROM core_changes WHERE project_id IN/)
        assert.deepEqual(params, ["project-a", "*"])
        return state.query()
      },
      async close() { state.closed++ },
    }
  }
  const advance = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  const stream = signal => projectEvents(open, "project-a", timing, signal)
  return { state, advance, stream }
}

const frame = async reader => decoder.decode((await reader.read()).value)

test("one atomic write can advance each selected project and the global marker", () => {
  for (const backend of ["d1", "mysql"]) {
    const statements = changeMarkers(backend, ["project-b", "*", "project-a", "project-b"])
    assert.deepEqual(statements.map(statement => statement.params), [["*", 0], ["*"], ["project-a", 0], ["project-a"], ["project-b", 0], ["project-b"]])
    for (const [index, statement] of statements.entries()) {
      if (index % 2 === 0) assert.match(statement.sql, backend === "d1" ? /ON CONFLICT\(project_id\) DO NOTHING$/ : /ON DUPLICATE KEY UPDATE/)
      else assert.deepEqual([statement.sql, statement.requireChanges], ["UPDATE core_changes SET revision=revision+1 WHERE project_id=?", 1])
    }
    assert.deepEqual(changeMarkers(backend, []), [])
  }
})

test("the stream sends the existing frames for changes to its project or the global marker", async t => {
  const { state, advance, stream } = fixture(t)
  const response = await stream()
  assert.deepEqual([response.headers.get("Content-Type"), response.headers.get("Cache-Control")], ["text/event-stream", "no-cache"])
  assert.deepEqual([state.opened, state.closed], [1, 1])
  const reader = response.body.getReader()
  assert.equal(await frame(reader), "data: connected\n\n")

  let seen = false
  const next = frame(reader).then(value => {
    seen = true
    return value
  })
  state.revisions.set("project-b", 1)
  await advance(timing.pollMs)
  assert.equal(seen, false)
  state.revisions.set("project-a", 1)
  await advance(timing.pollMs)
  assert.equal(await next, "data: update\n\n")
  state.revisions.set("*", "9007199254740993")
  await advance(timing.pollMs)
  assert.equal(await frame(reader), "data: update\n\n")
  assert.deepEqual([state.opened, state.closed], [4, 4])
  await reader.cancel()
  await advance(timing.closeMs)
  assert.deepEqual([state.opened, state.closed], [4, 4])
})

test("the policy deadline closes a stream even with a poll in flight", async t => {
  const { state, advance, stream } = fixture(t)
  const reader = (await stream()).body.getReader()
  await frame(reader)
  let release
  state.query = () => new Promise(resolve => { release = resolve })
  await advance(timing.pollMs)
  assert.deepEqual([state.opened, state.closed], [2, 1])
  const done = reader.read()
  await advance(timing.closeMs - timing.pollMs)
  assert.equal((await done).done, true)
  release([{ project_id: "project-a", revision: 1 }])
  await advance(timing.closeMs)
  assert.deepEqual([state.opened, state.closed], [2, 2])
})

test("aborting the request closes the stream and cancels later polls", async t => {
  const { state, advance, stream } = fixture(t)
  const controller = new AbortController()
  const reader = (await stream(controller.signal)).body.getReader()
  await frame(reader)
  controller.abort()
  assert.equal((await reader.read()).done, true)
  const aborted = (await stream(controller.signal)).body.getReader()
  assert.equal((await aborted.read()).done, true)
  await advance(timing.closeMs)
  assert.deepEqual([state.opened, state.closed], [1, 1])
})

test("a slow reader is disconnected when the next update cannot be queued", async t => {
  const { state, advance, stream } = fixture(t)
  const reader = (await stream()).body.getReader()
  state.revisions.set("project-a", 1)
  await advance(timing.pollMs)
  assert.equal(await frame(reader), "data: connected\n\n")
  assert.equal((await reader.read()).done, true)
  await advance(timing.closeMs)
  assert.deepEqual([state.opened, state.closed], [2, 2])
})

test("the baseline error reaches the caller and a polling error ends an open stream", async t => {
  const { state, advance, stream } = fixture(t)
  const query = state.query
  const unavailable = new Error("test database unavailable")
  state.query = () => { throw unavailable }
  await assert.rejects(stream(), unavailable)
  state.query = query
  const reader = (await stream()).body.getReader()
  await frame(reader)
  state.query = () => { throw unavailable }
  await advance(timing.pollMs)
  assert.equal((await reader.read()).done, true)
  assert.deepEqual([state.opened, state.closed], [3, 3])
})
