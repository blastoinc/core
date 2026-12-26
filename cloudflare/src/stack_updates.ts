import { allows, ask, decide } from "./blasto-policy"
import { t } from "./i18n"
import type { Fleet } from "./fleet"
import type { Language } from "./languages"

type Data = Record<string, any>
interface Report {
  installed: string; target: string; undo: string; offered: string; state: string; step: string; problem: string; handled: string
}
interface Saved { report: Report; agent: boolean; seen: number; automatic: boolean; request?: { id: string; action: string; at: number; user: string } }

export const stackPath = "/api/update/stack"
const key = "stack_updates"
const line = (value: unknown) => typeof value === "string" ? value : ""
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } })

/**
 * Updates of an installed stack. The installer on the customer's computer reports what is installed and asks what to do.
 * Core never reaches that computer, and passes on only update, undo or check. Keep in step with blasto_node/stack_updates.py.
 */
export class StackUpdates {
  private seen = 0

  constructor(private fleet: Fleet) {}

  /** An emergency stop of the owner, or of whoever asked for the update. */
  private stops(...users: string[]) {
    const all = ["owner", ...users].map(user => this.fleet.trust(user, "api", policy => ({ paused: policy.paused({}), at: policy.stoppedAt() }), true))
    return { paused: all.some(({ paused }) => paused), stopAge: Date.now() - Math.max(...all.map(({ at }) => at)) * 1000 }
  }

  handle(request: string, body: Data, service: boolean, lang: Language, user: string) {
    const route = ask("stackRoute", request)
    if (!route) return json({ error: t("not_found", lang) }, 404)
    const allowed = decide("stackAllowed", { route, service, automatic: body?.automatic ?? null })
    if (allowed === "forbidden") return json({ error: t("rejected", lang) }, 403)
    if (allowed !== "ok") return json({ error: t("stack_error_invalid", lang) }, 400)
    const saved: Saved | null = this.fleet.get(key)
    if (route === "report") return this.report(saved, body, lang)
    if (!saved) return json({ known: false })
    if (route === "view") return json(this.view(saved))
    if (route === "settings") return this.save({ ...saved, automatic: body.automatic })
    const view = this.view(saved), action = line(body?.action)
    const verdict = decide("stackAction", { action, connected: view.connected, requested: !!view.requested, state: view.state,
      available: view.available, undo: view.undo })
    if (verdict !== "ok") {
      const reason = `stack_error_${verdict}` as Parameters<typeof t>[0]
      return json({ error: t(reason, lang) }, verdict === "invalid" ? 400 : 409)
    }
    return this.save({ ...saved, request: { id: crypto.randomUUID(), action, at: Date.now(), user } })
  }

  private save(saved: Saved) {
    this.fleet.put(key, saved)
    return json(this.view(saved))
  }

  private pending({ request, report }: Saved) {
    return request && allows("stackPending", { id: request.id, handled: report.handled, age: Date.now() - request.at,
      ...this.stops(request.user) }) ? request : undefined
  }

  private view(saved: Saved) {
    const { handled: _, ...report } = saved.report
    return {
      known: true, ...report, available: !!report.offered && allows("releaseNewer", { latest: report.offered, current: report.installed }),
      connected: allows("stackConnected", { agent: saved.agent, age: Date.now() - Math.max(this.seen, saved.seen) }),
      requested: this.pending(saved)?.action ?? "", automatic: saved.automatic,
    }
  }

  /** The installer itself reports only the version. The program in the background says so with `agent`. */
  private report(saved: Saved | null, body: Data, lang: Language) {
    const value = (name: keyof Report, otherwise = "") => line(body?.[name] ?? otherwise)
    const last = saved?.report
    const report: Report = {
      installed: value("installed"), target: value("target"), undo: value("undo"), offered: value("offered", last?.offered),
      state: value("state", "idle"), step: value("step"), problem: value("problem"), handled: value("handled", last?.handled),
    }
    if (!allows("stackReport", report)) return json({ error: t("stack_error_invalid", lang) }, 400)
    const now = Date.now(), agent = typeof body.agent === "boolean" ? body.agent : saved?.agent ?? false
    if (body.agent === true) this.seen = now
    const next: Saved = { report, agent, seen: Math.max(this.seen, saved?.seen ?? 0), automatic: saved?.automatic ?? false }
    const request = saved && this.pending({ ...saved, report })
    if (request) next.request = request
    // A report arrives every half minute. Saving each one would copy the whole state to the database every time.
    const facts = ({ seen: _, ...rest }: Saved) => JSON.stringify([rest.report, rest.agent, rest.automatic, rest.request ?? null])
    if (!saved || facts(saved) !== facts(next) || next.seen - saved.seen > 300000) this.fleet.put(key, next)
    return json({ request: request ? { id: request.id, action: request.action } : null,
      automatic: allows("stackAutomatic", { automatic: next.automatic, paused: this.stops().paused }) })
  }
}
