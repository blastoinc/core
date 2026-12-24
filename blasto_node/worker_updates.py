"""Worker rollout decisions. Callers supply fleet state, live leases and UTC epoch seconds."""

import re
from datetime import datetime, timezone

CLASSES = ["regular", "ai"]
ACTIVE = ("draining", "updating", "verifying", "rolling_back")
DEFAULT = dict(mode="manual", channel="stable", worker_classes=CLASSES, max_concurrent_updates=1,
               drain_timeout_seconds=600, health_check_timeout_seconds=300, rollback_on_failure=True,
               pinned_versions={}, maintenance_window=None)
CAPABILITIES = ["worker_updates" + suffix for suffix in ("", ".ai", ".regular", ".rolling", ".rollback", ".dry_run")]


def component_class(name):
    return "ai" if name.startswith("ai:") or name in ("claude_cli", "codex_cli", "grok_cli", "blasto_cli") else "regular"


def require(condition, field):
    if not condition:
        raise ValueError("Invalid " + field)


def string(value):
    return isinstance(value, str) and bool(value.strip())


def versions(values, manifest=False):
    require(isinstance(values, dict), "versions")
    for name, value in values.items():
        require(string(name), "component")
        if manifest and isinstance(value, dict):
            require("version" in value and not value.keys() - {"version", "checksum", "signature"}
                    and all(map(string, value.values())), "release")
        else:
            require(string(value), "version")


def classes(value):
    require(isinstance(value, list) and all(x in CLASSES for x in value)
            and len(set(value)) == len(value), "worker_classes")
    return value


def validate_policy(fields):
    require(isinstance(fields, dict) and not fields.keys() - DEFAULT.keys(), "policy")
    p = DEFAULT | fields
    require(p["mode"] in ("manual", "auto", "pinned"), "mode")
    require(p["channel"] in ("stable", "beta", "pinned"), "channel")
    classes(p["worker_classes"])
    for key in ("max_concurrent_updates", "drain_timeout_seconds", "health_check_timeout_seconds"):
        require(type(p[key]) is int and 1 <= p[key] <= 2**53 - 1, key)
    require(type(p["rollback_on_failure"]) is bool, "rollback_on_failure")
    versions(p["pinned_versions"])
    w = p["maintenance_window"]
    if w is not None:
        require(isinstance(w, dict) and w.keys() == {"days", "start_hour", "end_hour"}
                and isinstance(w["days"], list) and w["days"]
                and all(type(day) is int and 0 <= day <= 6 for day in w["days"])
                and type(w["start_hour"]) is int and 0 <= w["start_hour"] <= 23
                and type(w["end_hour"]) is int and 1 <= w["end_hour"] <= 24
                and w["start_hour"] != w["end_hour"], "maintenance_window")
    return p


def in_window(w, now):
    if w is None:
        return True
    dt = datetime.fromtimestamp(now, timezone.utc)
    day, hour = dt.weekday(), dt.hour
    start, end = w["start_hour"], w["end_hour"]
    if start > end and hour < end:
        return (day - 1) % 7 in w["days"]
    return day in w["days"] and hour >= start and (start > end or hour < end)


def semver(value):
    m = re.fullmatch(r"v?([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?(?:-([\w.-]+))?(?:\+[\w.-]+)?", value or "")
    if m:
        pre = tuple((0, int(x)) if x.isdigit() else (1, x) for x in (m[4] or "").split("."))
        return tuple(int(x or 0) for x in m.groups()[:3]), not m[4], pre


def diff(node, p, manifest):
    installed = node.get("installed_versions", {})
    kinds = node.get("worker_classes", [c for c in CLASSES if any(component_class(k) == c for k in installed)] or ["regular"])
    pinned = p["mode"] == "pinned" or p["channel"] == "pinned"
    releases = p["pinned_versions"] if pinned else manifest.get(p["channel"], {})
    targets, pending = {}, []
    for name, release in releases.items():
        kind = component_class(name)
        if kind not in kinds or kind not in p["worker_classes"]:
            continue
        info = {"version": release} if isinstance(release, str) else release
        target = targets[name] = info["version"]
        current = installed.get(name)
        a, b = semver(current), semver(target)
        if current != target and (pinned or not a or not b or a < b):
            pending.append({"name": name, "class": kind, "from": current, "to": target,
                            **{k: v for k, v in info.items() if k != "version"}})
    pending.sort(key=lambda c: c["class"] == "ai")
    return dict(worker_classes=kinds, installed_versions=installed, target_versions=targets, pending=pending)


def blocked(s, name):
    return s.get("worker_updates", {}).get("workers", {}).get(name, {}).get("state") in ACTIVE


