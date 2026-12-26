import { equal, hash } from "./auth"
import { allows, ask, decide, urlFacts, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { cleanContext } from "./cleanup"
import { redactContext } from "./context_helpers"
import { t } from "./i18n"
import { commitImport, ImportError, previewImport, previewKey } from "./memory_import"
import type { Language } from "./languages"
import { userKey } from "./tenants"
import { seal, unseal } from "./vault"

export { buildContextPrompt } from "./context_helpers"
export const contextPath = "/api/context/system"
export const contextCapabilities = ["system_context", "context_global", "memory_clear", "memory_export", "memory_import", "clear_epoch"]
const api_version = "2026-12-22"
const org_id = "default"
const globalKey = "system_context_global:" + org_id
const services = ["core", "vibe", "bots", "pulse", "command_center"]
const editable = ["category", "content", "pinned", "active", "confidence", "required"]
const wire = ["id", "category", "content", "source_service", "source_ref", "confidence", "pinned", "active", "updated_at", "version"]
type Data = Record<string, any>
type Scope = "global" | "user"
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
  scope?: Scope
  required?: boolean
  status?: "approved" | "suggested"
  clear_epoch?: number
  updated_by?: string
  org_id?: string
}
interface Storage {
  get(key: string): any
  put(key: string, state: unknown): void
  contextSecret?: string
  commitContext?(writes: Map<string, Data>, actor: string, action: string, ids: string[], consume?: string): void
}
type PeerToken = { digest: string, iv: string, data: string, local: boolean }
type Code = "invalid_request" | "forbidden" | "not_found" | "confirmation_required" | "secret_detected" | "user_required"

export function contextError(status: number, code: string, message: string) {
  return Response.json({ ok: false, api_version, error: { code, message } }, { status })
}
class Invalid extends Error {
  constructor(readonly code: Code = "invalid_request") { super(code) }
}
export function contextFailure(e: unknown, lang: Language) {
  if (isBlastoRuntimeError(e)) throw e
  const code = e instanceof Invalid || e instanceof ImportError ? e.code : "invalid_request"
  if (code === "import_too_large") return contextError(413, code, t("context_import_too_large", lang))
  return contextError(code === "forbidden" ? 403 : code === "not_found" ? 404 : 400, code, t(`context_${code}`, lang))
}
function plan(op: string, facts: Data) {
  const result = verdict<Data>(op, facts)
  if (result.error) throw new Invalid(result.error)
  return result
}
const record = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v)
const pick = (data: Data, keys: string[]) => Object.fromEntries(keys.filter(k => Object.hasOwn(data, k)).map(k => [k, data[k]]))
const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ")
const stamp = () => new Date().toISOString()
const metadata = (e?: Entry) => e && ({ ...pick(e, ["version", "active", "pinned", "status", "clear_epoch"]), time: Date.parse(e.updated_at) })

// Neither entry contents nor reference text is needed by the validation policy.
function validate(e: Entry) {
  e.category = e.category.trim().toLowerCase()
  e.content = e.content.trim()
  const shape = (value: unknown) => typeof value === "string" ? (value.trim() ? "x" : "") : null
  if (!allows("contextEntry", { ...pick(e, ["category", "source_service", "confidence", "active", "pinned", "version",
    "updated_at", "scope", "required", "status", "clear_epoch"]), id: shape(e.id), content: shape(e.content),
    source_ref: shape(e.source_ref), parses: Number.isFinite(Date.parse(e.updated_at)) })) throw new Invalid()
}

