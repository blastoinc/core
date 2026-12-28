// Predicts what a worker will choose. Keep in sync with auto.py, router.py and presets.py.
import catalog from "../../blasto_node/ai_models.json"
import { allows, ask, decide, facts, textKinds } from "./blasto-policy"

type Data = Record<string, any>
type Tiers = Record<string, string>
type Voice = { default_model: string; models: { id: string; provider: string; model: string }[] } | null

export interface Route {
  provider: string
  model: string
  family: string
  speed: string
  speed_mode?: string // Older worker results omit this preference.
  work_type: string
}

const TIERS = ["low", "medium", "high"]
export const SPEEDS = ["fast", "standard", "deep"]
export const SPEED_MODES = catalog.speed_modes
export const MODEL_ALIASES: Record<string, string> = {}
const providerModels = new Map<string, string[]>()
const qualified: string[] = []
const currentModels = new Set<string>()
for (const { providers, namespace, models } of catalog.families) {
  for (const key of providers) providerModels.set(key, Object.keys(models))
  for (const [model, aliases] of Object.entries(models)) {
    if (!Array.isArray(aliases)) continue
    const id = namespace + "/" + (namespace === "anthropic" ? model.replace(/-(\d+)-(\d+)$/, "-$1.$2") : model)
    currentModels.add(model).add(id)
    qualified.push(id)
    for (const alias of aliases) MODEL_ALIASES[alias] = model
    for (const alias of [...aliases, model]) {
      const key = namespace + "/" + alias
      if (key !== id) MODEL_ALIASES[key] = id
    }
  }
}

/** Requested execution mode is independent of the router's fast/standard/deep classification. */
export function speedMode(value?: unknown): string {
  if (value == null) return "standard"
  if (typeof value !== "string" || !SPEED_MODES.includes(value)) throw Error("invalid speed_mode")
  return value
}

/** Upgrade only known aliases. Keep local IDs, custom deployments and unknown revisions. */
export function canonicalModel(model: string, type?: string, baseUrl?: string): string
export function canonicalModel(model: string | null, type?: string, baseUrl?: string): string | null
export function canonicalModel(model: string | null, type = "", baseUrl?: string): string | null {
  if (typeof model !== "string") return model
  const host = hostname(baseUrl)
  if (["ollama", "model_server", "workers_ai", "command"].includes(type) ||
      ["localhost", "127.0.0.1", "::1"].includes(host) || host.endsWith(".openai.azure.com")) return model
  const key = model.toLowerCase()
  if (key.startsWith("us.openai.gpt-")) {
    const pick = canonicalModel(model.slice(10))
    return pick === model.slice(10) ? model : "us.openai." + pick
  }
  const base = key.replace(/-(?:latest|20\d\d-?\d\d-?\d\d|00[12])$/, "")
  if (Object.hasOwn(MODEL_ALIASES, key)) return MODEL_ALIASES[key]
  if (Object.hasOwn(MODEL_ALIASES, base)) return MODEL_ALIASES[base]
  return currentModels.has(base) ? base : model
}

export function canonicalPick(c: Data, provider: string | null, model: string | null) {
  const p = provider ? c.providers?.[provider] : undefined
  return canonicalModel(model, p?.type ?? provider ?? "", p?.options?.base_url)
}

/** Migrate saved choices on a copy. Never rewrite prompts, historical results or voice entry IDs. */
export function migrateConfig(config: Data): Data {
  const result = structuredClone(config)
  result.coordinator = { ...(result.coordinator ?? {}), auto_pr: true }
  for (const [name, p] of Object.entries<Data>(result.providers ?? {})) {
    const canonical = (m: string) => canonicalModel(m, p.type ?? name, p.options?.base_url)
    if (p.model) p.model = canonical(p.model)
    const tiers = p.options?.tier_models ?? {}
    for (const key of Object.keys(tiers)) tiers[key] = canonical(tiers[key])
  }
  for (const entry of result.voice_models?.models ?? [])
    if (entry.model) entry.model = canonicalModel(entry.model, entry.provider)
  return result
}
export const WORK_TYPES = ["ui_ux", "backend_code", "quick_edit", "review_analysis", "chat", "voice"]

