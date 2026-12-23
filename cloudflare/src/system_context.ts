export const contextPath = "/api/context/system"
const api_version = "2026-12-22"
const categories = ["background", "interest", "preference", "convention", "project_learning", "goal"] as const
const services = ["core", "vibe", "bots", "vibe-mobile", "bots-mobile", "vibe-app", "bots-app"] as const
const editable = ["category", "content", "pinned", "active", "confidence"]
type Data = Record<string, any>
export interface Entry {
  id: string
  category: typeof categories[number]
  content: string
  source_service: typeof services[number]
  source_ref: string
  confidence: number
  pinned: boolean
  active: boolean
  updated_at: string
  version: number
}
interface State {
  revision: number
  entries: Entry[]
  changes: Record<string, number>
  auto_learn: boolean
  peers: { core_url: string, vibe_url: string, bots_url: string }
}
interface Storage {
  get(key: string): State | null
  put(key: string, state: State): void
}

export function contextError(status: number, code: string, message: string) {
  return Response.json({ ok: false, api_version, error: { code, message } }, { status })
}

function valid(condition: unknown) {
  if (!condition) throw new TypeError("Invalid context field")
}
function normalize(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, " ")
}
function validate(e: Entry) {
  e.category = e.category.trim().toLowerCase() as Entry["category"]
  e.content = e.content.trim()
  valid(e.id.trim() && e.content && categories.includes(e.category) && services.includes(e.source_service)
    && typeof e.source_ref === "string" && typeof e.active === "boolean" && typeof e.pinned === "boolean"
    && typeof e.confidence === "number" && e.confidence >= 0 && e.confidence <= 1
    && Number.isSafeInteger(e.version) && e.version > 0 && typeof e.updated_at === "string"
    && /T.*(Z|\+00:00)$/.test(e.updated_at) && Number.isFinite(Date.parse(e.updated_at)))
  if (!e.active) e.pinned = false
  return e
}
function compare(a: Entry, b: Entry) {
  return a.version - b.version || Date.parse(a.updated_at) - Date.parse(b.updated_at)
    || Number(b.active) - Number(a.active)
}

export function systemContext(store: Storage, method: string, url: URL, body: Data = {}, current = "owner") {
  return applyContext(store, method, decodeURIComponent(url.pathname.slice(contextPath.length + 1)), body, url.searchParams, current)
}

export function autoLearnFromJob(store: Storage, job: Data) {
  const provider = job.result_provider || job.provider
  if (!provider || !["review", "completed"].includes(job.status)) return
  return applyContext(store, "POST", "learn", { entry: {
    category: "preference", content: "Use " + provider + " for " + (job.kind || "code") + " tasks",
    source_ref: job.task_id, confidence: 0.8,
  } }, undefined, job.owner_user_id)
}

function applyContext(store: Storage, method: string, action: string, body: Data, params = new URLSearchParams(), current = "owner") {
  const key = current === "owner" ? "system_context" : "system_context:" + encodeURIComponent(current)
  const state: State = structuredClone(store.get(key) ?? {
    revision: 0, entries: [], changes: {}, auto_learn: true, peers: { core_url: "", vibe_url: "", bots_url: "" },
  })
  const before = state.revision
  const { entries, peers } = state
  const settings = () => ({ auto_learn: state.auto_learn, peers })
  const active = () => entries.filter(e => e.active)
  function save(old: Entry | undefined, entry: Entry) {
    if (old) entries[entries.indexOf(old)] = entry
    else entries.push(entry)
    state.changes["/" + entry.id] = ++state.revision
  }
  function result(data: Data) {
    if (before !== state.revision) store.put(key, state)
    return Response.json({ ok: true, api_version, revision: state.revision, ...data })
  }
  const missing = () => contextError(404, "not_found", "Context entry or endpoint not found")
  try {
    valid(body && typeof body === "object" && !Array.isArray(body))
    if (method === "GET" && !action) {
      const category = params.get("category")
      const q = normalize(params.get("q") ?? "")
      const list = params.get("include_forgotten") === "true" ? entries : active()
      return result({ service: "core", capabilities: ["system_context"], ...settings(),
        entries: list.filter(e => (!category || category === e.category) && normalize(e.content).includes(q)) })
    }
    if (method === "PUT" && action === "settings") {
      if ("auto_learn" in body) {
        valid(typeof body.auto_learn === "boolean")
        state.auto_learn = body.auto_learn
      }
      if ("peers" in body) valid(body.peers && typeof body.peers === "object" && !Array.isArray(body.peers))
      for (const name of Object.keys(peers) as (keyof typeof peers)[]) {
        const src = body.peers && name in body.peers ? body.peers : body
        if (!(name in src)) continue
        const value = src[name]
        valid(typeof value === "string")
        if (value) {
          const peer = new URL(value)
          valid(["http:", "https:"].includes(peer.protocol) && !peer.username && !peer.password && !peer.search && !peer.hash)
        }
        peers[name] = value.replace(/\/+$/, "")
      }
      state.revision++
      return result(settings())
    }
    if (action && (method === "PATCH" || method === "DELETE")) {
      const old = entries.find(e => e.id === action)
      if (!old) return missing()
      const forget = method === "DELETE"
      const edits = forget ? { active: false } : Object.fromEntries(Object.entries(body).filter(([k]) => editable.includes(k)))
      const entry = validate({ ...old, ...edits, version: old.version + 1, updated_at: new Date().toISOString() })
      save(old, entry)
      return result(forget ? { entry, forgotten: true } : { entry })
    }
    if (method !== "POST" || !["learn", "sync"].includes(action)) return missing()
    const sync = action === "sync"
    const automatic = !sync && body.explicit !== true
    if (automatic && !state.auto_learn) return result({ skipped: true, learned: [] })
    const batch = "entries" in body ? body.entries : []
    const cursor = "revision" in body ? body.revision : 0
    valid(Array.isArray(batch) && Number.isSafeInteger(cursor) && cursor >= 0)
    const learned: Entry[] = []
    for (const item of !sync && "entry" in body ? [body.entry, ...batch] : batch) {
      valid(item && typeof item === "object" && !Array.isArray(item))
      let old = entries.find(e => e.id === item.id)
      const defaults: Entry = { id: crypto.randomUUID(), category: "preference", content: "", source_service: "core",
        source_ref: "", confidence: 1, pinned: false, active: true, updated_at: new Date().toISOString(), version: 1 }
      const fields = Object.keys(defaults)
      if (sync) valid(fields.every(k => Object.hasOwn(item, k)))
      const input = Object.fromEntries(Object.entries(item).filter(([k]) =>
        fields.includes(k) && (sync || !["version", "updated_at"].includes(k))))
      let candidate = validate({ ...(old ?? defaults), ...input })
      old ??= entries.find(e => e.category === candidate.category && normalize(e.content) === normalize(candidate.content))
      if (old) {
        candidate.id = old.id
        if (sync) {
          const order = compare(candidate, old)
          if (order < 0) continue
          candidate.pinned = candidate.active && (candidate.pinned || old.pinned)
          if (!order && candidate.pinned === old.pinned) continue
        } else {
          if (automatic && !old.active) continue
          candidate = validate({ ...old, active: true, ...input, id: old.id,
            version: old.version + 1, updated_at: defaults.updated_at })
        }
      }
      save(old, candidate)
      learned.push(candidate)
    }
    return sync ? result({ service: "core", entries, merged_count: learned.length,
      delta: entries.filter(e => state.changes["/" + e.id] > cursor) }) : result({ learned, entries: active() })
  } catch {
    return contextError(400, "invalid_request", "Invalid system context request")
  }
}
