import type { Env } from "../index"

// A local queue shares only a completion signal, never a store or request
// data. Other isolates can still race. The database guards every commit.
export function storeQueue(width = 1) {
  const queues = new WeakMap<Env, { tail: Promise<void>, completed: number, pending: number }[]>()
  return async function ordered<T>(env: Env, work: () => Promise<T>) {
    let lanes = queues.get(env)
    if (!lanes) {
      lanes = Array.from({ length: width }, () => ({ tail: Promise.resolve(), completed: 0, pending: 0 }))
      queues.set(env, lanes)
    }
    const queue = lanes.reduce((a, b) => a.pending <= b.pending ? a : b)
    queue.pending++
    const prior = queue.tail
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    queue.tail = done
    try {
      // If the predecessor was cancelled and no request makes progress, fall back
      // to the normal optimistic transaction instead of holding the isolate up.
      for (;;) {
        const before = queue.completed
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          const idle = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), 10_000) })
          if (!await Promise.race([prior, idle]) || before === queue.completed) break
        } finally { clearTimeout(timer) }
      }
      return await work()
    } finally {
      queue.completed++
      release()
      queue.pending--
      if (lanes.every(lane => !lane.pending)) queues.delete(env)
    }
  }
}
