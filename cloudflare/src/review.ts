interface Review {
  version: string
  cleared: boolean
  trashed: boolean
  folder: string
  labels: string[]
}

export interface ReviewJob {
  owner_user_id?: string
  task_id: string
  status: string
  review?: Review
}

// Records predating reviews need a stable initial version until the first edit.
export function ensureReview(job: ReviewJob, version?: string) {
  if (job.status === "review" || job.status === "completed")
    job.review ??= { version: version ?? crypto.randomUUID(), cleared: false, trashed: false, folder: "", labels: [] }
  else delete job.review
}

type Data = Record<string, any>
export function updateReviews(sql: SqlStorage, project: string, jobs: Data, body: Data, allowed: (job: ReviewJob) => boolean = () => true) {
  const { action, items } = body
  const reject = (status: number) => Response.json({ error: "Request rejected" }, { status })
  if (!Object.keys(body).every(k => ["project", "action", "items", "value"].includes(k)) ||
      !Array.isArray(items) || !items.length) return reject(400)
  let value = ""
  if (["move", "add_label", "remove_label"].includes(action)) {
    if (typeof body.value !== "string" || /\p{Cc}/u.test(body.value)) return reject(400)
    value = body.value.trim()
    if (Array.from(value).length > 48 || (!value && action !== "move")) return reject(400)
  } else if ("value" in body || !["approve", "reopen", "trash", "restore"].includes(action)) return reject(400)

  const seen = new Set<string>()
  for (const item of items) {
    if (typeof item?.task_id !== "string" || !/^[a-zA-Z0-9][\w.-]*$/.test(item.task_id) ||
        typeof item.version !== "string" || !item.version || Object.keys(item).length !== 2 ||
        seen.has(item.task_id)) return reject(400)
    seen.add(item.task_id)
  }

  // Fleet.run writes its in-memory document only on success. Defer SQL writes
  // until the whole batch passes, then commit both in the same transaction.
  const synced = new Map<string, ReviewJob>()
  const updated: { task_id: string; version: string }[] = []
  for (const { task_id, version } of items) {
    let job: ReviewJob
    if (Object.hasOwn(jobs, task_id)) {
      job = jobs[task_id]
      ensureReview(job, "fleet/" + project + "/" + task_id)
    } else {
      const id = project === "default" ? task_id : project + "/" + task_id
      const [row] = sql.exec("SELECT data FROM jobs WHERE id=?", id).toArray()
      if (!row) return reject(409)
      job = JSON.parse(String(row.data))
      ensureReview(job, "sync/" + id)
      synced.set(id, job)
    }
    if (!allowed(job)) return reject(409)
    const r = job.review
    if (!r || r.version !== version || r.trashed !== (action === "restore") ||
        (action === "approve" && r.cleared) || (action === "reopen" && !r.cleared)) return reject(409)
    if (action === "approve" || action === "reopen") r.cleared = action === "approve"
    else if (action === "trash" || action === "restore") r.trashed = action === "trash"
    else if (action === "move") r.folder = value
    else if (action === "add_label" && !r.labels.includes(value)) r.labels.push(value)
    else if (action === "remove_label") r.labels = r.labels.filter(label => label !== value)
    r.version = crypto.randomUUID()
    updated.push({ task_id, version: r.version })
  }
  for (const [id, job] of synced) sql.exec("UPDATE jobs SET data=? WHERE id=?", JSON.stringify(job), id)
  return Response.json({ ok: true, count: updated.length, items: updated })
}
