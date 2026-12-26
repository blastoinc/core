import { allows, ask, urlFacts, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"

export const contextPath = "/api/context/system"
const api_version = "2026-12-22"
const editable = ["category", "content", "pinned", "active", "confidence"]
type Data = Record<string, any>
export interface Entry {
  id: string
  category: string
  content: string
  source_service: string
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
  e.category = e.category.trim().toLowerCase()
  e.content = e.content.trim()
  valid(allows("contextEntry", { ...e, parses: Number.isFinite(Date.parse(e.updated_at)) }))
  if (!e.active) e.pinned = false
  return e
}
const mergeFacts = ({ version, updated_at, active, pinned }: Entry) =>
  ({ version, time: Date.parse(updated_at), active, pinned })

export function systemContext(store: Storage, method: string, url: URL, body: Data = {}, current = "owner") {
  return applyContext(store, method, decodeURIComponent(url.pathname.slice(contextPath.length + 1)), body, url.searchParams, current)
}

export function autoLearnFromJob(store: Storage, job: Data) {
  const provider = job.result_provider || job.provider
  if (!allows("learnsFromJob", { provider: !!provider, status: job.status })) return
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
  const settings = () => {
    const found = { ...peers }
    const env = (globalThis as Data).BLASTO_CONTEXT_PEERS ?? {}
    for (const name of Object.keys(found) as (keyof typeof found)[])
      if (!found[name] && typeof env[name] === "string" && env[name]) found[name] = env[name].replace(/\/+$/, "")
    return { auto_learn: state.auto_learn, peers: found }
  }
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
    const route = ask("contextRoute", method + " " + action)
    if (route === "list") {
      const category = params.get("category")
      const q = normalize(params.get("q") ?? "")
      const list = params.get("include_forgotten") === "true" ? entries : active()
      return result({ service: "core", capabilities: ["system_context"], ...settings(),
        entries: list.filter(e => (!category || category === e.category) && normalize(e.content).includes(q)) })
    }
    if (route === "settings") {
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
        if (value) valid(allows("peerUrl", urlFacts(value)))
        peers[name] = value.replace(/\/+$/, "")
      }
      state.revision++
      return result(settings())
    }
    if (route === "edit" || route === "forget") {
      const old = entries.find(e => e.id === action)
      if (!old) return missing()
      const forget = route === "forget"
      const edits = forget ? { active: false } : Object.fromEntries(Object.entries(body).filter(([k]) => editable.includes(k)))
      const entry = validate({ ...old, ...edits, version: old.version + 1, updated_at: new Date().toISOString() })
      save(old, entry)
      return result(forget ? { entry, forgotten: true } : { entry })
    }
    if (route === "missing") return missing()
    const sync = route === "sync"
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
          const { save, pinned } = verdict<{ save: boolean, pinned: boolean }>("contextMerge",
            { new: mergeFacts(candidate), old: mergeFacts(old) })
          if (!save) continue
          candidate.pinned = pinned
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
  } catch (e) {
    // A policy runtime failure is a service failure, not an invalid request.
    if (isBlastoRuntimeError(e)) throw e
    return contextError(400, "invalid_request", "Invalid system context request")
  }
}