// A detached snapshot lets us validate an entire mixed batch before saving either store.
class Tier {
  readonly key: string
  readonly state: Data
  readonly entries: Entry[]
  private readonly positions = new Map<string, number>()
  readonly changed: Entry[] = []
  readonly company: boolean
  readonly epoch: string
  readonly cleared: string
  readonly auto: string
  dirty = false
  constructor(store: Storage | null, scope: Scope, user: string, readonly actor: string) {
    this.company = scope === "global"
    this.key = this.company ? globalKey : userKey("system_context", user)
    const prefix = this.company ? "global_" : ""
    this.epoch = prefix + "clear_epoch"
    this.cleared = prefix + "cleared_at"
    this.auto = prefix + "auto_learn"
    this.state = { revision: 0, changes: {}, entries: [], [this.epoch]: 0, [this.cleared]: null, [this.auto]: !this.company,
      ...structuredClone(store?.get(this.key)) }
    if (!this.company) this.dirty = cleanContext(this.state)
    this.entries = this.state.entries
    for (const [i, e] of this.entries.entries()) {
      this.positions.set(e.id, i)
      e.scope = scope
      e.status ??= "approved"
      e.clear_epoch ??= 0
      if (this.company) {
        e.org_id = org_id
        e.required ??= false
      }
    }
  }
  find(id: string) {
    const position = this.positions.get(id)
    return position === undefined ? undefined : this.entries[position]
  }
  private save(entry: Entry) {
    if (this.company) Object.assign(entry, { org_id, updated_by: this.actor })
    const index = this.positions.get(entry.id) ?? this.entries.length
    this.entries[index] = entry
    this.positions.set(entry.id, index)
    this.state.changes["/" + entry.id] = ++this.state.revision
    this.changed.push(entry)
    this.dirty = true
  }
  private watermark() {
    return { epoch: this.state[this.epoch], cleared: Date.parse(this.state[this.cleared]) || 0 }
  }
  advance(body: Data, local = false) {
    const at = body[this.cleared]
    const action = decide("contextEpoch", { local, disable: body.disable_auto_learn, epoch: this.state[this.epoch], incoming: body[this.epoch],
      previous: this.watermark().cleared, time: Date.parse(at), dated: !!at,
      utc: typeof at === "string" && /T.*(?:Z|\+00:00)$/.test(at) && Number.isFinite(Date.parse(at)) })
    if (action === "invalid") throw new Invalid()
    if (action === "keep") return
    this.state[this.epoch] = local ? this.state[this.epoch] + 1 : body[this.epoch]
    this.state[this.cleared] = local ? stamp() : at
    if (action === "disable") this.state[this.auto] = false
    this.dirty = true
    for (const e of this.entries) this.write(local ? "clear" : "sweep", {}, e, false, this.state[this.cleared])
  }
  write(route: string, item: Data, old?: Entry, automatic = false, when = stamp()) {
    const sync = route === "sync"
    const scope = this.company ? "global" : "user"
    const fields = sync ? [...wire, "required", "status", "clear_epoch"] :
      route === "learn" ? [...editable, "id", "source_ref", "source_service"] : editable
    const input = pick(item, fields)
    const candidate = { id: crypto.randomUUID(), category: "preference", content: "", source_service: "core",
      source_ref: "", confidence: 1, active: true, pinned: false, updated_at: when, version: 1,
      scope, status: "approved", clear_epoch: 0, ...(this.company && { required: false }),
      ...(!sync && old), ...input } as Entry
    let forgottenMatch = false
    if (automatic || !old) {
      const content = normalize(candidate.content), category = candidate.category.trim().toLowerCase()
      for (const entry of this.entries) {
        if (entry.category !== category || normalize(entry.content) !== content) continue
        old ??= entry
        if (!entry.active) forgottenMatch = true
        if (!automatic) break
      }
    }
    const secret = this.company && [candidate.id, candidate.content, candidate.source_ref]
      .some(s => typeof s === "string" && redactContext(s, true) !== s)
    const change = plan("contextWrite", { route, company: this.company, secret, old: metadata(old), ...this.watermark(),
      automatic, forgottenMatch, enabled: this.state[this.auto], complete: sync && wire.every(k => Object.hasOwn(item, k)),
      ...pick(item, ["source_service", "scope", "active", "pinned", "status", "required", "clear_epoch"]) })
    if (change.skip) return change.disabled
    if (sync) {
      validate(candidate)
      const { save, ...winner } = verdict<Data>("contextMerge", { new: metadata(candidate), old: metadata(old), ...this.watermark() })
      if (!save) return
      Object.assign(candidate, winner)
    } else {
      Object.assign(candidate, old, input, change, { updated_at: when, clear_epoch: this.state[this.epoch] })
      validate(candidate)
    }
    if (old) candidate.id = old.id
    this.save(candidate)
  }
}

