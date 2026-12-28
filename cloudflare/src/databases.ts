// Sign in to a database or message server to check its address, matching blasto_node/databases.py.
// Each check signs in, asks for something harmless and hangs up. It never reads or changes anything that is stored.
import { ask, decide, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import type { MessageKey } from "./i18n"

type Bytes = Uint8Array<ArrayBuffer>
type Part = string | Uint8Array | number[]
interface Address {
  scheme: string
  user: string
  password: string
  servers: [string, number][]
  name: string
  options: Record<string, string>
  way?: string
}
interface Plan {
  advice: MessageKey | ""
  secure: "none" | "start" | "direct"
  port: number
  lookup: boolean
}
interface Wire {
  readable: ReadableStream<Uint8Array>
  writable: WritableStream<Uint8Array>
  startTls(): Wire
  close(): Promise<void>
}
export type Connect = (address: { hostname: string; port: number },
  options: { secureTransport: "off" | "on" | "starttls"; allowHalfOpen: boolean }) => Wire
type Fetch = (url: string) => Promise<any>
type Check = (line: Line, to: Address, secure: Plan["secure"]) => Promise<string | void>

const LIMIT = 1_000_000
const encode = (text: string) => new TextEncoder().encode(text) as Bytes
const decode = (data: Uint8Array) => new TextDecoder().decode(data)
const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data))
const unbase64 = (text: string) => Uint8Array.from(atob(text), (x) => x.charCodeAt(0))
const hex = (data: Uint8Array) => Array.from(data, (x) => x.toString(16).padStart(2, "0")).join("")
const xor = (a: Uint8Array, b: Uint8Array) => a.map((x, i) => x ^ b[i])
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

function join(...parts: Part[]): Bytes {
  const all = parts.map((x) => typeof x === "string" ? encode(x) : x)
  const out = new Uint8Array(all.reduce((sum, x) => sum + x.length, 0))
  let at = 0
  for (const x of all) {
    out.set(x, at)
    at += x.length
  }
  return out
}
/** A number in 1 to 4 bytes, with the largest part first or last. */
const big = (value: number, size = 4) => Array.from({ length: size }, (_, i) => (value >>> (8 * (size - 1 - i))) & 255)
const little = (value: number, size = 4) => big(value, size).reverse()
const number = (data: Uint8Array, at = 0, size = 4) => data.subarray(at, at + size).reduce((sum, x) => sum * 256 + x, 0)
const numberLast = (data: Uint8Array, at = 0, size = 4) => number(data.slice(at, at + size).reverse(), 0, size)
const hash = async (algorithm: string, ...parts: Part[]) =>
  new Uint8Array(await crypto.subtle.digest(algorithm, join(...parts)))
async function hmac(algorithm: string, key: Bytes, data: string) {
  const secret = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: algorithm }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", secret, encode(data)))
}

/** The server refused, with its own code or a word of ours. The policy databaseOutcome says what it means. */
class Refused extends Error {
  readonly code: string
  constructor(code: string | number) {
    super("Refused")
    this.code = String(code).slice(0, 40)
  }
}

class Late extends Error {}