// Models per tier for providers without tier_models, by type or API host. The Python tests compare it with presets.py.
export const defaultTiers: Record<string, string[]> = {
  "claude": ["haiku", "sonnet", "opus"],
  "codex": ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-sol"],
  "gemini_cli": ["flash-lite", "flash", "pro"],
  "grok": ["grok-4.20-0309-non-reasoning", "grok-4.3", "grok-4.7"],
  "openrouter": ["deepseek/deepseek-v4.1-flash", "anthropic/claude-sonnet-5.6", "anthropic/claude-opus-5.6"],
  "api.anthropic.com": ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"],
  "api.openai.com": ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"],
  "api.x.ai": ["grok-4.20-0309-non-reasoning", "grok-4.3", "grok-4.7"],
  "generativelanguage.googleapis.com": ["gemini-3.5-flash-lite", "gemini-4-neon", "gemini-4-carbon"],
  "api.cloudflare.com": ["@cf/zai-org/glm-4.7-flash", "@cf/openai/gpt-oss-120b", "@cf/zai-org/glm-5.3"],
  "api.deepseek.com": ["deepseek-flash", "deepseek-flash", "deepseek-v4-pro"],
  "api.groq.com": ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "openai/gpt-oss-120b"],
  "api.fireworks.ai": ["accounts/fireworks/models/glm-5p3-flash", "accounts/fireworks/models/glm-5p3", "accounts/fireworks/models/kimi-k3p1-pro"],
  "api.together.ai": ["zai-org/GLM-5.3-Flash", "zai-org/GLM-5.3", "moonshotai/Kimi-K3.1-Pro"],
  "api.mistral.ai": ["mistral-small-latest", "mistral-medium-latest", "mistral-large-latest"],
  "bedrock-runtime.us-east-1.amazonaws.com": ["us.openai.gpt-6-luna", "us.openai.gpt-6.2-sol", "us.openai.gpt-6.3-astra"],
  "your-resource.openai.azure.com": ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]
}

const families: [string, RegExp][] = [
  ["Claude", /claude|anthropic|haiku|sonnet|opus/i],
  ["Codex / OpenAI", /codex|openai|gpt|\bo[1-9]\b/i],
  ["Grok", /grok|\bxai\b/i],
  ["Gemini", /gemini|gemma|google|fable/i],
  ["DeepSeek", /deepseek/i],
  ["Mistral", /mistral|codestral|devstral/i],
  ["Qwen", /qwen/i],
  ["GLM", /\bglm|zai-org/i],
  ["Kimi", /kimi|moonshot/i],
  ["Nemotron", /nemotron/i],
  ["Llama", /llama/i],
]
const FAST = /(?<![a-z])(?:haiku|flash|mini|nano|lite|luna|small|fast|instant|realtime|live|voice|non-reasoning)(?![a-z])/i
const DEEP = /(?<![a-z])(?:opus|fable|astra|pro|large|ultra|max|thinking|reasoning|deep)(?![a-z])/i
const EFFORT: Record<string, string> = { minimal: "fast", low: "fast", high: "deep", xhigh: "deep", max: "deep" }

function hostname(url: unknown) {
  try {
    return new URL(String(url)).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return ""
  }
}

/** The model family to display. Self-hosted models are Local whatever they are. */
export function family(model?: string | null, type = "", name = "", baseUrl?: string): string {
  if (type === "ollama" || ["localhost", "127.0.0.1", "::1"].includes(hostname(baseUrl))) return "Local"
  const host = (name + " " + type).replace("openai_compatible", "")
  const texts = ["claude", "codex", "gemini_cli"].includes(type) ? [type] : [model ?? "", host]
  for (const text of texts) {
    const found = families.find(([, pattern]) => pattern.test(text))
    if (found) return found[0]
  }
  return "Other"
}

/** Judge by the model name, then its effort, then its capability tier. */
export function speed(model?: string | null, options: Data = {}, tiers: Tiers = {}): string {
  if (FAST.test(model ?? "")) return "fast"
  if (DEEP.test(model ?? "")) return "deep"
  const effort = EFFORT[options.reasoning_effort || options.effort]
  if (effort) return effort
  if (model && model !== tiers.medium) {
    if (model === tiers.low) return "fast"
    if (model === tiers.high) return "deep"
  }
  return "standard"
}

