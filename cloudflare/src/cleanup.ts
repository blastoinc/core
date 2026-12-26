// Strip leftover JSON from the Dec 25 dashboard simplification. Safe to rerun.
type Data = Record<string, any>

const ssoDrop = [
  "provisioning", "default_role", "require_mfa", "sso_only", "group_role_mapping",
  "native_redirects", "provider_domains", "members", "connections", "recovery",
]
const workerDrop = [
  "mode", "channel", "staged_rollout", "rollout_waves", "wave_interval_seconds",
  "start_jitter_seconds", "rollback_on_failure", "circuit_breaker",
  "breaker_min_samples", "breaker_failure_percent", "breaker_health_percent",
  "breaker_rollback_percent", "breaker_server_error_percent", "breaker_server_load_percent",
]
const intakeDrop = ["scoring_mode", "pr_builder"]
const voiceDrop = ["realtime", "barge_in", "default_voice"]
const routingDrop = ["policy", "default_providers"]
const legacySchedules = new Set(["interval", "event"])

function drop(record: Data | undefined, keys: string[]) {
  if (!record || typeof record !== "object") return false
  let changed = false
  for (const key of keys) if (key in record) {
    delete record[key]
    changed = true
  }
  return changed
}

export function cleanContext(state: Data | null | undefined) {
  if (state && "peers" in state) {
    delete state.peers
    return true
  }
  return false
}

function cleanSso(sso: Data | undefined) {
  if (!sso || typeof sso !== "object") return false
  let changed = drop(sso, ssoDrop)
  if (sso.matching !== "verified_email") {
    sso.matching = "verified_email"
    changed = true
  }
  return changed
}

function cleanWorkerPolicy(policy: Data | undefined) {
  return drop(policy, workerDrop)
}

function cleanIntakeSettings(settings: Data | undefined) {
  if (!settings || typeof settings !== "object") return false
  let changed = drop(settings, intakeDrop)
  if (settings.mode !== "pr_only") {
    settings.mode = "pr_only"
    changed = true
  }
  return changed
}

function cleanVoice(voice: Data | undefined) {
  if (!voice || typeof voice !== "object") return false
  let changed = drop(voice.conversation_mode, voiceDrop)
  for (const entry of voice.models ?? [])
    if (entry && typeof entry === "object" && "realtime" in entry) {
      delete entry.realtime
      changed = true
    }
  return changed
}

function cleanConfig(config: Data | undefined) {
  if (!config || typeof config !== "object") return false
  let changed = drop(config, routingDrop)
  if (config.coordinator && config.coordinator.auto_pr !== true) {
    config.coordinator.auto_pr = true
    changed = true
  }
  return cleanVoice(config.voice_models) || changed
}

function cleanSchedules(state: Data) {
  const records = state.schedules
  if (!records || typeof records !== "object") return false
  const dropIds = Object.keys(records).filter(id => legacySchedules.has(records[id]?.trigger?.kind))
  if (!dropIds.length) return false
  for (const id of dropIds) {
    delete records[id]
    delete state.schedule_runs?.[id]
  }
  return true
}

export function cleanState(state: Data) {
  if (!state || typeof state !== "object") return false
  let changed = cleanSso(state.sso)
  if (state.worker_updates) {
    changed = cleanWorkerPolicy(state.worker_updates.policy) || changed
    for (const override of Object.values<Data>(state.worker_updates.overrides ?? {}))
      changed = cleanWorkerPolicy(override) || changed
  }
  changed = cleanConfig(state.config) || changed
  for (const config of Object.values<Data>(state.user_configs ?? {}))
    changed = cleanConfig(config) || changed
  for (const db of Object.values<Data>(state.intake ?? {}))
    changed = cleanIntakeSettings(db?.settings) || changed
  changed = cleanSchedules(state) || changed
  for (const queue of Object.values<Data>(state.queues ?? {}))
    for (const job of Object.values<Data>(queue ?? {}))
      if (job && typeof job === "object" && "intake_provider" in job) {
        delete job.intake_provider
        changed = true
      }
  return changed
}
