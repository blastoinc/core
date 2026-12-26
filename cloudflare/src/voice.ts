// Voice AI models for downstream apps. Keep in sync with blasto_node/voice.py.
import { allows } from "./blasto-policy"
import { canonicalModel, family, speed } from "./routing"

type Data = Record<string, any>

export interface VoiceModel {
  id: string
  label: string
  provider: string
  model: string
  family: string
  speed: string
  voice: string | null
}

export const voicePresets = [
  { id: "openai-realtime", label: "OpenAI Realtime", provider: "openai", model: "gpt-realtime",
    voice: "marin" },
  { id: "gemini-live", label: "Gemini Live", provider: "gemini_api", model: "gemini-3.1-flash-live-preview",
    voice: "Puck" },
  { id: "grok-voice", label: "Grok Voice", provider: "xai", model: "grok-voice-fast-1.0",
    voice: "Ara" },
]
const conversationDefaults = { enabled: false }

function check(op: string, evidence: unknown) {
  if (!allows(op, evidence)) throw Error("Invalid voice settings")
}
const object = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v)

function entry(raw: unknown): VoiceModel {
  const given: Data = object(raw) ? Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null && v !== "")) : {}
  // An entry with the ID of a built-in model only needs the fields it changes.
  const m: Data = { label: given.id, voice: null,
    ...voicePresets.find((p) => p.id === given.id), ...given }
  const provider = typeof m.provider === "string" ? m.provider : ""
  const model = typeof m.model === "string" ? canonicalModel(m.model, provider) : ""
  m.family ??= family(model, "", provider)
  m.speed ??= speed(model)
  check("voiceModel", { given: raw, model: m })
  return { ...m, model } as VoiceModel
}

/** Fill in every default. Blasto judges the settings. A models list replaces the built-in one. */
export function resolveVoice(settings: unknown = {}) {
  const config = settings ?? {}
  // Each model is judged on its own, so the settings only need to show whether there is a list and it has any.
  check("voiceSettings", object(config) && Array.isArray(config.models)
    ? { ...config, models: config.models.slice(0, 1).map(() => 1) } : config)
  const { default_model: wanted, conversation_mode: given, models: list } = config as Data
  const conversation_mode = { ...conversationDefaults, ...given }
  const models: VoiceModel[] = (list ?? voicePresets).map(entry)
  const default_model: string = wanted || models[0].id
  const active = models.find((m) => m.id === default_model)
  check("voiceChoice", { models: models.length, ids: new Set(models.map((m) => m.id)).size, found: !!active })
  const { id, provider, model, family, speed, voice } = active!
  return { default_model, conversation_mode, models, resolved: { id, provider, model, family, speed, voice } }
}

/** The settings to store after a PUT. Omitted keys are kept. */
export function updateVoice(config: Data | undefined, { resolved, project, ...data }: Data) {
  const merged = { ...config, ...data }
  resolveVoice(merged)
  return merged
}