def transition(u, name, w, state, now):
    w.update(state=state, since=now, deferred=False)
    w.setdefault("timestamps", {})[state] = now
    u["history"].append(dict(worker_id=name, state=state, timestamp=now, failure=w.get("failure")))
    del u["history"][:-100]


def issue(u, name, w, now):
    action = w["action"]
    u["sequence"] += 1
    parts = w["components"]
    if action == "rollback":
        parts = [{"name": c["name"], "class": c["class"], "from": c["to"], "to": c["from"]} for c in parts]
    w["directive"] = dict(id=str(u["sequence"]), action=action, components=parts, drain=True)
    transition(u, name, w, "updating" if action == "update" else "rolling_back", now)


def advance(u, name, w, p, node, busy, now, report):
    state = w["state"]
    elapsed = now - w["since"]
    if state == "draining":
        if not busy:
            issue(u, name, w, now)
        elif elapsed >= p["drain_timeout_seconds"] and not w["force"]:
            w["deferred"] = True
        return
    if state == "verifying":
        if elapsed >= p["health_check_timeout_seconds"]:
            w["failure"] = dict(code="health_timeout", message="Health verification timed out")
        elif (report and "installed_versions" in report and node.get("healthy") not in (False, "unhealthy")
              and all(node["installed_versions"].get(c["name"]) == c["to"] for c in w["components"])):
            w["previous"] = w["components"]
            transition(u, name, w, "healthy", now)
            return
        else:
            return
    else:
        result = (report or {}).get("update_result")
        if not result or result["id"] != w["directive"]["id"]:
            return
        if result["status"] == "applied":
            if state == "rolling_back":
                w.pop("previous", None)
            transition(u, name, w, "verifying" if state == "updating" else "rolled_back", now)
            return
        w["failure"] = dict(code=w["action"] + "_failed", message=result.get("error") or "Installation failed")
    if p["rollback_on_failure"] and state != "rolling_back":
        w["action"] = "rollback"
        issue(u, name, w, now)
    else:
        transition(u, name, w, "failed", now)


def record(s, worker, report):
    node = s["nodes"][worker]
    if "healthy" in report:
        require(type(report["healthy"]) is bool or report["healthy"] in ("healthy", "unhealthy"), "healthy")
    if "worker_classes" in report:
        classes(report["worker_classes"])
    result = report.get("update_result")
    if "update_result" in report:
        require(isinstance(result, dict) and string(result.get("id")) and result.get("status") in ("applied", "failed")
                and isinstance(result.get("error", ""), str), "update_result")
        if "versions" in result:
            versions(result["versions"])
            w = s["worker_updates"]["workers"].get(worker, {})
            if w.get("state") in ("updating", "rolling_back") and result["id"] == w["directive"]["id"]:
                node["installed_versions"] = result["versions"]
    if "installed_versions" in report:
        versions(report["installed_versions"])
    node.update({k: report[k] for k in ("worker_classes", "installed_versions", "update_result", "healthy") if k in report})