function settingsEvidence(input: unknown, check: (value: unknown) => boolean) {
  if (input === undefined) return undefined
  if (!record(input)) return null
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, check(v)]))
}

function checkPeerUrl(url: unknown, dispatch: boolean) {
  const malformed = typeof url !== "string" || /[\s\\]/.test(url)
  if (!allows("peerUrl", { ...urlFacts(url), dispatch, malformed })) throw new Invalid()
}

// Use the Fleet vault key when configured. As with connector accounts, isolated
// local installations keep a generated key in a separate credentials row.
function vaultKey(store: Storage, local: boolean, create = false) {
  if (!local) return store.contextSecret
  let key = store.get("context_local_key")
  if (create && !key) {
    key = crypto.randomUUID() + crypto.randomUUID()
    store.put("context_local_key", key)
  }
  return key
}
async function sealTokens(store: Storage, updates: Data) {
  const local = !store.contextSecret
  return Object.fromEntries(await Promise.all(Object.entries(updates).map(async ([name, value]) =>
    [name, value && { ...await seal(value, vaultKey(store, local, true)), digest: await hash(value), local }])))
}
export function contextPeerName(store: Storage, method: string, url: URL, digest: string) {
  const route = ask("contextRoute", method + " " + url.pathname.slice(contextPath.length + 1))
  const tokens: Record<string, PeerToken> = store.get(globalKey)?.peer_tokens ?? {}
  const key = Object.keys(tokens).find(k => equal(digest, tokens[k].digest))
  return decide("contextPeer", { route, match: !!key }) === "peer" ? key?.replace(/_token$/, "") : undefined
}
// The receiving installation attributes writes to its verified caller.
const peerEntries = (entries: Entry[]) => entries.map(({ updated_by, ...entry }) => entry)

// Resolve every entry before saving, so that one invalid entry leaves both stores unchanged.
function mergeSnapshot(personal: Tier | null, org: Tier | null, body: Data, items: Data[], globalItems: Data[]) {
  personal?.advance(body)
  org?.advance(body)
  for (const item of items) {
    const target = item.scope === "global" ? org : personal
    if (!target) throw new Invalid()
    target.write("sync", item, target.find(item.id))
  }
  if (org) for (const item of globalItems) org.write("sync", item, org.find(item.id))
}
function commit(store: Storage, tiers: (Tier | null)[], actor: string, route: string, consume?: string) {
  const writes = new Map<string, Data>()
  for (const tier of tiers) if (tier?.dirty) writes.set(tier.key, tier.state)
  const org = tiers.find(tier => tier?.company)
  if ((writes.size || consume) && store.commitContext)
    store.commitContext(writes, actor, org?.dirty ? route : "", org?.changed.map(e => e.id) ?? [], consume)
  else {
    for (const [key, value] of writes) store.put(key, value)
    if (consume) store.put(consume, null)
  }
}

