import { ask, decide, holds } from "../blasto-policy"
import type { Env } from "../index"
import { drain, dueOutbox } from "./outbox"
import { serves } from "./serve"
import { withDirectActivity } from "./reverse_freeze"
import { marks, openStore, StorageUnavailable } from "./store"

export type OutboxMessage = { id: string }
export type QueuedOutbox = OutboxMessage & { topic: string }

async function readOutbox(env: Env, ids: string[], lane: string) {
  const store = await openStore(env)
  try {
    const rows = await store.query("SELECT id,topic,status,due_at,lease_until FROM core_outbox WHERE id IN (" + marks(ids.length) + ")", ids)
    return new Map(rows.filter(row => ask("outboxQueueLane", String(row.topic)) === lane).map(row => [String(row.id), row]))
  } finally {
    await store.close()
  }
}

async function publishLane(env: Env, ids: string[], topic: "jobs" | "telemetry") {
  if (!ids.length) return
  const queue = topic === "telemetry" ? env.CORE_TELEMETRY : env.CORE_JOBS
  if (queue) {
    try {
      for (let from = 0; from < ids.length; from += 100)
        await queue.sendBatch(ids.slice(from, from + 100).map(id => ({ body: { id } })))
      return
    } catch {
      console.error("outbox queue could not publish")
    }
  }
  await drain(env, ids)
}

/** A queue carries only the durable row ID. Cron can still find the row after a send failure. */
export async function publishOutbox(env: Env, rows: QueuedOutbox[]) {
  const jobs: string[] = [], telemetry: string[] = []
  for (const row of rows) {
    const ids = ask("outboxQueueLane", row.topic) === "telemetry" ? telemetry : jobs
    ids.push(row.id)
  }
  await Promise.all([publishLane(env, jobs, "jobs"), publishLane(env, telemetry, "telemetry")])
}

export async function publishDueOutbox(env: Env) {
  const rows = await dueOutbox(env)
  await publishOutbox(env, rows.map(row => ({ id: String(row.id), topic: String(row.topic) })))
}

export async function consumeOutbox(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext) {
  const topic = ask("outboxQueue", batch.queue)
  if (!topic) return batch.ackAll()
  if (await serves(env) !== "database") return batch.retryAll({ delaySeconds: 60 })
  let admitted = false
  try {
    await withDirectActivity(() => openStore(env), "queue", ctx, async () => {
      admitted = true
      await deliver(batch, env, topic)
    })
  } catch (error) {
    if (admitted || !(error instanceof StorageUnavailable)) throw error
    batch.retryAll({ delaySeconds: 60 })
  }
}

async function deliver(batch: MessageBatch<unknown>, env: Env, topic: string) {
  const entries = batch.messages.flatMap(message => {
    const id = (message.body as Partial<OutboxMessage> | null)?.id
    if (typeof id === "string" && holds("outboxQueueId", id)) return [{ id, message }]
    message.ack()
    return []
  })
  if (!entries.length) return
  const ids = [...new Set(entries.map(entry => entry.id))]
  const allowed = await readOutbox(env, ids, topic)
  if (allowed.size) await drain(env, [...allowed.keys()])
  const states = allowed.size ? await readOutbox(env, [...allowed.keys()], topic) : allowed
  const dead = topic === "telemetry" ? env.CORE_TELEMETRY_DLQ : env.CORE_JOBS_DLQ
  const forwarded = new Set<string>()
  for (const { id, message } of entries) {
    const row = states.get(id)
    const action = decide("outboxDisposition", { found: !!row, status: row?.status, dlq: !!dead })
    if (action === "ack") { message.ack(); continue }
    if (action === "forward") {
      if (!forwarded.has(id)) {
        await dead!.send({ id })
        forwarded.add(id)
      }
      message.ack()
      continue
    }
    const delaySeconds = Number(decide("outboxQueueDelay", { due: Number(row?.due_at ?? 0),
      leased: row?.lease_until == null ? undefined : Number(row.lease_until), now: Date.now() }))
    message.retry({ delaySeconds })
  }
}