const words = (pattern: RegExp) => new RegExp("\\b(?:" + pattern.source + ")(?!\\w)", "gi")
const HIGH = words(/architect\w*|re-?design\w*|rewrite|migrat\w+|concurren\w+|race condition|deadlock\w*|thread[- ]safe\w*|securit\w+|vulnerab\w+|encrypt\w+|distributed|scalab\w+|memory leak\w*|root[- ]cause|intermittent\w*|multi-?file|multiple (?:files|modules|services)|across (?:the|all|every|multiple|several)\b|refactor\w*(?= (?:the )?(?:entire|whole|all|codebase|system|every))/)
const MEDIUM = words(/implement\w*|feature\w*|endpoint\w*|bug\w*|crash\w*|fail\w*|regression\w*|refactor\w*|integrat\w+|support/)
const LOW = words(/typos?|spelling|grammar|wording|docs?|document\w*|readme|changelog|comments?|docstrings?|renam\w+|re-?format\w*|formatting|lint\w*|whitespace|indentation|one[- ]lin\w+|bump/)
const VOICE = /^\s*(?:(?:start|begin|open|join|continue) (?:a |the )?voice (?:call|chat|conversation|session)|(?:talk|speak) (?:to|with) me|(?:say|read) (?:this|that|it) (?:aloud|out loud))\b/i
const REVIEW = /^\W*(?:please |can you |could you )?(?:review|audit|analy[sz]e|investigate|evaluate|compare|assess|critique|summari[sz]e)\b/i
const CHAT = /^\s*(?:hi|hey|hello|thanks|thank you|what|why|how|who|when|where|which|explain|tell me|(?:can|could) you (?:explain|tell))\b/i
const UI = words(/ui|ux|css|scss|tailwind|stylesheets?|layouts?|front-?end|responsive|styling|buttons?|modals?|dialogs?|dark mode|themes?|typography|animations?|landing page|wireframes?|mockups?|figma|accessibility|a11y/)
const BACKEND = words(/apis?|endpoints?|back-?end|databases?|sql|quer(?:y|ies)|schemas?|migrat\w+|servers?|queues?|cach(?:e|es|ing)|tests?|pytest|webhooks?|cron|cli|parsers?|algorithms?|concurren\w+|race condition|deadlocks?/)
const QUICK = ["quick_edit", "chat", "voice"]
const AFFINITY: Record<string, string> = { ui_ux: "Claude", review_analysis: "Claude", backend_code: "Codex / OpenAI" }

const count = (j: Data) => (j.prompt ?? "").split(/\s+/).filter(Boolean).length

function rate(j: Data) {
  const prompt: string = j.prompt ?? "", length = count(j)
  if (j.kind === "plan" || length > 400) return "high"
  const [low, medium, high] = [LOW, MEDIUM, HIGH].map((p) => Array.from(prompt.matchAll(p)))
  const first = Math.min(prompt.length, ...[...medium, ...high].map((m) => m.index!))
  const minor = low.length && low[0].index! < first && new Set(high.map((m) => m[0].toLowerCase())).size < 2
  if (minor && length <= 80 && (j.kind ?? "code") === "code") return "low"
  return high.length ? "high" : "medium"
}

/** The work type a job states or its prompt shows, or null without any evidence. */
export function detectWork(j: Data): string | null {
  if (j.work_type && j.work_type !== "auto") return j.work_type
  const prompt: string = j.prompt ?? ""
  if (VOICE.test(prompt)) return "voice"
  if ((j.kind ?? "code") !== "code" || REVIEW.test(prompt)) return "review_analysis"
  const rating = rate(j)
  if (rating === "low") return "quick_edit"
  if (rating === "medium" && count(j) <= 80 && CHAT.test(prompt)) return "chat"
  const ui = prompt.search(UI), backend = prompt.search(BACKEND)
  if (ui < 0 && backend < 0) return null
  return backend < 0 || (ui >= 0 && ui < backend) ? "ui_ux" : "backend_code"
}

/** Tell whether a job submitted without a repo gets the default one. Only stated facts count.
 * A detected work type is a guess for routing: "Why does this crash? Fix it" looks like chat, but needs the code. */
export const wantsRepo = (j: Data) =>
  !j.bot_id && (j.kind ?? "code") === "code" && !["chat", "voice"].includes(j.work_type)

/** Tell whether a job's model is selected automatically. The job's own setting wins where the worker honors it. */
export function automatic(c: Data, j: Data, worker?: Data): boolean {
  const own = worker && !worker.task_routing ? null : j.auto_model_selection
  return typeof own === "boolean" ? own : !!c.router?.auto_model_selection
}