/** Send one snapshot to every peer. With pull, merge each valid reply before reporting that peer as synced. */
async function pushPeers(store: Storage, peers: Data, tokens: Record<string, PeerToken>, payload: Data, current: string, pull: boolean) {
  const peer_status: Data = {}
  let merged_count = 0
  const body = JSON.stringify(payload)
  await Promise.all(services.map(async name => {
    const url = peers[name + "_url"]
    if (!url) return
    try {
      checkPeerUrl(url, true)
      const saved = tokens[name + "_token"]
      const headers = new Headers({ "Content-Type": "application/json" })
      if (saved) headers.set("Authorization", "Bearer " + await unseal(saved, vaultKey(store, saved.local)))
      const response = await fetch(url + contextPath + "/sync", { method: "POST", headers, body, redirect: "manual",
        signal: AbortSignal.timeout(5000) })
      const result = await response.json<Data>()
      const rows = result.entries ?? result.delta, globalRows = result.global_entries ?? []
      const company = !!payload.global_entries
      const status = decide("contextPeer", { success: response.ok && result.ok === true, company, pull,
        personal: !!payload.entries, owner: current === "owner", rows: Array.isArray(rows) && rows.every(record),
        sameUser: "user_ref" in result ? result.user_ref === current : undefined, sameOrg: result.org_id === org_id,
        supported: Array.isArray(result.global_entries) || result.capabilities?.includes("context_global"),
        unsupported: result.unsupported_scopes?.includes("global") })
      if (pull && status !== "failed") {
        // Load the stores again. They may have changed while the peer was answering.
        const actor = "peer:" + name
        const personal = payload.entries ? new Tier(store, "user", current, actor) : null
        const org = company && status === "ok" ? new Tier(store, "global", current, actor) : null
        if (org && !(Array.isArray(globalRows) && globalRows.every(record))) throw new Invalid()
        mergeSnapshot(personal, org, result, personal ? rows : [], globalRows)
        commit(store, [personal, org], actor, "sync")
        merged_count += (personal?.changed.length ?? 0) + (org?.changed.length ?? 0)
      }
      peer_status[name] = status === "failed" ? { ok: false } :
        { ok: true, unsupported_scopes: status === "personal" ? ["global"] : [] }
    } catch (e) {
      if (isBlastoRuntimeError(e)) throw e
      peer_status[name] = { ok: false }
    }
  }))
  return { ...(pull && { merged_count }), peer_status, unsupported_scopes: Object.values(peer_status).some(p => p.unsupported_scopes?.length) ? ["global"] : [] }
}

