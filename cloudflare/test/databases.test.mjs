import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { answer, connectorHub, messages } from "./fixtures/connector_hub.mjs"

// Recorded from real servers with synthetic passwords. Python replays them in tests/test_databases.py.
const sessions = JSON.parse(readFileSync(new URL("../../tests/database_sessions.json", import.meta.url)))
const { parse, prepare, testDatabase } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
  entryPoints: [import.meta.dirname + "/../src/databases.ts"], bundle: true, format: "esm", write: false,
  alias: { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs", "cloudflare:sockets": "./test/fixtures/sockets.mjs" } }).outputFiles[0].text).toString("base64"))
const hex = data => Buffer.from(data).toString("hex")

/** Answers with the recorded bytes once the client has sent exactly what it sent before. */
function server(steps) {
  const left = structuredClone(steps)
  let sent = "", all = "", encrypted = false, wake = () => {}
  const wire = {
    startTls() {
      // Encryption starts after exactly the recorded bytes, so nothing secret leaves before it.
      assert.equal(all, steps.slice(0, steps.findIndex(x => x[0] === "encrypt")).filter(x => x[0] === "client").map(x => x[1]).join(""))
      encrypted = true
      return this
    },
    close: async () => {},
    get readable() {
      return new ReadableStream({ async pull(out) {
        while (left.length) {
          const [kind, data] = left[0]
          if (kind === "client") {
            while (sent.length < data.length) await new Promise(done => { wake = done })
            assert.equal(sent.slice(0, data.length), data)
            sent = sent.slice(data.length)
          }
          if (kind === "encrypt" && !encrypted) return new Promise(done => { wake = done }).then(() => this.pull(out))
          left.shift()
          if (kind === "server") return out.enqueue(new Uint8Array(Buffer.from(data, "hex")))
          if (kind === "close") return out.close()
        }
      } }, { highWaterMark: 0 })
    },
    writable: new WritableStream({ write(data) {
      sent += hex(data)
      all += hex(data)
      wake()
    } }),
  }
  return { wire, rest: () => assert.equal(sent, left.filter(x => x[0] === "client").map(x => x[1]).join("")) }
}

async function replay(t, { provider, address }, connections) {
  // Workers have MD5 here, and Node does not.
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  t.mock.method(crypto.subtle, "digest", async (name, data) =>
    name === "MD5" ? new Uint8Array(createHash("md5").update(data).digest()).buffer : digest(name, data))
  t.mock.method(crypto, "getRandomValues", data => data.map((_, i) => i))
  const servers = connections.map(server), modes = []
  const found = await testDatabase(provider, { connection_url: address }, {}, () => {}, null, true, (_, { secureTransport }) =>
    servers[modes.push(secureTransport) - 1].wire)
  t.mock.restoreAll()
  assert.equal(modes.length, servers.length)
  servers.forEach(x => x.rest())
  return { found, modes }
}

test("each database sign-in repeats the conversation of a real server", async t => {
  for (const session of sessions) {
    const { found, modes } = await replay(t, session, session.connections.map(x =>
      // Workers encrypt a direct connection before the first byte.
      x[0][0] === "encrypt" ? x.slice(1) : x))
    assert.equal(found, session.expected, session.name)
    session.connections.forEach((x, i) =>
      assert.equal(modes[i], x[0][0] === "encrypt" ? "on" : x.some(y => y[0] === "encrypt") ? "starttls" : "off", session.name))
  }
})

test("a server must prove that it knows the password", async t => {
  const session = sessions.find(x => x.name === "pg scram plain"), [steps] = structuredClone(session.connections)
  const mark = hex("v="), at = steps.findIndex(x => x[0] === "server" && x[1].includes(mark))
  const place = steps[at][1].indexOf(mark) + 4
  steps[at][1] = steps[at][1].slice(0, place) + "41414141" + steps[at][1].slice(place + 8)
  assert.equal((await replay(t, session, [steps.slice(0, at + 1)])).found, "hub_database_unreachable")
})

test("a failed Blasto program is not reported as a private address", async () => {
  const failure = Object.assign(new Error("unreachable"), { name: "BlastoRuntimeError" })
  await assert.rejects(testDatabase("redis", { connection_url: "rediss://cache.example.com" }, {}, () => { throw failure }, null, true,
    () => assert.fail("connected")), error => error === failure)
})

test("a memcached server without a sign-in never gets the password", async t => {
  const session = sessions.find(x => x.name === "mc ascii without sign-in")
  assert.deepEqual(session.connections[0].filter(x => x[0] === "client"), [["client", hex("version\r\n")]])
  assert.equal((await replay(t, session, session.connections)).found, "hub_database_key")
})

test("a failed handshake after the server agreed to encrypt points to the certificate", async () => {
  const wire = server([["client", "0000000804d2162f"], ["server", "53"], ["encrypt"]]).wire
  wire.startTls = () => ({ readable: new ReadableStream({ start: x => x.error(Error("TLS")) }), writable: new WritableStream(),
    close: async () => { throw Error("closed") } })
  assert.equal(await testDatabase("postgres", { connection_url: "postgres://a:b@db.example.com" }, {}, () => {}, null, false, () => wire),
    "hub_database_certificate")
})

test("a password is prepared as PostgreSQL and MongoDB do", () => {
  for (const [typed, sent] of [["a\u00adb", "ab"], ["a\u00a0b", "a b"], ["\ufb01x", "fix"], ["\ufb01\u0001", "\ufb01\u0001"], ["\u00ad", "\u00ad"], ["p@ss", "p@ss"], ["\u00aa", "a"]])
    assert.equal(prepare(typed), sent)
})

test("database addresses", () => {
  const parts = (provider, text) => {
    const { scheme, user, password, servers, name, options } = parse(provider, text) ?? {}
    return scheme && [scheme, user, password, servers, name, options]
  }
  assert.deepEqual(parts("postgres", "postgres://a%40b:c%3Ad:e@DB.example.com/shop?sslmode=require&x="),
    ["postgres", "a@b", "c:d:e", [["db.example.com", 0]], "shop", { sslmode: "require" }])
  assert.deepEqual(parts("kafka", "a.example.com:9092,b.example.com"),
    ["kafka", "", "", [["a.example.com", 9092], ["b.example.com", 0]], "", {}])
  assert.deepEqual(parts("redis", "rediss://[::1]:6380")[3], [["[::1]", 6380]])
  for (const text of ["", "db.example.com", "postgres://", "postgres://a b", "postgres://%zz@db.example.com", "postgres://a@b@c",
    "postgres://db.example.com:port", "postgres://db.example.com\n"]) assert.equal(parse("postgres", text), null, text)
})

test("an address in DNS keeps only servers of the same domain", async () => {
  const asked = [], tried = []
  const get = async url => {
    asked.push(url)
    return { Answer: url.includes("type=SRV") ? [{ type: 33, data: "0 0 27017 a.x.example.com." }, { type: 33, data: "0 0 27017 evil.test." },
      { type: 5, data: "other" }] : [{ type: 16, data: '"authSource=admin&replicaSet=r"' }] }
  }
  assert.equal(await testDatabase("mongodb", { connection_url: "mongodb+srv://a:b@db.x.example.com" }, {}, url => tried.push(url), get, false,
    () => { throw Error("offline") }), "hub_database_unreachable")
  assert.deepEqual(tried, ["https://a.x.example.com:27017"])
  assert.equal(asked[0], "https://cloudflare-dns.com/dns-query?name=_mongodb._tcp.db.x.example.com&type=SRV")
})

test("a database connection is refused before a password leaves", async t => {
  answer(t, {})
  for (const [provider, address, key] of [
    ["postgres", "db.example.com", "address"],
    ["postgres", "postgres://sam:test_secret@db.example.com/shop?sslmode=disable", "encrypt"],
    ["redis", "redis://:test_secret@cache.example.com", "encrypt"],
    ["rabbitmq", "amqp://sam:test_secret@rabbit.example.com", "encrypt"],
    ["mongodb", "mongodb+srv://db.example.com/?authMechanism=MONGODB-AWS", "sign_in"],
    ["postgres", "postgres://sam:test_secret@10.0.0.5/shop", "private"],
    ["mysql", "mysql://sam:test_secret@localhost/shop", "private"],
    ["memcached", "memcache://169.254.169.254", "private"],
    // Node has no Worker sockets, so an address that passes every rule ends here.
    ["kafka", "kafka.example.com:9092", "unreachable"],
  ]) {
    const { api } = connectorHub()
    const { status, account } = await api("accounts", { provider, credentials: { connection_url: address, password: " test_secret " },
      ...(provider === "kafka" && { settings: { username: "sam" } }) })
    assert.equal(status, 200, address)
    assert.doesNotMatch(JSON.stringify(account), /test_secret/)
    if (provider === "kafka") assert.deepEqual(account.settings, { username: "sam" })
    const tested = await api("accounts/" + account.id + "/test", {})
    assert.deepEqual([tested.status, tested.error], [400, messages["hub_database_" + key]], address)
  }
})
