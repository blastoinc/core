import test from "node:test"
import assert from "node:assert/strict"
import { licenseEnv, licenseStorage } from "./licensed.mjs"
import { buildSync } from "esbuild"
import { webcrypto } from "node:crypto"
import { readFileSync } from "node:fs"
import { alias } from "./fixtures/sql.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))

const source = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: 'export {Remote} from "./src/remote_desktop";export {totp,unseal} from "./src/secrets_vault"',
  },
  bundle: true,
  write: false,
  alias,
  format: "cjs",
}).outputFiles[0].text
const module = {}
new Function("module", "crypto", source)(module, webcrypto)
const { Remote, totp, unseal } = module.exports
const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  password = "private-password",
  token = "secret-token"
const op = "connectors/1password"
async function setup() {
  const store = new Map()
  const remote = new Remote(
    { get: (k) => store.get(k), put: (k, v) => store.set(k, v), connections: () => ({ list: () => [] }) },
    { BLASTO_MASTER_KEY: "master", BLASTO_WORKER_KEY: "worker-key" },
    "dev",
  )
  async function api(path, b, method = b ? "POST" : "GET", status = 200) {
    const r = await remote.handle(new URL("https://local/api/" + path), method, b ?? {})
    assert.equal(r.status, status)
    const value = await r.json()
    for (const secret of [seed, password, token, "private-note"])
      assert.ok(!JSON.stringify([value, ...store.values()]).includes(secret))
    return value
  }
  const {
    session: { id },
  } = await api("remote-sessions", {
    viewport_width: 800,
    viewport_height: 600,
    url: "https://app.example.org",
  })
  return { api, id, p: "remote-sessions/" + id }
}
test("remote lifecycle, control, settings, frames and windows", async () => {
  const { api, p } = await setup()
  assert.equal((await api("remote-sessions")).api_version, "2026-12-22")
  assert.ok((await api("capabilities")).capabilities.includes("remote_desktop_control"))
  await api(p, { quality: 50, fps: 6, scale: 0.5 }, "PATCH")
  await api(p + "/frame", { frame_url: "/frame", width: 400, height: 300 })
  assert.equal((await api(p + "/frame")).frame.quality, 50)
  await api(p + "/input", { type: "click" }, "POST", 409)
  await api(p + "/control", { action: "takeover" })
  const { input: e } = await api(p + "/input", { type: "drag", nx: 0.25, y: 300, to_x: 600, to_ny: 0.1 })
  assert.deepEqual([e.x, e.ny, e.to_nx, e.to_y], [200, 0.5, 0.75, 60])
  await api(p + "/control", { action: "pause_ai" })
  await api(p + "/input", { type: "click", source: "ai" }, "POST", 409)
  await api(p + "/control", { action: "release_to_ai" })
  await api(p + "/input", { type: "shortcut", shortcut: "Ctrl+C", source: "ai" })
  await api(p + "/windows", { windows: [{ id: "a" }] })
  assert.equal((await api(p + "/windows")).windows[0].id, "a")
  const { session } = await api(p + "/focus", { mode: "app", window_id: "a" })
  assert.equal(session.active_window_id, "a")
  assert.equal(session.audit_trail.at(-2).action, "release_to_ai")
  await api(p, undefined, "DELETE")
  assert.deepEqual((await api("remote-sessions")).sessions, [])
})
test("scoped encrypted records and sealed credential delivery", async () => {
  const { api, p, id } = await setup()
  assert.equal(await totp(seed, 59), "287082")
  const { secret } = await api("secrets", {
    label: "Example",
    kind: "login",
    username: "alice",
    password,
    totp_secret: seed,
    domains: ["example.org"],
  })
  assert.ok(secret.has_totp)
  await api("secrets", { label: "Note", kind: "note", value: "private-note" })
  assert.equal((await api("secrets?kind=login")).secrets.length, 1)
  assert.deepEqual((await api("secrets?workspace=other")).secrets, [])
  assert.deepEqual((await api("secrets/match?domain=badexample.org")).matches, [])
  assert.deepEqual((await api("secrets/match?url=https://app.example.org")).matches, [secret])
  const code = await totp(seed)
  await api(p + "/fill-credential", {
    provider: "core_secrets",
    item_id: secret.id,
    fields: ["username", "password", "totp"],
  })
  assert.ok((await api(p)).session.audit_trail.at(-1).masked)
  const { commands } = await api(p + "/pending", { worker: "default" })
  const values = await unseal("worker-key", commands[0].sealed, id)
  assert.deepEqual(values.slice(0, 2), ["alice", password])
  assert.ok([code, await totp(seed)].includes(values[2]))
  await api("secrets/" + secret.id, undefined, "DELETE")
  assert.deepEqual((await api("secrets?kind=login")).secrets, [])
})
test("1Password mock and Connect list and detail", async (t) => {
  const { api, p } = await setup()
  const vaults = [{ id: "v", name: "Example" }]
  const item = {
    id: "i",
    title: "Site",
    urls: [{ href: "https://example.org" }],
    fields: [
      { purpose: "PASSWORD", value: password },
      { type: "OTP", value: seed },
    ],
  }
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer " + token)
    return Response.json(
      {
        "/v1/vaults": vaults,
        "/v1/vaults/v/items": [{ id: "i", title: "Site" }],
        "/v1/vaults/v/items/i": item,
      }[new URL(url).pathname],
    )
  })
  for (const config of [
    { mode: "mock", vaults, items: [item] },
    { mode: "connect", connect_url: "https://connect.example.org", connect_token: token },
  ]) {
    await api(op + "/configure", config)
    assert.ok((await api(op + "/status")).healthy)
    assert.deepEqual((await api(op + "/vaults")).vaults, vaults)
    assert.ok((await api(op + "/items?vault=v&url=https://example.org")).items[0].has_totp)
    await api(p + "/fill-credential", {
      provider: "1password",
      vault_id: "v",
      item_id: "i",
      fields: ["password"],
    })
    await api(op, undefined, "DELETE")
    assert.equal((await api(op + "/status")).configured, false)
  }
})
test("a 1Password redirect is refused and never followed", async (t) => {
  const { api } = await setup()
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([String(url), options.redirect])
    return new Response("[]", { status: 302, headers: { Location: "https://other.example/v1/vaults" } })
  })
  await assert.rejects(api(op + "/configure", { mode: "connect", connect_url: "https://connect.example.org", connect_token: token }))
  assert.deepEqual(calls, [["https://connect.example.org/v1/vaults", "manual"]])
})

