import "./fixtures/program.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

const built = buildSync({ bundle: true, write: false, format: "esm", alias, stdin: {
  resolveDir: process.cwd(), contents: `
    export { Remote } from "./src/remote_desktop"
    export { remoteFrames } from "./src/db/remote_frames"
    export { expireRemoteFrameObjects, frameLifetime, remoteFrameObjects } from "./src/db/remote_frame_objects"
    export { requestEffects } from "./src/db/request_effects"
  `,
} })
const { Remote, remoteFrames, expireRemoteFrameObjects, frameLifetime, remoteFrameObjects, requestEffects } =
  await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64"))

test("an R2 frame read retains an authorized snapshot across replacement and rechecks session removal", async t => {
  let now = Date.now(), duringRead
  t.mock.method(Date, "now", () => now)
  const objects = new Map()
  const bucket = {
    async put(key, value) {
      assert.equal(objects.has(key), false)
      objects.set(key, value)
      return { size: value.length }
    },
    async get(key) {
      if (duringRead) {
        const change = duringRead
        duringRead = undefined
        await change()
      }
      const bytes = objects.get(key)
      return bytes ? { size: bytes.length, arrayBuffer: async () => bytes.buffer } : null
    },
    async list({ prefix, startAfter, limit }) {
      const keys = [...objects.keys()].sort().filter(key => key.startsWith(prefix) && (!startAfter || key > startAfter))
      return { objects: keys.slice(0, limit).map(key => ({ key })), truncated: keys.length > limit }
    },
    async delete(keys) { for (const key of keys) objects.delete(key) },
  }
  const state = new Map()
  const fleet = { get: key => state.get(key), put: (key, value) => state.set(key, value) }
  const env = { BLASTO_MASTER_KEY: "local-frame-test-key" }
  const local = new Remote(fleet, env, "fixture")
  const { session } = await (await local.handle(new URL("https://core.test/api/remote-sessions"), "POST", {})).json()
  const url = new URL("https://core.test/api/remote-sessions/" + session.id)
  const context = "remote:0::default"
  const writer = remoteFrameObjects(bucket, (_, __, work) => work())
  const old = await writer.upload(session.id, context, JSON.stringify({ frame_url: "old" }))
  now++
  const next = await writer.upload(session.id, context, JSON.stringify({ frame_url: "new" }))
  const sqlHead = (written, seq) => ({ seq, data: written.data, updated_at: written.at })
  let head = sqlHead(old, 1)
  const store = { dialect: "d1", query: async sql => sql.includes("AS now_ms") ? [{ now_ms: now }] : [head] }
  const read = () => {
    const effects = requestEffects(), request = remoteFrameObjects(bucket, effects.run)
    return effects.respond(() => new Remote(fleet, env, "fixture", remoteFrames(store, {}, request)).handle(
      new URL(url.href + "/frame"), "GET", {}))
  }

  duringRead = () => { head = sqlHead(next, 2) }
  const original = (await (await read()).json()).frame
  assert.deepEqual([original.seq, original.frame_url], [1, "old"])
  const replacement = (await (await read()).json()).frame
  assert.deepEqual([replacement.seq, replacement.frame_url], [2, "new"])

  duringRead = async () => assert.equal((await local.handle(url, "DELETE", {})).status, 200)
  assert.equal((await read()).status, 404)
  assert.equal(objects.size, 2)
  await expireRemoteFrameObjects(bucket, old.until + frameLifetime() - 1)
  assert.equal(objects.size, 2)
  await expireRemoteFrameObjects(bucket, old.until + frameLifetime())
  assert.equal(objects.size, 1)
  await expireRemoteFrameObjects(bucket, next.until + frameLifetime())
  assert.equal(objects.size, 0)
})
