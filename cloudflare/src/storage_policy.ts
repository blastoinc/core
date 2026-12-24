import { decide, verdict } from "./blasto-policy"

/** The published limits. blasto/storage.blasto decides; tests keep the two equal. */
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
  const target = decide("storageTarget", { kind, size })
  if (!target) throw Error("invalid storage request")
  return target
}

export function checkWorkerStoragePolicy(kind: string, size = 0, diskFreePct = 100, ageSeconds = 0) {
  const { error, ...result } = verdict<{ error?: string, allowed: boolean, warn: boolean, cleanup: boolean, evict: boolean }>(
    "storagePolicy", { kind, size, free: diskFreePct, age: ageSeconds })
  if (error) throw Error(error)
  return result
}
