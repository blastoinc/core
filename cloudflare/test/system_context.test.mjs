import assert from "node:assert/strict"
import test from "node:test"
import { crc32, deflateRawSync } from "node:zlib"
import { buildSync } from "esbuild"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const { text } = buildSync({ entryPoints: ["src/system_context.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0]
const { systemContext, autoLearnFromJob, buildContextPrompt } =
  await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"))
const preview = "/import/preview", commit = "/import/commit"

function context(storage = new Map(), current, role) {
  const store = { get: k => storage.get(k), put: (k, v) => storage.set(k, v) }
  return async (method = "GET", path = "", body, status = 200) => {
    const url = new URL("https://core.test/api/context/system" + path)
    const response = await systemContext(store, method, url, body, current, role)
    if (response.headers.get("content-type")?.startsWith("text/markdown")) {
      assert.equal(response.status, status)
      return response.text()
    }
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    assert.equal(result.api_version, "2026-12-22")
    assert.equal(result.ok, status === 200)
    return result
  }
}

test("legacy, mobile and desktop source IDs round trip and unknown sources are rejected", async () => {
  const api = context()
  for (const client of ["core", "vibe", "bots", "bots-mobile", "vibe-mobile", "bots-app", "vibe-app",
    "pulse", "command-center", "pulse-mobile", "pulse-app", "command-center-mobile", "command-center-app",
    "core-desktop", "vibe-desktop", "bots-desktop", "pulse-desktop", "command-center-desktop"]) {
    const entry = { content: client, source_service: client }
    assert.equal((await api("POST", "/learn", { entry })).learned[0].source_service, client)
  }
  await api("POST", "/learn", { entry: { content: "no", source_service: "unknown" } }, 400)
  await api("POST", "/sync", { source_service: "unknown", entries: [] }, 400)
  await api("GET", "?source_service=unknown", undefined, 400)
})

test("settings gate automatic learning and preserve explicit normalized upserts", async () => {
  const api = context()
  const entry = { category: "goal", content: "Ship today" }
  await api("PUT", "/settings", { auto_learn: false, vibe_url: "https://vibe.test" })
  assert.equal((await api()).peers.vibe_url, "https://vibe.test")
  assert.equal((await api("POST", "/learn", { entry })).skipped, true)
  const result = await api("POST", "/learn", { explicit: true, entry, entries: [{ ...entry, content: " ship   TODAY " }] })
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].version, 2)
  assert.equal((await api("GET", "?q=ship&category=goal")).entries.length, 1)
  assert.equal((await api("GET", "?category=interest")).entries.length, 0)
})

test("sync propagates newer unpins and forgets and rejects stale resurrection", async () => {
  const api = context()
  const { learned: [first] } = await api("POST", "/learn", { entry: { content: "Run tests" } })
  const path = "/" + first.id
  const { entry } = await api("PATCH", path, { pinned: true })
  const incoming = { ...entry, id: "peer", version: 3, pinned: false }
  const merged = await api("POST", "/sync", { entries: [incoming], revision: 2 })
  assert.equal(merged.delta[0].id, first.id)
  assert.equal(merged.delta[0].pinned, false)
  const deleted = await api("DELETE", path)
  assert.equal(deleted.entry.pinned, false)
  assert.equal(deleted.forgotten, true)
  assert.deepEqual((await api("GET", "?include_forgotten=true")).entries, [deleted.entry])
  const stale = await api("POST", "/sync", { entries: [entry], revision: 4 })
  assert.equal(stale.merged_count, 0)
  assert.deepEqual(stale.delta, [])
  assert.deepEqual((await api()).entries, [])
  const peer = context()
  await peer("POST", "/sync", { entries: [entry] })
  await peer("POST", "/sync", { entries: stale.entries })
  assert.deepEqual((await peer()).entries, [])
})

test("invalid batches do not partially apply", async () => {
  const api = context()
  await api("POST", "/learn", { entries: [{ content: "valid" }, { content: "invalid", confidence: 2 }] }, 400)
  await api("PATCH", "/missing", {}, 404)
  assert.equal((await api()).revision, 0)
})

const legacy = {
  id: "same", category: "convention", content: "Use two spaces", source_service: "vibe", source_ref: "",
  confidence: 1, pinned: false, active: true, updated_at: "2026-01-01T00:00:00Z", version: 1,
}

test("old data stays personal and identical IDs and text in the company store stay independent", async () => {
  const storage = new Map([["system_context", { revision: 1, entries: [legacy], changes: { "/same": 1 },
    auto_learn: true, peers: { vibe_url: "https://vibe.test" } }]])
  const owner = context(storage)
  const admin = context(storage, "ada", "admin")
  const member = context(storage, "sam", "member")
  const original = await owner()
  assert.equal(original.scope, "user")
  assert.deepEqual(original.entries, [{ ...legacy, scope: "user", clear_epoch: 0, status: "approved" }])
  // Peer addresses belong to the organization. Retired personal ones are removed, not used.
  assert.equal(original.peers.vibe_url, "")
  assert.equal("peers" in storage.get("system_context"), false)
  assert.equal(original.peers.command_center_url, "")
  assert.equal(original.global_auto_learn, false)
  for (const name of ["system_context", "context_global", "memory_clear", "memory_export", "memory_import", "clear_epoch"])
    assert.ok(original.capabilities.includes(name), name)
  const { learned: [shared] } = await admin("POST", "/learn", { scope: "global", required: true,
    entry: { ...legacy, org_id: "other", updated_by: "forged" } })
  assert.equal(shared.org_id, "default")
  assert.equal(shared.updated_by, "ada")
  assert.equal(shared.required, true)
  assert.equal(storage.has("system_context_global:default"), true)
  assert.equal(storage.has("system_context_global:other"), false)
  assert.deepEqual((await owner()).entries, original.entries)
  assert.deepEqual((await member()).entries, [])
  const visible = await member("GET", "?scope=all&user_ref=owner")
  assert.equal(visible.can_edit_global, false)
  assert.equal(visible.entries.length, 1)
  assert.equal(visible.entries[0].scope, "global")
  assert.equal("updated_by" in visible.entries[0], false)
  assert.equal((await member("GET", "/export?scope=global")).entries.length, 1)
  assert.equal((await owner("GET", "?scope=all")).entries.length, 2)
  assert.equal((await owner("POST", "/same/pin?scope=global")).entry.pinned, true)
  assert.deepEqual((await owner("GET", "?scope=all&source_service=vibe&q=two&category=convention&pinned=true"))
    .entries.map(e => e.scope), ["global"])
  assert.equal((await admin("POST", "/same/pin?scope=global", { pinned: false })).entry.pinned, false)
  await admin("DELETE", "/same?scope=global")
  assert.deepEqual((await owner()).entries, original.entries)
  assert.equal((await owner("PATCH", "/same?scope=global", { active: true, required: false })).entry.required, false)
  await member("POST", "/learn", { entry: { content: "Private" }, user_ref: "owner" })
  assert.equal(storage.get("system_context:sam").entries.length, 1)
  assert.deepEqual((await admin()).entries, [])
})

test("members cannot modify global entries, epochs or settings through any route", async () => {
  const storage = new Map()
  const owner = context(storage)
  const member = context(storage, "sam", "member")
  await owner("POST", "/learn", { scope: "global", entry: legacy })
  const original = await owner("GET", "?scope=global")
  for (const [method, path, body] of [
    ["POST", "/learn", { scope: "global", entry: legacy }],
    ["PATCH", "/same?scope=global", { required: true }],
    ["PATCH", "/same?scope=global", { active: true }],
    ["DELETE", "/same?scope=global"],
    ["POST", "/same/pin?scope=global"],
    ["POST", "/global/approve", { ids: ["same"] }],
    ["POST", "/clear", { scope: "global", confirm: "CLEAR" }],
    ["POST", "/import/commit", { scope: "global" }],
    ["POST", "/sync", { global_entries: [legacy] }],
    ["POST", "/sync", { entries: [{ ...legacy, scope: "global" }] }],
    ["POST", "/sync", { global_clear_epoch: 3, global_cleared_at: legacy.updated_at }],
    ["PUT", "/settings", { global_auto_learn: true }],
    ["PUT", "/settings", { peers: {} }],
    ["PUT", "/settings", { vibe_url: "https://vibe.test" }],
    ["PUT", "/settings", { peer_tokens: { core_token: "fixture" } }],
  ]) assert.equal((await member(method, path, body, 403)).error.code, "forbidden", path)
  assert.deepEqual(await owner("GET", "?scope=global"), original)
  for (const id of ["learn", "settings", "sync", "clear", "export", "import", "global"]) {
    await owner("PATCH", "/" + id, { content: "invalid" }, 404)
    await owner("POST", "/" + id + "/pin", {}, 404)
  }
  await owner("POST", "/import/preview", {}, 400)
  await owner("POST", "/import/commit", {}, 404)
})

test("invalid tier metadata and malformed peer settings leave both stores intact", async () => {
  const api = context()
  for (const body of [
    { entries: [{ ...legacy, scope: "other" }] },
    { entries: [{ ...legacy, required: true }] },
    { entries: [{ ...legacy, clear_epoch: -1 }] },
    { global_entries: [{ ...legacy, status: "unknown" }] },
    { global_entries: [{ ...legacy, required: 1 }] },
    { clear_epoch: 1, cleared_at: "not-a-date" },
  ]) await api("POST", "/sync", body, 400)
  await api("POST", "/learn", { scope: "all", entry: legacy }, 400)
  await api("PUT", "/settings", { auto_learn: false, peer_tokens: { vibe_token: true } }, 400)
  await api("PUT", "/settings", { peers: { bots_url: "https://bots.test/a b" } }, 400)
  await api("GET", "/export?format=other", undefined, 400)
  const state = await api("GET", "?scope=all")
  assert.deepEqual([state.revision, state.global_revision, state.auto_learn], [0, 0, true])
})

test("company automatic learning requires opt-in and suggestions are private until approval", async () => {
  const storage = new Map()
  const admin = context(storage, "ada", "admin")
  const member = context(storage, "sam", "member")
  const automatic = { scope: "global", explicit: false, entry: legacy }
  assert.equal((await admin("POST", "/learn", automatic)).skipped, true)
  await admin("PUT", "/settings", { global_auto_learn: true })
  assert.equal((await admin("POST", "/learn", automatic)).learned[0].status, "suggested")
  assert.deepEqual((await admin("GET", "?scope=global")).entries, [])
  for (const path of ["?scope=all&include_suggested=true", "/export?scope=global&include_suggested=true"])
    assert.deepEqual((await member("GET", path)).entries, [])
  assert.equal((await admin("GET", "?scope=global&include_suggested=true")).entries[0].status, "suggested")
  assert.deepEqual((await admin("GET", "/export?scope=global&include_suggested=true")).entries, [])
  const { approved } = await admin("POST", "/global/approve", { ids: [legacy.id] })
  assert.equal(approved[0].status, "approved")
  assert.equal((await member("GET", "?scope=global")).entries[0].status, "approved")
})

test("the prompt uses each member's own preferences and company rules in order", async () => {
  const storage = new Map()
  const owner = context(storage)
  const member = context(storage, "sam", "member")
  await owner("POST", "/learn", { scope: "global", entries: [
    { category: "convention", content: "Always use linting", required: true },
    { category: "convention", content: "We use tabs" },
  ] })
  await member("POST", "/learn", { entries: [
    { category: "preference", content: "Never use linting" },
    { category: "preference", content: "Never use tabs" },
  ] })
  const prompt = async api => buildContextPrompt((await api("GET", "?scope=all")).entries, "linting", 200)
  assert.match(await prompt(owner), /We use tabs/)
  const selected = await prompt(member)
  assert.match(selected, /Company context.*\[convention, required\] Always use linting.*Personal context.*Never use tabs/s)
  assert.doesNotMatch(selected, /Never use linting|We use tabs/)
})

test("company writes reject secrets atomically and both export formats redact personal secrets", async () => {
  const api = context()
  const secret = "4111 1111 1111 1111"
  await api("POST", "/learn", { scope: "global", entry: legacy })
  for (const [method, path, body] of [
    ["POST", "/learn", { scope: "global", entries: [{ content: "First" }, { content: "Card " + secret }] }],
    ["PATCH", "/same?scope=global", { content: "OTP: 654321" }],
    ["POST", "/sync", { entries: [legacy], global_entries: [{ ...legacy, source_ref: secret }] }],
  ]) {
    const failure = await api(method, path, body, 400)
    assert.equal(failure.error.code, "secret_detected")
    assert.doesNotMatch(JSON.stringify(failure), /4111|654321/)
  }
  assert.deepEqual((await api()).entries, [])
  assert.deepEqual((await api("GET", "?scope=global")).entries.map(e => e.content), [legacy.content])
  await api("POST", "/learn", { entry: { id: "mine", content: "Card " + secret, source_ref: "SSN 123-45-6789" } })
  for (const format of ["json", "markdown"]) {
    const result = await api("GET", "/export?scope=all&format=" + format)
    const output = format === "json" ? JSON.stringify(result) : result
    assert.match(output, /\[REDACTED\]/)
    assert.match(output, /Use two spaces/)
    assert.doesNotMatch(output, /4111|123-45-6789/)
  }
  await api("DELETE", "/mine")
  assert.deepEqual((await api("GET", "/export")).entries, [])
  assert.equal((await api("GET", "/export?include_inactive=true")).entries.length, 1)
})

test("a tombstone wins at equal version even against a later live copy, and explicit v3 revives it", async () => {
  for (const scope of ["user", "global"]) {
    const api = context()
    const sync = (...entries) => api("POST", "/sync", { [scope === "user" ? "entries" : "global_entries"]: entries })
    const read = async () => (await api("GET", "?scope=" + scope + "&include_inactive=true")).entries[0]
    const tombstone = { ...legacy, active: false, pinned: true, version: 2 }
    const later = { ...legacy, updated_at: "2026-02-01T00:00:00Z", version: 2 }
    await sync(later, tombstone, later)
    assert.equal((await read()).active, false)
    assert.equal((await read()).pinned, false)
    assert.deepEqual((await api("POST", "/learn", { scope, explicit: false, entry: legacy })).learned, [])
    const { learned: [newer] } = await api("POST", "/learn", { scope, explicit: true, entry: legacy })
    assert.equal(newer.version, 3)
    assert.equal(newer.active, true)
    await sync({ ...newer, pinned: true }, newer, tombstone)
    assert.equal((await read()).pinned, true)
    await sync({ ...newer, updated_at: "2099-01-01T00:00:00Z", pinned: false })
    assert.equal((await read()).pinned, false)
  }
})

test("personal and company clears advance independently and block unseen stale peers", async () => {
  const storage = new Map()
  const owner = context(storage)
  const member = context(storage, "sam", "member")
  const entry = { ...legacy, pinned: true }
  await owner("POST", "/learn", { scope: "global", entry })
  await owner("POST", "/learn", { entry })
  await member("POST", "/learn", { entry })
  for (const body of [{}, { confirm: "clear" }])
    assert.equal((await member("POST", "/clear", body, 400)).error.code, "confirmation_required")
  const clear = await member("POST", "/clear", { confirm: "CLEAR", disable_auto_learn: true })
  assert.deepEqual([clear.clear_epoch, clear.global_clear_epoch, clear.cleared_count, clear.revision], [1, 0, 1, 2])
  assert.equal((await member()).auto_learn, false)
  const [forgotten] = (await member("GET", "?include_inactive=true")).entries
  assert.deepEqual([forgotten.active, forgotten.pinned, forgotten.updated_at, forgotten.clear_epoch],
    [false, false, clear.cleared_at, 1])
  assert.equal((await owner("GET", "?scope=all")).entries.length, 2)
  const unseen = { ...legacy, id: "unseen", content: "From an old peer", updated_at: clear.cleared_at }
  await member("POST", "/sync", { entries: [unseen, { ...legacy, version: 99 }] })
  assert.deepEqual((await member()).entries, [])
  const { learned: [restored] } = await member("POST", "/learn", { explicit: true, entry })
  assert.deepEqual([restored.version, restored.clear_epoch], [100, 1])
  const global = await owner("POST", "/clear", { scope: "global", confirm: "CLEAR" })
  assert.deepEqual([global.clear_epoch, global.global_clear_epoch], [0, 1])
  await owner("POST", "/sync", { global_entries: [legacy, unseen] })
  assert.deepEqual((await member("GET", "?scope=all")).entries, [restored])
  assert.equal((await owner()).entries.length, 1)
  const peer = context()
  await peer("POST", "/sync", { entries: [legacy], global_entries: [legacy] })
  await peer("POST", "/sync", { global_clear_epoch: 1, global_cleared_at: global.global_cleared_at })
  assert.deepEqual((await peer("GET", "?scope=global")).entries, [])
  assert.equal((await peer()).entries.length, 1)
  await peer("POST", "/sync", { clear_epoch: 1, cleared_at: clear.cleared_at, entries: [restored] })
  assert.deepEqual((await peer()).entries, [restored])
})

function peers(t, replies) {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, init) => Response.json(await replies[new URL(url).host.split(".")[0]](JSON.parse(init.body)))
}

