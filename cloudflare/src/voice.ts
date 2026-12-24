// Voice AI models for downstream apps. Keep in sync with blasto_node/voice.py.
import { SPEEDS, canonicalModel, family, speed } from "./routing"

type Data = Record<string, any>

export interface VoiceModel {
  id: string
  label: string
  provider: string
  model: string
  family: string
  speed: string
  voice: string | null
  realtime: boolean
}

export const voicePresets = [
  { id: "openai-realtime", label: "OpenAI Realtime", provider: "openai", model: "gpt-realtime",
    voice: "marin", realtime: true },
  { id: "gemini-live", label: "Gemini Live", provider: "gemini_api", model: "gemini-3.1-flash-live-preview",
    voice: "Puck", realtime: true },
  { id: "grok-voice", label: "Grok Voice", provider: "xai", model: "grok-voice-fast-1.0",
    voice: "Ara", realtime: true },
]
const conversationDefaults = { enabled: false, default_voice: null as string | null, realtime: true, barge_in: true }

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid voice settings")
}
const object = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v)
const only = (v: Data, keys: string[]) => Object.keys(v).every((k) => keys.includes(k))
const text = (v: unknown) =>
  typeof v === "string" && !!v.trim() && v.trim().length <= 100 && !/\p{Cc}/u.test(v)
const named = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)

function entry(raw: unknown): VoiceModel {
  check(object(raw) && only(raw, ["id", "label", "provider", "model", "family", "speed", "voice", "realtime"]))
  const given: Data = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null && v !== ""))
  check(named(given.id))
  // An entry with the ID of a built-in model only needs the fields it changes.
  const m: Data = { label: given.id, voice: null, realtime: true,
    ...voicePresets.find((p) => p.id === given.id), ...given }
  check(named(m.provider))
  check(typeof m.model === "string" && m.model.length <= 200 && /^[^\s-]\S*$/.test(m.model))
  m.model = canonicalModel(m.model, m.provider)
  m.family ??= family(m.model, "", m.provider)
  m.speed ??= speed(m.model)
  check(text(m.label) && text(m.family) && SPEEDS.includes(m.speed))
  check((m.voice === null || text(m.voice)) && typeof m.realtime === "boolean")
  return m as VoiceModel
}

/** Validate voice settings and fill in every default. A models list replaces the built-in one. */
export function resolveVoice(config: unknown = {}) {
  config ??= {}
  check(object(config) && only(config, ["default_model", "conversation_mode", "models"]))
  const given = config.conversation_mode ?? {}
  check(object(given) && only(given, Object.keys(conversationDefaults)))
  const conversation_mode = { ...conversationDefaults, ...given }
  check([conversation_mode.enabled, conversation_mode.realtime, conversation_mode.barge_in]
    .every((v) => typeof v === "boolean"))
  conversation_mode.default_voice ||= null
  check(conversation_mode.default_voice === null || text(conversation_mode.default_voice))
  const list = config.models ?? voicePresets
  check(Array.isArray(list) && list.length)
  const models = list.map(entry)
  check(new Set(models.map((m) => m.id)).size === models.length)
  const default_model: string = config.default_model || models[0].id
  const active = models.find((m) => m.id === default_model)
  check(active)
  const { id, provider, model } = active
  return {
    default_model, conversation_mode, models,
    resolved: {
      id, provider, model, family: active.family, speed: active.speed,
      // Voice names belong to one provider, so the model's own voice comes first.
      voice: active.voice ?? conversation_mode.default_voice,
      realtime: active.realtime && conversation_mode.realtime,
    },
  }
}

/** The settings to store after a PUT. Omitted keys are kept. */
export function updateVoice(config: Data | undefined, { resolved, project, ...data }: Data) {
  const merged = { ...config, ...data }
  resolveVoice(merged)
  return merged
}
