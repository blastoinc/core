"""Worker rollout decisions. Callers supply fleet state, live leases and UTC epoch seconds."""

import functools
import re
from datetime import datetime, timezone

CLASSES = ["regular", "ai"]
ACTIVE = ("draining", "updating", "verifying", "rolling_back")
DEFAULT = dict(mode="auto", channel="stable", worker_classes=CLASSES, max_concurrent_updates=1,
               drain_timeout_seconds=600, health_check_timeout_seconds=300, rollback_on_failure=True,
               pinned_versions={}, maintenance_window=None,
               # Waves and start jitter pace automatic updates.
               rollout_paused=False, staged_rollout=True, rollout_waves=[1, 10, 25, 50, 100],
               wave_interval_seconds=3600, start_jitter_seconds=300, rollout_ring=None,
               max_update_starts=None, update_start_window_seconds=600,
               circuit_breaker=True, breaker_min_samples=5, breaker_failure_percent=25, breaker_health_percent=25,
               breaker_rollback_percent=25, breaker_server_error_percent=10, breaker_server_load_percent=90,
               breaker_check_in_seconds=None, check_in_interval_seconds=None, check_in_jitter_seconds=5)
# A worker override can change any other field.
FLEET_ONLY = {"rollout_paused", "staged_rollout", "rollout_waves", "wave_interval_seconds", "max_update_starts",
              "update_start_window_seconds", "circuit_breaker", *(k for k in DEFAULT if k.startswith("breaker_"))}
CHANNELS = ("stable", "beta")
SIGNALS = ("server_error_percent", "server_load_percent")
SAMPLES = 100
MAX_SECONDS = 30 * 86400
CAPABILITIES = ["worker_updates" + suffix for suffix in (
    "", ".ai", ".regular", ".rolling", ".rollback", ".dry_run", ".staged", ".rate_limit", ".circuit_breaker", ".check_in")]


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


def integer(value, low, high=2**53 - 1):
    return type(value) is int and low <= value <= high


def validate_policy(fields):
    require(isinstance(fields, dict) and not fields.keys() - DEFAULT.keys(), "policy")
    p = DEFAULT | fields
    require(p["mode"] in ("manual", "auto", "pinned"), "mode")
    require(p["channel"] in ("stable", "beta", "pinned"), "channel")
    classes(p["worker_classes"])
    for key in ("max_concurrent_updates", "drain_timeout_seconds", "health_check_timeout_seconds"):
        require(integer(p[key], 1), key)
    for key in ("rollback_on_failure", "rollout_paused", "staged_rollout", "circuit_breaker"):
        require(type(p[key]) is bool, key)
    for key in ("wave_interval_seconds", "update_start_window_seconds"):
        require(integer(p[key], 1, MAX_SECONDS), key)
    for key, value in p.items():
        if key == "breaker_min_samples" or key.startswith("breaker_") and key.endswith("_percent"):
            require(integer(value, 1, 100), key)
    require(integer(p["start_jitter_seconds"], 0, MAX_SECONDS), "start_jitter_seconds")
    require(integer(p["check_in_jitter_seconds"], 0, 3600), "check_in_jitter_seconds")
    for key, high in (("rollout_ring", 20), ("max_update_starts", 10000),
                      ("check_in_interval_seconds", 3600), ("breaker_check_in_seconds", 3600)):
        require(p[key] is None or integer(p[key], 1, high), key)
    waves = p["rollout_waves"]
    require(isinstance(waves, list) and 1 <= len(waves) <= 20 and all(integer(x, 1, 100) for x in waves)
            and all(a < b for a, b in zip(waves, waves[1:])) and waves[-1] == 100, "rollout_waves")
    versions(p["pinned_versions"])
    w = p["maintenance_window"]
    if w is not None:
        require(isinstance(w, dict) and w.keys() == {"days", "start_hour", "end_hour"}
                and isinstance(w["days"], list) and w["days"]
                and all(type(day) is int and 0 <= day <= 6 for day in w["days"])
                and type(w["start_hour"]) is int and 0 <= w["start_hour"] <= 23
                and type(w["end_hour"]) is int and 1 <= w["end_hour"] <= 24
                and w["start_hour"] != w["end_hour"], "maintenance_window")
    p.update(mode="auto", channel="stable", rollback_on_failure=True, staged_rollout=True,
             rollout_waves=list(DEFAULT["rollout_waves"]), wave_interval_seconds=DEFAULT["wave_interval_seconds"],
             start_jitter_seconds=DEFAULT["start_jitter_seconds"], circuit_breaker=True,
             breaker_min_samples=DEFAULT["breaker_min_samples"],
             breaker_failure_percent=DEFAULT["breaker_failure_percent"],
             breaker_health_percent=DEFAULT["breaker_health_percent"],
             breaker_rollback_percent=DEFAULT["breaker_rollback_percent"],
             breaker_server_error_percent=DEFAULT["breaker_server_error_percent"],
             breaker_server_load_percent=DEFAULT["breaker_server_load_percent"])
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