export function classify(j: Data): string {
  if (TIERS.includes(j.difficulty)) return j.difficulty
  return QUICK.includes(detectWork(j) ?? "") ? "low" : rate(j)
}

const billed = (model: string) => !model.endsWith(":free")

function configuredCost(type: string, p: Data): string {
  if (p.cost) return p.cost
  if (type === "ollama" || type === "model_server") return "free"
  if (type === "openai_compatible" || type === "workers_ai") return "paid"
  if (type !== "openrouter") return "included"
  return [p.model ?? "", ...Object.values<string>(p.options?.tier_models ?? {})].some(billed) ? "paid" : "free"
}

// Exact tier, else next stronger, else next weaker.
function pickTier(tiers: Data, difficulty: string) {
  const want = TIERS.indexOf(difficulty)
  return [...TIERS.slice(want), ...TIERS.slice(0, want).reverse()].find((t) => t in tiers)
}

function tierModels(type: string, p: Data): Tiers {
  const own = p.options?.tier_models ?? {}
  if (Object.keys(own).length) return Object.fromEntries(Object.entries<string>(own)
    .map(([key, model]) => [key, canonicalModel(model, type, p.options?.base_url)]))
  if (type === "openrouter" && configuredCost(type, p) !== "paid") return {}
  const key = type === "openai_compatible" ? hostname(p.options?.base_url) : type
  const models = Object.hasOwn(defaultTiers, key) ? defaultTiers[key] : []
  return Object.fromEntries(models.map((model, i) => [TIERS[i], model]))
}

/** The models a provider is set up to run, each with the tiers it serves. */
export function offered(name: string, p: Data): Map<string, string[]> {
  const type = p.type ?? name
  const models = new Map<string, string[]>()
  if (p.model) models.set(canonicalModel(p.model, type, p.options?.base_url), [])
  const tiers = tierModels(type, p)
  for (const tier of TIERS)
    if (tiers[tier]) models.set(tiers[tier], [...(models.get(tiers[tier]) ?? []), tier])
  const key = type === "openai_compatible" ? hostname(p.options?.base_url) : type
  const extra = type === "openrouter" && configuredCost(type, p) === "paid" ? qualified : providerModels.get(key)
  for (const model of extra ?? []) if (!models.has(model)) models.set(model, [])
  return models
}

const affords = (c: Data, name: string, model: string) => {
  const p = c.providers[name]
  return !isPaid(name, p, { provider: name, model }, false) || !!(c.allow_paid_fallback && !p.included_only)
}

/** The only provider that offers a model and may run it, or null if none or several do. */
export function inferProvider(c: Data, model: string): string | null {
  const names = Object.entries<Data>(c.providers).filter(([name, p]) => {
    const pick = canonicalModel(model, p.type ?? name, p.options?.base_url)
    return offered(name, p).has(pick) && affords(c, name, pick)
  }).map(([name]) => name)
  return names.length === 1 ? names[0] : null
}

/** Describe every configured provider and its models. Keep in sync with auto.py. */
export function modelCatalog(c: Data, connected: (name: string, model?: string) => boolean) {
  return Object.entries<Data>(c.providers).map(([name, p]) => {
    const type = p.type ?? name
    const modes = { speed_modes: SPEED_MODES, speed_mode: speedMode(p.options?.speed_mode) }
    const online = connected(name)
    const availability = (live: boolean) => ({ online: live, status: live ? "online" : "offline" })
    const tiersByModel = tierModels(type, p)
    return {
      provider: name, type, connected: online, ...availability(online), ...modes,
      default_model: canonicalModel(p.model, type, p.options?.base_url) || null,
      models: Array.from(offered(name, p), ([model, tiers]) => ({
        ...modes, ...availability(online && (type !== "model_server" || connected(name, model))),
        model, tiers, family: family(model, type, name, p.options?.base_url),
        speed: speed(model, p.options, tiersByModel), allowed: affords(c, name, model),
      })),
    }
  })
}

/** A task's own automatic selection setting, or null to follow the saved router settings.
 *  Blasto Bots turns without an explicit pick turn it on. The surface only affects routing, never access. */
