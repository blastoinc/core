import assert from "node:assert/strict"
import { licenseEnv, licenseStorage } from "./licensed.mjs"
import { createHash } from "node:crypto"
import test from "node:test"
import { build, buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"

const script = buildSync({ entryPoints: ["src/component_updates.ts"], bundle: true, alias,
  format: "esm", write: false }).outputFiles[0].text
const { ComponentUpdates, Busy, ORDER } = await import("data:text/javascript;base64," + Buffer.from(script).toString("base64"))

function fixture() {
  const configs = Object.fromEntries(ORDER.map(n => [n, {
    url: "https://example.test", current_version: "1", target_version: "2",
  }]))
  const store = {
    get() { return structuredClone(this.state) },
    put(_, value) { this.state = structuredClone(value) },
  }
  const calls = [], health = {}
  const f = { configs, store, calls, health, now: 1000 }
  const adapter = async (_, action, {component}) => {
    calls.push([component, action])
    if (action === "health") return {ok: true, version: "2", schema_version: 0,
      db_read_write: true, heartbeat: f.now, ...health[component]}
    if (action === "deploy") await f.deploy?.()
    return {ok: true, snapshot_id: "private-" + component, backward_compatible: true}
  }
  f.client = () => new ComponentUpdates(store, configs, adapter, () => f.now)
  f.post = (path, body) => f.client().handle("POST", path, body)
  f.status = () => f.client().handle("GET", "recovery/status")
  return f
}

test("ordered rollout skips unconfigured adapters before taking slots", async () => {
  const { configs, calls, status, post } = fixture()
  delete configs.worker_regular
  const result = await post("updates/rollout")
  assert.ok(result.ok)
  assert.deepEqual(calls.filter(([, a]) => a === "deploy").map(([n]) => n), Object.keys(configs))
  assert.equal(result.steps.at(-2).status, "skipped")
  assert.ok(!calls.some(([n]) => n === "worker_regular"))
  assert.ok(calls.slice(0,6).every(([, a]) => a === "snapshot"))
  const s = await status()
  assert.equal(s.components.length, 7)
  assert.equal(s.api_version, "2026-12-22")
  assert.ok(!JSON.stringify(s).includes("private-"))
})

test("an update adapter redirect is refused and never followed", async t => {
  const { configs, store } = fixture()
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(options.redirect)
    return Response.json({ ok: true, snapshot_id: "x" }, { status: 307, headers: { Location: "https://other.example" } })
  })
  const result = await new ComponentUpdates(store, configs).handle("POST", "updates/rollout")
  assert.equal(result.ok, false)
  assert.ok(calls.length && calls.every(redirect => redirect === "manual"))
})

test("migration checksums, compatibility, dry run and replay", async () => {
  const { health, calls, post, status } = fixture()
  const script = "add_title"
  const m = {version: 1, phase: "expand", script, checksum: createHash("sha256").update(script).digest("hex")}
  const rollout = migration => post("updates/rollout", {migrations: {core: [migration]}})
  for (const bad of [{checksum: "bad"}, {version: 2}, {phase: "contract"}])
    assert.equal((await rollout({...m, ...bad})).ok, false)
  assert.ok(!calls.some(([, a]) => a === "deploy"))
  health.core = {schema_version: 1}
  assert.ok((await rollout(m)).ok)
  assert.ok((await rollout(m)).ok)
  const actions = calls.map(([, a]) => a)
  assert.equal(actions.filter(a => a === "migrate").length, 1)
  assert.ok(actions.indexOf("dry-run") < actions.indexOf("migrate"))
  assert.equal((await status()).migrations.length, 1)
})

test("each failed health gate halts and restores in reverse order", async () => {
  for (const bad of [{ok: false}, {db_read_write: false}, {schema_version: 3}, {heartbeat: 900}, {version: "1"}]) {
    const {health, calls, post, status} = fixture()
    health.admin = bad
    const result = await post("updates/rollout")
    assert.equal(result.incident.component, "admin")
    assert.deepEqual(calls.slice(-2), [["admin","restore"], ["core","restore"]])
    assert.ok(!calls.some(([n,a]) => n === "bots" && a === "deploy"))
    const s = await status()
    assert.equal(s.components[0].current_version, "1")
    assert.equal(s.active, null)
  }
})

test("exclusive lease and deadline release on a hung deployment", async () => {
  const f = fixture()
  let blocked = false
  f.deploy = async () => {
    await assert.rejects(f.post("updates/rollout"), Busy)
    blocked = true
    await new Promise(() => {})
  }
  const r = await f.post("updates/rollout", {timeout_seconds: 0.15})
  assert.ok(blocked)
  assert.equal(r.incident.reason, "slot timeout")
  assert.deepEqual(f.calls.at(-1), ["core","restore"])
  assert.ok((await f.post("recovery/snapshots")).ok)
})

