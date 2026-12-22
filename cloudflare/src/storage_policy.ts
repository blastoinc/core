export const WORKER_STORAGE_RULES = {
  ephemeral: ["git_checkout", "sdk_cache", "build_cache", "browser_runtime", "scratch_tmp"],
  durable: ["bot_attachment", "bot_icon", "conversation_snapshot", "context_checkpoint",
    "build_artifact", "audit_log", "workspace_backup"],
  max_bytes: 65536,
  warn_pct: 15,
  block_pct: 8,
  ttl_seconds: 86400,
}

export function classifyStorageTarget(kind: string, size = 0) {
  const rules = WORKER_STORAGE_RULES
  if (![...rules.ephemeral, ...rules.durable].includes(kind) || !Number.isSafeInteger(size) || size < 0)
    throw Error("invalid storage request")
  return rules.durable.includes(kind) || size > rules.max_bytes ? "durable" : "ephemeral"
}

export function checkWorkerStoragePolicy(kind: string, size = 0, diskFreePct = 100, ageSeconds = 0) {
  const rules = WORKER_STORAGE_RULES
  if (!(diskFreePct >= 0 && diskFreePct <= 100 && ageSeconds >= 0)) throw Error("invalid disk metrics")
  const local = classifyStorageTarget(kind, size) === "ephemeral"
  const cleanup = diskFreePct < rules.block_pct
  const expired = ageSeconds >= rules.ttl_seconds
  return { allowed: local && !cleanup && !expired, warn: diskFreePct < rules.warn_pct,
    cleanup: cleanup || expired, evict: local && expired }
}