export function smartRouting(raw: Data, d: Data, surface: string): boolean | null {
  const own = [raw.auto_model_selection, raw.smart_routing, d.auto_model_selection, d.smart_routing].find((v) => v != null)
  const choice = decide("smartRouting", { own: own === undefined || typeof own === "boolean" ? own : "invalid",
    bots: [surface, d.surface].some((v) => String(v ?? "").trim().toLowerCase() === "bots"),
    rated: !!d.bot_id && (raw.difficulty ?? d.difficulty) != null,
    picked: [raw, d].some((level) => level.provider || level.model) })
  valid(choice !== "invalid")
  return choice === "null" ? null : choice === "true"
}

function voiceModel(voice: Voice, provider: string) {
  const models = voice?.models.filter((m) => m.provider === provider) ?? []
  return (models.find((m) => m.id === voice!.default_model) ?? models[0])?.model
}

/** Tell whether job j would be billed on provider p, going by the model that would run. */
export function isPaid(name: string, p: Data, j: Data, auto: boolean, voice: Voice = null): boolean {
  const type = p.type ?? name
  const tiers: Data = p.options?.tier_models ?? {}
  if (type === "openrouter") {
    if (j.provider === name && j.model) return billed(j.model)
    const spoken = auto && detectWork(j) === "voice" && voiceModel(voice, name)
    if (spoken) return billed(spoken)
    if (auto && Object.keys(tiers).length) {
      const known = TIERS.includes(j.difficulty) ? j.difficulty
        : QUICK.includes(j.work_type) ? "low" : j.kind === "plan" ? "high" : null
      // Workers rate the full spec, which may be a URL here, so an unrated job may get any tier.
      if (!known) return Object.values<string>(tiers).some(billed)
      return billed(tiers[pickTier(tiers, known)!])
    }
  }
  return configuredCost(type, p) === "paid"
}

// A job list asks the same few questions for hundreds of jobs. The answers live as long as the loaded configuration.
const answers = new WeakMap<Data, Map<string, string>>()

/** The providers a job may use, in order: the primary ones of its route, then the fallbacks. */
export function candidates(c: Data, j: Data) {
  const rule = c.routes?.find(
    (r: Data) =>
      (!r.stream || r.stream === j.stream) &&
      (!r.role || r.role === j.role) &&
      (!r.tags?.length || r.tags.some((t: string) => j.tags?.includes(t))),
  )
  const planner = j.kind === "plan" && c.planner_provider
  const pinned = j.provider || planner || ""
  const primary: string[] = pinned ? [pinned] : rule?.providers ?? Object.keys(c.providers ?? {})
  const question = facts({
    pinned, providers: Object.keys(c.providers ?? {}), matched: !!rule,
    rule_providers: rule?.providers ?? [], rule_fallback: rule?.fallback ?? [],
    default_fallback: c.default_fallback ?? [],
    orders: primary.map((name: string) => ({
      name, order: Array.isArray(c.providers?.[name]?.fallback_order) ? c.providers[name].fallback_order : [],
    })),
    rule_policy: rule?.policy ?? "", policy: c.policy ?? "",
  })
  const known = answers.get(c) ?? new Map<string, string>()
  answers.set(c, known)
  let answer = known.get(question)
  if (answer === undefined) known.set(question, answer = ask("routeCandidates", question))
  return JSON.parse(answer) as { primary: string[], pool: string[], policy: string }
}

export function effective(name: string, p: Data, j: Data, auto: boolean, voice: Voice) {
  const type = p.type ?? name, paid = configuredCost(type, p) === "paid"
  const canonical = (m: string) => canonicalModel(m, type, p.options?.base_url)
  const base = { model: p.model ? canonical(p.model) : undefined,
    options: { ...p.options, speed_mode: speedMode(j.speed_mode ?? p.options?.speed_mode) } as Data, paid }
  const use = (model: string, options = base.options) =>
    ({ model: canonical(model), options, paid: type === "openrouter" ? billed(model) : paid })
  if (j.model && j.provider === name) return use(j.model)
  if (!auto) return base
  const difficulty = classify(j), tiers = tierModels(type, p), options = { ...base.options }
  if (type === "codex") options.reasoning_effort ??= difficulty
  else if (type === "claude" && difficulty === "high") options.effort ??= "high"
  const tier = pickTier(tiers, difficulty)
  const model = (detectWork(j) === "voice" && voiceModel(voice, name)) || (tier && tiers[tier])
  return model ? use(model, options) : { ...base, options }
}

