import prompts from "../../blasto_node/ai_route.json"
import { allows, ask, decide, verdict } from "./blasto-policy"
import { t } from "./i18n"
import type { Language } from "./languages"

type Data = Record<string, any>
export const AI_ROUTE = "/api/v1/ai/route"
/** Refused, or how to answer: model tier, provider order, output limit, reasoning effort and time limit. */
export type Plan = { status: number; tier: number; providers: string[]; max_tokens: number; effort: string; timeout_ms: number }
type Task = keyof typeof prompts

const isRecord = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value)
const FAILURES: Record<string, [string, "ai_not_configured" | "ai_unavailable" | "ai_busy"]> = {
  503: ["AI_NOT_CONFIGURED", "ai_not_configured"], 502: ["AI_UNAVAILABLE", "ai_unavailable"], 429: ["AI_BUSY", "ai_busy"] }

export function aiPlan(body: unknown, service: boolean, app?: string): Plan {
  if (!isRecord(body)) return { status: 400 } as Plan
  const { task, api_version, locale, model, model_id, input, prompt, max_output_tokens } = body
  return verdict("aiRoute", { service, app, task, api_version, locale, model, model_id, max_output_tokens,
    input: isRecord(input), prompt: typeof prompt === "string" && !!prompt.trim(), size: JSON.stringify(body).length })
}

/** The system prompt, then the request as data. Nothing in the request can select a provider, model or URL. */
export function aiMessages(body: Data) {
  const task = body.task as Task
  const system = prompts[task].replaceAll("{{language}}", body.locale === "es" ? "Spanish (formal usted)" : "English")
    .replaceAll("{{words}}", String(Math.max(20, Math.floor(body.max_output_tokens / 2))))
  const content = task === "pulse.research" ? { input: body.input, public_evidence: body.public_evidence ?? [] }
    : { prefix: body.prefix, context: body.context, prompt: body.prompt }
  return [{ role: "system", content: system }, { role: "user", content: JSON.stringify(content) }]
}

const pick = (value: Data, names: string[]) =>
  Object.fromEntries(names.filter(name => value[name] !== undefined && value[name] !== null).map(name => [name, value[name]]))

/** The checked parts of a model's reply, or null when it cannot be used. */
export function aiReply(task: string, content: string): Data | null {
  let reply: unknown
  try {
    reply = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
  } catch {
    return null
  }
  if (!isRecord(reply)) return null
  if (task === "pulse.research") {
    const found = (Array.isArray(reply.opportunities) ? reply.opportunities : []).filter(isRecord)
      .map(item => pick(item, ["title", "kind", "solution", "problem", "target_customer", "tags", "evidence", "mvp_scope", "architecture", "score"]))
      .filter(item => allows("aiOpportunity", item)).slice(0, 5)
    return found.length ? { opportunities: found } : null
  }
  const kind = decide("aiTurn", { text: reply.text, tool: reply.tool })
  if (!kind) return null
  return { text: reply.text, ...(kind === "tool" && { tool: pick(reply.tool, ["kind", "action", "id", "input"]) }) }
}

export function aiFailure(status: number | undefined, lang: Language) {
  const code = ask("aiFailure", String(status ?? "")), [name, message] = FAILURES[code]
  return Response.json({ ok: false, api_version: "1", code: name, error: t(message, lang) },
    { status: Number(code), headers: { "Cache-Control": "no-store" } })
}
export const aiRefusal = (status: number, lang: Language) =>
  Response.json({ ok: false, api_version: "1", code: status === 403 ? "FORBIDDEN" : "INVALID_REQUEST",
    error: t(status === 403 ? "rejected" : "invalid_request", lang) }, { status, headers: { "Cache-Control": "no-store" } })
