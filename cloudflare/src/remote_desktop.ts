import type { Fleet } from "./fleet"
import type { Env } from "./index"
import { hash } from "./auth"
import { allows, ask, decide } from "./blasto-policy"
import { check, host, matches, seal, unseal, totp, vault, type Data } from "./secrets_vault"
import { Connector } from "./onepassword"
import { bridge } from "./webauthn_bridge"
import { StorageUnavailable } from "./db/store"
import type { requestEffects } from "./db/request_effects"

export interface RemoteFrames {
  read(id: string, now: number, context: string, sequenceOnly: boolean): Promise<Data | undefined>
  create(id: string): void
  write(id: string, frame: Data, previous: number | undefined, context: string): Promise<void>
  remove(id: string): Promise<void>
}

export const info = {
  api_version: "2026-12-22",
  capabilities:
    "remote_desktop_control onepassword_connector core_secrets_vault remote_credential_fill remote_webauthn_bridge".split(
      " ",
    ),
}
const display = ["fps", "quality", "scale", "viewport_width", "viewport_height", "title", "url", "app_name", "mode", "window_id"]
function settings(s: Data, b: Data) {
  const changes = Object.fromEntries(display.filter((k) => k in b).map((k) => [k, b[k]]))
  check(allows("remoteSettings", { changes, mode: changes.mode ?? s.mode }))
  Object.assign(s, changes)
}
function input(b: Data, s: Data) {
  const type = b.type || b.action, e: Data = { type, source: b.source ?? "human" }, fractions: number[] = []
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
        fractions.push(f)
        e[p] = Math.round(f * size)
        e[n] = f
      }
    }
  check(allows("remoteInput", { type, fractions }))
  return e
}
function project({ queue, challenges, ...session }: Data): Data {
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
    private frameRows?: RemoteFrames,
    private effect?: ReturnType<typeof requestEffects>["run"],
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
    if (!key) throw new StorageUnavailable("missing key for remote workspace")
    const before = this.fleet.get(context)
    const state = before ? await unseal(key, before, context) : { sessions: {}, items: {}, config: {} }
    let r
    if (path.startsWith("secrets")) {
      r = vault(state.items, method, path, b, q, workspace, now)
      if (method === "GET" && path === "secrets" && Object.keys(q).every((k) => k === "project"))
        r = { secrets: [...(r.secrets ?? []), ...this.fleet.connections("", current).list()] }
    } else if (path.startsWith("connectors")) {
      const op = path.split("/").pop()!, adapter = this.env.ONEPASSWORD_ADAPTER_URL
      const verify = op === "configure" ? (probe: () => Promise<number>) =>
        this.outside("onepassword-configure", [context, state.config, b, adapter], probe) : undefined
      const connector = new Connector(op === "configure" ? b : state.config, adapter)
      const read = () => connector.handle(state, method, op, b, q, now, verify)
      r = method === "GET" && connector.mode && connector.mode !== "mock"
        ? await this.outside("onepassword-read", [context, state.config, adapter, op, q], read)
        : await read()
    } else
      r = await this.sessions(
        state,
        method,
        path,
        b,
        now,
        new Connector(state.config, this.env.ONEPASSWORD_ADAPTER_URL),
        context,
      )
    if (r instanceof Response) return r
    if (method === "GET" && path.endsWith("/frame") && q.compact && "frame" in r) r = { frame: r.frame }
    if (method !== "GET" && !path.endsWith("/frame")) {
      const after = await seal(key, state, context)
      if (before !== this.fleet.get(context)) return fail(409)
      this.fleet.put(context, after)
      if (this.frameRows && method === "POST" && path === "remote-sessions" && "session" in r && r.session?.id)
        this.frameRows.create(r.session.id)
      if (this.frameRows && method === "DELETE" && /^remote-sessions\/[^/]+$/.test(path)) await this.frameRows.remove(path.split("/")[1])
    }
    return Response.json({ ok: true, ...r }, { headers: { "Cache-Control": "no-store" } })
  }
  private async outside<T>(step: string, inputs: unknown, perform: () => Promise<T>) {
    return this.effect ? this.effect(step, await hash(JSON.stringify(inputs)), perform) : perform()
  }

  private async sessions(
    state: Data,
    method: string,
    path: string,
    b: Data,
    now: number,
    connector: Connector,
    context: string,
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
      const controller = ask("remoteControl", String(action))
      check(controller)
      s.controller = controller
      s.controlOwner = s.controller === "ai" ? "ai" : "user"
      for (let i = queue.length - 1; i >= 0; i--)
        if (queue[i].source && queue[i].source !== s.controller) queue.splice(i, 1)
      audit(action, { actor: b.actor ?? "human", reason: b.reason ?? "" })
    }
    const step = ask("remoteRoute", method + " " + route)
    if (step === "frame") {
      const previous = this.frameRows ? await this.frameRows.read(id, now, context, method === "POST") : this.frames.get(id)
      let f: Data = previous?.seq ? previous : { seq: 0, updated_at: now }
      if (method === "POST") {
        f = { seq: f.seq + 1, updated_at: now }
        for (const k of ["frame_data_url", "frame_url", "width", "height", "scale", "quality", "fps"])
          if (k in b) f[k] = b[k]
        if (this.frameRows) await this.frameRows.write(id, f, previous?.seq, context)
        else this.frames.set(id, f)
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
    if (step === "windows") {
      if (method === "POST") {
        check(Array.isArray(b.windows))
        s.windows = b.windows
        s.active_window_id = b.active_window_id ?? null
      }
      return { windows: s.windows, active_window_id: s.active_window_id }
    }
    if (step === "webauthn") return bridge(s, method, parts.slice(2), b, now)
    if (step === "read") return { session: project(s) }
    if (step === "delete") {
      delete sessions[id]
      if (!this.frameRows) this.frames.delete(id)
      return {}
    }
    if (step === "update" || step === "focus") {
      if (route && !("mode" in b)) {
        if ("url" in b) s.mode = "browser"
        else if ("window_id" in b || "app_name" in b) s.mode = "app"
      }
      settings(s, b)
      if ("window_id" in b) s.active_window_id = b.window_id
      if (route)
        queue.push({ type: "focus", mode: s.mode, app_name: s.app_name, url: s.url, window_id: s.window_id })
      audit(route || "settings")
    } else if (step === "405") return fail(405)
    else if (step === "control") control(b.action)
    else if (step === "input") {
      const e = input(b, s)
      if (e.source === "human" && (b.takeover === true || b.allow_override === true)) control("takeover")
      const admission = decide("remoteAdmission", { source: e.source, controller: s.controller, queued: queue.length })
      if (admission === "conflict") return fail(409)
      check(admission === "accepted")
      queue.push(e)
      return { input: e }
    } else if (step === "pending") {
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
    } else if (step === "fill") {
      if (s.controller === "paused") return fail(409)
      const { provider, item_id, vault_id, fields = ["username", "password"] } = b
      check(allows("remoteFill", { provider, kind: state.items[item_id]?.kind, fields }))
      const item = provider === "1password"
        ? await this.outside("onepassword-fill",
          [context, id, s.worker, s.controller, s.url, s.mode, s.window_id, s.active_window_id, s.updated_at,
            state.config, this.env.ONEPASSWORD_ADAPTER_URL, vault_id, item_id, fields],
          () => connector.resolve(vault_id, item_id))
        : state.items[item_id]
      check(!s.url || !(item.domains?.length || item.urls?.length) || matches(item, s.url))
      const values = await Promise.all(fields.map((k: string) => (k === "totp" ? totp(item.totp_secret) : item[k])))
      check(values.every(Boolean))
      queue.push({ type: "fill", masked: true, fields, values, url: s.url, expires_at: now + 30000 })
      audit("fill-credential", { provider, fields, masked: true, domain: host(s.url) })
      return { masked: true }
    } else return fail(404)
    s.updated_at = now
    return { session: project(s) }
  }
}