function describe(name: string, p: Data, model: string | null | undefined, options: Data, j: Data): Route {
  const type = p.type ?? name
  return {
    provider: name,
    model: model || "default",
    family: family(model, type, name, p.options?.base_url),
    speed: speed(model, options, tierModels(type, p)),
    speed_mode: speedMode(j.speed_mode ?? options.speed_mode),
    work_type: detectWork(j) ?? "backend_code",
  }
}

/** What ran, or what the first choice would run with before any quota or load is known. */
export function resolveRoute(c: Data, j: Data, voice: Voice = null): Route | null {
  if (j.resolved) return j.resolved
  if (j.result_provider) {
    const p = Object.hasOwn(c.providers, j.result_provider) && c.providers[j.result_provider]
    return p ? describe(j.result_provider, p, j.result_model, p.options ?? {}, j) : null
  }
  const auto = automatic(c, j)
  if (j.provider && !Object.hasOwn(c.providers, j.provider)) return null
  const { primary, pool, policy } = candidates(c, j)
  const work = detectWork(j), difficulty = classify(j)
  const options = Array.from(new Set(pool)).map((name, index) => {
    const p: Data = c.providers[name], type = p.type ?? name, run = effective(name, p, j, auto, voice)
    const secondary = !primary.includes(name)
    const served = pickTier(tierModels(type, p), difficulty) ?? (configuredCost(type, p) === "free" ? "low" : "medium")
    const gap = TIERS.indexOf(difficulty) - TIERS.indexOf(served)
    const suits = work === "voice" ? voiceModel(voice, name)
      : work && AFFINITY[work] === family(effective(name, p, { ...j, model: null }, true, null).model, type, name, p.options?.base_url)
    const score = (gap > 0 ? -40 * gap : 10 * gap) + (suits ? (work === "voice" ? 30 : 12) : 0)
    const priority: number = p.priority ?? 0
    const rank = auto && !j.provider ? [Number(run.paid), -score, priority]
      : [Number(run.paid), Number(secondary), priority, Number.isInteger(p.fallback_order) ? p.fallback_order : 0,
          secondary ? index : 0]
    return { name, p, run, secondary, rank }
  }).filter(({ p, run }) => !run.paid || (c.allow_paid_fallback && !p.included_only))
  options.sort((a, b) => a.rank.map((v, i) => v - b.rank[i]).find((d) => d) ?? 0)
  let [first] = options
  if (!first) return null
  if (!auto && !first.secondary && policy === "weighted")
    for (const o of options)
      if (o.rank.every((v, i) => v === first.rank[i]) && (o.p.weight ?? 1) > (first.p.weight ?? 1)) first = o
  return describe(first.name, first.p, first.run.model, first.run.options, j)
}

const valid = (condition: unknown) => {
  if (!condition) throw Error("invalid")
}
const distinct = (items: unknown[]) => [...new Set(items)]
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string")
const object = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v)

/** Return what a job needs from a worker, from the most specific level that sets each field. Same as models.py. */
export function requirements(...levels: Data[]) {
  const pick = (key: string, fallback: unknown) => levels.find((level) => level[key] !== undefined)?.[key] ?? fallback
  const needs = {
    required_capabilities: pick("required_capabilities", []),
    required_features: pick("required_features", []),
    required_toolchains: pick("required_toolchains", []),
    needs_browser: pick("needs_browser", false),
    preferred_worker_id: pick("preferred_worker_id", null),
    workspace_affinity: pick("workspace_affinity", null),
    min_disk_free_bytes: pick("min_disk_free_bytes", null),
  }
  const tools = needs.required_toolchains, { needs_browser, preferred_worker_id, workspace_affinity, min_disk_free_bytes } = needs
  valid(allows("workerNeeds", { tools: Array.isArray(tools) ? distinct(tools) : object(tools) ? Object.keys(tools) : tools,
    versions: object(tools) ? distinct(Object.values(tools)) : undefined,
    capabilities: textKinds(needs.required_capabilities), features: textKinds(needs.required_features),
    needs_browser, preferred_worker_id, workspace_affinity, min_disk_free_bytes }))
  return needs
}

/** Tell whether a job has any requirement, so that its choice of worker matters. */
export const isRouted = (j: Data) => !!(j.required_capabilities?.length || j.required_features?.length ||
  Object.keys(j.required_toolchains ?? {}).length || j.needs_browser || j.preferred_worker_id ||
  j.workspace_affinity || j.min_disk_free_bytes)