/** The parts of an address, or null. Kafka lists its servers without a scheme. */
export function parse(provider: string, text: string): Address | null {
  if (provider === "kafka" && !text.includes("://")) text = "kafka://" + text
  const found = /^([a-z][a-z0-9+]*):\/\/(?:([^@/?#\s]*)@)?([^@/?#\s]+)(?:\/([^?#\s]*))?(?:\?([^#\s]*))?$/.exec(text)
  if (!found) return null
  const [, scheme, login = "", hosts, name = "", query = ""] = found
  const split = login.indexOf(":")
  const servers: [string, number][] = []
  for (const host of hosts.split(",")) {
    const part = /^(\[[0-9a-fA-F:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(host)
    if (!part) return null
    servers.push([part[1].toLowerCase(), Number(part[2] || 0)])
  }
  try {
    return { scheme, servers, name: decodeURIComponent(name),
      user: decodeURIComponent(split < 0 ? login : login.slice(0, split)),
      password: split < 0 ? "" : decodeURIComponent(login.slice(split + 1)),
      options: Object.fromEntries([...new URLSearchParams(query)].filter(([, v]) => v).map(([k, v]) => [k.toLowerCase(), v])) }
  } catch {
    return null
  }
}

/** A connection that sends bytes and waits for exact amounts of them. */
class Line {
  /** Encryption was asked for, and nothing has arrived through it yet. */
  securing = false
  private rest: Bytes = new Uint8Array(0)
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private writer: WritableStreamDefaultWriter<Uint8Array>
  constructor(private wire: Wire) {
    this.reader = wire.readable.getReader()
    this.writer = wire.writable.getWriter()
  }
  /** Something arrived that nobody asked for. */
  get early() {
    return this.rest.length > 0
  }
  secure() {
    // Nothing may arrive before encryption starts, or it could be someone else speaking.
    if (this.early) throw Error("early")
    this.reader.releaseLock()
    this.writer.releaseLock()
    this.securing = true
    this.wire = this.wire.startTls()
    this.reader = this.wire.readable.getReader()
    this.writer = this.wire.writable.getWriter()
  }
  send(...parts: Part[]) {
    return this.writer.write(join(...parts))
  }
  private async more() {
    const { value, done } = await this.reader.read()
    if (done || !value || this.rest.length > LIMIT) throw Error("closed")
    this.securing = false
    this.rest = join(this.rest, value)
  }
  async take(size: number) {
    if (size < 0 || size > LIMIT) throw Error("size")
    while (this.rest.length < size) await this.more()
    const out = this.rest.slice(0, size)
    this.rest = this.rest.slice(size)
    return out
  }
  async text() {
    let end: number
    while ((end = this.rest.findIndex((x, i) => x === 13 && this.rest[i + 1] === 10)) < 0) await this.more()
    const out = decode(await this.take(end))
    await this.take(2)
    return out
  }
  close() {
    return this.wire.close()
  }
}

const SPACES = /[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000]/g
const UNSEEN = /[\u00ad\u034f\u1806\u180b-\u180d\u200c\u200d\u2060\ufe00-\ufe0f\ufeff]/g
const FORBIDDEN = new RegExp("[\\p{Cc}\\p{Co}\\p{Cs}\\p{Noncharacter_Code_Point}\\u0340\\u0341\\u06dd\\u070f\\u180e\\u200e\\u200f\\u2028-\\u202e" +
  "\\u2061-\\u2063\\u206a-\\u206f\\u2ff0-\\u2ffb\\ufff9-\\ufffd\\u{1d173}-\\u{1d17a}\\u{e0001}\\u{e0020}-\\u{e007f}]", "u")
/** Different ways to type a password give the same text (RFC 4013). One with a forbidden letter stays as it is.
 * Skips the rules for text that mixes directions. */
export function prepare(password: string) {
  const out = password.replace(SPACES, " ").replace(UNSEEN, "").normalize("NFKC")
  return !out || FORBIDDEN.test(out) ? password : out
}

/** Proves a password without sending it (RFC 5802), and checks that the server knows it too. */
class Scram {
  private readonly nonce = base64(crypto.getRandomValues(new Uint8Array(18)))
  private readonly start: string
  private expected = ""
  constructor(private algorithm: string, user: string, private password: string) {
    this.start = "n=" + user.replaceAll("=", "=3D").replaceAll(",", "=2C") + ",r=" + this.nonce
  }
  get first() {
    return "n,," + this.start
  }
  async answer(reply: string) {
    const part = (name: string) => reply.split(",").find((x) => x.startsWith(name + "="))?.slice(2) || ""
    const rounds = Number(part("i")), both = part("r")
    if (!both.startsWith(this.nonce) || !(rounds >= 1 && rounds <= 100_000)) throw Error("scram")
    const secret = await crypto.subtle.importKey("raw", encode(this.password), "PBKDF2", false, ["deriveBits"])
    const key = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: this.algorithm, iterations: rounds,
      salt: unbase64(part("s")) }, secret, { "SHA-1": 160, "SHA-256": 256, "SHA-512": 512 }[this.algorithm]!))
    const client = await hmac(this.algorithm, key, "Client Key")
    const final = "c=biws,r=" + both, said = [this.start, reply, final].join(",")
    const signature = await hmac(this.algorithm, await hash(this.algorithm, client), said)
    this.expected = base64(await hmac(this.algorithm, await hmac(this.algorithm, key, "Server Key"), said))
    return final + ",p=" + base64(xor(client, signature))
  }
  finish(reply: string) {
    const given = /(?:^|,)v=([^,]*)/.exec(reply)?.[1] || ""
    if (!this.expected || !same(encode(given), encode(this.expected))) throw Error("scram")
  }
}

/** The way to sign in that the policy chooses. */
function signIn(provider: string, { offered = "", wanted = "", tried = "", secure = "none" }) {
  const choice = verdict<{ way: string; advice: string }>("databaseSignIn",
    { provider, offered, wanted, tried, encrypted: secure !== "none" })
  if (choice.advice || !choice.way) throw new Refused(choice.advice || "sign_in")
  return choice.way
}

/** Asks the policy what follows each reply. A refusal ends the test, and so does a reply that does not belong. */
function talk(provider: string, to: Address, encrypt = false) {
  return (step: string, reply = "", early = false) => {
    const next = decide("databaseStep", { provider, step, reply: reply.slice(0, 60).replace(/[^ -~]/g, "?"),
      login: !!(to.user || (provider === "redis" && to.password)), named: !!to.name && to.name !== "0", encrypt, early, way: to.way || "" })
    if (next.startsWith("refused")) throw new Refused(next.slice(8))
    if (!next) throw Error("reply")
    return next
  }
}

const postgres: Check = async (line, to, secure) => {
  const next = talk("postgres", to, secure === "start")
  let step = next("start")
  if (step === "encrypt") {
    await line.send(big(8), big(80877103))
    const reply = decode(await line.take(1))
    step = next(step, reply, line.early)
    line.secure()
  }
  const send = (kind: string, ...parts: Part[]) => {
    const body = join(...parts)
    return line.send(kind, big(body.length + 4), body)
  }
  const user = to.user || "postgres"
  await send("", big(196608), ["user", user, "database", to.name || user, "application_name", "Blasto Core"]
    .map((x) => x + "\0").join("") + "\0")
  let scram: Scram | undefined
  for (;;) {
    const head = await line.take(5), kind = String.fromCharCode(head[0]), body = await line.take(number(head, 1) - 4)
    const way = kind === "R" ? number(body) : 0, data = body.slice(4)
    const then = next(step, kind === "R" ? "R " + way :
      kind === "E" ? "E " + (decode(body).split("\0").find((x) => x[0] === "C")?.slice(1) || "") : kind)
    if (then === "more") continue
    step = then
    if (step === "done") return void await send("X")
    if (step === "query") await send("Q", "SELECT 1\0")
    if (step === "answer") await send("p", await scram!.answer(decode(data)))
    if (step === "check") scram!.finish(decode(data))
    if (step !== "sign in") continue
    const offered = way === 10 ? decode(data).replaceAll("\0", " ") : { 3: "password", 5: "md5" }[way] || ""
    const chosen = signIn("postgres", { offered, secure })
    step = chosen === "SCRAM-SHA-256" ? "first" : "password"
    if (chosen === "password") await send("p", to.password + "\0")
    else if (chosen === "md5") {
      const inner = hex(await hash("MD5", to.password + user))
      await send("p", "md5" + hex(await hash("MD5", inner, data.slice(0, 4))) + "\0")
    } else {
      scram = new Scram("SHA-256", user, prepare(to.password))
      await send("p", "SCRAM-SHA-256\0", big(encode(scram.first).length), scram.first)
    }
  }
}

const mysql: Check = async (line, to, secure) => {
  const next = talk("mysql", to, secure === "start")
  let order = 0, step = "start"
  const read = async () => {
    const head = await line.take(4), body = await line.take(numberLast(head, 0, 3))
    order = head[3]
    return body
  }
  const word = (body: Uint8Array) => body[0] === 255 ? "255 " + numberLast(body, 1, 2) : body[0] === 1 ? "1 " + body[1] : String(body[0])
  const send = (...parts: Part[]) => {
    const body = join(...parts)
    return line.send(little(body.length, 3), [++order], body)
  }
  const proof = async (way: string, salt: Uint8Array) => {
    way = signIn("mysql", { offered: way, secure })
    if (!to.password) return new Uint8Array(0)
    if (way === "mysql_native_password") {
      const one = await hash("SHA-1", to.password)
      return xor(one, await hash("SHA-1", salt, await hash("SHA-1", one)))
    }
    const one = await hash("SHA-256", to.password)
    return xor(one, await hash("SHA-256", await hash("SHA-256", one), salt))
  }
  let body = await read()
  if (body[0] === 255) next(step, word(body))
  const rest = body.slice(body.indexOf(0, 1) + 5)
  // The salt comes in two parts, with the abilities of the server between them.
  const encrypts = numberLast(rest, 9, 2) & 0x800
  let salt = join(rest.slice(0, 8), rest.slice(27, 39))
  let way = decode(rest.slice(27 + Math.max(13, rest[16] - 8))).split("\0")[0] || "mysql_native_password"
  // Long password, protocol 4.1, transactions, secure sign-in, named sign-in, and a database when there is one.
  const flags = 0x1 | 0x200 | 0x2000 | 0x8000 | 0x80000 | (to.name ? 0x8 : 0) | (secure === "start" ? 0x800 : 0)
  const hello = join(little(flags), little(1 << 24), [45], new Uint8Array(23))
  step = next(step, encrypts ? "able" : "unable", line.early)
  if (step === "encrypt") {
    await send(hello)
    line.secure()
  }
  const answer = await proof(way, salt)
  await send(hello, to.user + "\0", [answer.length], answer, to.name ? to.name + "\0" : "", way + "\0")
  step = "sign in"
  while (step !== "ping") {
    body = await read()
    const then = next(step, word(body))
    if (then === "switch") {
      const end = body.indexOf(0, 1)
      way = decode(body.slice(1, end))
      salt = body.slice(end + 1, end + 21)
      await send(await proof(way, salt))
    } else if (then === "password") {
      // The server does not remember this password, so it wants the password itself.
      signIn("mysql", { offered: "password", secure })
      await send(to.password + "\0")
    }
    if (then === "password" || then === "ping") step = then
  }
  order = -1
  await send([14])
  next(step, word(await read()))
  order = -1
  await send([1])
}

type Value = string | number | boolean | Uint8Array | [string, any][]
/** BSON for the few kinds of values that a sign-in needs. */
function document(pairs: [string, Value][]): Bytes {
  const body = join(...pairs.flatMap(([name, value]): Part[] => {
    const key = name + "\0"
    if (typeof value === "boolean") return [[8], key, [Number(value)]]
    if (typeof value === "number") return [[16], key, little(value)]
    if (typeof value === "string") return [[2], key, little(encode(value).length + 1), value, [0]]
    if (value instanceof Uint8Array) return [[5], key, little(value.length), [0], value]
    return [[3], key, document(value)]
  }))
  return join(little(body.length + 5), body, [0])
}
/** The top level of a BSON document. Lists of text are read too, and other nested values are skipped. */
function fields(data: Uint8Array): Record<string, any> {
  const out: Record<string, any> = {}
  const sizes: Record<number, number> = { 1: 8, 7: 12, 8: 1, 9: 8, 10: 0, 16: 4, 17: 8, 18: 8, 19: 16 }
  for (let at = 4; data[at];) {
    const kind = data[at], end = data.indexOf(0, at + 1), name = decode(data.slice(at + 1, end))
    if (end < 0) throw Error("bson")
    at = end + 1
    const size = sizes[kind] ?? numberLast(data, at) + ({ 2: 4, 5: 5 }[kind] ?? 0), value = data.slice(at, at + size)
    at += size
    if (kind === 1) out[name] = new DataView(value.buffer).getFloat64(0, true)
    if (kind === 2) out[name] = decode(value.slice(4, -1))
    if (kind === 4) out[name] = Object.values(fields(value))
    if (kind === 5) out[name] = value.slice(5)
    if (kind === 8) out[name] = value[0] !== 0
    if (kind === 16 || kind === 18) out[name] = numberLast(value)
  }
  return out
}

const mongodb: Check = async (line, to) => {
  const next = talk("mongodb", to)
  let count = 0, step = next("start")
  const command = async (base: string, ...pairs: [string, Value][]) => {
    const body = join(new Uint8Array(5), document([...pairs, ["$db", base]]))
    await line.send(little(body.length + 16), little(++count), little(0), little(2013), body)
    const size = numberLast(await line.take(16))
    const reply = fields((await line.take(size - 16)).slice(5))
    step = next(step, reply.ok ? "ok" : "no " + (reply.code ?? ""))
    return reply
  }
  const { user, password } = to, source = to.options.authsource || to.name || "admin"
  const hello = await command("admin", ["hello", 1], ...(user ? [["saslSupportedMechs", source + "." + user]] as [string, Value][] : []))
  if (step === "list") {
    // A server that wants a sign-in answers "ping" without one, but not this.
    await command("admin", ["listDatabases", 1], ["nameOnly", true])
    return
  }
  const way = signIn("mongodb", { offered: (hello.saslSupportedMechs || []).join(" "), wanted: to.options.authmechanism })
  const scram = way === "SCRAM-SHA-256" ? new Scram("SHA-256", user, prepare(password)) :
    new Scram("SHA-1", user, hex(await hash("MD5", user + ":mongo:" + password)))
  step = "first"
  let reply = await command(source, ["saslStart", 1], ["mechanism", way], ["payload", encode(scram.first)],
    ["options", [["skipEmptyExchange", true]]])
  const same: [string, Value] = ["conversationId", reply.conversationId]
  reply = await command(source, ["saslContinue", 1], same, ["payload", encode(await scram.answer(decode(reply.payload)))])
  scram.finish(decode(reply.payload))
  step = next(step, reply.done ? "done" : "more")
  if (step === "finish") await command(source, ["saslContinue", 1], same, ["payload", new Uint8Array(0)])
  await command("admin", ["ping", 1])
}

const redis: Check = async (line, to) => {
  const next = talk("redis", to)
  const command = async (...words: string[]) => {
    await line.send("*" + words.length + "\r\n", ...words.flatMap((x) => ["$" + encode(x).length + "\r\n", x, "\r\n"]))
    const reply = await line.text()
    return reply[0] === "-" ? reply.split(" ").slice(0, 3).join(" ") : reply[0]
  }
  const words: Record<string, string[]> = { auth: ["AUTH", ...(to.user ? [to.user] : []), to.password], select: ["SELECT", to.name], ping: ["PING"] }
  for (let step = next("start"); step !== "done";) step = next(step, await command(...words[step]))
}

/** Returns the kind of sign-in to try on a new connection when the server does not know the first one. */
const kafka: Check = async (line, to) => {
  const short = (text: string) => join(big(encode(text).length, 2), text)
  const command = async (key: number, version: number, ...parts: Part[]) => {
    const body = join(big(key, 2), big(version, 2), big(1), short("blasto-core"), ...parts)
    await line.send(big(body.length), body)
    return (await line.take(number(await line.take(4)))).slice(4)
  }
  const next = talk("kafka", to)
  let step = next("start")
  if (step === "versions") {
    const reply = await command(18, 0)
    step = next(step, number(reply, 0, 2) ? String(number(reply, 0, 2)) : "ok")
    let version = 4
    for (let i = 0, at = 6; i < number(reply, 2) && at < reply.length; i++, at += 6)
      if (number(reply, at, 2) === 3) version = Math.min(version, number(reply, at + 4, 2))
    // A server that wants a sign-in answers the first question and hangs up on this one.
    next(step, await command(3, version, big(0), [0]).then(() => "ok", () => "closed"))
    return
  }
  const way = to.way ||= signIn("kafka", {})
  const known = await command(17, 1, short(way))
  step = next(step, String(number(known, 0, 2)))
  if (step === "sign in") {
    const offered: string[] = []
    for (let i = 0, at = 6; i < number(known, 2) && at < known.length; i++) {
      const size = number(known, at, 2)
      offered.push(decode(known.slice(at + 2, at + 2 + size)))
      at += 2 + size
    }
    return signIn("kafka", { offered: offered.join(" "), tried: way })
  }
  const prove = async (text: string) => {
    const reply = await command(36, 0, big(encode(text).length), text)
    step = next(step, String(number(reply, 0, 2)))
    const size = number(reply, 2, 2)
    return decode(reply.slice(4 + (size === 65535 ? 0 : size) + 4))
  }
  if (step === "plain") return void await prove("\0" + to.user + "\0" + to.password)
  // Kafka takes the password as it is typed.
  const scram = new Scram(way.slice(6), to.user, to.password)
  scram.finish(await prove(await scram.answer(await prove(scram.first))))
}

const rabbitmq: Check = async (line, to) => {
  const send = (method: number, ...parts: Part[]) => {
    const body = join(big(10, 2), big(method, 2), ...parts)
    return line.send([1, 0, 0], big(body.length), body, [206])
  }
  const next = talk("rabbitmq", to)
  let step = next("start")
  const read = async () => {
    for (;;) {
      const head = await line.take(7), body = await line.take(number(head, 3) + 1)
      const group = number(body, 0, 2), given = number(body, 2, 2)
      const then = next(step, head[0] === 8 ? "8" : [group, given, ...(given === 50 ? [number(body, 4, 2)] : [])].join(" "))
      if (then === "more") continue
      step = then
      return body.slice(4, -1)
    }
  }
  const long = (...parts: Part[]) => {
    const body = join(...parts)
    return join(big(body.length), body)
  }
  const short = (text: string) => {
    const body = encode(text)
    if (body.length > 255) throw Error("amqp")
    return join([body.length], body)
  }
  await line.send("AMQP", [0, 0, 9, 1])
  const body = await read(), at = 6 + number(body, 2)
  signIn("rabbitmq", { offered: decode(body.slice(at + 4, at + 4 + number(body, at))) })
  // Ask the server to say why it refuses, instead of only hanging up.
  const able = long(short("capabilities"), "F", long(short("authentication_failure_close"), "t", [1]))
  const [user, password] = to.user ? [to.user, to.password] : ["guest", "guest"]
  await send(11, able, short("PLAIN"), long("\0" + user + "\0" + password), short("en_US"))
  await send(31, (await read()).slice(0, 6), [0, 0])
  await send(40, short(to.name || "/"), [0, 0])
  await read()
  await send(50, big(200, 2), [0, 0, 0, 0, 0])
  await read()
}

const memcached: Check = async (line, to) => {
  const next = talk("memcached", to), wanted = to.options.protocol
  let step = next("start")
  if (step === "sign in" && signIn("memcached", { wanted }) === "PLAIN") {
    const value = encode("\0" + to.user + "\0" + to.password)
    await line.send([0x80, 0x21], big(5, 2), big(0), big(5 + value.length), new Uint8Array(12), "PLAIN", value)
    const head = await line.take(24)
    next("plain", head[0] + " " + number(head, 6, 2))
    return
  }
  if (step === "sign in") {
    // Only a server that wants a sign-in takes this as one. Any other would store it.
    await line.send("version\r\n")
    signIn("memcached", { offered: (await line.text()).split(" ")[0], wanted, tried: "version" })
    const login = to.user + " " + to.password
    await line.send("set auth 0 0 " + encode(login).length + "\r\n" + login + "\r\n")
    step = next("set", await line.text())
  }
  await line.send("version\r\n")
  next(step, (await line.text()).split(" ")[0])
}

const checks: Record<string, Check> = { postgres, mysql, mongodb, redis, kafka, rabbitmq, memcached }

/** The servers and options that a mongodb+srv address keeps in DNS. A Worker asks over HTTPS. */
async function lookUp(host: string, get: Fetch) {
  const query = async (name: string, type: string, kind: number): Promise<string[]> => {
    const reply = await get(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`)
    return (Array.isArray(reply?.Answer) ? reply.Answer : []).filter((x: any) => x?.type === kind && typeof x.data === "string")
      .map((x: any) => x.data)
  }
  const servers = (await query("_mongodb._tcp." + host, "SRV", 33)).map((x) => x.split(/\s+/))
    .map((x): [string, number] => [String(x[3]).replace(/\.$/, "").toLowerCase(), Number(x[2])])
    // A server must belong to the same domain as the address.
    .filter(([name, port]) => port > 0 && name.endsWith("." + host.slice(host.indexOf(".") + 1)))
  const text = ((await query(host, "TXT", 16))[0] || "").replaceAll('"', "")
  const source = [...new URLSearchParams(text)].find(([k]) => k.toLowerCase() === "authsource")?.[1]
  return { servers, more: (source ? { authsource: source } : {}) as Record<string, string> }
}

/** Only a Worker has these sockets. Without them every server is out of reach. */
async function sockets(): Promise<Connect> {
  try {
    return (await import("cloudflare:sockets")).connect as unknown as Connect
  } catch {
    return () => { throw Error("sockets") }
  }
}

/** Sign in once. Returns the message for what failed, or "" when the sign-in worked. */
export async function testDatabase(provider: string, credentials: Record<string, string>, settings: Record<string, string>,
  validate: (url: string) => void, get: Fetch, local = false, connect?: Connect): Promise<MessageKey | ""> {
  const outcome = (code: string) => ask("databaseOutcome", provider + " " + code) as MessageKey
  const to = parse(provider, credentials.connection_url || "")
  if (to && provider === "kafka") {
    to.user = settings.username || to.user
    to.password = credentials.password || to.password
  }
  const options = to?.options || {}
  const plan = verdict<Plan>("databasePlan", { provider, valid: !!to, scheme: to?.scheme || "", login: !!(to?.user || to?.password),
    encrypt: ["sslmode", "ssl-mode", "tls", "ssl"].map((k) => options[k]).find(Boolean) || "", way: options.authmechanism || "", local })
  if (plan.advice || !to) return plan.advice || "hub_database_address"
  if (plan.lookup) {
    const { servers, more } = await lookUp(to.servers[0][0], get)
    to.servers = servers
    to.options = { ...more, ...options }
  }
  connect ??= await sockets()
  for (const [host, given] of to.servers.slice(0, 3)) {
    const port = given || plan.port
    try {
      validate(`https://${host}:${port}`)
    } catch (e) {
      if (isBlastoRuntimeError(e)) throw e
      return outcome("private")
    }
    // Kafka names its kinds of sign-in only after a wrong guess, and then wants a new connection.
    for (let i = 0; i < 2; i++) {
      let line: Line | undefined, timer: ReturnType<typeof setTimeout> | null = null
      try {
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Late()), 10_000) })
        line = new Line(connect({ hostname: host.replace(/^\[|\]$/g, ""), port },
          { secureTransport: plan.secure === "direct" ? "on" : plan.secure === "start" ? "starttls" : "off", allowHalfOpen: false }))
        to.way = await Promise.race([checks[provider](line, to, plan.secure), late]) || ""
        if (!to.way) return ""
      } catch (e) {
        if (isBlastoRuntimeError(e)) throw e
        if (e instanceof Refused) return outcome(e.code)
        // A Worker does not say why encryption failed. After the server agreed to it, the certificate is the likely cause.
        if (line?.securing && !(e instanceof Late)) return outcome("certificate")
        break // Try the next server.
      } finally {
        clearTimeout(timer)
        // A failed connection also refuses to close. Nothing waits for it.
        line?.close().catch(() => {})
      }
    }
  }
  return outcome("unreachable")
}
