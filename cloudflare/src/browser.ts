import { metadata } from "./contract"
import { equal } from "./auth"
import type { Fleet } from "./fleet"
import { selectWorker } from "./routing"

// Isolated browser sessions, each controlled by either the AI or a person. Keep in sync with browser.py.
type Data = Record<string, any>
type Controller = "ai" | "human"

// The contract with other services. Keep in sync with fleet.py.
export const API_VERSION = metadata.api_version
export const CORE_CAPABILITIES = metadata.capabilities
const ERRORS: Record<number, string> = { 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict" }

/** Add the contract fields to a response. Fields it already has win. */
export const versioned = (data: Data, status = 200): Data => ({ ok: status < 400, api_version: API_VERSION,
  ...(status >= 400 && { error: ERRORS[status] ?? "invalid_request" }), ...data })

export interface Session {
  owner_user_id?: string
  id: string
  bot_id: string | null
  workspace_id: string | null
  worker_id: string
  profile_id: string
  status: "active" | "closed"
  controller: Controller
  url: string
  title: string
  viewport: { width: number; height: number }
  actions: Data[]
  created_at: string
  updated_at: string
  page?: Data
}
export interface Sessions { key: string; sessions: Record<string, Session> }

/**
 * Runs one isolated browser context per session, for example over CDP or Playwright.
 *
 * worker_id and profile_id identify the context. Methods update the session's url and title, and may
 * keep JSON state in session.page, which clients never see. Calls are serialized, so a driver must
 * bound how long each one takes.
 */
export interface BrowserDriver {
  open(session: Session): Promise<void>
  perform(session: Session, action: string, params: Data): Promise<Data>
  frame(session: Session): Promise<string>  // an image data URL
  close(session: Session): Promise<void>
}

const ACTIONS = ["navigate", "click", "type", "key", "scroll", "screenshot", "dom_snapshot", "back", "forward", "reload"]
const BLANK = "about:blank"
const MAX_ACTIONS = 50  // recent actions kept per session
const MAX_CLOSED = 20  // closed sessions kept for inspection
const VIEW_TTL_S = 300
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";")

/** Tracks navigation and input without a browser binary or network access. */
export class MockBrowserDriver implements BrowserDriver {
  async open(session: Session) {
    session.page = { history: [session.url], index: 0 }
    this.load(session)
  }

  private load(session: Session) {
    const page = session.page!
    Object.assign(page, { scroll: [0, 0], fields: {}, focus: "body" })
    session.url = page.history[page.index]
    session.title = new URL(session.url).hostname || "New tab"
  }

  async perform(session: Session, action: string, params: Data): Promise<Data> {
    const page = session.page!
    switch (action) {
      case "navigate":
        page.history = [...page.history.slice(0, page.index + 1), params.url].slice(-MAX_ACTIONS)
        page.index = page.history.length - 1
        this.load(session)
        break
      case "back":
      case "forward": {
        const index = page.index + (action === "forward" ? 1 : -1)
        if (index >= 0 && index < page.history.length) {
          page.index = index
          this.load(session)
        }
        break
      }
      case "reload":
        this.load(session)
        break
      case "click":
        page.focus = params.selector ?? "body"
        break
      case "type": {
        const field = params.selector ?? page.focus
        // Keep only the length, because a person may be typing a password.
        const length = Object.hasOwn(page.fields, field) ? page.fields[field] : 0
        page.fields = { ...page.fields, [field]: length + params.text.length }
        break
      }
      case "scroll":
        page.scroll = [Math.max(0, page.scroll[0] + params.x), Math.max(0, page.scroll[1] + params.y)]
        return { scroll: page.scroll }
      case "screenshot":
        return { screenshot: await this.frame(session) }
      case "dom_snapshot": {
        const inputs = Object.entries(page.fields).map(([selector, length]) =>
          `<input data-selector="${escape(selector)}" data-length="${length}">`).join("")
        return { dom: `<html><head><title>${escape(session.title)}</title></head><body>${inputs}</body></html>` }
      }
    }
    return {}
  }