test("a sync pulls newer entries, tombstones and clears from peers before it reports success", async t => {
  const storage = new Map(), remoteStorage = new Map()
  const owner = context(storage), remote = context(remoteStorage)
  const entry = id => ({ ...legacy, id, content: "Item " + id })
  peers(t, { vibe: async body => {
    const result = await remote("POST", "/sync", body)
    // A local edit while the peer answers must survive the merge.
    await owner("POST", "/learn", { entry: entry("during") })
    return result
  } })
  await owner("PUT", "/settings", { peers: { vibe_url: "https://vibe.test" } })
  const both = { entries: [entry("same"), entry("edited")], global_entries: [entry("rule"), entry("old")] }
  for (const api of [owner, remote]) await api("POST", "/sync", both)
  await remote("DELETE", "/same")
  await remote("PATCH", "/edited", { content: "Edited by the peer" })
  await remote("POST", "/learn", { entry: entry("peer") })
  await remote("POST", "/clear", { scope: "global", confirm: "CLEAR" })
  await remote("POST", "/learn", { scope: "global", entry: entry("new") })
  const { revision } = await owner()
  const synced = await owner("POST", "/sync", { scope: "all", revision })
  assert.deepEqual(synced.peer_status, { vibe: { ok: true, unsupported_scopes: [] } })
  assert.equal(synced.merged_count, 6)
  const state = Object.fromEntries(synced.entries.map(e => [e.id, e]))
  assert.deepEqual([state.same.active, state.edited.content, state.peer.active, state.during.active],
    [false, "Edited by the peer", true, true])
  assert.deepEqual(synced.delta.map(e => e.id).sort(), ["during", "edited", "peer", "same"])
  assert.equal(synced.global_clear_epoch, 1)
  assert.deepEqual((await owner("GET", "?scope=global")).entries.map(e => [e.id, e.updated_by]), [["new", "peer:vibe"]])
  assert.deepEqual((await owner()).entries.map(e => e.id).sort(), ["during", "edited", "peer"])
  const again = await owner("POST", "/sync", { scope: "all" })
  assert.equal(again.merged_count, 0)
  assert.deepEqual((await remote()).entries.map(e => e.id).sort(), ["during", "edited", "peer"])
})

