import assert from "node:assert/strict"
import test from "node:test"
import { buildSync, build } from "esbuild"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const hex = {
  trap: "0061736d01000000010c0260047f7f7f7f017f600000030201010503010002071302066d656d6f72790200065f737461727400000a05010300000b",
  exit: "0061736d0100000001100360047f7f7f7f017f60000060017f0002240116776173695f736e617073686f745f70726576696577310970726f635f657869740002030201010503010002071302066d656d6f72790200065f737461727400010a08010600410310000b",
  nostart: "0061736d01000000010c0260047f7f7f7f017f600000030201010503010002070a01066d656d6f727902000a040102000b",
  big: "0061736d01000000010c0260047f7f7f7f017f60000002230116776173695f736e617073686f745f70726576696577310866645f77726974650000030201010503010002071302066d656d6f72790200065f737461727400010a0f010d00410141004101411010001a0b0b0e010041000b084000000070110100",
  link: "0061736d0100000001040160000002290116776173695f736e617073686f745f70726576696577310e6e6f5f737563685f696d706f72740000030201000503010001071302066d656d6f72790200065f737461727400010a040102000b",
}
const dir = mkdtempSync(join(tmpdir(), "blasto-runtime-"))
for (const [name, value] of Object.entries(hex)) writeFileSync(join(dir, name + ".wasm"), Buffer.from(value, "hex"))
process.on("exit", () => rmSync(dir, { recursive: true, force: true }))

const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64")
async function runtime(program, fake = false) {
  const out = (await build({ entryPoints: [import.meta.dirname + "/../src/blasto-runtime.ts"], bundle: true, platform: "node", format: "esm", write: false,
    alias: { "#blasto-program": program }, plugins: fake ? [{ name: "wasm-bytes", setup(build) {
      build.onLoad({ filter: /\.wasm$/ }, args => ({ contents: "export default new WebAssembly.Module(Uint8Array.from(" + JSON.stringify([...readFileSync(args.path)]) + "))", loader: "js" }))
    } }] : [] })).outputFiles[0].text
  // Write beside src/ so blasto-node.mjs resolves ../generated/blasto/program.wasm.
  const file = join(import.meta.dirname, "../src", ".blasto-runtime-test-" + (++serial) + ".mjs")
  writeFileSync(file, out)
  files.push(file)
  return import(file)
}
let serial = 0
const files = []
process.on("exit", () => { for (const file of files) rmSync(file, { force: true }) })
const real = await runtime(import.meta.dirname + "/../src/blasto-node.mjs")

function instantiations(t) {
  const Original = WebAssembly.Instance
  const counter = { count: 0 }
  WebAssembly.Instance = class extends Original { constructor(...args) {
    super(...args)
    counter.count++
    counter.memory = this.exports.memory
    counter.initial = new Uint8Array(counter.memory.buffer).slice()
  } }
  t.after(() => { WebAssembly.Instance = Original })
  return counter
}

test("bridge returns Blasto output for valid operations", () => {
  assert.equal(real.invoke("route", "GET /api/capabilities"), "capabilities")
  assert.equal(real.invoke("host", "localhost"), "true")
  assert.equal(real.invoke("host", "localhost.example"), "false")
  assert.equal(real.invoke("origin", "http://a-1.localhost:5173"), "true")
  assert.equal(real.invoke("origin", "https://evil.test"), "false")
})

test("the pinned WASI command has only the stack pointer as mutable global state", () => {
  // WebAssembly.Module.exports does not include private globals. Check the
  // global section itself so a compiler change requires revisiting reuse.
  const bytes = readFileSync(new URL("../generated/blasto/program.wasm", import.meta.url))
  let offset = 8 // magic and version
  function unsigned() {
    let value = 0, shift = 0
    do {
      value |= (bytes[offset] & 127) << shift
      shift += 7
    } while (bytes[offset++] & 128)
    return value
  }
  const sections = new Map()
  while (offset < bytes.length) {
    const id = unsigned(), length = unsigned()
    sections.set(id, bytes.subarray(offset, offset + length))
    offset += length
  }
  // i32 mutable stack pointer, then the immutable i32 zero.
  assert.equal(sections.get(6)?.toString("hex"), "027f01418080c0000b7f0041000b")
  assert.ok(!sections.has(8), "no initialization function before the memory snapshot")
})

test("normal WASI returns restore the memory image and failed invocations retire it", t => {
  const counter = instantiations(t)
  const restored = () => {
    const bytes = new Uint8Array(counter.memory.buffer)
    assert.ok(Buffer.from(bytes.subarray(0, counter.initial.length)).equals(counter.initial))
    assert.ok(bytes.subarray(counter.initial.length).every(value => value === 0))
  }
  assert.equal(real.invoke("host", "private-input.example"), "false")
  restored()
  assert.equal(real.invoke("route", "GET /api/capabilities"), "capabilities")
  restored()
  assert.equal(counter.count, 1)
  assert.throws(() => real.invoke("route", "GET /api/capabilities", 0), /exceeds 0 bytes/)
  assert.equal(real.invoke("host", "localhost"), "true")
  assert.equal(counter.count, 2)
  restored()
})