  async frame({ viewport: { width, height }, title, url }: Session) {
    return "data:image/svg+xml," + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect width="100%" height="100%" fill="#f7f6f2"/><g font-family="sans-serif" fill="#302d29">` +
      `<text x="24" y="48" font-size="24">${escape(title)}</text>` +
      `<text x="24" y="80" font-size="14">${escape(url)}</text></g></svg>`)
  }

  async close() {}
}

class Refused extends Error {
  constructor(readonly status: number, error: string, readonly details: Data = {}) {
    super(error)
  }
}
const valid = (condition: unknown) => {
  if (!condition) throw Error("invalid")
}
const text = (v: unknown, limit = 200) => {
  valid(typeof v === "string" && v && v.length <= limit)
  return v as string
}
const number = (v: unknown) => {
  valid(Number.isFinite(v))
  return v as number
}
const name = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9][\w.-]*$/.test(v)

function checkUrl(value: unknown) {
  if (value === BLANK) return BLANK
  const url = new URL(text(value, 10000))
  valid(["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
  return value as string
}

/** Return only the validated parameters of an action. */
function actionParams(action: string, d: Data): Data {
  const target = d.selector == null ? {} : { selector: text(d.selector, 1000) }
  switch (action) {
    case "navigate": return { url: checkUrl(d.url) }
    case "click": return "selector" in target ? target : { x: number(d.x), y: number(d.y) }
    case "type": return { ...target, text: text(d.text, 100000) }
    case "key": return { key: text(d.key) }
    case "scroll": return { x: number(d.x ?? 0), y: number(d.y ?? 0) }
  }
  return {}
}

const shown = ({ page, ...session }: Session) => session
export const reply = (data: Data, status = 200) =>
  Response.json(versioned(data, status), { status, headers: { "Cache-Control": "no-store" } })

/** Count active sessions per worker. */
export function sessionLoads(doc: Sessions | null, current?: string) {
  const loads = new Map<string, number>()
  for (const s of Object.values(doc?.sessions ?? {}))
    if (s.status === "active" && (!current || (s.owner_user_id ?? "owner") === current))
      loads.set(s.worker_id, (loads.get(s.worker_id) ?? 0) + 1)
  return loads
}

export class BrowserSessions {
  constructor(private fleet: Fleet, private driver: BrowserDriver = new MockBrowserDriver()) {}

  // Serialized, so a takeover waits for the running action and blocks the next one.
  private tail: Promise<unknown> = Promise.resolve()
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.catch(() => {})
    return result
  }

  private read(): Sessions {
    return this.fleet.get("browser") ?? { key: "", sessions: {} }
  }

  private find(doc: Sessions, id: string) {
    if (!Object.hasOwn(doc.sessions, id)) throw new Refused(404, "unknown_session")
    return doc.sessions[id]
  }

  private edit<T>(id: string, change: (session: Session) => Promise<T>) {
    return this.exclusive(async () => {
      const doc = this.read()
      const session = this.find(doc, id)
      if (session.status !== "active") throw new Refused(409, "session_closed")
      const result = await change(session)
      session.updated_at = new Date().toISOString()
      this.fleet.put("browser", doc)
      return result
    })
  }

  private record(session: Session, entry: Data) {
    session.actions = [...session.actions, { ...entry, at: new Date().toISOString() }].slice(-MAX_ACTIONS)
  }

  private checkTurn(session: Session, actor: Controller) {
    if (session.controller !== actor)
      throw new Refused(409, actor === "ai" ? "paused_for_human" : "controlled_by_ai",
        { controller: session.controller, session_id: session.id })
  }

  private create(d: Data, current: string) {
    const { bot_id = null, workspace_id = null, worker_id = null, initial_url, viewport } = d
    valid([bot_id, workspace_id, worker_id].every((v) => v === null || name(v)))
    const url = checkUrl(initial_url || BLANK)
    const { width = 1280, height = 720 } = viewport ?? {}
    valid([width, height].every((v) => Number.isInteger(v) && v >= 1 && v <= 4096))
    return this.exclusive(async () => {
      const doc = this.read()
      const { nodes, workspaces } = this.fleet.placement()
      const home = Object.values(doc.sessions).reverse()
        .find((s) => (s.owner_user_id ?? "owner") === current && s.status === "active" && workspace_id && s.workspace_id === workspace_id)?.worker_id
      const worker = selectWorker(nodes.filter((n) => !worker_id || n.node_id === worker_id),
        { needs_browser: true }, sessionLoads(doc), home ?? workspaces[workspace_id])
      if (!worker) throw new Refused(409, "no_capable_worker")
      const id = crypto.randomUUID(), now = new Date().toISOString()
      const session: Session = { owner_user_id: current, id, bot_id, workspace_id, worker_id: worker.node_id, profile_id: "session-" + id,
        status: "active", controller: "ai", url, title: "", viewport: { width, height }, actions: [],
        created_at: now, updated_at: now }
      await this.driver.open(session)
      doc.sessions[id] = session
      doc.key ||= crypto.randomUUID() + crypto.randomUUID()
      this.fleet.put("browser", doc)
      return shown(session)
    })
  }

  private close(id: string) {
    return this.exclusive(async () => {
      const doc = this.read()
      const session = this.find(doc, id)
      if (session.status === "active") {
        await this.driver.close(session)
        delete session.page
        Object.assign(session, { status: "closed", updated_at: new Date().toISOString() })
        const closed = Object.values(doc.sessions).filter((s) => s.status === "closed" && s !== session &&
          (s.owner_user_id ?? "owner") === (session.owner_user_id ?? "owner"))
        for (const old of closed.slice(0, -MAX_CLOSED)) delete doc.sessions[old.id]
        this.fleet.put("browser", doc)
      }
      return shown(session)
    })
  }

  private control(id: string, { controller, actor = null, reason = null }: Data) {
    valid(["ai", "human"].includes(controller))
    for (const note of [actor, reason]) if (note !== null) text(note, 500)
    return this.edit(id, async (session) => {
      // Only a person ends their own takeover.
      if (controller === "ai" && actor === "ai") this.checkTurn(session, "ai")
      session.controller = controller
      this.record(session, { action: "control", controller, actor, reason })
      return session
    }).then(shown)
  }

  private act(id: string, d: Data) {
    const action: string = d.action
    valid(ACTIONS.includes(action))
    const actor = d.actor === "human" ? "human" : "ai"
    const params = actionParams(action, d)
    return this.edit(id, async (session) => {
      if (!this.fleet.placement().nodes.some((n) => n.node_id === session.worker_id))
        throw new Refused(409, "worker_unavailable")
      this.checkTurn(session, actor)
      const result = await this.driver.perform(session, action, params)
      // Typed text and keys may be credentials, so they never reach the history.
      const { text, key, ...visible } = params
      this.record(session, { action, actor, ...visible })
      return { result, session }
    }).then(({ result, session }) => ({ ok: true, action, result, session: shown(session) }))
  }

  private async sign(id: string, expires: string) {
    const encoder = new TextEncoder()
    // Importing an empty key fails, but without a stored key there is no session to view.
    const key = await crypto.subtle.importKey("raw", encoder.encode(this.read().key || "none"),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(id + "." + expires))
    return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, "0")).join("")
  }

  private async viewToken(id: string) {
    const expires = String(Math.floor(Date.now() / 1000) + VIEW_TTL_S)
    return expires + "." + await this.sign(id, expires)
  }

  /** Check a token that lets its holder watch one session without signing in. */
  private async mayView(id: string, token: string) {
    const [expires, signature = ""] = token.split(".")
    return /^\d+$/.test(expires) && Number(expires) > Date.now() / 1000 &&
      equal(signature, await this.sign(id, expires))
  }

  /** Return the current frame. A viewer's own token is returned as is, so it cannot be extended. */
  private async frame(id: string, token: string) {
    const session = this.find(this.read(), id)
    const { url, title, viewport, controller, worker_id, status, updated_at } = session
    const frame = status === "active" ? await this.driver.frame(session) : null
    return this.fleet.connections("", session.owner_user_id).redact({ session_id: id, frame, url, title, viewport, controller, worker_id,
      status, updated_at, view_token: token || await this.viewToken(id) })
  }

  /** Send frames until the session closes, the viewer's token expires or the viewer leaves. */
  private watch(id: string, token: string) {
    const encoder = new TextEncoder()
    let started = false, open = true
    return new Response(new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (started) await new Promise((done) => setTimeout(done, 1000))
        started = true
        if (!open) return
        const frame = await this.frame(id, token)
        if (!open) return
        controller.enqueue(encoder.encode("data: " + JSON.stringify(versioned(frame)) + "\n\n"))
        if (frame.status !== "active" || (token && !(await this.mayView(id, token)))) controller.close()
      },
      cancel: () => {
        open = false
      },
    }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } })
  }

  /** Serve /api/browser/sessions*. Streams also accept a view token instead of an administrator. */
  async handle(url: URL, method: string, d: Data, admin: boolean, current = "owner"): Promise<Response> {
    const match = url.pathname.match(/^\/api\/browser\/sessions(?:\/([\w-]+)(?:\/(control|action|stream))?)?$/)
    const id = match?.[1] ?? "", verb = match?.[2]
    const route = method + " " + (id && (verb ?? "session"))
    let token = route === "GET stream" ? url.searchParams.get("view_token") ?? "" : ""
    if (!token || !(await this.mayView(id, token))) {
      if (!admin) return reply({}, 401)
      token = ""
    }
    if (!match) return reply({}, 404)
    const send = (data: Data) => reply(this.fleet.connections("", current).redact(data))
    try {
      // Session IDs and owners are immutable. Only a verified stream token bypasses ownership.
      if (id && !token && (this.find(this.read(), id).owner_user_id ?? "owner") !== current)
        throw new Refused(404, "unknown_session")
      switch (route) {
        case "GET ": {
          const filters = (["bot_id", "worker_id", "status"] as const).filter((k) => url.searchParams.has(k))
          return send({ sessions: Object.values(this.read().sessions)
            .filter((s) => (s.owner_user_id ?? "owner") === current &&
              filters.every((k) => s[k] === url.searchParams.get(k))).map(shown) })
        }
        case "POST ": return send(await this.create(d, current))
        case "GET session": return send(shown(this.find(this.read(), id)))
        case "DELETE session": return send(await this.close(id))
        case "POST control": return send(await this.control(id, d))
        case "POST action": return send(await this.act(id, d))
        case "GET stream": {
          const frame = await this.frame(id, token)
          return url.searchParams.get("format") === "sse" ? this.watch(id, token) : reply(frame)
        }
      }
      return reply({}, 404)
    } catch (e) {
      if (e instanceof Refused) return reply({ error: e.message, ...e.details }, e.status)
      throw e
    }
  }
}
