import { launchWorkerContainer, stopWorkerContainer } from "../container_launch"
import type { Env } from "../index"
import { sha256 } from "./legacy"
import { serviceTools } from "./request"
import { Conflict, insertIfAbsent, openStore, StorageUnavailable, type Statement, type Store } from "./store"

const launchKey = (node: string) => "container_launch:" + node

/** Stage the pending container and its encrypted launch arguments with the node registration. */
export async function stageContainer(store: Store, env: Env, node: string, owner: string, origin: string, token: string): Promise<Statement[]> {
  const key = launchKey(node), hash = await sha256(key)
  const secret = await serviceTools(env, store).seal({ origin, token })
  return [
    { sql: "INSERT INTO core_containers (node_id,status,updated_at) VALUES (?,'starting',?)", params: [node, Date.now()], requireChanges: 1 },
    { sql: "INSERT INTO core_secrets (key_hash,original_key,kind,owner_user_id,value) VALUES (?,?,'container_launch',?,?)",
      params: [hash, key, owner, JSON.stringify(secret)], requireChanges: 1 },
  ]
}

async function pendingLaunch(env: Env, node: string, hash: string) {
  const store = await openStore(env)
  try {
    const [row] = await store.query("SELECT c.status,c.revision,n.revoked,n.data,s.value,s.revision AS secret_revision " +
      "FROM core_containers c JOIN core_nodes n ON n.id=c.node_id LEFT JOIN core_secrets s ON s.key_hash=? WHERE c.node_id=?", [hash, node])
    if (!row) return
    if (Number(row.revoked) !== 0) return { revoked: true as const }
    if (!["starting", "failed"].includes(row.status)) return
    if (!row.value) throw new StorageUnavailable("missing encrypted container launch arguments")
    const arguments_ = await serviceTools(env, store).open(JSON.parse(row.value)) as { origin?: unknown, token?: unknown } | null
    if (typeof arguments_?.origin !== "string" || typeof arguments_.token !== "string")
      throw new StorageUnavailable("invalid encrypted container launch arguments")
    return { revoked: false as const, node: JSON.parse(row.data), origin: arguments_.origin, token: arguments_.token,
      revision: row.revision, secret: row.secret_revision }
  } finally {
    await store.close()
  }
}

export async function launchStoredContainer(env: Env, id: string): Promise<boolean> {
  const hash = await sha256(launchKey(id)), pending = await pendingLaunch(env, id, hash)
  if (!pending) return true
  if (pending.revoked) {
    await stopWorkerContainer(env, id)
    return true
  }
  let started = false
  try {
    await launchWorkerContainer(env, pending.node, pending.origin, pending.token)
    started = true
  } catch {
    // Only the generic outcome is stored. The binding error can contain the launch environment.
  }
  const store = await openStore(env)
  try {
    const result: Statement = {
      sql: "UPDATE core_containers SET status=?,last_error=?,updated_at=?,revision=revision+1 WHERE node_id=? AND revision=? " +
        "AND EXISTS (SELECT 1 FROM core_nodes WHERE id=? AND revoked=0)",
      params: [started ? "running" : "failed", started ? null : "launch failed", Date.now(), id, pending.revision, id], requireChanges: 1,
    }
    await store.atomic(started ? [result, { sql: "DELETE FROM core_secrets WHERE key_hash=? AND revision=?",
      params: [hash, pending.secret], requireChanges: 1 }] : [result])
    return started
  } catch (error) {
    if (!(error instanceof Conflict)) throw error
    const [row] = await store.query("SELECT revoked FROM core_nodes WHERE id=?", [id])
    if (row && Number(row.revoked) === 0) throw error
  } finally {
    await store.close()
  }
  // A revoke can finish while launch is still returning. Stop any container started by that call.
  await stopWorkerContainer(env, id)
  return true
}

export async function stageContainerStop(store: Store, node: string): Promise<Statement[]> {
  const hash = await sha256(launchKey(node)), now = Date.now()
  return [
    insertIfAbsent(store.dialect, "core_containers", ["node_id"], { node_id: node, status: "stopping", updated_at: now }),
    { sql: "UPDATE core_containers SET status='stopping',updated_at=?,last_error=NULL,revision=revision+1 WHERE node_id=?",
      params: [now, node], requireChanges: 1 },
    { sql: "DELETE FROM core_secrets WHERE key_hash=?", params: [hash] },
  ]
}

export async function stopStoredContainer(env: Env, id: string): Promise<boolean> {
  const pending = await openStore(env)
  let revision: number | undefined
  try {
    const [row] = await pending.query("SELECT c.revision FROM core_containers c JOIN core_nodes n ON n.id=c.node_id " +
      "WHERE c.node_id=? AND c.status='stopping' AND n.revoked=1", [id])
    revision = row?.revision
  } finally {
    await pending.close()
  }
  if (revision === undefined) return true
  await stopWorkerContainer(env, id)
  const store = await openStore(env)
  try {
    return (await store.run("UPDATE core_containers SET status='stopped',updated_at=?,revision=revision+1 " +
      "WHERE node_id=? AND revision=? AND status='stopping'", [Date.now(), id, revision])).changes === 1
  } finally {
    await store.close()
  }
}