def run(s, running, now, route="status", data=None, worker=None):
    data = data or {}
    nodes = {k: n for k, n in s["nodes"].items() if n.get("role") not in ("model_server", "file_server")}
    if worker is not None and "worker_updates" not in s and not data.keys() & {
        "worker_classes", "installed_versions", "healthy", "update_result"
    }:
        return {}
    if "worker_updates" not in s:
        if route == "rollout" and data.get("dry_run"):
            s = s.copy()
        s["worker_updates"] = dict(policy=DEFAULT.copy(), overrides={}, manifest={"stable": {}, "beta": {}},
                                   workers={}, history=[], sequence=0)
    u = s["worker_updates"]
    ok = dict(ok=True, api_version="1")
    if worker is not None:
        record(s, worker, data)

    def known(name):
        require(string(name), "worker_id")
        if name not in nodes or nodes[name].get("revoked"):
            raise LookupError("Unknown worker")

    if route in ("policy", "check"):
        fields = data.copy()
        if "manifest" in fields:
            manifest = fields.pop("manifest")
            require(isinstance(manifest, dict) and not manifest.keys() - {"stable", "beta"}, "manifest")
            for releases in manifest.values():
                versions(releases, True)
            manifest = {"stable": {}, "beta": {}} | manifest
        else:
            manifest = u["manifest"]
        if route == "policy":
            if "worker_id" in fields:
                name = fields.pop("worker_id")
                known(name)
                override = u["overrides"].get(name, {}) | fields
                policy = validate_policy(u["policy"] | override)
                u["overrides"][name] = override
            else:
                policy = u["policy"] = validate_policy(u["policy"] | fields)
            u["manifest"] = manifest
            return dict(ok, policy=policy, manifest=manifest)
        require(not fields, "check")
        u["manifest"] = manifest

    dry = route == "rollout" and data.get("dry_run")
    scope, ids = data.get("scope", "all"), data.get("worker_ids", list(nodes))
    if route == "rollout":
        require(scope in ("all", *CLASSES) and isinstance(ids, list)
                and all(type(data.get(k, False)) is bool for k in ("force", "dry_run"))
                and not data.keys() - {"scope", "worker_ids", "dry_run", "force"}, "rollout")
        for name in data.get("worker_ids", []):
            known(name)
    workers = u["workers"]
    if route == "rollback":
        name = data["worker_id"]
        known(name)
        w = workers.get(name, {})
        require(w.get("previous") and not blocked(s, name), "rollback")
        w["queue"] = dict(components=w["previous"], action="rollback", force=False)

    busy = {j["node_id"] for j in running}
    rows, plan, policies = [], [], {}
    for name, node in nodes.items():
        p = policies[name] = u["policy"] | u["overrides"].get(name, {})
        row = dict(worker_id=name, last_heartbeat=node.get("last_heartbeat"), **diff(node, p, u["manifest"]))
        rows.append(row)
        w = workers.get(name, {"state": "idle"})
        if node.get("revoked") or "installed_versions" not in node:
            continue
        if route == "rollout" and name in ids and not blocked(s, name):
            parts = [c for c in row["pending"] if scope == "all" or c["class"] == scope]
            if parts:
                plan.append(dict(worker_id=name, components=parts))
                if not dry:
                    w["queue"] = dict(components=parts, action="update", force=data.get("force", False))
        if dry:
            continue
        workers[name] = w
        # Recheck waiting batches against the latest inventory and policy before admission.
        if w.get("queue", {}).get("action") == "update":
            requested = {c["name"]: c["to"] for c in w["queue"]["components"]}
            remaining = [c for c in row["pending"] if requested.get(c["name"]) == c["to"]]
            if remaining:
                w["queue"]["components"] = remaining
            else:
                del w["queue"]
        if blocked(s, name):
            advance(u, name, w, p, node, name in busy, now, data if worker == name else None)
        elif w["state"] == "healthy" and worker != name and not row["pending"]:
            continue
        elif w["state"] in ("idle", "update_available", "healthy") or w.get("targets") != row["target_versions"]:
            state = "update_available" if row["pending"] else "idle"
            if state != w["state"]:
                transition(u, name, w, state, now)
    if dry:
        return dict(ok, plan=plan, dry_run=True)

    active = [name for name in nodes if blocked(s, name) and not nodes[name].get("revoked")]
    # Admit queued requests before automatic candidates, after releasing completed slots.
    for queued in (True, False):
        for row in rows:
            name = row["worker_id"]
            w, p = workers.get(name), policies[name]
            if not w or nodes[name].get("revoked") or blocked(s, name) or ("queue" in w) != queued:
                continue
            if len(active) >= min(u["policy"]["max_concurrent_updates"], p["max_concurrent_updates"]):
                continue
            if not queued and not (route in ("status", "heartbeat") and p["mode"] == "auto"
                                   and p["channel"] != "pinned" and w["state"] == "update_available"
                                   and in_window(p["maintenance_window"], now)):
                continue
            w.update(w.pop("queue", dict(components=row["pending"], action="update", force=False)))
            w.update(targets=row["target_versions"], failure=None, timestamps={})
            transition(u, name, w, "draining", now)
            active.append(name)
            if name not in busy:
                issue(u, name, w, now)
    if worker is not None:
        extra = {}
        if blocked(s, worker):
            extra["draining"] = True
            w = workers[worker]
            if w["state"] in ("updating", "rolling_back"):
                extra["pending_update"] = w["directive"]
        return extra
    for row in rows:
        w = workers.get(row["worker_id"], {})
        row.update(state=w.get("state", "idle"), deferred=w.get("deferred", False), failure=w.get("failure"),
                   timestamps=w.get("timestamps", {}), queued="queue" in w, can_rollback=bool(w.get("previous")))
    return dict(ok, capabilities=CAPABILITIES, policy=u["policy"], manifest=u["manifest"], workers=rows,
                active_rollouts=active, history=u["history"], plan=plan)


def api(s, running, now, method, path, data):
    route = path.removeprefix("/api/updates/")
    try:
        match = re.fullmatch(r"workers/([\w.-]+)/rollback", route)
        if match and method == "POST":
            route, data = "rollback", {"worker_id": match[1]}
        elif (method, route) not in (("GET", "status"), ("GET", "policy"), ("PUT", "policy"),
                                    ("POST", "check"), ("POST", "rollout")):
            raise LookupError("Unknown endpoint")
        return run(s, running, now, route, data)
    except (ValueError, LookupError) as error:
        missing = isinstance(error, LookupError)
        return (404 if missing else 400), dict(ok=False, api_version="1", error=dict(
            code="not_found" if missing else "invalid_request", message=str(error))), ""
