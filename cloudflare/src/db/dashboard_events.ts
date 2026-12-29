import { insertIfAbsent, type Statement, type Store } from "./store"

/** Add these statements to the same atomic write as the changes they announce. */
export function changeMarkers(dialect: Store["dialect"], projects: ReadonlySet<string> | readonly string[]): Statement[] {
  // Take shared rows in the same order when more than one project changes.
  return [...new Set(projects)].sort().flatMap(project_id => [
    insertIfAbsent(dialect, "core_changes", ["project_id"], { project_id, revision: 0 }),
    { sql: "UPDATE core_changes SET revision=revision+1 WHERE project_id=?", params: [project_id], requireChanges: 1 },
  ])
}

type ChangeStore = Pick<Store, "query" | "close">
type EventTiming = { pollMs: number, closeMs: number }

const encoder = new TextEncoder()

/** The caller authorizes the project and supplies the poll interval and lifetime from policy. */
export async function projectEvents(open: () => Promise<ChangeStore>, project: string, timing: EventTiming,
    signal?: AbortSignal, admit: <T>(read: () => Promise<T>) => Promise<T> = read => read()) {
  const read = async () => {
    const store = await open()
    try {
      const rows = await store.query("SELECT project_id, revision FROM core_changes WHERE project_id IN (?,?)", [project, "*"])
      const revisions = new Map(rows.map(row => [String(row.project_id), String(row.revision)]))
      return [revisions.get(project), revisions.get("*")] as const
    } finally {
      await store.close()
    }
  }

  // An update immediately after the first frame is still visible on the next poll.
  let baseline = signal?.aborted ? undefined : await read()
  let stop: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let next: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>
      const close = () => {
        if (closed) return
        cleanup()
        controller.close()
      }
      const cleanup = () => {
        closed = true
        clearTimeout(next)
        clearTimeout(deadline)
        signal?.removeEventListener("abort", close)
      }
      stop = cleanup
      if (signal?.aborted) return close()

      const poll = async () => {
        try {
          const current = await admit(read)
          if (closed) return
          if (current[0] !== baseline?.[0] || current[1] !== baseline?.[1]) {
            if ((controller.desiredSize ?? 0) <= 0) return close()
            baseline = current
            controller.enqueue(encoder.encode("data: update\n\n"))
          }
          next = setTimeout(poll, timing.pollMs)
        } catch {
          // Headers are already sent. A reconnect checks the backend before opening a stream.
          close()
        }
      }

      signal?.addEventListener("abort", close, { once: true })
      controller.enqueue(encoder.encode("data: connected\n\n"))
      deadline = setTimeout(close, timing.closeMs)
      next = setTimeout(poll, timing.pollMs)
    },
    cancel() { stop?.() },
  })
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } })
}
