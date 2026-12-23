import type { Fleet } from "./fleet"
import type { Env } from "./index"
import { check, host, matches, seal, unseal, totp, vault, type Data } from "./secrets_vault"
import { Connector } from "./onepassword"
import { bridge } from "./webauthn_bridge"

export const info = {
  api_version: "2026-12-22",
  capabilities:
    "remote_desktop_control onepassword_connector core_secrets_vault remote_credential_fill remote_webauthn_bridge".split(
      " ",
    ),
}
const limits = {
  fps: [1, 60],
  quality: [1, 100],
  scale: [0.1, 4],
  viewport_width: [1, 16384],
  viewport_height: [1, 16384],
}
function settings(s: Data, b: Data) {
  for (const [k, [lo, hi]] of Object.entries(limits))
    if (k in b) {
      const v = b[k]
      check(Number.isFinite(v) && v >= lo && v <= hi && (k === "scale" || Number.isInteger(v)))
      s[k] = v
    }
  for (const k of ["title", "url", "app_name", "mode", "window_id"])
    if (k in b) {
      check(typeof b[k] === "string")
      s[k] = b[k]
    }
  check(["browser", "app", "desktop"].includes(s.mode))
}
function input(b: Data, s: Data) {
  const type = b.type || b.action
  check(
    "mouse_move mouse_down mouse_up click double_click right_click drag scroll key_down key_up type_text shortcut"
      .split(" ")
      .includes(type),
  )
  const e: Data = { type, source: b.source ?? "human" }
  for (const k of ["button", "dx", "dy", "key", "text", "shortcut", "keys", "modifiers"])
    if (k in b) e[k] = b[k]
  for (const prefix of ["", "to_"])
    for (const [axis, size] of [
      ["x", s.viewport_width],
      ["y", s.viewport_height],
    ]) {
      const p = prefix + axis,
        n = prefix + "n" + axis
      if (n in b || p in b) {
        const f = n in b ? b[n] : b[p] / size
        check(Number.isFinite(f) && f >= 0 && f <= 1)
        e[p] = Math.round(f * size)
        e[n] = f
      }
    }
  return e
}
function project({ queue, challenges, ...session }: Data) {
  return {
    ...session,
    pending_count: queue.length,
    display_pending: queue.some((e: Data) => e.type !== "webauthn"),
  }
}
function fail(status: number) {
  return Response.json({ ok: false }, { status })
}
export class Remote {
  private frames = new Map<string, Data>()
  constructor(
    private fleet: Fleet,
    private env: Env,
    private storeId: string,
  ) {}
  async handle(url: URL, method: string, b: Data, current = "owner") {
    const path = url.pathname.slice(5),
      q = Object.fromEntries(url.searchParams),
      now = Date.now()
    if (["health", "status", "capabilities"].includes(path) && method === "GET")
      return Response.json({ ok: true, ...info })
    const workspace = q.workspace || b.workspace || q.project || "default"
    check(typeof workspace === "string")
    const owner = this.fleet.get("owner")?.username ?? ""
    const context = current === "owner" ? "remote:" + owner.length + ":" + owner + ":" + workspace :
      "remote-user:" + encodeURIComponent(current) + ":" + workspace,
      key = this.env.BLASTO_MASTER_KEY || this.env.CORE_SECRET_KEY || this.env.FOREMAN_SECRET_KEY || this.storeId
    const before = this.fleet.get(context)
    const state = before ? await unseal(key, before, context) : { sessions: {}, items: {}, config: {} }
    let r
    if (path.startsWith("secrets")) {
      r = vault(state.items, method, path, b, q, workspace, now)
      if (method === "GET" && path === "secrets" && Object.keys(q).every((k) => k === "project"))
        r = { secrets: [...(r.secrets ?? []), ...this.fleet.connections("", current).list()] }
    } else if (path.startsWith("connectors")) {
      const op = path.split("/").pop()!
      r = await new Connector(op === "configure" ? b : state.config, this.env.ONEPASSWORD_ADAPTER_URL).handle(
        state,
        method,
        op,
        b,
        q,
        now,
      )
    } else
      r = await this.sessions(
        state,
        method,
        path,
        b,
        now,
        new Connector(state.config, this.env.ONEPASSWORD_ADAPTER_URL),
      )
    if (r instanceof Response) return r
    if (method === "GET" && path.endsWith("/frame") && q.compact && "frame" in r) r = { frame: r.frame }
    if (method !== "GET" && !path.endsWith("/frame")) {
      const after = await seal(key, state, context)
      if (before !== this.fleet.get(context)) return fail(409)
      this.fleet.put(context, after)
    }
    return Response.json({ ok: true, ...r }, { headers: { "Cache-Control": "no-store" } })
  }
  private async sessions(
    state: Data,
    method: string,
    path: string,
    b: Data,
    now: number,
    connector: Connector,
  ) {
    const sessions = state.sessions
    const [, id, ...parts] = path.split("/")
    if (!id) {
      if (method === "GET") return { ...info, sessions: Object.values<Data>(sessions).map(project) }
      check(method === "POST")
      const s = {
        id: crypto.randomUUID(),
        worker: b.worker ?? "default",
        mode: "desktop",
        title: "",
        url: "",
        app_name: "",
        viewport_width: 1280,
        viewport_height: 720,
        fps: 15,
        quality: 80,
        scale: 1,
        controller: "ai",
        controlOwner: "ai",
        windows: [],
        active_window_id: null,
        audit_trail: [],
        queue: [],
        challenges: [],
        created_at: now,
        updated_at: now,
      }
      settings(s, b)
      sessions[s.id] = s
      return { session: project(s) }
    }
    if (!Object.hasOwn(sessions, id)) return fail(404)
    const s = sessions[id],
      queue = (s.queue = s.queue.filter((e: Data) => !e.expires_at || e.expires_at > now)),
      route = parts.join("/")
    const audit = (action: string, extra: Data = {}) => {
      s.audit_trail.push({ action, at: now, ...extra })
      s.audit_trail = s.audit_trail.slice(-200)
    }
    const control = (action: string) => {
      const modes: Data = { takeover: "human", release_to_ai: "ai", pause_ai: "paused", resume_ai: "ai" }
      check(Object.hasOwn(modes, action))
      s.controller = modes[action]
      s.controlOwner = s.controller === "ai" ? "ai" : "user"
      for (let i = queue.length - 1; i >= 0; i--)
        if (queue[i].source && queue[i].source !== s.controller) queue.splice(i, 1)
      audit(action, { actor: b.actor ?? "human", reason: b.reason ?? "" })
    }
    if (route === "frame" && ["GET", "POST"].includes(method)) {
      let f: Data = this.frames.get(id) ?? { seq: 0, updated_at: now }
      if (method === "POST") {
        f = { seq: f.seq + 1, updated_at: now }
        for (const k of ["frame_data_url", "frame_url", "width", "height", "scale", "quality", "fps"])
          if (k in b) f[k] = b[k]
        this.frames.set(id, f)
      }
      const frame = {
        width: s.viewport_width,
        height: s.viewport_height,
        scale: s.scale,
        quality: s.quality,
        fps: s.fps,
        ...f,
      }
      if (method === "POST") return { seq: f.seq, updated_at: now }
      return { ...frame, frame }
    }
    if (route === "windows" && ["GET", "POST"].includes(method)) {
      if (method === "POST") {
        check(Array.isArray(b.windows))
        s.windows = b.windows
        s.active_window_id = b.active_window_id ?? null
      }
      return { windows: s.windows, active_window_id: s.active_window_id }
    }
    if (parts[0] === "webauthn" && parts[1] === "challenges") return bridge(s, method, parts.slice(2), b, now)
    if (method === "GET" && !route) return { session: project(s) }
    if (method === "DELETE" && !route) {
      delete sessions[id]
      this.frames.delete(id)
      return {}
    }
    if ((method === "PATCH" && !route) || (method === "POST" && route === "focus")) {
      if (route && !("mode" in b)) {
        if ("url" in b) s.mode = "browser"
        else if ("window_id" in b || "app_name" in b) s.mode = "app"
      }
      settings(s, b)
      if ("window_id" in b) s.active_window_id = b.window_id
      if (route)
        queue.push({ type: "focus", mode: s.mode, app_name: s.app_name, url: s.url, window_id: s.window_id })
      audit(route || "settings")
    } else if (method !== "POST") return fail(405)
    else if (route === "control") control(b.action)
    else if (route === "input") {
      const e = input(b, s)
      if (e.source === "human" && (b.takeover === true || b.allow_override === true)) control("takeover")
      if (!["ai", "human"].includes(e.source) || e.source !== s.controller) return fail(409)
      check(queue.length < 512)
      queue.push(e)
      return { input: e }
    } else if (route === "pending") {
      check(b.worker === s.worker)
      const commands = []
      const retained = []
      for (const e of queue) {
        if ((b.display_only && e.type === "webauthn") || (b.webauthn_only && e.type !== "webauthn")) {
          retained.push(e)
          continue
        }
        if (e.type === "fill") {
          const { values, ...meta } = e
          commands.push({ ...meta, sealed: await seal(this.env.BLASTO_WORKER_KEY!, values, id) })
        } else commands.push(e)
      }
      s.queue = retained
      return { commands }
    } else if (route === "fill-credential") {
      if (s.controller === "paused") return fail(409)
      const { provider, item_id, vault_id, fields = ["username", "password"] } = b
      check(
        provider === "1password" || (provider === "core_secrets" && state.items[item_id]?.kind === "login"),
      )
      const item =
        provider === "1password" ? await connector.resolve(vault_id, item_id) : state.items[item_id]
      check(!s.url || !(item.domains?.length || item.urls?.length) || matches(item, s.url))
      check(
        Array.isArray(fields) &&
          fields.length &&
          fields.every((k) => ["username", "password", "totp"].includes(k)),
      )
      const values = await Promise.all(fields.map((k) => (k === "totp" ? totp(item.totp_secret) : item[k])))
      check(values.every(Boolean))
      queue.push({ type: "fill", masked: true, fields, values, url: s.url, expires_at: now + 30000 })
      audit("fill-credential", { provider, fields, masked: true, domain: host(s.url) })
      return { masked: true }
    } else return fail(404)
    s.updated_at = now
    return { session: project(s) }
  }
}
