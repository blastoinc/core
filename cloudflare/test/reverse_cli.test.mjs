import assert from "node:assert/strict"
import test from "node:test"
import { reverseMigration } from "../../scripts/migrate-to-mysql.mjs"

const expected = { object_id: "original-core", frozen_at: 1000 }
const planId = "a".repeat(64), pageSha = "b".repeat(64)
const reply = (body, status = 200) => ({ status, body })
const receipt = next_page => ({ plan_id: planId, next_page, last_sha256: pageSha })

function fixture() {
  const seen = [], state = { gate: "open", id: undefined, pages: 0, applied: false, interrupted: false }
  const gate = () => ({ state: state.gate, id: state.id, dialect: "d1", object_id: expected.object_id,
    forward_frozen_at: expected.frozen_at, frozen_at: 2000, in_flight: state.gate === "draining" ? 1 : 0 })
  async function call(method, route, body) {
    const [name, query] = route.split("?")
    seen.push([method, name, body])
    if (name === "status") return reply({ database: "d1", frozen: true, in_flight: 0, ...expected })
    if (name === "reverse-freeze" && method === "GET") {
      assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), { backend: "d1", object_id: expected.object_id, forward_frozen_at: "1000" })
      return reply(gate())
    }
    assert.deepEqual(body.expected, expected)
    assert.equal(body.backend, "d1")
    if (name === "reverse-freeze") {
      state.id ??= body.id
      assert.equal(body.id, state.id)
      state.gate = state.gate === "open" ? "draining" : "frozen"
      return reply(gate())
    }
    assert.deepEqual(body.freeze, { object_id: expected.object_id, frozen_at: 2000, id: state.id })
    if (name === "reverse-plan") return reply({ envelope: { id: planId, salt: "AA==", manifest: "AQ==" }, pages: 2 })
    if (name === "reverse-page") {
      assert.equal(body.plan_id, planId)
      assert.equal(body.salt, "AA==")
      return reply({ plan_id: planId, index: body.index, ciphertext: "Ag==" })
    }
    if (name === "reverse-stage") {
      assert.equal(body.envelope.id, planId)
      assert.equal(body.ciphertext, "Ag==")
      if (body.index === 1 && !state.interrupted) {
        state.interrupted = true
        return reply({ error: "fixture_interruption" }, 503)
      }
      assert.ok(body.index <= state.pages)
      state.pages = Math.max(state.pages, body.index + 1)
      return reply(receipt(state.pages))
    }
    if (name === "reverse-verify") {
      assert.equal(state.pages, 2)
      return reply(receipt(2))
    }
    if (name === "reverse-apply") {
      assert.deepEqual(body.receipt, receipt(2))
      assert.equal(state.applied, false)
      state.applied = true
      return reply({ action: "applied", receipt: receipt(2) })
    }
    throw new Error("Unexpected fixture operation " + name)
  }
  return { call, seen, state, run: (flags = {}, next = call) => reverseMigration({ target: "d1", ...flags }, next, { log() {}, wait() {} }) }
}

test("reverse dry run only checks the exact verified destination and source gate", async () => {
  const { seen, state, run } = fixture()
  assert.equal(await run({ "dry-run": true }), 0)
  assert.deepEqual(seen.map(([method, name]) => [method, name]), [["GET", "status"], ["GET", "reverse-freeze"]])
  assert.equal(state.gate, "open")
})

test("reverse resumes at the verified destination and applies only the full receipt", async () => {
  const { seen, state, run } = fixture()
  await assert.rejects(run(), /reverse-stage answered HTTP 503/)
  assert.deepEqual([state.gate, state.pages, state.applied], ["frozen", 1, false])
  assert.equal(await run({ resume: true }), 0)
  assert.deepEqual([state.gate, state.pages, state.applied], ["frozen", 2, true])
  assert.deepEqual(seen.filter(([, name]) => name === "reverse-stage").map(([, , body]) => body.index), [0, 1, 0, 1])
  assert.equal(await run({ verify: true }), 0)
  assert.equal(seen.filter(([, name]) => name === "reverse-apply").length, 1)
})

test("a mismatched rollback page stops before destination staging", async () => {
  const { call, seen, state, run } = fixture()
  const swapped = async (method, name, body) => name === "reverse-page"
    ? reply({ plan_id: planId, index: body.index + 1, ciphertext: "Ag==" }) : call(method, name, body)
  await assert.rejects(run({}, swapped), /returned a different rollback page/)
  assert.equal(seen.some(([, name]) => name === "reverse-stage"), false)
  assert.equal(state.applied, false)
})