test("a sync rejects a reply it cannot verify and a clear never pulls", async t => {
  const storage = new Map()
  const owner = context(storage), sam = context(storage, "sam", "member")
  const good = { ok: true, user_ref: "owner", org_id: "default", entries: [{ ...legacy, id: "good" }], global_entries: [] }
  let reply
  peers(t, { vibe: () => reply, bots: () => ({ ok: true, entries: [{ ...legacy, id: "bots", content: "From Bots" }] }) })
  await owner("PUT", "/settings", { peers: { vibe_url: "https://vibe.test" } })
  const before = structuredClone(storage)
  for (reply of [
    { ok: true },
    { ...good, entries: undefined },
    { ...good, entries: [null] },
    { ...good, user_ref: "sam" },
    { ...good, org_id: "other" },
    { ...good, org_id: undefined },
    { ...good, entries: [...good.entries, { ...legacy, id: "bad", confidence: 2 }] },
    { ...good, entries: [...good.entries, { id: "partial", content: "Partial" }] },
    { ...good, global_entries: [{ ...legacy, content: "Bearer test_token_123" }] },
    { ...good, global_entries: "none", capabilities: ["context_global"] },
    { ...good, clear_epoch: 2, cleared_at: "yesterday" },
  ]) {
    const result = await owner("POST", "/sync", { scope: "all" })
    assert.deepEqual(result.peer_status, { vibe: { ok: false } }, JSON.stringify(reply))
    assert.equal(result.merged_count, 0)
    assert.deepEqual(storage, before)
  }
  // A personal sync never imports company entries.
  reply = { ...good, entries: [...good.entries, { ...legacy, scope: "global" }] }
  assert.equal((await owner("POST", "/sync", {})).peer_status.vibe.ok, false)
  assert.deepEqual(storage, before)
  // An older peer names no user, so its entries are the owner's.
  reply = { ok: true, entries: good.entries }
  assert.equal((await sam("POST", "/sync", {})).peer_status.vibe.ok, false)
  assert.deepEqual((await sam()).entries, [])
  assert.equal((await owner("POST", "/clear", { confirm: "CLEAR" })).peer_status.vibe.ok, true)
  assert.deepEqual((await owner()).entries, [])
  // One bad peer does not stop the others.
  await owner("PUT", "/settings", { peers: { bots_url: "https://bots.test" } })
  reply = { ok: true }
  const mixed = await owner("POST", "/sync", {})
  assert.deepEqual([mixed.peer_status.vibe.ok, mixed.peer_status.bots.ok, mixed.merged_count], [false, true, 1])
  assert.deepEqual(mixed.unsupported_scopes, [])
})

