import { DurableObject } from "cloudflare:workers"
import { Cutover } from "../../src/cutover"
import { limits } from "../../src/db/legacy"
import type { ReverseSnapshot } from "../../src/db/reverse"
import { sealReverseSnapshot } from "../../src/db/reverse_plan"

type Env = { TARGET: DurableObjectNamespace }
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
        }, credentials: { owner: { token: "private-fixture-text" } }, pending: commands, kv: { token: "private-fixture-text" } },
        sidecar: { legacyCheckpoints: [{ id: "record", data: "verbatim old text" }],
          unownedCheckpoints: [{ id: "old", owner_user_id: "", scope_id: "", created_at: 0, object_key: null, data: "record" }],
          unownedCheckpointParts: [], auxiliary: new Map(), auxiliaryParts: [] },
      } satisfies ReverseSnapshot, expected, secret)
      const pages = []
      for await (const packet of plan.pages) pages.push(pack(packet))
      return Response.json({ envelope: { id: plan.envelope.id, salt: pack(plan.envelope.salt), manifest: pack(plan.envelope.manifest) }, pages })
    }
    if (input.op === "state") {
      sql.exec("CREATE TABLE IF NOT EXISTS fixture_target (frozen INTEGER, frozen_at INTEGER, in_flight INTEGER)")
      sql.exec("DELETE FROM fixture_target")
      sql.exec("INSERT INTO fixture_target VALUES (?,?,?)", input.held === false ? 0 : 1, input.forward ?? 100, input.active ?? 0)
      sql.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, worker TEXT, data TEXT)")
      sql.exec("INSERT OR IGNORE INTO jobs VALUES ('legacy',NULL,'untouched')")
      return Response.json({})
    }
    if (input.op === "damage") {
      sql.exec(input.delete ? "DELETE FROM reverse_import_parts WHERE page=? AND part=0" :
        "UPDATE reverse_import_parts SET data=zeroblob(length(data)) WHERE page=? AND part=0", input.page)
      return Response.json({})
    }
    if (input.op === "interrupt") {
      sql.exec(input.enabled ? "CREATE TRIGGER fixture_abort_page BEFORE INSERT ON reverse_import_pages WHEN NEW.page=1 " +
        "BEGIN SELECT RAISE(ABORT,'fixture failure'); END" : "DROP TRIGGER fixture_abort_page")
      return Response.json({})
    }
    if (input.op === "inspect") {
      const started = sql.exec("SELECT 1 FROM sqlite_schema WHERE name='reverse_import_state'").toArray().length > 0
      return Response.json({ started, saved: started ? sql.exec("SELECT plan_id,next_page,last_sha256,verified FROM reverse_import_state").one() : null,
        parts: started ? sql.exec("SELECT count(*) AS count,max(part) AS highest,max(length(data)) AS bytes," +
          "sum(instr(data,'private-fixture-text')) AS leaked FROM reverse_import_parts").one() : null,
        jobs: sql.exec("SELECT * FROM jobs").toArray() })
    }
    const target = sql.exec<{ frozen: number; frozen_at: number; in_flight: number }>("SELECT * FROM fixture_target").one()
    // Exercise the component owned by ForemanState. Only this local fixture exposes the internal calls.
    const cutover = new Cutover(this.ctx, {}, { get: () => ({ frozen: !!target.frozen, frozen_at: target.frozen_at }) } as never,
      { initialize() {}, synced: () => ({}), table: () => [], wake: async () => {} })
    cutover.inFlight = target.in_flight
    try {
      if (input.op === "verify") return Response.json(await cutover.reverseImport.verify(expected, input.secret ?? secret))
      const { envelope, index, page } = input
      return Response.json(await cutover.reverseImport.stage(expected, input.secret ?? secret,
        { id: envelope.id, salt: binary(envelope.salt), manifest: binary(envelope.manifest) }, index, binary(page)))
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.name : "unexpected" }, { status: error instanceof Error && error.name === "Conflict" ? 409 : 503 })
    }
  }
}

export default {
  fetch(request: Request, env: Env) {
    return env.TARGET.get(env.TARGET.idFromName(new URL(request.url).pathname)).fetch(request)
  },
}