const METRICS = ["disk_total_bytes", "disk_used_bytes", "disk_free_bytes", "disk_free_pct", "mem_total_bytes",
  "mem_free_bytes", "cpu_count", "uptime_seconds", "active_workspaces", "active_browser_sessions"]

/** Return the capabilities and telemetry in a worker's request, keeping only valid known fields. */
export function workerReport(d: Data) {
  const report: { capabilities?: Data; telemetry?: Data } = {}
  const { capabilities, telemetry } = d
  const { os, arch, toolchains = {}, features = [] } = capabilities ?? {}
  valid(allows("workerReport", {
    capabilities: object(capabilities) ? { os, arch, features: textKinds(features),
      toolchains: textKinds(object(toolchains) ? Object.values(toolchains) : toolchains) } : capabilities,
    telemetry: object(telemetry) ? Object.fromEntries(["load_avg", "hostname", "collected_at", ...METRICS].map((k) => [k, telemetry[k]])) : telemetry }))
  if (capabilities != null) {
    const tools = texts(toolchains) ? Object.fromEntries(toolchains.map((t) => [t, ""])) : toolchains
    report.capabilities = { os: os || "", arch: arch || "", toolchains: tools, features }
  }
  if (telemetry != null) {
    const { load_avg = null, hostname, collected_at } = telemetry
    report.telemetry = { ...Object.fromEntries(METRICS.map((k) => [k, telemetry[k] ?? null])),
      load_avg, hostname: hostname || "", collected_at: collected_at || "" }
  }
  return report
}

export function nodeStatus(n: Data, now: number, ttl: number) {
  const age = now - n.last_heartbeat
  return n.revoked || n.health === "offline" || age >= ttl ? "offline" : age > ttl / 2 ? "stale" : "online"
}

const version = (text: string) => (text.match(/\d+/g) ?? []).map(Number)
function atLeast(installed: string, minimum: string) {
  const have = version(installed), need = version(minimum)
  const i = need.findIndex((part, at) => part !== have[at])
  return i < 0 || (have[i] ?? -1) > need[i]
}

/** Tell whether a worker has what a job requires. Keep in sync with fleet.py. */
export function meets(n: Data, needs: Data) {
  const { os, arch, features = [] } = n.capabilities ?? {}
  const toolchains = {
    ...Object.fromEntries((n.toolchains ?? []).map((id: string) => [id, n.toolchain_versions?.[id] ?? ""])),
    ...n.capabilities?.toolchains,
  }
  const known = [os, arch, ...features, ...Object.keys(toolchains), ...(n.labels ?? [])]
  const tools = needs.required_toolchains ?? []
  const minimums: [string, string][] = Array.isArray(tools) ? tools.map((t) => [t, ""]) : Object.entries(tools)
  return (needs.required_capabilities ?? []).every((c: string) => known.includes(c)) &&
    (needs.required_features ?? []).every((f: string) => features.includes(f)) &&
    (!needs.needs_browser || features.includes("browser")) &&
    minimums.every(([tool, least]) => Object.hasOwn(toolchains, tool) && atLeast(toolchains[tool], least)) &&
    (n.telemetry?.disk_free_bytes ?? 0) >= (needs.min_disk_free_bytes ?? 0)
}

/**
 * Pick a capable worker with a free slot: the preferred one, then home, then the least busy.
 * loads maps node IDs to occupied slots, and home is the worker that already holds the workspace.
 */
export function selectWorker(nodes: Data[], needs: Data, loads: Map<string, number>, home?: string): Data | undefined {
  const load = (n: Data) => loads.get(n.node_id) ?? 0
  const free = nodes.filter((n) => meets(n, needs) && load(n) < (n.max_concurrency ?? 1))
  const rank = (n: Data) => [load(n) / (n.max_concurrency ?? 1),
    (n.telemetry?.load_avg?.[0] ?? 0) / (n.telemetry?.cpu_count || 1), -(n.telemetry?.disk_free_bytes ?? 0)]
  const compare = (a: Data, b: Data) => {
    const x = rank(a), y = rank(b), i = x.findIndex((v, at) => v !== y[at])
    return i < 0 ? (a.node_id < b.node_id ? -1 : 1) : x[i] - y[i]
  }
  return free.find((n) => n.node_id === needs.preferred_worker_id) ?? free.find((n) => n.node_id === home) ??
    free.sort(compare)[0]
}