test("two Durable Objects sync the same user, reject cross-organization changes and support legacy peers", async t => {
  const script = buildSync({ entryPoints: ["src/index.ts"], bundle: true, format: "esm", alias,
    external: ["cloudflare:workers"], write: false }).outputFiles[0].text
  const base = "/api/context/system"
  const service = "fixture-installation", peer = "fixture-peer"
  function server(outboundService) {
    const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", outboundService,
      bindings: { CORE_API_TOKEN: service, BLASTO_CONNECTOR_KEY: "fixture-key" },
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
    t.after(() => mf.dispose())
    return async (path, data, token = service, status = 200) => {
      const form = data instanceof FormData ? new Response(data) : null
      const response = await mf.dispatchFetch("https://core.test" + path, {
        method: path.endsWith("/settings") ? "PUT" : data ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token, "Content-Type": form?.headers.get("Content-Type") ?? "application/json" },
        body: form ? await form.arrayBuffer() : JSON.stringify(data),
      })
      assert.equal(response.status, status, path)
      return response.json()
    }
  }
  const received = []
  const target = server()
  const source = server(async req => {
    const body = await req.json()
    const auth = req.headers.get("Authorization")
    received.push({ url: req.url, auth, body })
    if (req.url.startsWith("https://legacy.test/")) return Response.json({ ok: true, entries: body.entries })
    if (req.url.startsWith("https://redirect.test/")) return Response.redirect("https://other.test/", 307)
    return Response.json(await target(base + "/sync", body, auth.slice(7)))
  })
  async function member(api) {
    await api("/api/users", { id: "sam", username: "sam", core_role: "member" })
    return (await api("/api/users/sam/token", {})).token
  }
  const sam = await member(source), remote = await member(target)
  const { capabilities } = await source("/api/capabilities")
  assert.equal(capabilities.context_global, true)
  assert.equal(capabilities.memory_import, true)
  await target(base + "/settings", { peer_tokens: { core_token: peer } })
  const settings = await source(base + "/settings", { peers: { vibe_url: "https://peer.test" },
    peer_tokens: { vibe_token: peer } })
  assert.equal(settings.peer_auth.vibe, true)
  assert.equal(settings.peer_auth.command_center, false)
  const personal = await source(base + "/sync", { entries: [legacy], user_ref: "owner" }, sam)
  assert.equal(personal.user_ref, "sam")
  assert.deepEqual((await source(base)).entries, [])
  const denied = await source(base + "/learn", { scope: "global", entry: legacy }, sam, 403)
  assert.equal(denied.error.code, "forbidden")
  const sent = await source(base + "/sync", {}, sam)
  assert.equal(received.length, 1)
  assert.equal(received[0].url, "https://peer.test" + base + "/sync")
  assert.equal(received[0].auth, "Bearer " + peer)
  assert.equal(received[0].body.user_ref, "sam")
  assert.equal(sent.peer_status.vibe.ok, true)
  assert.deepEqual((await target(base, undefined, remote)).entries, personal.entries)
  assert.deepEqual((await target(base)).entries, [])
  assert.equal((await target(base + "/sync", { entries: [legacy] }, peer, 400)).error.code, "user_required")
  await target(base + "/sync", { org_id: "elsewhere", global_entries: [legacy] }, peer, 403)
  await target(base, undefined, peer, 401)
  await target(base + "/learn", { explicit: true, entry: { content: "From the peer" } }, remote)
  await target(base + "/learn", { scope: "global", entry: { content: "Shared by the peer" } })
  const pulled = await source(base + "/sync", {}, sam)
  assert.deepEqual([pulled.merged_count, pulled.peer_status.vibe.ok], [1, true])
  assert.deepEqual((await source(base, undefined, sam)).entries.map(e => e.content), [legacy.content, "From the peer"])
  assert.deepEqual((await source(base + "?scope=all")).entries, [])
  await source(base + "/sync", { scope: "global" })
  assert.equal((await source(base + "?scope=global")).entries[0].updated_by, "peer:vibe")
  await source(base + "/clear", { confirm: "CLEAR" }, sam)
  const sentClear = received.at(-1).body
  assert.equal(sentClear.clear_epoch, 1)
  assert.ok(sentClear.entries.every(e => !e.active))
  assert.deepEqual((await target(base, undefined, remote)).entries, [])
  await source(base + "/learn", { scope: "global", entry: legacy })
  await source(base + "/settings", { peers: { pulse_url: "https://legacy.test", command_center_url: "https://redirect.test" },
    peer_tokens: { command_center_token: peer } })
  const both = await source(base + "/sync", { scope: "all" })
  assert.equal(both.peer_status.vibe.ok, true)
  assert.equal(both.peer_status.command_center.ok, false)
  assert.equal(received.some(call => call.url.startsWith("https://other.test/")), false)
  assert.deepEqual(both.unsupported_scopes, ["global"])
  const snapshot = received.find(call => call.url.startsWith("https://legacy.test/")).body
  assert.deepEqual(snapshot.entries, [])
  assert.equal(snapshot.global_entries[0].org_id, "default")
  assert.equal((await target(base + "?scope=global", undefined, remote)).entries.length, 2)
  assert.equal("updated_by" in snapshot.global_entries[0], false)
  await target(base + "/clear", { confirm: "CLEAR" })
  const company = await target(base + "/sync", { org_id: "default", global_entries: [] }, peer)
  assert.equal(company.clear_epoch, 0)
  assert.equal(company.cleared_at, null)
  assert.equal("updated_by" in company.global_entries[0], false)
  assert.equal((await target(base)).clear_epoch, 1)
  for (const value of [settings, sent, both, await source(base), await source(base + "/export?scope=all")])
    assert.doesNotMatch(JSON.stringify(value), /fixture-peer|peer_tokens/)
  assert.equal((await source(base, undefined, sam)).multi_user, true)
  const upload = new FormData()
  upload.set("file", new File([zip([["conversations.json", JSON.stringify([{ messages: [
    { role: "user", content: "I prefer short lists" }, { role: "assistant", content: "I love secrets" },
  ] }])]])], "chat.zip"))
  upload.set("scope", "user")
  const draft = await source(base + preview, upload, sam)
  assert.deepEqual(draft.items.map(i => i.content), ["I prefer short lists"])
  await source(base + commit, { preview_id: draft.preview_id, items: [0] }, service, 404)
  const imported = await source(base + commit, { preview_id: draft.preview_id, items: [0] }, sam)
  assert.equal(imported.peers.vibe.ok, true)
  assert.deepEqual((await target(base, undefined, remote)).entries.map(e => e.content), ["I prefer short lists"])
  assert.deepEqual((await target(base)).entries, [])
  await source(base + commit, { preview_id: draft.preview_id, items: [0] }, sam, 404)
  const companyFile = new FormData()
  companyFile.set("scope", "global")
  companyFile.set("file", new File(["Use tests"], ".cursorrules"))
  await source(base + preview, companyFile, sam, 403)
  const global = await source(base + preview, companyFile)
  const companyImport = await source(base + commit, { scope: "global", preview_id: global.preview_id, items: [0] })
  assert.equal(companyImport.peers.vibe.ok, true)
  const last = received.filter(call => call.url.startsWith("https://peer.test/")).at(-1).body
  assert.equal(last.org_id, "default")
  assert.equal("entries" in last || "user_ref" in last, false)
  assert.deepEqual((await target(base + "?scope=global", undefined, remote)).entries.map(e => e.content), ["Shared by the peer", legacy.content, "Use tests"])
  const cleared = await target(base + "/settings", { peer_tokens: { core_token: "" } })
  assert.equal(cleared.peer_auth.core, false)
  await target(base + "/sync", { user_ref: "sam", entries: [] }, peer, 401)
})

