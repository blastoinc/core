import { ask } from "./blasto-policy"

// Strip leftover JSON from the Dec 25 dashboard simplification. Safe to rerun.
// Blasto decides what goes, stays or changes (cleanupRule). This file only applies its answer to the stored records.
type Data = Record<string, any>
type Rule = { drop?: string[], set?: Data, remove?: string[], reload?: boolean }

const rules = new Map<string, Rule>() // The answers never change while the program runs.
function rule(section: string): Rule {
  let found = rules.get(section)
  if (!found) rules.set(section, found = JSON.parse(ask("cleanupRule", section)) as Rule)
  return found
}
const list = (records: Data | null | undefined): Data[] => Object.values(records ?? {})

function apply(section: string, record: unknown) {
  if (!record || typeof record !== "object") return false
  const data = record as Data, { drop = [], set = {} } = rule(section)
  let changed = false
  for (const key of drop) if (key in data) {
    delete data[key]
    changed = true
  }
  for (const [key, value] of Object.entries(set)) if (data[key] !== value) {
    data[key] = value
    changed = true
  }
  return changed
}
/** Applies every step, even after one of them changed something. */
const any = (...changes: boolean[]) => changes.includes(true)

export const cleanContext = (state: Data | null | undefined) => apply("context", state)

const cleanConfig = (config: Data | undefined) => any(
  apply("config", config),
  apply("coordinator", config?.coordinator),
  apply("conversation", config?.voice_models?.conversation_mode),
  ...list(config?.voice_models?.models).map(model => apply("voiceModel", model)))

function cleanSchedules(state: Data) {
  const { remove = [] } = rule("schedules")
  const ids = Object.keys(state.schedules ?? {}).filter(id => remove.includes(state.schedules[id]?.trigger?.kind))
  for (const id of ids) {
    delete state.schedules[id]
    delete state.schedule_runs?.[id]
  }
  return ids.length > 0
}

export function cleanState(state: Data) {
  if (!state || typeof state !== "object") return false
  const owner = cleanConfig(state.config)
  // Workers read their configuration again only when this number changes.
  if (owner && rule("config").reload) state.config_version = (state.config_version ?? 1) + 1
  return any(owner,
    apply("sso", state.sso),
    apply("workerPolicy", state.worker_updates?.policy),
    ...list(state.worker_updates?.overrides).map(override => apply("workerPolicy", override)),
    ...list(state.user_configs).map(cleanConfig),
    ...list(state.intake).map(db => apply("intake", db?.settings)),
    cleanSchedules(state),
    ...list(state.queues).flatMap(queue => list(queue).map(job => apply("job", job))))
}
