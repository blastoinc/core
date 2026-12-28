import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import { Miniflare } from "./licensed.mjs"

function local(t) {
  const script = buildSync({ entryPoints: ["test/fixtures/reverse_target.ts"], alias, external: ["cloudflare:workers"],
    bundle: true, format: "esm", write: false }).outputFiles[0].text
  const mf = new Miniflare({ script, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { TARGET: { className: "ReverseTargetFixture", useSQLite: true } }, d1Databases: ["DB"] })
  t.after(() => mf.dispose())
  const call = async (op, input = {}, location = "target") => {
    const reply = await mf.dispatchFetch("https://core.test/" + location, { method: "POST", body: JSON.stringify({ op, ...input }) })
    const body = await reply.text()
    assert.match(reply.headers.get("Content-Type") ?? "", /application\/json/, body.slice(0, 300))
    return { status: reply.status, data: JSON.parse(body) }
  }
  const ok = async (...args) => {
    const response = await call(...args)
    assert.equal(response.status, 200, JSON.stringify(response.data))
    return response.data
  }
  const stage = (plan, index, input = {}, location) => call("stage", { envelope: plan.envelope, index,
    page: plan.pages[index], ...input }, location)
  const refused = async promise => assert.equal((await promise).status, 503)
  return { mf, call, ok, stage, refused }
}

test("the original Durable Object stages encrypted rollback pages across restarts", async t => {
  const { mf, call, ok, stage, refused } = local(t)
  await ok("state", { active: 1 })
  const first = await ok("make"), retry = await ok("make")
  assert.equal(first.envelope.id, retry.envelope.id)
  assert.notEqual(first.envelope.salt, retry.envelope.salt)
  await refused(stage(first, 0))
  assert.equal((await ok("inspect")).started, false)
  await ok("state", { held: false })
  await refused(stage(first, 0))
  await ok("state")
  await refused(stage(first, 1))
  await refused(stage(first, 0, { target: "different-object" }))
  await refused(stage(first, 0, { id: "different-direct-freeze" }))
  await refused(stage(first, 0, { secret: "wrong-key".padEnd(40, "x") }))
  await refused(stage(await ok("make", { forward: 101 }), 0))
  assert.equal((await ok("inspect")).started, false)

  const firstPage = await stage(first, 0)
  assert.equal(firstPage.status, 200)
  assert.equal(firstPage.data.next_page, 1)
  assert.deepEqual(await stage(retry, 0), firstPage)
  const partial = await ok("inspect")
  assert.ok(partial.parts.highest > 0)
  assert.equal(partial.parts.leaked, 0)
  assert.deepEqual(partial.jobs, [{ id: "legacy", worker: null, data: "untouched" }])
  await refused(call("verify"))
  await mf.restart()
  assert.deepEqual(await ok("inspect"), partial)
  await ok("interrupt", { enabled: true })
  await refused(stage(retry, 1))
  assert.deepEqual(await ok("inspect"), partial)
  await ok("interrupt")

  let reply
  for (let index = 1; index < retry.pages.length; index++) {
    reply = await stage(retry, index)
    assert.equal(reply.status, 200)
    assert.equal(reply.data.next_page, index + 1)
  }
  assert.deepEqual(await stage(first, 0), reply)
  await ok("state", { forward: 101 })
  await refused(call("verify"))
  await ok("state")
  assert.deepEqual(await ok("verify"), reply.data)
  assert.equal((await ok("inspect")).saved.verified, 1)
  await mf.restart()
  assert.equal((await ok("inspect")).saved.verified, 1)
  await ok("damage", { page: 0 })
  await refused(call("verify"))
  assert.equal((await ok("inspect")).saved.verified, 0)

  await ok("state", {}, "duplicate")
  const duplicate = await ok("make", { duplicate: true }, "duplicate")
  for (let index = 0; index < duplicate.pages.length; index++) assert.equal((await stage(duplicate, index, {}, "duplicate")).status, 200)
  await refused(call("verify", {}, "duplicate"))
  assert.equal((await ok("inspect", {}, "duplicate")).saved.verified, 0)

  const apply = "apply"
  await ok("state", {}, apply)
  const replacement = await ok("make", {}, apply)
  for (let index = 0; index < replacement.pages.length; index++) {
    reply = await stage(replacement, index, {}, apply)
    assert.equal(reply.status, 200)
    if (index === 0) assert.deepEqual(await call("thaw", {}, apply), { status: 409, data: { error: "reverse_import_pending" } })
  }
  const receipt = reply.data
  await refused(call("apply", { receipt: { ...receipt, next_page: 1 } }, apply))
  await refused(call("apply", { receipt, secret: "wrong-key".padEnd(40, "x") }, apply))
  const before = await ok("inspect", {}, apply)
  await ok("interrupt", { enabled: true, apply: true }, apply)
  await refused(call("apply", { receipt }, apply))
  assert.deepEqual(await ok("inspect", {}, apply), before)
  await ok("interrupt", { apply: true }, apply)

  assert.deepEqual(await ok("apply", { receipt }, apply), { action: "applied", receipt })
  const after = await ok("inspect", {}, apply)
  assert.equal(after.saved.applied, 1)
  assert.equal(after.saved.verified, 1)
  assert.equal(after.fleet.large, 640_000)
  assert.equal(after.fleet.proof, "private-fixture-text")
  assert.deepEqual(after.jobs, [{ id: "restored", worker: "worker", data: "{}" }])
  assert.deepEqual(after.kv, { "blasto-license": { token: "private-fixture-text" }, "fixture-internal": "unchanged",
    "object:restored:000000": "file" })
  assert.deepEqual(JSON.parse(after.live), { partials: { worker: { lease: "partial" } }, synced: {} })
  assert.deepEqual(after.commands, Array.from({ length: after.commands.length }, (_, i) => "command-" + i))
  assert.deepEqual(await call("thaw", {}, apply), { status: 409, data: { error: "reverse_import_pending" } })
  await mf.restart()
  await ok("interrupt", { enabled: true, apply: true }, apply)
  assert.deepEqual(await ok("apply", { receipt }, apply), { action: "duplicate", receipt })
  assert.deepEqual(await ok("inspect", {}, apply), after)

  const changed = "changed"
  await ok("state", {}, changed)
  const corrupt = await ok("make", {}, changed)
  for (let index = 0; index < corrupt.pages.length; index++) reply = await stage(corrupt, index, {}, changed)
  await ok("verify", {}, changed)
  await ok("damage", { page: 0 }, changed)
  await refused(call("apply", { receipt: reply.data }, changed))
  assert.deepEqual((await ok("inspect", {}, changed)).jobs, before.jobs)
})