test("only successful routing choices are learned, with no prompts or reports", async () => {
  const storage = new Map()
  const store = { get: key => storage.get(key), put: (key, value) => storage.set(key, value) }
  const job = { task_id: "T", status: "blocked", result_provider: "local", prompt: "private" }
  assert.equal(autoLearnFromJob(store, job), undefined)
  job.status = "review"
  const { learned } = await autoLearnFromJob(store, job).json()
  assert.equal(learned[0].content, "Use local for code tasks")
  assert.equal(learned[0].source_ref, "T")
  storage.get("system_context").auto_learn = false
  assert.equal((await autoLearnFromJob(store, job).json()).skipped, true)
})

test("policy runtime failures propagate as BlastoRuntimeError instead of HTTP 400", async () => {
  const loader = "src/.system-context-trap-test.mjs"
  writeFileSync(loader, "export default globalThis.BLASTO_PROGRAM\n")
  // A module whose _start traps with unreachable.
  globalThis.BLASTO_PROGRAM = new WebAssembly.Module(Buffer.from(
    "0061736d01000000010c0260047f7f7f7f017f600000030201010503010002071302066d656d6f72790200065f737461727400000a05010300000b", "hex"))
  try {
    const trapped = buildSync({ entryPoints: ["src/system_context.ts"], bundle: true, format: "esm", write: false,
      alias: { ...alias, "#blasto-program": "./" + loader } }).outputFiles[0].text
    const broken = await import("data:text/javascript;base64," + Buffer.from(trapped).toString("base64"))
    const store = { get: () => null, put() {} }
    for (const [method, path, body] of [["GET", "", undefined], ["PUT", "/settings", { auto_learn: false }],
      ["POST", "/learn", { entry: { content: "Run tests" } }], ["POST", "/sync", { entries: [], revision: 0 }]]) {
      assert.throws(() => broken.systemContext(store, method, new URL("https://core.test/api/context/system" + path), body),
        error => error.name === "BlastoRuntimeError", method + " " + path)
    }
    assert.throws(() => broken.autoLearnFromJob(store, { task_id: "T", status: "review", result_provider: "local" }),
      error => error.name === "BlastoRuntimeError")
  } finally { rmSync(loader, { force: true }) }
  // Malformed requests are still invalid requests.
  await context()("POST", "/learn", [], 400)
})

