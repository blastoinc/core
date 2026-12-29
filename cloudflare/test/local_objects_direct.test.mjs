import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { backends, start, unique } from "./fixtures/direct.mjs"

const sha = text => createHash("sha256").update(text).digest("hex")

for (const [backend, skip] of backends) test("local object rows preserve boxed data and migrated parts on " + backend, { skip }, async t => {
  const { ok, call } = await start(t, backend)
  const root = unique("objects"), key = root + "/payload", other = root + "-suffix/private", saved = root + "/checkpoint"
  const object = (method, key, text) => ok("localObject", { method, key, text })
  const sql = (statement, params) => ok("run", [statement, params])
  const large = "x\0\nÿ".repeat(260000)
  try {
    assert.equal(await object("GET", key), null)
    assert.equal(await object("HEAD", key), false)
    await object("DELETE", key)
    await object("PUT", key, large)
    await object("PUT", other, "private")
    assert.deepEqual(await object("LIST", root + "/"), [key])
    assert.equal(await object("HEAD", key), true)
    assert.ok((await object("GET", key)) === large)
    await object("PUT", key, "")
    assert.equal(await object("GET", key), "")
    const parts = await ok("query", ["SELECT part FROM core_object_chunks WHERE object_hash=? ORDER BY part", [sha("object:" + key)]])
    assert.deepEqual(parts.map(row => Number(row.part)), [0])
    const text = '{"result":"écho"}'
    await sql("INSERT INTO core_objects (object_key,backend,size_bytes,sha256,created_at) VALUES (?,'local',?,?,0)",
      [saved, Buffer.byteLength(text), sha(text)])
    await sql("INSERT INTO core_object_chunks (object_hash,part,data) VALUES (?,0,?)", [sha("object:" + saved), text])
    assert.equal(await object("GET", saved), text)
    await sql("DELETE FROM core_object_chunks WHERE object_hash=?", [sha("object:" + saved)])
    const error = await call("localObject", { method: "GET", key: saved })
    assert.equal(error.status, 503)
  } finally {
    for (const item of [key, other, saved]) await object("DELETE", item)
  }
})