@functools.lru_cache(maxsize=4096)
def newer(current, target):
    """Cached, because every heartbeat and status call repeats the same few comparisons."""
    a, b = semver(current), semver(target)
    return current != target and (not a or not b or a < b)


@functools.lru_cache(maxsize=65536)
def digest(text):
    """FNV-1a with a murmur3 finalizer. Must match worker_updates.ts, so cohorts agree across runtimes."""
    h, mask = 2166136261, 0xFFFFFFFF
    for byte in text.encode():
        h = (h ^ byte) * 16777619 & mask
    h = (h ^ h >> 16) * 0x85EBCA6B & mask
    h = (h ^ h >> 13) * 0xC2B2AE35 & mask
    return h ^ h >> 16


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
        if current != target and (pinned or newer(current, target)):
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
        for result in reversed(u["results"]):
            if result["worker_id"] == name:
                result["rolled_back"] = True
                break
    w["delivered"] = False
    w["directive"] = dict(id=str(u["sequence"]), action=action, components=parts, drain=True)
    transition(u, name, w, "updating" if action == "update" else "rolling_back", now)


def sample(u, name, outcome):
    u["results"].append(dict(worker_id=name, outcome=outcome, rolled_back=False))
    del u["results"][:-SAMPLES]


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
            sample(u, name, "health_timeout")
        elif (report and "installed_versions" in report and node.get("healthy") not in (False, "unhealthy")
              and all(node["installed_versions"].get(c["name"]) == c["to"] for c in w["components"])):
            w["previous"] = w["components"]
            sample(u, name, "healthy")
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
        if state == "updating":
            sample(u, name, "update_failed")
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


def breaker_open(u):
    return u["policy"]["circuit_breaker"] and bool(u.get("breaker"))


def halted(u):
    return u["policy"]["rollout_paused"] or breaker_open(u)


def metrics(u):
    outcomes = [r["outcome"] for r in u["results"]]
    return dict(samples=len(outcomes), failures=outcomes.count("update_failed"),
                health_failures=outcomes.count("health_timeout"), rollbacks=sum(r["rolled_back"] for r in u["results"]))


def trip(u, now):
    p, m, signals = u["policy"], metrics(u), u.get("signals") or {}
    if not p["circuit_breaker"] or u.get("breaker"):
        return
    reasons = [reason for reason, count, key in (
        ("failure_rate", "failures", "failure"), ("health_failure_rate", "health_failures", "health"),
        ("rollback_rate", "rollbacks", "rollback"),
    ) if m["samples"] >= p["breaker_min_samples"] and m[count] * 100 >= p[f"breaker_{key}_percent"] * m["samples"]]
    reasons += [key.removesuffix("_percent") for key in SIGNALS if signals.get(key, -1) >= p["breaker_" + key]]
    if reasons:
        u["breaker"] = dict(reason=reasons[0], opened_at=now)


def recallable(w):
    """An update the worker has not received yet."""
    return w.get("action") == "update" and (
        w["state"] == "draining" or w["state"] == "updating" and w.get("delivered") is False)


def recall(u, name, w, now):
    if w.get("requested"):
        w["queue"] = dict(components=w["components"], action="update", force=w["force"])
    transition(u, name, w, "update_available", now)


def cohorts(autos, waves):
    """Map each automatic worker to its wave. An empty first wave takes the lowest bucket, so there is always a canary."""
    result = {}
    for name, p in autos.items():
        ring, bucket = p["rollout_ring"], digest(name) % 100
        result[name] = min(ring, len(waves)) if ring else next(i for i, x in enumerate(waves, 1) if bucket < x)
    for channel in CHANNELS:
        members = [name for name, p in autos.items() if p["channel"] == channel]
        hashed = [name for name in members if not autos[name]["rollout_ring"]]
        if hashed and all(result[name] > 1 for name in members):
            result[min(hashed, key=lambda name: (digest(name) % 100, digest(name)))] = 1
    return result