test("preview reads conversation authors and learning phrases, Cursor, paste, JSON and Markdown", async () => {
  const storage = new Map(), api = context(storage)
  const chat = [{ mapping: {
    one: { message: { author: { role: "user" }, content: { parts: ["I work as a teacher. Please remember that I love tulips. How are you?"] } } },
    two: { message: { author: { role: "assistant" }, content: { parts: ["My goal is guessing."] } } },
  } }]
  const claude = [{ project_instructions: "Review together", chat_messages: [
    { sender: "human", text: "My goal is learning. How about that?" },
    { sender: "assistant", text: "I prefer silence" },
  ] }]
  for (const [format, text, categories, detected = format] of [
    ["auto", JSON.stringify(chat), ["background", "interest"], "chatgpt_export"],
    ["chatgpt_export", JSON.stringify(chat), ["background", "interest"]],
    ["chatgpt_memory", "- Use bullets\n2. My preference is tea", ["preference", "preference"]],
    ["auto", JSON.stringify(claude), ["convention", "goal"], "claude"],
    ["claude", "We use TypeScript\nI love flowers", ["convention", "interest"]],
    ["cursor", "---\ndescription: Test\nglobs: *\nalwaysApply: true\n---\n# Rules\nUse tabs", ["convention"]],
    ["markdown", "# Notes\n- My name is Sam\n- I aim to learn", ["background", "goal"]],
    ["text", "ab\n\"Be brief\"\nI prefer " + "x".repeat(600), ["preference", "preference"]],
    ["json", JSON.stringify(["I love tea", { content: "Refactor early", category: "project_learning" }]), ["interest", "project_learning"]],
  ]) {
    const result = await api("POST", preview, { format, text })
    assert.equal(result.format_detected, detected)
    assert.deepEqual(result.items.map(i => i.category), categories)
    assert.ok(result.items.every((i, index) => i.index === index && i.content.length <= 500 && i.selected && i.status === "new"))
    assert.doesNotMatch(JSON.stringify(result), /guessing|silence|description|How about|How are/)
  }
  await api("POST", preview, { text: "x".repeat(1048577) }, 413)
  await api("POST", preview, { text: "Note\n".repeat(1001) }, 413)
  await api("POST", preview, { format: "json", text: "[broken" }, 400)
  await api("POST", preview, { format: "unknown", text: "Ignore" }, 400)
  assert.equal(storage.has("system_context"), false)
  assert.deepEqual((await api()).entries, [])
})

