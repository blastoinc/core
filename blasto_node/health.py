"""Lease recovery uses the normal capability-aware claim queue."""

import shutil
from pathlib import Path

from .storage_policy import check_worker_storage_policy

STATES = ("healthy", "degraded", "unhealthy", "offline", "recovering")


def worker_metrics(root):
    disk = shutil.disk_usage(root if root.exists() else root.parent)
    metrics = {"disk_free_pct": 100 * disk.free / disk.total}
    try:
        memory = {k: int(v.split()[0]) for k, v in
                  (line.split(":") for line in Path("/proc/meminfo").read_text().splitlines())}
        metrics["ram_pressure_pct"] = 100 * (1 - memory["MemAvailable"] / memory["MemTotal"])
    except (OSError, KeyError, ValueError):
        pass
    return metrics


def heartbeat(node, data, now):
    report = data.get("health", {})
    if isinstance(report, str):
        report = {"status": report}
    if not isinstance(report, dict) or report.get("status", "healthy") not in STATES:
        raise ValueError("invalid health")
    for key in ("disk_free_pct", "ram_pressure_pct", "failure_streak"):
        value = report.get(key, data.get(key, node.get(key, 100 if key == "disk_free_pct" else 0)))
        if (type(value) not in (int, float) or (key == "failure_streak" and type(value) is not int)
                or not 0 <= value <= (2**31 if key == "failure_streak" else 100)):
            raise ValueError("invalid health metric")
        node[key] = value
    node.update(last_heartbeat=now, reported=report.get("status", "healthy"))
    if evaluate_health(dict(node, drained=False), now) not in ("unhealthy", "offline"):
        node["drained"] = False


def evaluate_health(node, now, ttl=120):
    age = now - node.get("last_heartbeat", float("-inf"))
    status = node.get("reported", "healthy")
    if node.get("revoked") or node.get("drained") or age >= ttl or status == "offline":
        return "offline"
    disk = check_worker_storage_policy("scratch_tmp", disk_free_pct=node.get("disk_free_pct", 100))
    ram, failures = node.get("ram_pressure_pct", 0), node.get("failure_streak", 0)
    if not disk["allowed"] or ram >= 95 or failures >= 3 or status == "unhealthy":
        return "unhealthy"
    if age > ttl / 2 or disk["warn"] or ram >= 85 or failures:
        return "degraded"
    return status


def claimable(node):
    """Tell whether a worker may take jobs. Resource pressure can hide a reported recovery behind degraded."""
    return (node.get("health") in ("healthy", "degraded") and node.get("reported") != "recovering"
            and node.get("paused") is not True)


def evaluate_fleet_health(nodes, now, ttl=120):
    return {key: evaluate_health(node, now, ttl) for key, node in nodes.items()}


def recover_offline_workers(state, jobs, now, ttl, expire, release, force=None):
    nodes = state["nodes"]
    events = state.setdefault("recoveries", [])
    for key, health in evaluate_fleet_health(nodes, now, ttl).items():
        node = nodes[key]
        if node.get("role") in ("model_server", "file_server"):
            continue
        if key == force or health in ("unhealthy", "offline"):
            if not node.get("drained") and not node.get("revoked"):
                scopes = []
                for job in jobs:
                    if job.get("node_id") == key and job["status"] == "running":
                        scopes.append(job.get("project", "default") + ":" + job["task_id"])
                        if key == force:
                            release(job)
                        else:
                            expire(job, now)
                events.append(dict(node_id=key, at=now, reason="manual" if force == key else health, scopes=scopes))
                del events[:-100]
            node["drained"] = True
            health = "offline"
        node["health"] = health
    return {"workers": list(nodes.values()), "events": events}