test("WebAuthn resolution and timeout", async () => {
  const { api, p } = await setup()
  const path = p + "/webauthn/challenges"
  for (const status of ["approved", "cancelled", "expired"]) {
    const { challenge } = await api(path, {
      rp_id: "example.org",
      origin: "https://example.org",
      operation: "get",
      timeout_ms: status === "expired" ? 0 : 5000,
    })
    if (status !== "expired")
      await api(path + "/" + challenge.id + "/respond", { status, assertion: { id: "abc" } })
    assert.equal((await api(path)).challenges.at(-1).status, status)
  }
})

test("authenticated Worker routes persist only encrypted workspace records", async () => {
  const script = buildSync({
    entryPoints: ["src/core_do.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    alias, external: ["cloudflare:workers"],
  }).outputFiles[0].text
  const mod = {}
  class DurableObject {
    constructor(ctx, env) {
      this.ctx = ctx
      this.env = env
    }
  }
  new Function("module", "crypto", "require", script)(mod, webcrypto, () => ({ DurableObject }))
  const rows = new Map()
  const sql = {
    exec(query, id, data) {
      if (query.startsWith("INSERT OR REPLACE INTO credentials")) rows.set(id, data)
      return {
        toArray: () =>
          query.includes("sqlite_master") ? [{}] : rows.has(id) ? [{ data: rows.get(id) }] : [],
      }
    },
  }
  const dispatch = (path, body, token = "owner-token") => {
    const obj = new mod.exports.ForemanState(
      { storage: licenseStorage({ sql }), id: "test-store" },
      { CORE_API_TOKEN: "owner-token", BLASTO_MASTER_KEY: "test-master", ...licenseEnv },
    )
    return obj.fetch(
      new Request("https://local/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify(body),
      }),
    )
  }
  assert.equal((await dispatch("secrets", undefined, "node-token")).status, 401)
  assert.equal((await dispatch("remote-sessions", {}, "node-token")).status, 401)
  assert.equal((await dispatch("secrets", { label: "key", kind: "api_key", value: password })).status, 200)
  assert.ok(!JSON.stringify([...rows.values()]).includes(password))
  const listing = await (await dispatch("secrets")).json()
  assert.equal(listing.secrets[0].label, "key")
  assert.ok(!JSON.stringify(listing).includes(password))
  assert.equal((await dispatch("remote-sessions", {})).status, 200)
  assert.equal((await (await dispatch("remote-sessions")).json()).sessions.length, 1)
})
test("ordered worker input and separate security-key delivery", async () => {
  const { api, p } = await setup()
  const types =
    "mouse_move mouse_down mouse_up click double_click right_click drag scroll key_down key_up type_text shortcut".split(
      " ",
    )
  await api(p + "/control", { action: "takeover" })
  for (const type of types)
    await api(p + "/input", {
      type,
      nx: 0,
      ny: 1,
      to_x: 25,
      to_y: 50,
      dx: 12,
      dy: -10,
      key: "a",
      text: "abc",
      shortcut: "Alt+Tab",
    })
  const path = p + "/webauthn/challenges"
  const { challenge } = await api(path, {
    rp_id: "example.org",
    origin: "https://example.org",
    operation: "create",
  })
  const respond = path + "/" + challenge.id + "/respond"
  await api(respond, { status: "fallback" })
  await assert.rejects(api(respond, { status: "approved" }))
  await assert.rejects(api(p + "/pending", { worker: "wrong" }))
  assert.ok(!("queue" in (await api(p)).session))
  const { commands } = await api(p + "/pending", { worker: "default", display_only: true })
  assert.deepEqual(
    commands.map((e) => e.type),
    types,
  )
  assert.equal(commands[0].y, 600)
  const result = await api(p + "/pending", { worker: "default", webauthn_only: true })
  assert.equal(result.commands[0].status, "fallback")
  assert.equal((await api(p)).session.pending_count, 0)
})
test("service account via Connect-compatible adapter", async (t) => {
  const { api } = await setup()
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer " + token)
    assert.equal(url, "https://adapter.example.org/v1/vaults")
    return Response.json([{ id: "v", name: "Example" }])
  })
  assert.ok(
    (
      await api(op + "/configure", {
        mode: "service_account",
        service_account_token: token,
        connect_url: "https://adapter.example.org",
      })
    ).healthy,
  )
})

test("policy runtime failures in 1Password status checks propagate instead of Connection failed", async () => {
  await import("./fixtures/program.mjs")
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const load = entry => import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/" + entry], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const { Connector } = await load("onepassword.ts")
  const connector = new Connector({ mode: "mock", mock_vaults: [{ id: "v", name: "Example" }] })
  assert.equal((await connector.handle({}, "GET", "status", {}, {}, Date.now())).healthy, true)
  const restore = faultBlastoOps(["onePasswordRead"])
  try {
    await assert.rejects(connector.handle({}, "GET", "status", {}, {}, Date.now()), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
  const broken = new Connector({ mode: "connect", connect_url: "https://connect.example", connect_token: "t" })
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("offline") }
  try {
    assert.equal((await broken.handle({}, "GET", "status", {}, {}, Date.now())).error, "Connection failed")
  } finally { globalThis.fetch = original }
})
