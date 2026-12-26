"""Blasto Free job caps and machine-hash checks for the standalone runtime."""

import re

HASH = re.compile(r"[0-9a-f]{64}")
CLAIMS = {
    "machine_already_claimed": ("machine_already_claimed", "MACHINE_ALREADY_CLAIMED"),
    "machine_transfer_cooldown": ("machine_transfer_cooldown", "MACHINE_TRANSFER_COOLDOWN"),
    "transfer_cooldown": ("machine_transfer_cooldown", "MACHINE_TRANSFER_COOLDOWN"),
}
DEFAULTS = {"daily_jobs": 50, "burst_jobs_10m": 10, "max_concurrent_jobs": 2}


def machine_hash_ok(value):
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def license_claim(code):
    mapped = CLAIMS.get(code)
    if not mapped:
        return None
    status, name = mapped
    return {"http": 402, "status": status, "code": name}


def _cap(caps, key):
    value = caps.get(key) if isinstance(caps, dict) else None
    return value if type(value) is int and value > 0 else DEFAULTS[key]


def free_premium(license):
    if not isinstance(license, dict):
        return False
    entitlements = license.get("entitlements")
    caps = entitlements.get("free_premium_caps") if isinstance(entitlements, dict) else None
    return license.get("plan") == "free" or isinstance(caps, dict)


def free_premium_limit(license, *, daily=0, burst=0, concurrent=0, adding=1):
    if not free_premium(license):
        return {"allow": True}
    entitlements = license.get("entitlements") if isinstance(license.get("entitlements"), dict) else {}
    caps = entitlements.get("free_premium_caps") if isinstance(entitlements.get("free_premium_caps"), dict) else {}
    adding = adding if type(adding) is int and adding > 0 else 1
    if (daily + adding > _cap(caps, "daily_jobs") or burst + adding > _cap(caps, "burst_jobs_10m")
            or concurrent + adding > _cap(caps, "max_concurrent_jobs")):
        return {"allow": False, "code": "FREE_PREMIUM_LIMIT"}
    return {"allow": True}


def usage_window(record, now):
    """Keep the UTC day count and the 10-minute burst timestamps."""
    day = __import__("datetime").datetime.fromtimestamp(now, __import__("datetime").timezone.utc).strftime("%Y-%m-%d")
    saved = record if isinstance(record, dict) else {}
    daily = saved.get("daily", 0) if saved.get("day") == day and type(saved.get("daily")) is int else 0
    stamps = [t for t in saved.get("burst", []) if type(t) in (int, float) and now - t < 600]
    return {"day": day, "daily": daily, "burst": stamps}


def concurrent_jobs(queues):
    count = 0
    for queue in (queues or {}).values():
        if not isinstance(queue, dict):
            continue
        for job in queue.values():
            if isinstance(job, dict) and job.get("status") in ("waiting", "running"):
                count += 1
    return count
