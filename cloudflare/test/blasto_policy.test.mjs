import "./fixtures/program.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import { replay } from "./fixtures/blasto_tests.mjs"

const root = new URL("../", import.meta.url)
const { outputFiles } = buildSync({ alias, bundle: true, format: "esm", write: false, stdin: { resolveDir: fileURLToPath(root), contents: `
  export * from "./src/blasto-policy"
  export * from "./src/blasto-runtime"
  export * from "./src/rbac"
  export * from "./src/storage_policy"
  export { ORDER } from "./src/component_updates"
  export { PROVIDERS } from "./src/email"
  export { providers as vcsProviders } from "./src/vcs"
` } })
const api = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))
const trust = JSON.parse(readFileSync(new URL("../blasto_node/trust.json", root)))

test("the shipped program answers every Blasto test and every operation has one", () => {
  const node = { health: "healthy", reported: "", paused: false }, pause = { fleet_paused: false, ...node }
  const { operations, count } = replay(root, api.invoke, {
    cases: {
      intakeRoute: [["GET /api/intake/settings", "/api/config"], ["POST /api/intake/telemetry", "/api/tasks/submit"],
        ["POST /api/intake/alerts", "/api/tasks/submit"], ["POST /v1/intake/bugs", "/api/tasks/submit"],
        ["POST /v1/intake/features", "/api/tasks/submit"], ["POST /v1/intake/alerts", "/api/tasks/submit"]],
      nodeRoute: [["POST /api/nodes/a/pause", "pause"], ["DELETE /api/nodes/a", "delete"], ["GET /api/nodes/a/pause", ""]],
      held: [["true", true], ["false", false]],
      host: [["localhost", true], ["127.0.0.1", true], ["localhost.example", false]],
      mayClaimNode: [[pause, true], [{ ...pause, fleet_paused: true }, false], [{ ...pause, paused: true }, false]],
      claimableNode: [[node, true], [{ ...node, paused: true }, false]],
      nodePausedFlag: [[{ fleet: false, node: true }, true], [{ fleet: false, node: false }, false]],
      keepPausedFlag: [[{ revoked: false, paused: true }, true], [{ revoked: true, paused: true }, false]],
      roleCatalog: [["", JSON.stringify({ ...api.APP_ROLES, project: api.PROJECT_ROLES })]],
      storeParts: [["", JSON.stringify({ part: 500000, rows: 40, chars: 1000000, step: 400, file: 4000000 })]],
    },
    // Their inputs are whole requests. These suites send them through the Worker code.
    elsewhere: ["decodeIntake", "applyIntake", "switcherBuild"],
  })
  assert.equal(new Set(operations).size, operations.length)
  assert.ok(count > 900, String(count))
})