def clock(u, autos, now):
    """Open at most one wave per interval. Time held by a pause or the breaker does not count."""
    p, rollouts = u["policy"], u["rollouts"]
    channels = {q["channel"] for q in autos.values()} if p["staged_rollout"] else ()
    for channel in CHANNELS:
        if channel not in channels or not u["manifest"][channel]:
            rollouts.pop(channel, None)
    if halted(u):
        u.setdefault("held_at", now)
        return
    held = now - u.pop("held_at", now)
    for r in rollouts.values():
        r["opened_at"] += held
    if not in_window(p["maintenance_window"], now):
        return
    for channel in CHANNELS:
        if channel in channels and u["manifest"][channel]:
            r = rollouts.setdefault(channel, dict(wave=1, after=0, opened_at=now))
            if r["wave"] < len(p["rollout_waves"]) and now - r["opened_at"] >= p["wave_interval_seconds"]:
                r.update(wave=r["wave"] + 1, after=r["wave"], opened_at=now)


def admits(u, name, p, node, wave, now):
    """Whether a worker's wave is open and its start offset has passed. Waves up to r["after"] opened earlier."""
    if not u["policy"]["staged_rollout"]:
        return True
    r = u["rollouts"].get(p["channel"])
    if not r or wave is None or wave > r["wave"] or node.get("health") == "offline":
        return False
    spread = min(p["start_jitter_seconds"], u["policy"]["wave_interval_seconds"])
    return wave <= r["after"] or now - r["opened_at"] >= digest(name + ":start") % (spread + 1)


def publish(u, manifest):
    """Store a manifest. A changed channel restarts its waves, and older results stop counting."""
    for channel in CHANNELS:
        if manifest[channel] != u["manifest"][channel]:
            u["rollouts"].pop(channel, None)
            if not u.get("breaker"):
                u["results"] = []
    u["manifest"] = manifest


def control(u, route, data, now):
    p = u["policy"]
    if route == "override":
        channel, wave = data.get("channel", p["channel"]), data.get("wave")
        require(not data.keys() - {"channel", "wave"} and p["staged_rollout"] and channel in CHANNELS
                and integer(wave, 1, len(p["rollout_waves"])), "override")
        current = u["rollouts"].get(channel, {}).get("wave", 0)
        u["rollouts"][channel] = dict(wave=wave, after=min(current, wave), opened_at=u.get("held_at", now))
    elif route == "signals":
        require(data and not data.keys() - set(SIGNALS)
                and all(type(x) in (int, float) and 0 <= x <= 100 for x in data.values()), "signals")
        u["signals"] = dict(data, reported_at=now)
    else:
        require(not data, route)
        u["policy"] = p | {"rollout_paused": route == "pause"}
        if route == "resume":
            u.update(breaker=None, signals=None, results=[])


def check_in(u, p):
    interval = p["check_in_interval_seconds"] or 0
    if breaker_open(u):
        interval = max(interval, p["breaker_check_in_seconds"] or 0)
    return dict(check_in=dict(interval_seconds=interval, jitter_seconds=p["check_in_jitter_seconds"])) if interval else {}