test("target transport requires bounded requests, the migration secret and both freeze proofs", async t => {
  const { call, ok } = local(t)
  await ok("state", { held: false })
  const plan = await ok("make")
  const request = (step, payload = plan.proof, input = {}) => call("transport", { step: "reverse-" + step, payload, ...input })
  const status = async (response, expected) => assert.equal((await response).status, expected)
  const stage = (index, payload = {}, input = {}) => request("stage", { ...plan.proof, envelope: plan.envelope,
    index, ciphertext: plan.pages[index], ...payload }, input)

  await status(request("verify"), 409)
  await ok("state")
  await status(request("verify", plan.proof, { configured: false }), 404)
  await status(request("verify", plan.proof, { key: "wrong-key" }), 403)
  await status(request("verify", plan.proof, { method: "GET" }), 404)
  await status(request("verify", plan.proof, { length: 4097 }), 413)
  await status(request("verify", plan.proof, { stream: true }), 413)
  await status(request("verify", plan.proof, { raw: "broken-json" }), 400)
  await status(request("verify", { ...plan.proof, expected: { ...plan.proof.expected, frozen_at: 101 } }), 409)

  await ok("source", { draining: true })
  await status(stage(0), 503)
  await ok("source", { active: true })
  await status(stage(0), 503)
  await ok("source")
  await status(stage(0, { backend: "mysql" }), 409)
  await status(stage(0, { envelope: { ...plan.envelope, salt: "bad-" } }), 400)
  await status(stage(0, { ciphertext: "!" }), 400)
  assert.equal((await ok("inspect")).started, false)

  let result
  for (let index = 0; index < plan.pages.length; index++) {
    result = await stage(index)
    assert.equal(result.status, 200, JSON.stringify(result.data))
    assert.equal(result.data.next_page, index + 1)
  }
  const receipt = result.data
  assert.deepEqual(await request("verify"), { status: 200, data: receipt })
  await ok("source", { id: "different-direct-freeze" })
  await status(request("apply", { ...plan.proof, receipt }), 503)
  assert.equal((await ok("inspect")).saved.applied, 0)
  await ok("source")
  assert.deepEqual(await request("apply", { ...plan.proof, receipt }), { status: 200, data: { action: "applied", receipt } })
  assert.equal((await call("thaw")).status, 409)
})