test("every fleet method that waits on another service is one the database refuses to repeat", () => {
  const source = readFileSync(new URL("src/fleet.ts", root), "utf8")
  const lines = source.slice(source.indexOf("export class Fleet")).split("\n"), methods = new Map()
  let current
  for (const line of lines) {
    const found = /^  ((?:private |static |async )*)([A-Za-z_]+)\(/.exec(line)
    if (found) methods.set(current = found[2], { waits: found[1].includes("async"), body: "" })
    else if (current) methods.get(current).body += line + "\n"
  }
  // These wait only on encryption, hashing and Core's own state.
  const inside = ["encrypt", "loadConnections", "keySettings", "prepareWorkersAI", "saveConnections", "oauthRenewed", "schedule"]
  const outside = name => api.holds("storeOutside", name)
  const waiting = [...methods].filter(([, method]) => method.waits).map(([name]) => name)
  assert.ok(waiting.length >= 17, String(waiting))
  for (const name of waiting) assert.ok(outside(name) !== inside.includes(name), name + " is not classified")
  // A method that starts one of them is refused as well.
  for (const [name, { body }] of methods)
    if ([...methods.keys()].some(other => outside(other) && body.includes("this." + other + "(")))
      assert.ok(outside(name), name + " starts work outside Core")
})

test("the Worker asks its own program for every policy operation", () => {
  const files = [...["src/", "src/db/"].flatMap((directory) => readdirSync(new URL(directory, root)).map((name) => directory + name)),
    "sso-broker/src/keys.ts", "sso-broker/src/validate.ts"]
  const source = files.filter((name) => name.endsWith(".ts")).map((name) => readFileSync(new URL(name, root), "utf8")).join("\n")
  const main = readFileSync(new URL("blasto/main.blasto", root), "utf8")
  const unused = [...main.matchAll(/op === "(\w+)"/g)].map(([, op]) => op).filter((op) => !source.includes('"' + op + '"'))
  // roleCatalog lets the first test compare the published roles. The other three predate the policy modules.
  assert.deepEqual(unused.sort(), ["claimableNode", "held", "ownerRole", "roleCatalog"])
  for (const name of ["keys", "store", "validate"])
    assert.doesNotMatch(readFileSync(new URL("sso-broker/src/" + name + ".ts", root), "utf8"), /blasto-(runtime|policy)"/, "Core must not load the broker's program")
})

test("published catalogs match the Blasto policies", () => {
  const { allows, decide, holds, verdict } = api
  const { ephemeral, durable, warn_pct, block_pct, ttl_seconds, max_bytes } = api.WORKER_STORAGE_RULES
  for (const kind of ephemeral) assert.equal(decide("storageTarget", { kind, size: max_bytes }), "ephemeral", kind)
  for (const kind of durable) assert.notEqual(decide("storageTarget", { kind, size: 1 }), "ephemeral", kind)
  const disk = (free, age) => verdict("storagePolicy", { kind: ephemeral[0], size: 1, free, age })
  assert.equal(disk(warn_pct, 0).warn, false)
  assert.equal(disk(warn_pct - 0.1, 0).warn, true)
  assert.equal(disk(block_pct, 0).allowed, true)
  assert.equal(disk(block_pct - 0.1, 0).allowed, false)
  assert.equal(disk(100, ttl_seconds - 1).evict, false)
  assert.equal(disk(100, ttl_seconds).evict, true)
  for (const name of api.ORDER) assert.ok(allows("componentName", name), name)
  for (const name of api.PROVIDERS) assert.ok(holds("mailProvider", name), name)
  for (const type of ["mcp", "rest", "mail_dav", "webhook"]) assert.ok(allows("connectorKind", type), type)
  assert.equal(allows("componentName", "other") || holds("mailProvider", "other") || allows("connectorKind", "other"), false)
  for (const provider of api.vcsProviders) assert.equal(verdict("vcsRepository", { repo: "a/b", provider }).provider, provider)
  for (const name of [api.APP_ROLES.core, api.APP_ROLES.vibe, api.PROJECT_ROLES].flatMap((roles) => Object.values(roles).flat())) assert.ok(api.PERMISSIONS.includes(name), name)
})

test("indexed introspection uses the shared owner defaults and preserves explicit app grants", () => {
  const { decide, fillOwnerApps } = api
  const evidence = { canonical_owner: false, owner_present: false, indexed_active: 1, saved_active: true }
  assert.equal(decide("indexedIntrospectionUser", { ...evidence, core_role: "admin" }), "saved")
  assert.equal(decide("indexedIntrospectionUser", { ...evidence, core_role: "owner" }), "fill-owner-apps")
  const saved = { id: "delegated-owner", core_role: "owner", apps: { admin: { role: "none" } } }
  const { apps } = fillOwnerApps(saved)
  assert.deepEqual(apps.admin, saved.apps.admin)
  assert.deepEqual(apps.command_center, { role: "owner", derived: true })
  assert.equal(decide("indexedIntrospectionUser", { ...evidence, canonical_owner: true }), "")
  assert.equal(decide("indexedIntrospectionUser", { ...evidence, canonical_owner: true, owner_present: true,
    indexed_active: 0, saved_active: false }), "canonical-owner")
})

test("the trust registry shared with Python matches the Blasto policy", () => {
  const { allows, decide } = api
  for (const metric of trust.metrics) assert.ok(allows("trustMetrics", { [metric]: 1 }), metric)
  assert.equal(allows("trustMetrics", { other: 1 }), false)
  for (const surface of trust.surfaces) assert.equal(decide("trustSurface", [surface]), surface)
  assert.equal(decide("trustSurface", ["other"]), "api")
  for (const field of trust.context) assert.equal(allows("trustContext", { [field]: "-" }), false, field)
  for (const tier of Object.keys(trust.actions)) assert.equal(decide("trustTier", { floor: tier }), tier)
  assert.equal(decide("trustTier", {}), "high_risk")
  assert.equal(decide("trustTier", { floor: "high_risk", requested: "read" }), "high_risk")
})

test("evidence keeps types, sizes and escapes, and refuses what a policy cannot read", () => {
  const read = (value) => JSON.parse(api.facts(value))
  assert.deepEqual(read({ a: "x:y", "b/c~d": [1, 1.5, true, null, undefined], e: undefined, f: -0, g: NaN, h: "\ud800", i: "é😀" }), {
    "": "o7", "/a": "s3:x:y", "/b~1c~0d": "a5", "/b~1c~0d/0": "i1", "/b~1c~0d/1": "n1.5", "/b~1c~0d/2": "t", "/b~1c~0d/3": "z",
    "/b~1c~0d/4": "z", "/f": "i0", "/g": "x", "/h": "S1:\ufffd", "/i": "s3:é😀",
  })
  assert.deepEqual(read(Array(257).fill(1)), { "": "A257" })
  assert.deepEqual(read("x".repeat(20001)), { "": "l20001:" })
  assert.deepEqual(read(JSON.parse('{"__proto__":"x"}')), { "": "o1", "/__proto__": "s1:x" })
  assert.throws(() => api.facts(Array.from({ length: 5 }, () => Array(250).fill(1))), /Invalid request/)
  assert.deepEqual(api.textKinds(["a", "", "b", 5]), ["text", "empty", "other"])
  assert.equal(api.urlFacts("x"), null)
  assert.equal(api.urlFacts("https://u:p@a.co/x").credentials, true)
})

test("a policy that cannot run never allows anything", (t) => {
  const Original = WebAssembly.Instance
  WebAssembly.Instance = class extends Original { constructor() { super(...arguments); throw new WebAssembly.RuntimeError("boom") } }
  t.after(() => { WebAssembly.Instance = Original })
  for (const ask of [() => api.allows("ssoClaims", {}), () => api.holds("mfaCounter", ""), () => api.verdict("trustCaps", []), () => api.decide("trustTier", {})])
    assert.throws(ask, (error) => api.isBlastoRuntimeError(error))
})
