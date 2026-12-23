"""Worker disks hold only disposable data."""

WORKER_STORAGE_RULES = {
    "ephemeral": ["git_checkout", "sdk_cache", "build_cache", "browser_runtime", "scratch_tmp"],
    "durable": ["bot_attachment", "bot_icon", "conversation_snapshot", "context_checkpoint",
                "build_artifact", "audit_log", "workspace_backup"],
    "max_bytes": 65536,
    "warn_pct": 15,
    "block_pct": 8,
    "ttl_seconds": 86400,
}


def classify_storage_target(kind, size=0):
    rules = WORKER_STORAGE_RULES
    if kind not in rules["ephemeral"] + rules["durable"] or type(size) != int or size < 0:
        raise ValueError("invalid storage request")
    return "durable" if kind in rules["durable"] or size > rules["max_bytes"] else "ephemeral"


def check_worker_storage_policy(kind, size=0, disk_free_pct=100, age_seconds=0):
    rules = WORKER_STORAGE_RULES
    if not 0 <= disk_free_pct <= 100 or not age_seconds >= 0:
        raise ValueError("invalid disk metrics")
    local = classify_storage_target(kind, size) == "ephemeral"
    cleanup = disk_free_pct < rules["block_pct"]
    expired = age_seconds >= rules["ttl_seconds"]
    return dict(allowed=local and not cleanup and not expired, warn=disk_free_pct < rules["warn_pct"],
                cleanup=cleanup or expired, evict=local and expired)
