import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"

const script = buildSync({ entryPoints: [new URL("../src/db/request_effects.ts", import.meta.url).pathname],
  bundle: true, format: "esm", write: false }).outputFiles[0].text
const { isRequestEffectPause, requestEffects, RequestEffectChanged } = await import("data:text/javascript," + encodeURIComponent(script))

test("a pause leaves the storage attempt before dispatch and repeats authorization after a conflict", async () => {
  const effects = requestEffects(), published = [], seen = []
  let reads = 0, calls = 0, attemptOpen = false
  const conflict = new Error("revision conflict")
  const response = await effects.respond(async () => {
    for (;;) {
      const staged = [], read = ++reads
      try {
        attemptOpen = true
        staged.push("prepared " + read)
        const reply = await effects.run("provider request", "account revision 1", async () => {
          assert.equal(attemptOpen, false)
          assert.deepEqual(published, [])
          calls++
          return { id: "result" }
        })
        seen.push(reply.id)
        if (read === 2) {
          reply.id = "storage draft"
          throw conflict
        }
        published.push(...staged)
        return reply
      } catch (error) {
        if (error !== conflict) throw error
      } finally {
        attemptOpen = false
      }
    }
  })
  assert.deepEqual(response, { id: "result" })
  assert.deepEqual(seen, ["result", "result"])
  assert.deepEqual(published, ["prepared 3"])
  assert.equal(calls, 1)
})

test("revoked authorization denies access to a completed result", async () => {
  const effects = requestEffects()
  let authorized = true, authorizations = 0, calls = 0
  const denied = new Error("forbidden")
  await assert.rejects(effects.respond(async () => {
    authorizations++
    if (!authorized) throw denied
    try {
      return await effects.run("provider request", "current grant", async () => {
        calls++
        authorized = false
        return { private: "result" }
      })
    } catch (error) {
      if (isRequestEffectPause(error)) throw error
      return { error }
    }
  }), error => error === denied)
  assert.equal(authorizations, 2)
  assert.equal(calls, 1)
})

test("a changed account revision refuses to dispatch the same logical step twice", async () => {
  const effects = requestEffects()
  let revision = 1, calls = 0
  await assert.rejects(effects.respond(() => effects.run("create", String(revision), async () => {
    calls++
    revision++
    return "created"
  })), RequestEffectChanged)
  assert.equal(calls, 1)
})

test("an ambiguous provider failure is memoized across storage retries", async () => {
  const effects = requestEffects(), failures = []
  let calls = 0
  const ambiguous = new Error("provider did not answer")
  await effects.respond(async () => {
    for (let i = 0; i < 3; i++) {
      try {
        await effects.run("create", "account revision 1", async () => {
          calls++
          throw ambiguous
        })
      } catch (error) {
        if (isRequestEffectPause(error)) throw error
        failures.push(error)
      }
    }
  })
  assert.deepEqual(failures, [ambiguous, ambiguous, ambiguous])
  assert.equal(calls, 1)
})

test("request caches are isolated and concurrent waiters for one step share its work", async () => {
  const first = requestEffects(), second = requestEffects(), calls = []
  async function attempt(effects, request) {
    return effects.respond(() => effects.run("verify", "same input", async () => {
      calls.push(request)
      return { request }
    }))
  }
  const results = await Promise.all([attempt(first, "first"), attempt(first, "first"), attempt(second, "second")])
  assert.deepEqual(results, [{ request: "first" }, { request: "first" }, { request: "second" }])
  assert.deepEqual(calls, ["first", "second"])
})

test("a nested responder lets the owning responder handle a suspension", async () => {
  const outer = requestEffects(), inner = requestEffects(), calls = []
  const read = (effects, request) => effects.run("verify", "same input", async () => {
    calls.push(request)
    return request
  })
  const results = await outer.respond(() => inner.respond(async () => [await read(outer, "outer"), await read(inner, "inner")]))
  assert.deepEqual(results, ["outer", "inner"])
  assert.deepEqual(calls, ["outer", "inner"])
})