test("manual component and full restore use selected snapshot", async () => {
  const {post, status, calls} = fixture()
  const {snapshot_id} = await post("updates/rollout")
  await post("recovery/snapshots")
  await post("updates/rollback", {snapshot_id, component:"admin"})
  assert.deepEqual((await status()).components.slice(0,2).map(c => c.current_version), ["2","1"])
  await post("recovery/restore", {snapshot_id})
  assert.deepEqual(calls.slice(-7), [...ORDER].reverse().map(n => [n,"restore"]))
})

test("watchdog counts only recent crashes across restarts", async () => {
  const f = fixture()
  await f.post("updates/rollout")
  const crash = () => f.post("recovery/crash-report", {component:"core"})
  await crash()
  f.now += 301
  assert.equal((await crash()).safe_mode, false)
  assert.equal((await crash()).safe_mode, false)
  const result = await crash()
  assert.equal(result.safe_mode, true)
  assert.equal(result.current_version, "1")
  assert.equal((await f.status()).incidents.at(-1).reason, "crash loop")
})

test("alarm recovers an abandoned lease", async () => {
  const f = fixture()
  const {snapshot_id} = await f.post("recovery/snapshots")
  f.store.state.active = {id: "abandoned", component:"core", touched:["core"], expires:f.now-1, snapshot_id}
  await f.client().expire()
  assert.equal((await f.status()).active, null)
  assert.deepEqual(f.calls.at(-1), ["core","restore"])
})

test("failed dry run, migration, startup and failed recovery release the lease", async () => {
  for (const action of ["dry-run","migrate","deploy"]) {
    const f = fixture()
    const script = "add_title"
    const migration = {version: 1, phase: "expand", script, checksum: createHash("sha256").update(script).digest("hex")}
    const client = f.client()
    const call = client.call
    client.call = (...args) => ["restore",action].includes(args[1]) ? {ok:false} : call(...args)
    const result = await client.handle("POST","updates/rollout",{migrations:{core:[migration]}})
    assert.equal(result.incident.action, action)
    assert.deepEqual(result.incident.restore_failed, action === "dry-run" ? [] : ["core"])
    assert.equal((await f.status()).active, null)
  }
})

test("authenticated HTTP routes through the Worker and Durable Object", async () => {
  const bundle = await build({
    entryPoints: ["src/index.ts"], bundle: true,
    alias: { ...alias, "#blasto-program": new URL("../src/blasto-node.mjs", import.meta.url).href },
    external: ["file:*"], format: "esm", write: false,
    plugins: [{ name: "stub-runtime", setup(builder) {
      builder.onResolve({filter: /^cloudflare:workers$/}, args => ({path:args.path,namespace:"stub"}))
      builder.onLoad({filter: /.*/, namespace:"stub"}, () => ({
        contents: "export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} }"
      }))
    }}]
  })
  const {default: worker, ForemanState} = await import("data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].text).toString("base64"))
  const rows = new Map()
  const sql = {exec(query, id, data) {
    if (query.startsWith("INSERT OR REPLACE INTO credentials")) rows.set(id,data)
    return {toArray: () => rows.has(id) ? [{data:rows.get(id)}] : []}
  }}
  const state = new ForemanState({storage:licenseStorage({sql,transactionSync: fn => fn(),getAlarm:async()=>null,setAlarm:async()=>{}}),waitUntil(){}}, {CORE_API_TOKEN:"test", ...licenseEnv})
  const env = {CORE_STATE:{idFromName:()=>0,get:()=>state}}
  const request = async (path, body, auth = true) => {
    const r = await worker.fetch(new Request("https://dashboard.test/api/" + path, {
      headers:auth ? {Authorization:"Bearer test"} : {}, method:body ? "POST" : "GET", body:JSON.stringify(body)
    }),env)
    assert.equal(r.status, auth ? 200 : 401, path)
    if (auth) return r.json()
  }
  await request("updates/rollout",{},false)
  for (const path of ["health","status","updates/components","recovery/status","recovery/snapshots"])
    assert.equal((await request(path)).api_version,"2026-12-22")
  assert.ok((await request("updates/rollout",{})).steps.every(s=>s.status==="skipped"))
  const {snapshot_id} = await request("recovery/snapshots",{})
  for (const path of ["updates/rollback","recovery/restore"])
    assert.ok((await request(path,{snapshot_id})).ok)
  assert.equal((await request("recovery/crash-report",{component:"core"})).crash_count,1)
})