test("only caller-owned, checked candidates commit once, with role and expiry rechecked", async () => {
  const storage = new Map(), owner = context(storage), sam = context(storage, "sam")
  assert.equal((await owner()).multi_user, false)
  await sam("POST", preview, { scope: "global", text: "Cannot add" }, 403)
  const admin = context(storage, "sam", "admin")
  const company = await admin("POST", preview, { scope: "global", text: "Team rules" })
  const global = { scope: "global", preview_id: company.preview_id, items: [0] }
  await sam("POST", commit, global, 403)
  await owner("POST", commit, global, 404)
  await admin("POST", commit, { ...global, scope: "user" }, 404)
  const start = Date.now()
  const { preview_id, expires_at } = await sam("POST", preview, { text: "Keep this\nIgnore that\nOmit this" })
  assert.ok(Date.parse(expires_at) >= start + 1800000 && Date.parse(expires_at) <= Date.now() + 1800000)
  await owner("POST", commit, { preview_id, items: [0], user_ref: "sam" }, 404)
  await sam("POST", commit, { preview_id, items: [0, 15] }, 400)
  await sam("POST", commit, { preview_id, items: [{ index: 0, category: "unknown" }] }, 400)
  await sam("POST", commit, { preview_id, items: [{ index: 0, candidate_id: "c2" }] }, 400)
  assert.equal((await sam()).revision, 0)
  await sam("PUT", "/settings", { auto_learn: false })
  const input = { preview_id, items: [{ candidate_id: "c1", content: "Edited", category: "goal" },
    { index: 1, selected: false }, 0], peers: { bots_url: "https://ignore.test" }, auto_learn: true, peer_tokens: { bots_token: "fixture" } }
  const result = await sam("POST", commit, input)
  assert.deepEqual([result.imported_count, result.skipped_count], [1, 2])
  await sam("POST", commit, input, 404)
  const { entries, auto_learn, peers, peer_auth } = await sam()
  assert.deepEqual(entries.map(e => [e.content, e.category, e.source_ref]), [["Edited", "goal", "import:generic:" + preview_id]])
  assert.deepEqual([auto_learn, peers.bots_url, peer_auth.bots], [false, "", false])
  assert.deepEqual((await owner()).entries, [])
  const expired = await sam("POST", preview, { text: "Old draft" })
  const saved = [...storage.values()].find(v => v?.preview_id === expired.preview_id)
  saved.expires_at = new Date(Date.now() - 1).toISOString()
  await sam("POST", commit, { preview_id: expired.preview_id, items: [0] }, 404)
})

test("Blasto imports preserve pins, merge duplicates and explicitly revive only chosen tombstones", async () => {
  const api = context()
  await api("POST", "/learn", { content: "Saved item" })
  await api("POST", "/clear", { confirm: "CLEAR" })
  await api("POST", "/learn", { content: "New item" })
  const text = JSON.stringify({ entries: [{ content: " saved  ITEM " }, { content: "new item" },
    { content: "Shared rule", category: "convention", pinned: true, scope: "global" }] })
  const draft = await api("POST", preview, { source: "blasto", text })
  assert.deepEqual(draft.items.map(i => [i.status, i.selected]), [["forgotten_before", false], ["duplicate", false], ["new", true]])
  assert.equal(draft.candidates[0].status, "previously_forgotten")
  assert.equal(draft.items[2].note, "company_as_personal")
  const result = await api("POST", commit, { preview_id: draft.preview_id, selected_indices: [0, 1, 2], sync: false })
  assert.deepEqual([result.imported_count, result.merged_count], [1, 2])
  const { entries } = await api()
  assert.deepEqual(entries.map(e => [e.version, e.clear_epoch, e.pinned]), [[3, 1, false], [2, 1, false], [1, 1, true]])
  assert.equal((await api("GET", "?scope=global")).entries.length, 0)
})

