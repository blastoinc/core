import { hash } from "./auth"
import { decide } from "./blasto-policy"

/** The part of a single-job answer that decides about a wait. */
interface Read { response: Response; user: string; status?: string; revision?: string }

/** Add the revision, a short text that changes with anything else in the answer. */
export async function revised(response: Response, user: string): Promise<Read> {
  if (!response.ok) return { response, user }
  const job = await response.json<Record<string, unknown>>()
  // Every heartbeat renews the lease. That alone is not news for a reader.
  const revision = (await hash(JSON.stringify({ ...job, lease_expires_at: undefined }))).slice(0, 20)
  return { response: Response.json({ ...job, revision }, { headers: response.headers }), user, status: String(job.status), revision }
}

class Reader {
  changed = false
  news?: () => void
  constructor(readonly project: string, readonly id: string, public mark?: string) {}

  async wait(ms: number) {
    if (this.changed) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await new Promise<void>(resolve => {
      this.news = resolve
      timer = setTimeout(resolve, ms)
    })
    clearTimeout(timer)
  }
}

type Mark = (project: string, id: string) => string | undefined

/** Readers that wait for a job to change. The whole fleet lives in one Durable Object, so memory is enough. */
export class JobWaits {
  private readers = new Set<Reader>()
  private held = new Map<string, number>()
  private checking = false
  private latest?: Mark

  /** `marks` reads the whole state and then describes single jobs, so a change of another job wakes nobody. */
  constructor(private marks: () => Mark) {}

  /** A job may have changed. Runs after the current transaction, once for all its writes. */
  check() {
    if (!this.readers.size || this.checking) return
    this.checking = true
    queueMicrotask(() => {
      this.checking = false
      const mark = this.latest = this.marks()
      for (const reader of this.readers) {
        const now = mark(reader.project, reader.id)
        if (now === reader.mark) continue
        reader.mark = now
        reader.changed = true
        reader.news?.()
      }
    })
  }

  /** `read` checks access and answers. It runs before the wait and again for every later answer. */
  async answer(params: URLSearchParams, id: string, read: () => Promise<Read>) {
    const after = params.get("after"), wait = params.get("wait")
    if (!after || !wait) return (await read()).response
    // Listen before the first read, so a change right after it is not missed.
    const project = params.get("project") || "default"
    const reader = new Reader(project, id, (this.latest ??= this.marks())(project, id))
    this.readers.add(reader)
    let user: string | undefined
    try {
      let answer = await read()
      const { status, revision } = answer
      const mine = this.held.get(answer.user) ?? 0
      const total = [...this.held.values()].reduce((sum, count) => sum + count, 0)
      const ms = Number(decide("jobWait", { wait, after, revision, status, mine, total }))
      if (!ms) return answer.response
      user = answer.user
      this.held.set(user, mine + 1)
      const deadline = Date.now() + ms
      while (answer.revision === after && Date.now() < deadline) {
        await reader.wait(deadline - Date.now())
        reader.changed = false
        answer = await read()
      }
      return answer.response
    } finally {
      this.readers.delete(reader)
      if (!this.readers.size) this.latest = undefined
      const left = user === undefined ? 0 : this.held.get(user)! - 1
      if (left) this.held.set(user!, left)
      else if (user !== undefined) this.held.delete(user)
    }
  }
}