test("bridge failure modes throw a distinct BlastoRuntimeError", async t => {
  const cases = {
    "NUL in the input": () => real.invoke("route", "GET /\0"),
    "missing output": () => real.invoke("no-such-op", ""),
  }
  const messages = { trap: /unreachable/, exit: /exit code 3/, big: /exceeds 65536 bytes/, link: /Import/, nostart: /_start/ }
  for (const [name, pattern] of Object.entries(messages)) {
    const fake = await runtime(join(dir, name + ".wasm"), true).catch(error => error)
    cases[name] = fake instanceof Error && typeof fake.invoke !== "function"
      ? () => { throw fake }
      : () => fake.invoke("route", "GET /")
  }
  for (const [name, run] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.throws(run, error => {
        assert.equal(error.name, "BlastoRuntimeError", name + ": " + error)
        assert.equal(real.isBlastoRuntimeError(error), true)
        return true
      })
    })
  }
})

test("Core loopback host and origin checks in BLASTO_LOCAL_MODE", async t => {
  const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, alias, external: ["cloudflare:workers"],
    format: "esm", write: false }).outputFiles[0].text
  const start = bindings => {
    const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", bindings,
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
    t.after(() => mf.dispose())
    return mf
  }
  const local = start({ BLASTO_LOCAL_MODE: "true" })
  for (const host of ["localhost:8787", "127.0.0.1:8787", "app.localhost:8787"]) {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:3000", "https://ui.app.localhost"]) {
      const response = await local.dispatchFetch("http://" + host + "/api/capabilities", { headers: { Origin: origin, "X-Blasto-User-Id": "u1" } })
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin, host + " " + origin)
      assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true")
      const preflight = await local.dispatchFetch("http://" + host + "/api/state", { method: "OPTIONS", headers: { Origin: origin } })
      assert.equal(preflight.status, 204, host + " " + origin)
      assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin)
    }
    for (const origin of ["https://evil.test", "http://localhost.example", "null", "http://localhost:abc"]) {
      const response = await local.dispatchFetch("http://" + host + "/api/capabilities", { headers: { Origin: origin, "X-Blasto-User-Id": "u1" } })
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), null, host + " " + origin)
    }
  }
  for (const host of ["core.blasto.dev", "localhost.example"]) {
    const response = await local.dispatchFetch("https://" + host + "/api/capabilities", { headers: { Origin: "http://localhost:5173", "X-Blasto-User-Id": "u1" } })
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null, host)
  }
  const remote = start({})
  const response = await remote.dispatchFetch("http://localhost:8787/api/capabilities", { headers: { Origin: "http://localhost:5173", "X-Blasto-User-Id": "u1" } })
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null, "local mode off")
})

const trapLoader = join(import.meta.dirname, "../src", ".blasto-runtime-test-trap.mjs")
writeFileSync(trapLoader, "export default globalThis.BLASTO_PROGRAM\n")
files.push(trapLoader)

test("Core returns 503 when the Blasto runtime fails", async t => {
  const script = buildSync({ entryPoints: [import.meta.dirname + "/../src/index.ts"], bundle: true, external: ["cloudflare:workers"],
    format: "esm", write: false, alias: { ...alias, "#blasto-program": trapLoader } }).outputFiles[0].text
  const mf = new Miniflare({ script: 'globalThis.BLASTO_PROGRAM = new WebAssembly.Module(Uint8Array.from(' + JSON.stringify([...Buffer.from(hex.trap, "hex")]) + '));\n' + script, modules: true, compatibilityDate: "2026-01-01", bindings: {},
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
  t.after(() => mf.dispose())
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args.join(" "))
  try {
    const response = await mf.dispatchFetch("https://core.test/api/capabilities")
    assert.equal(response.status, 503)
    // The system context handler must not report a policy runtime failure as an invalid request.
    for (const [method, path, body] of [["GET", "/api/context/system", undefined],
      ["POST", "/api/context/system/learn", { entry: { content: "Run tests" } }],
      ["POST", "/api/context/system/sync", { entries: [], revision: 0 }]]) {
      const context = await mf.dispatchFetch("https://core.test" + path, { method,
        headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })
      assert.equal(context.status, 503, method + " " + path + " " + await context.text())
    }
  } finally { console.error = original }
  assert.ok(errors.some(line => line.includes("Blasto runtime failure")), errors.join("\n"))
})
