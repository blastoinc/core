import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import { Miniflare } from "./licensed.mjs"

test("the original Durable Object stages encrypted rollback pages across restarts", async t => {
  const script = buildSync({ entryPoints: ["test/fixtures/reverse_target.ts"], alias, external: ["cloudflare:workers"],
    bundle: true, format: "esm", write: false }).outputFiles[0].text
  const mf = new Miniflare({ script, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { TARGET: { className: "ReverseTargetFixture", useSQLite: true } } })
  t.after(() => mf.dispose())
  const call = async (op, input = {}, location = "target") => {
    const reply = await mf.dispatchFetch("https://core.test/" + location, { method: "POST", body: JSON.stringify({ op, ...input }) })
    return { status: reply.status, data: await reply.json() }
  }
  const ok = async (...args) => {
    const response = await call(...args)
    assert.equal(response.status, 200, JSON.stringify(response.data))
    return response.data
  }
  const stage = (plan, index, input = {}, location) => call("stage", { envelope: plan.envelope, index,
    page: plan.pages[index], ...input }, location)
  const refused = async promise => assert.equal((await promise).status, 503)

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
})