def overview(u, rows, active, starts):
    p, breaker = u["policy"], u.get("breaker") or {}
    waves, counts, channels = p["rollout_waves"], {}, {}
    for row in rows:
        counts[row["state"]] = counts.get(row["state"], 0) + 1
    for channel, r in u["rollouts"].items():
        wave = min(r["wave"], len(waves))
        channels[channel] = dict(
            wave=wave, percent=waves[wave - 1], opened_at=r["opened_at"],
            next_wave_at=None if halted(u) or wave == len(waves) else r["opened_at"] + p["wave_interval_seconds"])
    state = ("paused" if p["rollout_paused"] else "halted" if breaker_open(u) else "rolling" if active
             else "waiting" if any(row["pending"] for row in rows) else "idle")
    return dict(
        rollout=dict(state=state, staged=p["staged_rollout"], wave=channels.get(p["channel"], {}).get("wave"),
                     wave_count=len(waves), channels=channels, counts=counts, recent_starts=len(starts)),
        breaker=dict(enabled=p["circuit_breaker"], state="open" if breaker else "closed", reason=breaker.get("reason"),
                     opened_at=breaker.get("opened_at"), signals=u.get("signals"), **metrics(u)))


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
    # State saved before staged rollouts lacks these fields.
    u["policy"] = DEFAULT | u["policy"]
    u["policy"].update(mode="auto", channel="stable", rollback_on_failure=True, staged_rollout=True,
                       rollout_waves=list(DEFAULT["rollout_waves"]), wave_interval_seconds=DEFAULT["wave_interval_seconds"],
                       start_jitter_seconds=DEFAULT["start_jitter_seconds"], circuit_breaker=True,
                       breaker_min_samples=DEFAULT["breaker_min_samples"],
                       breaker_failure_percent=DEFAULT["breaker_failure_percent"],
                       breaker_health_percent=DEFAULT["breaker_health_percent"],
                       breaker_rollback_percent=DEFAULT["breaker_rollback_percent"],
                       breaker_server_error_percent=DEFAULT["breaker_server_error_percent"],
                       breaker_server_load_percent=DEFAULT["breaker_server_load_percent"])
    u.setdefault("rollouts", {})
    u.setdefault("results", [])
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
                require(not fields.keys() & FLEET_ONLY, "worker policy")
                override = u["overrides"].get(name, {}) | fields
                policy = validate_policy(u["policy"] | override)
                u["overrides"][name] = override
            else:
                policy = u["policy"] = validate_policy(u["policy"] | fields)
            publish(u, manifest)
            return dict(ok, policy=policy, manifest=manifest)
        require(not fields, "check")
        publish(u, manifest)
    if route in ("pause", "resume", "override", "signals"):
        control(u, route, data, now)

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

    held = halted(u)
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
            if not (held and recallable(w)):
                advance(u, name, w, p, node, name in busy, now, data if worker == name else None)
        elif w["state"] == "healthy" and worker != name and not row["pending"]:
            continue
        elif w["state"] in ("idle", "update_available", "healthy") or w.get("targets") != row["target_versions"]:
            state = "update_available" if row["pending"] else "idle"
            if state != w["state"]:
                transition(u, name, w, state, now)
    if dry:
        return dict(ok, plan=plan, dry_run=True)

    trip(u, now)
    held = halted(u)
    if held:
        for name in nodes:
            if name in workers and recallable(workers[name]):
                recall(u, name, workers[name], now)
    autos = {name: p for name, p in policies.items() if p["mode"] == "auto" and p["channel"] in CHANNELS
             and "installed_versions" in nodes[name] and not nodes[name].get("revoked")}
    clock(u, autos, now)
    waves = cohorts(autos, u["policy"]["rollout_waves"]) if u["policy"]["staged_rollout"] else {}
    limit = u["policy"]["max_update_starts"]
    starts = u["starts"] = [at for at in u.get("starts", [])
                            if limit and now - at < u["policy"]["update_start_window_seconds"]]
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
                                   and in_window(p["maintenance_window"], now)
                                   and admits(u, name, p, nodes[name], waves.get(name), now)):
                continue
            # Rollbacks restore a known release, so a hold or the start cap never delays them.
            if not queued or w["queue"]["action"] == "update":
                if held or limit and len(starts) >= limit:
                    continue
                if limit:
                    starts.append(now)
            w.update(w.pop("queue", dict(components=row["pending"], action="update", force=False)), requested=queued)
            w.update(targets=row["target_versions"], failure=None, timestamps={})
            transition(u, name, w, "draining", now)
            active.append(name)
            if name not in busy:
                issue(u, name, w, now)
    if worker is not None:
        if not blocked(s, worker):
            return check_in(u, policies[worker])
        extra, w = {"draining": True}, workers[worker]
        if w["state"] in ("updating", "rolling_back"):
            w["delivered"] = True
            extra["pending_update"] = w["directive"]
        return extra
    for row in rows:
        w = workers.get(row["worker_id"], {})
        row.update(state=w.get("state", "idle"), deferred=w.get("deferred", False), failure=w.get("failure"),
                   timestamps=w.get("timestamps", {}), queued="queue" in w, can_rollback=bool(w.get("previous")),
                   wave=waves.get(row["worker_id"]))
    return dict(ok, capabilities=CAPABILITIES, policy=u["policy"], manifest=u["manifest"], workers=rows,
                active_rollouts=active, history=u["history"], plan=plan, **overview(u, rows, active, starts))


def api(s, running, now, method, path, data):
    route = path.removeprefix("/api/updates/")
    try:
        match = re.fullmatch(r"workers/([\w.-]+)/rollback", route)
        if match and method == "POST":
            route, data = "rollback", {"worker_id": match[1]}
        elif (method, route) not in (("GET", "status"), ("GET", "policy"), ("PUT", "policy"),
                                    ("POST", "check"), ("POST", "rollout"), ("POST", "pause"), ("POST", "resume"),
                                    ("POST", "override"), ("POST", "signals")):
            raise LookupError("Unknown endpoint")
        return run(s, running, now, route, data)
    except (ValueError, LookupError) as error:
        missing = isinstance(error, LookupError)
        return (404 if missing else 400), dict(ok=False, api_version="1", error=dict(
            code="not_found" if missing else "invalid_request", message=str(error))), ""
