import { DurableObject } from "cloudflare:workers"
import { Cutover } from "../../src/cutover"
import { limits } from "../../src/db/legacy"
import type { ReverseSnapshot } from "../../src/db/reverse"
import { sealReverseSnapshot } from "../../src/db/reverse_plan"

type Env = { TARGET: DurableObjectNamespace; DB: D1Database }
const secret = "reverse-target-test-key".padEnd(40, "x")
const binary = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))
const pack = (value: Uint8Array<ArrayBuffer>) => Buffer.from(value).toString("base64")

export class ReverseTargetFixture extends DurableObject<Env> {
  async fetch(request: Request) {
    const input = await request.json<any>(), { sql } = this.ctx.storage, object_id = this.ctx.id.toString()
    const expected = { id: input.id ?? "freeze-1", object_id: input.target ?? object_id, frozen_at: 200 }
    if (input.op === "make") {
      const { rows } = limits()
      const commands = Array.from({ length: rows + 1 }, (_, index) => ({
        id: input.duplicate && index === rows ? "command-0" : "command-" + index,
        worker: "worker", kind: "action", data: JSON.stringify({ command: index }),
      }))
      const plan = await sealReverseSnapshot({
        forwardFrozenAt: input.forward ?? 100, checks: [], source: { tenant: "owner", object_id, doc: {
          nodes: {}, queues: {}, proof: "private-fixture-text", large: "😀".repeat(320_000),
        }, credentials: { owner: { token: "private-fixture-text" }, cutover: { frozen: true, frozen_at: input.forward ?? 100 } },
        jobs: [{ id: "restored", worker: "worker", data: "{}" }], pending: commands,
        live: { at: 200, partials: { worker: { lease: "partial" } } },
        kv: { "blasto-license": { token: "private-fixture-text" }, "object:restored:000000": "file" } },
        sidecar: { legacyCheckpoints: [{ id: "record", data: "verbatim old text" }],
          unownedCheckpoints: [{ id: "old", owner_user_id: "", scope_id: "", created_at: 0, object_key: null, data: "record" }],
          unownedCheckpointParts: [], auxiliary: new Map(), auxiliaryParts: [] },
      } satisfies ReverseSnapshot, expected, secret)
      const pages = []
      for await (const packet of plan.pages) pages.push(pack(packet))
      return Response.json({ envelope: { id: plan.envelope.id, salt: pack(plan.envelope.salt), manifest: pack(plan.envelope.manifest) },
        pages, proof: { backend: "d1", expected: { object_id, frozen_at: input.forward ?? 100 }, freeze: expected } })
    }
    if (input.op === "source") {
      const db = this.env.DB
      await db.batch([
        db.prepare("CREATE TABLE IF NOT EXISTS core_meta (k TEXT PRIMARY KEY, v TEXT, revision INTEGER DEFAULT 1)"),
        db.prepare("CREATE TABLE IF NOT EXISTS core_auth_flows (kind TEXT PRIMARY KEY)"),
        db.prepare("CREATE TABLE IF NOT EXISTS core_settings (scope TEXT, owner_id TEXT, k TEXT, value TEXT)"),
      ])
      await db.batch([
        ...Object.entries({ moved: { state: "verified", object_id, frozen_at: 100 }, legacy_object_id: object_id,
          reverse_frozen: { ...expected, state: input.draining ? "draining" : "frozen", in_flight: 0, dialect: "d1",
            forward_frozen_at: input.forward ?? 100 } }).map(([key, value]) =>
          db.prepare("INSERT OR REPLACE INTO core_meta(k,v) VALUES (?,?)").bind(key, JSON.stringify(value))),
        db.prepare("DELETE FROM core_auth_flows"),
      ])
      if (input.active) await db.prepare("INSERT INTO core_auth_flows VALUES ('reverse_activity')").run()
      return Response.json({})
    }
    if (input.op === "state") {
      sql.exec("CREATE TABLE IF NOT EXISTS fixture_target (frozen INTEGER, frozen_at INTEGER, in_flight INTEGER)")
      sql.exec("DELETE FROM fixture_target")
      sql.exec("INSERT INTO fixture_target VALUES (?,?,?)", input.held === false ? 0 : 1, input.forward ?? 100, input.active ?? 0)
      sql.exec("CREATE TABLE IF NOT EXISTS fleet (part INTEGER PRIMARY KEY, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY, seen TEXT, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, worker TEXT, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, job TEXT, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, worker TEXT, kind TEXT, data TEXT)")
      sql.exec("CREATE TABLE IF NOT EXISTS cutover_live (part INTEGER PRIMARY KEY, data TEXT)")
      sql.exec("INSERT OR IGNORE INTO fleet VALUES (0,'{\"old\":true}')")
      sql.exec("INSERT OR REPLACE INTO credentials VALUES ('cutover',?)", JSON.stringify({ frozen: input.held !== false, frozen_at: input.forward ?? 100 }))
      sql.exec("INSERT OR IGNORE INTO jobs VALUES ('legacy',NULL,'untouched')")
      this.ctx.storage.kv.put("blasto-license", { old: true })
      this.ctx.storage.kv.put("object:legacy:000000", "old file")
      this.ctx.storage.kv.put("fixture-internal", "unchanged")
      return Response.json({})
    }
    if (input.op === "damage") {
      sql.exec(input.delete ? "DELETE FROM reverse_import_parts WHERE page=? AND part=0" :
        "UPDATE reverse_import_parts SET data=zeroblob(length(data)) WHERE page=? AND part=0", input.page)
      return Response.json({})
    }
    if (input.op === "interrupt") {
      const target = input.apply ? "BEFORE UPDATE OF applied ON reverse_import_state WHEN NEW.applied=1" :
        "BEFORE INSERT ON reverse_import_pages WHEN NEW.page=1"
      sql.exec(input.enabled ? "CREATE TRIGGER fixture_abort_write " + target +
        " BEGIN SELECT RAISE(ABORT,'fixture failure'); END" : "DROP TRIGGER fixture_abort_write")
      return Response.json({})
    }
    if (input.op === "inspect") {
      const started = sql.exec("SELECT 1 FROM sqlite_schema WHERE name='reverse_import_state'").toArray().length > 0
      const fleet = JSON.parse(sql.exec("SELECT data FROM fleet ORDER BY part").toArray().map(row => row.data).join(""))
      return Response.json({ started, saved: started ? sql.exec("SELECT plan_id,next_page,last_sha256,verified,applied FROM reverse_import_state").one() : null,
        parts: started ? sql.exec("SELECT count(*) AS count,max(part) AS highest,max(length(data)) AS bytes," +
          "sum(instr(data,'private-fixture-text')) AS leaked FROM reverse_import_parts").one() : null,
        jobs: sql.exec("SELECT * FROM jobs").toArray(), fleet: { ...fleet, large: fleet.large?.length },
        kv: Object.fromEntries(this.ctx.storage.kv.list()),
        live: sql.exec("SELECT data FROM cutover_live ORDER BY part").toArray().map(row => row.data).join(""),
        commands: sql.exec("SELECT id FROM pending ORDER BY rowid").toArray().map(row => row.id) })
    }
    const target = sql.exec<{ frozen: number; frozen_at: number; in_flight: number }>("SELECT * FROM fixture_target").one()
    // Exercise the component owned by ForemanState. Only this local fixture exposes the internal calls.
    const cutover = new Cutover(this.ctx, {
      CORE_MIGRATION_SECRET: input.configured === false ? undefined : secret, BLASTO_DATABASE: "d1", DB: this.env.DB,
    }, {
      get: () => JSON.parse(String(sql.exec("SELECT data FROM credentials WHERE id='cutover'").one().data)),
    } as never,
      { initialize() {}, synced: () => ({}), table: () => [], wake: async () => {} })
    cutover.inFlight = target.in_flight
    try {
      if (input.op === "transport") {
        const headers = new Headers({ "X-Blasto-Migration-Secret": input.key ?? secret, "Content-Type": "application/json" })
        if (input.length !== undefined) headers.set("Content-Length", String(input.length))
        const body = input.stream ? new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(4096))
            controller.enqueue(new Uint8Array(1))
            controller.close()
          },
        }) : input.raw ?? JSON.stringify(input.payload)
        return (await cutover.answer(new Request("https://core.test/api/migration/" + input.step, {
          method: input.method ?? "POST", headers, body: input.method === "GET" ? null : body,
        })))!
      }
      if (input.op === "verify") return Response.json(await cutover.reverseImport.verify(expected, input.secret ?? secret))
      if (input.op === "apply") return Response.json(await cutover.reverseImport.apply(expected, input.secret ?? secret, input.receipt))
      if (input.op === "thaw") return (await cutover.answer(new Request("https://core.test/api/migration/unfreeze", {
        method: "POST", headers: { "X-Blasto-Migration-Secret": secret },
      })))!
      const { envelope, index, page } = input
      return Response.json(await cutover.reverseImport.stage(expected, input.secret ?? secret,
        { id: envelope.id, salt: binary(envelope.salt), manifest: binary(envelope.manifest) }, index, binary(page)))
    } catch (error) {
      if (input.op === "transport") throw error
      return Response.json({ error: error instanceof Error ? error.name : "unexpected" }, { status: error instanceof Error && error.name === "Conflict" ? 409 : 503 })
    }
  }
}

export default {
  fetch(request: Request, env: Env) {
    return env.TARGET.get(env.TARGET.idFromName(new URL(request.url).pathname)).fetch(request)
  },
}