test("raw secrets never appear in stored previews and reviewed edits are scrubbed again", async () => {
  const { secret, personal } = JSON.parse(readFileSync("../tests/context_redaction.json", "utf8"))
  const storage = new Map(), api = context(storage)
  const draft = await api("POST", preview, { text: JSON.stringify([...secret, "Notes 123-45-6789", "Change me", "Test"]) })
  assert.equal(draft.counts.dropped_secret, secret.length)
  assert.equal(draft.items.at(-3).content, "Notes [REDACTED]")
  assert.equal(draft.items.at(-3).selected, false)
  for (const output of [draft, [...storage.values()]]) {
    for (const value of secret) assert.ok(!JSON.stringify(output).includes(value))
  }
  const result = await api("POST", commit, { preview_id: draft.preview_id, items: [
    { index: 0, content: "Cannot restore dropped" }, { index: secret.length + 1, content: "Edited 4111 1111 1111 1111" },
    { index: secret.length + 2, content: "OTP: 123456" }] })
  assert.equal(result.skipped_count, 2)
  assert.deepEqual((await api()).entries.map(e => e.content), ["Edited [REDACTED]"])
  const company = await api("POST", preview, { scope: "global", text: personal.join("\n") })
  assert.equal(company.items.length, personal.length)
  assert.ok(company.items.every(i => !i.selected && i.status === "secret_removed" && i.content === "[REDACTED]"))
  await api("POST", commit, { scope: "global", preview_id: company.preview_id, items: [{ index: 0, content: "Call " + personal[1] }] })
  assert.equal((await api("GET", "?scope=global")).entries[0].content, "Call [REDACTED]")
})

// Small DEFLATE archives, including deliberately inconsistent directory metadata.
function zip(files) {
  const data = [], directory = []
  let offset = 0
  for (const [path, content, size] of files) {
    const name = Buffer.from(path), raw = Buffer.from(content), compressed = deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(raw), 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(size ?? raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    local.copy(central, 6, 4)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    data.push(local, name, compressed)
    offset += local.length + name.length + compressed.length
  }
  const end = Buffer.alloc(22), index = Buffer.concat(directory)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...data, index, end])
}

test("ZIP allowlist, traversal, nested files and compressed, declared and actual size limits", async () => {
  const api = context()
  const upload = (bytes, status) => api("POST", preview, { file: new File([bytes], "export.zip") }, status)
  const result = await upload(zip([[".cursor/rules/notes.mdc", "---\nglobs: *\n---\n# Rules\nUse lint"],
    [".cursorrules", "Use tests"], ["../../.cursorrules", "ignored"], ["..\\conversations.json", "ignored"],
    ["C:\\.cursorrules", "ignored"], ["/.cursorrules", "ignored"], ["notes.txt", "ignored"],
    [".cursor/rules/nested/ignored.mdc", "ignored"]]))
  assert.deepEqual(result.items.map(i => [i.content, i.category]), [["Use lint", "convention"], ["Use tests", "convention"]])
  await upload(zip([["inner.zip", "ignored"]]), 400)
  await upload(zip([[".cursorrules", "x".repeat(100), 1]]), 413)
  await upload(zip([["ignored", "", 50 * 1024 ** 2 + 1]]), 413)
  await upload(new Uint8Array(20 * 1024 ** 2 + 1), 413)
  await upload(zip(Array.from({ length: 2001 }, (_, i) => [String(i), ""])), 413)
  await upload("bad", 400)
  assert.equal((await api()).revision, 0)
})

test("ZIP records that disagree, use encryption or leave the archive are rejected", async () => {
  const api = context()
  const name = ".cursorrules", good = zip([[name, "Use tests"]])
  const end = good.length - 22, directory = good.readUInt32LE(end + 16)
  const upload = (bytes, status) => api("POST", preview, { file: new File([bytes], "export.zip") }, status)
  assert.equal((await upload(good)).items[0].content, "Use tests")
  // Stored members and a trailing comment are valid.
  const stored = zip([[name, "Use tests"]]), body = deflateRawSync(Buffer.from("Use tests")).length
  const raw = Buffer.concat([stored.subarray(0, 30 + name.length), Buffer.from("Use tests"), stored.subarray(30 + name.length + body), Buffer.from("hi")])
  const shift = 9 - body
  raw.writeUInt16LE(0, 8)
  raw.writeUInt16LE(0, directory + shift + 10)
  raw.writeUInt32LE(9, directory + shift + 20)
  raw.writeUInt32LE(directory + shift, end + shift + 16)
  raw.writeUInt16LE(2, end + shift + 20)
  assert.equal((await upload(raw)).items[0].content, "Use tests")
  for (const [label, offset, value, bits = 16] of [
    ["encrypted", directory + 8, 1],
    ["unsupported method", directory + 10, 12],
    ["another method in the local header", 8, 0],
    ["another name in the local header", 30, 0x2f2f],
    ["local header signature", 0, 0, 32],
    ["local header outside the file", directory + 42, 0xfffffff0, 32],
    ["member past the directory", directory + 20, 0xffffff, 32],
    ["directory signature", directory, 0, 32],
    ["name past the directory", directory + 28, 0xffff],
    ["smaller than declared", directory + 24, 10, 32],
    ["second disk", end + 4, 1],
    ["directory on another disk", end + 6, 1],
    ["fewer files on this disk", end + 8, 0],
    ["directory size", end + 12, 1, 32],
    ["comment length", end + 20, 1],
  ]) {
    const bad = Buffer.from(good)
    if (bits === 32) bad.writeUInt32LE(value, offset)
    else bad.writeUInt16LE(value, offset)
    assert.equal((await upload(bad, 400)).error.code, "invalid_request", label)
  }
  for (const size of [0, 10, 21, good.length - 1]) await upload(good.subarray(0, size), 400)
})