function markdown(entries: Entry[], lang: Language) {
  const blocks: string[] = []
  for (const scope of ["global", "user"]) {
    const lines = entries.filter(e => e.scope === scope).map(e => `- [${e.category}] ${e.content}`)
    if (lines.length) blocks.push("## " + t(scope === "global" ? "context_company" : "context_personal", lang) + "\n\n" + lines.join("\n"))
  }
  return new Response(blocks.join("\n\n") + "\n", { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" } })
}

function visibleEntries(source: Entry[], q: Data, admin: boolean, redact: boolean) {
  const query = normalize(q.q ?? "")
  const entries: Entry[] = []
  for (const e of source) {
    if (!allows("contextVisible", { admin, active: e.active, pinned: e.pinned, status: e.status,
      inactive: q.include_forgotten === "true" || q.include_inactive === "true",
      export: redact, suggested: q.include_suggested === "true", pin: q.pinned || undefined,
      source: q.source_service, source_service: e.source_service, category: e.category, filterCategory: q.category,
      matches: normalize(e.content).includes(query) })) continue
    const entry = { ...e }
    if (!admin) delete entry.updated_by
    if (redact) {
      for (const field of ["content", "id", "source_ref", "updated_by"] as const)
        if (entry[field]) entry[field] = redactContext(entry[field], e.scope === "global")
    }
    entries.push(entry)
  }
  return entries
}

function updateSettings(personal: Tier, org: Tier, body: Data, peers: Data, credentials: Data, sealed: Data) {
  for (const tier of [personal, org]) {
    if (!(tier.auto in body)) continue
    tier.state[tier.auto] = body[tier.auto]
    tier.state.revision++
    tier.dirty = true
  }
  const global = org.state
  let changed = false
  for (const name of services) {
    const key = name + "_url"
    const src = body.peers && key in body.peers ? body.peers : body
    if (key in src) {
      const url = src[key]
      if (url !== "") checkPeerUrl(url, false)
      peers[key] = url.replace(/\/+$/, "")
      global.peers ??= {}
      global.peers[key] = peers[key]
      changed = true
    }
    const token = name + "_token"
    if (token in sealed) {
      if (sealed[token]) credentials[token] = sealed[token]
      else delete credentials[token]
      global.peer_tokens = credentials
      changed = true
    }
  }
  if (changed) {
    global.revision++
    org.dirty = true
  }
}

export function systemContext(store: Storage, method: string, url: URL, body: Data = {}, current = "owner",
  role = current === "owner" ? "owner" : "member", peer: boolean | "service" = false,
  lang: Language = "en", actor = current, expires?: (at: number) => void): Response | Promise<Response> {
  try {
    if (!record(body)) throw new Invalid()
    const action = decodeURIComponent(url.pathname.slice(contextPath.length + 1))
    const route = ask("contextRoute", method + " " + action)
    const admin = allows("globalContextAdmin", { core_role: role })
    const q = Object.fromEntries(url.searchParams)
    const sync = route === "sync"
    const settings = route === "settings"
    const batch: Data[] = (route === "learn" || sync) && "entries" in body ? body.entries : []
    const globalBatch: Data[] = sync && "global_entries" in body ? body.global_entries : []
    if (!Array.isArray(batch) || !Array.isArray(globalBatch)) throw new Invalid()
    const items = route === "learn" && "entry" in body ? [body.entry, ...batch] :
      route === "learn" && !batch.length && "content" in body ? [body] : batch
    if (!items.every(record) || !globalBatch.every(record)) throw new Invalid()
    const personalPayload = "clear_epoch" in body || "cleared_at" in body || items.some(e => e.scope !== "global")
    const globalPayload = "global_entries" in body || "global_clear_epoch" in body || "global_cleared_at" in body
    const updates = settings ? body.peer_tokens : undefined
    const tokens = settingsEvidence(updates, token => typeof token === "string" && !/[^!-~]/.test(token))
    const request = plan("contextPlan", {
      otherUsers: route === "list" && Object.values<Data>(store.get("users") ?? {}).some(u => u.id !== "owner" && u.active !== false),
      sync: route === "commit" ? body.sync : undefined,
      route, admin, owner: current === "owner", peer: peer === true, service: peer === "service",
      scope: sync ? body.scope : q.scope ?? body.scope, source_service: q.source_service || body.source_service,
      personalPayload, globalPayload, globalItems: items.some(e => e.scope === "global"),
      snapshot: "entries" in body || personalPayload || globalPayload,
      suggestions: items.some(e => e.status === "suggested"),
      legacyUrls: services.some(name => name + "_url" in body), tokens,
      peers: settings ? settingsEvidence(body.peers, () => true) : undefined,
      format: q.format, filterPin: q.pinned || undefined, ids: route === "approve" ? body.ids : undefined,
      ...pick(body, ["auto_learn", "global_auto_learn", "explicit", "required", "disable_auto_learn", "confirm",
        "revision", "global_revision", "org_id", "user_ref"]),
    })
    if (request.useRef) {
      if (!allows("tenantUser", body.user_ref)) throw new Invalid("user_required")
      current = body.user_ref
    }
    if (route === "preview") {
      const { scope } = request
      const tier = new Tier(store, scope, current, actor)
      return previewImport(body, scope, tier.entries).then(({ preview, counts }) => {
        store.put(previewKey(preview.preview_id, scope, current), preview)
        expires?.(Date.parse(preview.expires_at))
        const candidates = preview.items.map(i => i.status === "forgotten_before" ? { ...i, status: "previously_forgotten" } : i)
        return Response.json({ ok: true, api_version, capabilities: contextCapabilities, ...preview, counts, candidates },
          { headers: { "Cache-Control": "no-store" } })
      }).catch(e => contextFailure(e, lang))
    }
    const execute = (sealed: Data = {}, report?: Data): Response | Promise<Response> => {
      const personal = new Tier(request.loadUser ? store : null, "user", current, actor)
      const org = new Tier(store, "global", current, actor)
      const { scope, company } = request
      const tier = scope === "global" ? org : personal
      const user = personal.state, global = org.state
      const peers: Data = Object.fromEntries(services.map(name => {
        const key = name + "_url"
        return [key, global.peers?.[key] ?? ""]
      }))
      const credentials = global.peer_tokens ?? {}
      const data: Data = {}
      let consume: string | undefined
      if (route === "commit") {
        consume = previewKey(typeof body.preview_id === "string" ? body.preview_id : "", scope, current)
        Object.assign(data, commitImport(body, scope, store.get(consume), entry => {
          const size = tier.entries.length
          tier.write("learn", entry)
          return tier.entries.length === size
        }))
      } else if (route === "list" || route === "export") {
        const source = scope === "all" ? [...org.entries, ...personal.entries] : tier.entries
        const entries = visibleEntries(source, q, admin, route === "export")
        if (route === "export" && q.format === "markdown") return markdown(entries, lang)
        Object.assign(data, { entries, service: "core", multi_user: request.multi_user })
      } else if (settings) {
        updateSettings(personal, org, body, peers, credentials, sealed)
      } else if (route === "clear") {
        tier.advance(body, true)
        data.cleared_count = tier.changed.length
      } else if (route === "approve") {
        for (const old of org.entries) if (body.ids.includes(old.id)) org.write(route, {}, old)
        data.approved = org.changed
      } else if (route === "learn") {
        for (const item of items) {
          const input = "required" in body ? { required: body.required, ...item } : item
          if (tier.write(route, input, tier.find(item.id), request.automatic)) data.skipped = true
        }
        data.learned = tier.changed
        if (!data.skipped) data.entries = tier.entries.filter(e => e.active)
      } else if (sync) {
        mergeSnapshot(request.personal ? personal : null, company ? org : null, body, items, globalBatch)
        const entries = request.personal ? personal.entries : []
        Object.assign(data, { service: "core", entries, unsupported_scopes: [],
          merged_count: personal.changed.length + org.changed.length,
          delta: entries.filter(e => user.changes["/" + e.id] > (body.revision ?? 0)),
          ...(request.personal && { user_ref: current }), ...(company && { org_id, global_entries: admin ? org.entries : peerEntries(org.entries) }) })
      } else {
        const id = route === "pin" ? action.slice(0, -4) : action
        const old = tier.find(id)
        if (!old) throw new Invalid("not_found")
        tier.write(route, pick(body, route === "pin" ? ["pinned"] : route === "edit" ? editable : []), old)
        data.entry = tier.changed[0]
        if (route === "forget") data.forgotten = true
      }
      if (route === "list" || settings) Object.assign(data, { auto_learn: user.auto_learn, peers,
        peer_auth: Object.fromEntries(services.map(name => [name, !!credentials[name + "_token"]])) })
      commit(store, [personal, org], actor, route, consume)
      const response = { ok: true, api_version, scope, revision: tier.state.revision, global_revision: global.revision,
        capabilities: contextCapabilities, can_edit_global: admin, global_auto_learn: global.global_auto_learn,
        clear_epoch: user.clear_epoch, cleared_at: user.cleared_at, global_clear_epoch: global.global_clear_epoch,
        global_cleared_at: global.global_cleared_at, ...data, ...report }
      const reply = (extra = {}) => Response.json({ ...response, ...extra }, { headers: { "Cache-Control": "no-store" } })
      if (!request.push || report || (consume && !tier.changed.length)) return reply()
      const snapshot = { source_service: "core", scope, revision: response.revision,
        ...(request.personal && { user_ref: current, entries: personal.entries, clear_epoch: user.clear_epoch, cleared_at: user.cleared_at }),
        ...(company && { org_id, global_entries: peerEntries(org.entries), global_clear_epoch: global.global_clear_epoch,
          global_cleared_at: global.global_cleared_at }) }
      // A sync also pulls, so answer from the stores as they are after the peers' changes.
      return pushPeers(store, peers, credentials, snapshot, current, sync).then(report =>
        sync ? execute({}, report) : reply(consume ? { ...report, peers: report.peer_status } : report))
    }
    // Seal before loading either snapshot so other requests cannot interleave with its commit.
    return updates ? sealTokens(store, updates).then(execute).catch(e => contextFailure(e, lang)) : execute()
  } catch (e) {
    return contextFailure(e, lang)
  }
}

export function autoLearnFromJob(store: Storage, job: Data) {
  const provider = job.result_provider || job.provider
  if (!allows("learnsFromJob", { provider: !!provider, status: job.status })) return
  return systemContext(store, "POST", new URL(contextPath + "/learn", "https://core.blasto.dev"), { entry: {
    category: "preference", content: "Use " + provider + " for " + (job.kind || "code") + " tasks",
    source_ref: job.task_id, confidence: 0.8,
  } }, job.owner_user_id)
}
