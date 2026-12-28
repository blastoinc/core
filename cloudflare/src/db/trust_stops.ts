import { ask, decide } from "../blasto-policy"
import { ownsSyncWorker } from "../core_service"
import { CHUNKS } from "./legacy"
import { Conflict, marks, StorageUnavailable, type Statement, type Store } from "./store"
import type { Unit } from "./unit"

/** Publish stop commands with the trust action that authorized them. */
export async function stopSynced(store: Store, unit: Unit, user: string, stop: Record<string, string>) {
  const scope = stop.scope
  const plan = decide("syncStopPlan", { kind: "scope", scope })
  if (!plan) return
  const workers = (await store.query("SELECT id,revision FROM core_sync_workers ORDER BY id"))
    .filter(row => decide("syncStopPlan", { kind: "worker", scope, owned: ownsSyncWorker(String(row.id), user) }) === "selected")
  const reset = plan === "reset"
  const commands: { worker: string; kind: "control" | "task"; data: object }[] = []
  for (const { id } of workers) {
    if (reset) commands.push({ worker: id, kind: "control", data: { action: "pause" } })
    for (const row of await store.query("SELECT id,data,revision FROM core_sync_jobs WHERE worker_id=?", [id])) {
      let data = String(row.data)
      if (data.startsWith(CHUNKS)) {
        const [hash, count] = data.slice(CHUNKS.length).split(":")
        const [parts, parent] = await store.atomic([
          { sql: "SELECT part,data FROM core_object_chunks WHERE object_hash=? ORDER BY part", params: [hash] },
          { sql: "SELECT data FROM core_sync_jobs WHERE id=? AND worker_id=? AND revision=?", params: [row.id, id, row.revision] },
        ])
        if (parent.rows[0]?.data !== data) throw new Conflict("revision")
        if (parts.rows.length !== Number(count) || parts.rows.some((part, index) => Number(part.part) !== index))
          throw new StorageUnavailable("incomplete synced job")
        data = parts.rows.map(part => part.data).join("")
      }
      let job
      try { job = JSON.parse(data) } catch (error) { throw new StorageUnavailable("invalid synced job", error) }
      const status = typeof job?.status === "string" ? job.status.slice(0, 24) : undefined
      if (decide("syncStopPlan", { kind: "job", scope, status, target_match: reset || typeof stop.scope_id === "string" && job?.[plan] === stop.scope_id }) === "stop")
        commands.push({ worker: id, kind: "task", data: { action: "stop", task_id: job.task_id } })
    }
  }
  const values = Number(ask("storeValues", store.dialect)), statements: Statement[] = []
  if (!(values >= 4)) throw new StorageUnavailable("missing sync stop batch size")
  const affected = new Set(commands.map(command => command.worker))
  const guarded = workers.filter(worker => affected.has(worker.id))
  const maxWorkers = Math.floor(values / 2)
  for (let from = 0; from < guarded.length; from += maxWorkers) {
    const rows = guarded.slice(from, from + maxWorkers)
    statements.push({ sql: "UPDATE core_sync_workers SET revision=revision+1 WHERE (id,revision) IN (" + rows.map(() => "(?,?)").join(",") + ")",
      params: rows.flatMap(({ id, revision }) => [id, revision]), requireChanges: rows.length })
    if (reset) statements.push({ sql: "DELETE FROM core_worker_commands WHERE worker_id IN (" + marks(rows.length) + ")", params: rows.map(row => row.id) })
  }
  const maxCommands = Math.floor(values / 4)
  for (let from = 0; from < commands.length; from += maxCommands) {
    const rows = commands.slice(from, from + maxCommands)
    statements.push({ sql: "INSERT INTO core_worker_commands (id,worker_id,kind,data) VALUES " + rows.map(() => "(?,?,?,?)").join(","),
      params: rows.flatMap(({ worker, kind, data }) => [crypto.randomUUID(), worker, kind, JSON.stringify(data)]) })
  }
  unit.beside(statements)
}
