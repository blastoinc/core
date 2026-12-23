"""Durable Blasto rollout journal. Adapters own service binaries and DB backups."""

import copy
import fcntl
import hashlib
import json
import os
import queue
import threading
import time
import urllib.request
import uuid
from pathlib import Path

from . import __version__

ORDER = ("core", "admin", "bots", "vibe", "pulse", "worker_regular", "worker_ai")
API = dict(api_version="2026-12-22", capabilities=[
    "component_auto_updates", "versioned_migrations", "crash_recovery_rollback"])
READ = {"health", "status", "updates/components", "recovery/status", "recovery/snapshots"}
WRITE = {"updates/rollout", "updates/rollback", "recovery/restore", "recovery/snapshots", "recovery/crash-report"}


class Busy(Exception):
    pass


def adapter(config, action, payload, timeout):
    url = config["url"].rstrip("/")
    if not url.startswith("https://"):
        raise ValueError("HTTPS required")
    health = action == "health"
    req = urllib.request.Request(url + ("/api/health" if health else "/api/updates/" + action),
                                 None if health else json.dumps(payload).encode(),
                                 {"Content-Type": "application/json"})
    if config.get("token"):
        req.add_unredirected_header("Authorization", "Bearer " + config["token"])
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.load(response)


def plan(component, migrations):
    version = component["schema_version"]
    pending = []
    for m in migrations:
        v = m["version"]
        checksum = hashlib.sha256(m["script"].encode()).hexdigest()
        if type(v) != int or v < 1 or checksum != m["checksum"]:
            raise ValueError("migration checksum")
        if v <= version:
            if component["checksums"].get(str(v)) != checksum:
                raise ValueError("migration drift")
            continue
        if v != version + 1 or m["phase"] not in ("expand", "contract") or (
            m["phase"] == "contract" and m.get("backward_compatible") is not True
        ):
            raise ValueError("unsafe migration")
        pending.append(m)
        version = v
    return pending


class ComponentUpdates:
    def __init__(self, root, configs=None, call=adapter, clock=time.time):
        self.path = Path(root) / "component-updates.json"
        self.configs = json.loads(os.getenv("BLASTO_UPDATE_ADAPTERS", "{}")) if configs is None else configs
        self.call, self.clock = call, clock
        self.timer = None
        active = self.load().get("active")
        if active:
            self.schedule(active)

    def load(self):
        s = json.loads(self.path.read_text()) if self.path.exists() else dict(
            components={}, snapshots=[], migrations=[], incidents=[], active=None)
        for name in ORDER:
            cfg = self.configs.get(name, {})
            c = s["components"].setdefault(name, dict(
                current_version=cfg.get("current_version", __version__ if name == "core" else "unknown"),
                schema_version=cfg.get("schema_version", 0), checksums={}, health_status="unknown",
                crashes=[], safe_mode=False, last_known_good_snapshot_id=None))
            c["update_adapter_configured"] = bool(cfg.get("url"))
            c["target_version"] = cfg.get("target_version", c["current_version"])
            c["crashes"] = [t for t in c["crashes"] if t > self.clock() - 300]
            c["crash_count"] = len(c["crashes"])
        return s

    def save(self, s, previous):
        # Compare and replace under a short cross-process lock. Never hold it during IO to services.
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if self.load().get("revision") != previous:
                raise Busy()
            s["revision"] = uuid.uuid4().hex
            tmp = self.path.with_suffix(".tmp")
            with tmp.open("w") as out:
                json.dump(s, out)
                out.flush()
                os.fsync(out.fileno())
            tmp.replace(self.path)
            if not s["active"] and self.timer:
                self.timer.cancel()

    def schedule(self, active):
        if self.timer:
            self.timer.cancel()
        self.timer = timer = threading.Timer(max(0, active["expires"] - self.clock()) + 1, self.expire)
        timer.daemon = True
        timer.start()

    def expire(self):
        try:
            s = self.load()
            a = s["active"]
            if a:
                if a["expires"] <= self.clock():
                    self.recover(s, "slot timeout")
                else:
                    self.schedule(a)
        except Busy:
            pass

    def invoke(self, a, name, action, **data):
        if (self.load()["active"] or {}).get("id") != a["id"]:
            raise Busy()
        a["action"] = action
        remaining = a["expires"] - self.clock()
        if remaining <= 0:
            raise TimeoutError()
        result = queue.Queue()

        def run():
            try:
                result.put(self.call(self.configs[name], action, dict(
                    component=name, lease=a["id"], expires=a["expires"], **data), remaining))
            except Exception:
                result.put(None)

        threading.Thread(target=run, daemon=True).start()
        try:
            r = result.get(timeout=remaining)
        except queue.Empty:
            raise TimeoutError() from None
        if self.clock() >= a["expires"]:
            raise TimeoutError()
        if not r or r.get("ok") is not True:
            raise ValueError(action)
        return r

    def checkpoint(self, s, name, timeout):
        a = s["active"]
        a.update(component=name, expires=self.clock() + timeout)
        self.save(s, s.get("revision"))
        self.schedule(a)

    def restore(self, s, snap, names, safe):
        s["active"]["restoring"] = True
        failed = []
        for name in reversed(names):
            c = s["components"][name]
            old = snap["manifest"][name]
            try:
                if name in snap["backups"]:
                    self.checkpoint(s, name, 30)
                    self.invoke(s["active"], name, "restore", snapshot_id=snap["backups"][name], safe_mode=safe,
                                target_version=old["current_version"], schema_version=old["schema_version"])
                elif safe or c["current_version"] != old["current_version"] or c["update_adapter_configured"]:
                    raise ValueError("missing backup")
                else:
                    continue
                c.update(old, safe_mode=safe, health_status="recovered",
                         last_known_good_snapshot_id=snap["id"])
                if not safe:
                    c.update(crashes=[], crash_count=0)
            except Busy:
                raise
            except Exception:
                failed.append(name)
                c.update(safe_mode=True, health_status="restore_failed")
        return failed

    def recover(self, s, reason):
        a = s["active"]
        incident = dict(action=a.get("action"), time=self.clock(), component=a["component"], reason=reason,
                        rollout_id=a["id"], snapshot_id=a.get("snapshot_id"),
                        alert_hook=os.getenv("BLASTO_ALERT_HOOK"))
        incident["restore_failed"] = a.get("restore_failed", [])
        s["incidents"].append(incident)
        if a["touched"]:
            snap = next(x for x in s["snapshots"] if x["id"] == a["snapshot_id"])
            a["id"] = uuid.uuid4().hex
            incident["restore_failed"] = self.restore(s, snap, a["touched"], True)
        s["active"] = None
        self.save(s, s["revision"])
        return dict(ok=False, incident=incident)

    def handle(self, method, path, body=None):
        b = body or {}
        if path not in (READ if method == "GET" else WRITE if method == "POST" else ()):
            raise KeyError(path)
        s = self.load()
        if method == "GET":
            return dict(API, ok=True, components=[dict(c, component=n) for n, c in s["components"].items()],
                        snapshots=[{k: v for k, v in x.items() if k != "backups"} for x in s["snapshots"]],
                        migrations=s["migrations"], incidents=s["incidents"], active=s["active"],
                        watchdog=dict(threshold=3, window_seconds=300))
        name = b.get("component")
        if name is not None and name not in ORDER:
            raise ValueError()
        crash = path == "recovery/crash-report"
        if crash and not name:
            raise ValueError()
        if s["active"]:
            a = s["active"]
            if crash and name in a["touched"] and not a.get("restoring"):
                row = s["components"][name]
                row["crashes"].append(self.clock())
                a["component"] = name
                return self.recover(s, "startup crash")
            if s["active"]["expires"] <= self.clock():
                return self.recover(s, "slot timeout")
            raise Busy()
        c = s["components"].get(name)
        if crash:
            c["crashes"].append(self.clock())
            c.update(crash_count=len(c["crashes"]), health_status="crashed")
            if c["crash_count"] < 3 or c["safe_mode"]:
                self.save(s, s.get("revision"))
                return dict(ok=True, **c)
            c["safe_mode"] = True
        a = s["active"] = dict(id=uuid.uuid4().hex, touched=[], component=name)
        if path in ("updates/rollback", "recovery/restore") or crash:
            sid = c["last_known_good_snapshot_id"] if crash else b.get("snapshot_id")
            if not sid:
                sid = c["last_known_good_snapshot_id"] if c else (s["snapshots"] or [{}])[-1].get("id")
            snap = next((x for x in s["snapshots"] if x["id"] == sid), None)
            if not snap and not crash:
                raise ValueError()
            if snap and snap.get("component"):
                if name and name != snap["component"]:
                    raise ValueError()
                name = snap["component"]
            a["snapshot_id"] = sid
            a["touched"] = ([name] if name else list(ORDER)) if snap else []
            self.checkpoint(s, name, 30)
            if crash:
                result = self.recover(s, "crash loop")
                return dict(result, ok=bool(snap and not result["incident"].get("restore_failed")), **c)
            failed = self.restore(s, snap, [name] if name else ORDER, False)
            if failed:
                a["touched"] = []
                a["restore_failed"] = failed
                return self.recover(s, "restore failed")
            s["active"] = None
            self.save(s, s["revision"])
            return dict(ok=True, snapshot_id=sid)

        timeout = b.get("timeout_seconds", 60)
        if type(timeout) not in (int, float) or not 0 < timeout <= 900:
            raise ValueError()
        names = [n for n in ORDER if s["components"][n]["update_adapter_configured"]
                 and (not name or name == n)]
        snap = dict(id=a["id"], created_at=self.clock(), backups={}, manifest={
            n: {k: copy.deepcopy(row[k]) for k in ("current_version", "schema_version", "checksums")}
            for n, row in s["components"].items()})
        snap["component"] = name
        a["snapshot_id"] = snap["id"]
        self.checkpoint(s, None, timeout)
        steps = []
        try:
            for n in names:
                self.checkpoint(s, n, timeout)
                backup = self.invoke(a, n, "snapshot")
                token = backup["snapshot_id"]
                row = s["components"][n]
                version = backup.get("version", row["current_version"])
                if (not isinstance(version, str) or version in ("", "unknown")
                        or backup.get("schema_version", row["schema_version"]) != row["schema_version"]):
                    raise ValueError("snapshot manifest mismatch")
                row["current_version"] = snap["manifest"][n]["current_version"] = version
                if not isinstance(token, str) or not token:
                    raise ValueError()
                snap["backups"][n] = token
            s["snapshots"].append(snap)
            for n, row in s["components"].items():
                if n in names and not row["safe_mode"] and row["health_status"] != "crashed":
                    row["last_known_good_snapshot_id"] = snap["id"]
            self.save(s, s["revision"])
            if path == "updates/rollout":
                for n in ORDER:
                    if n not in names:
                        steps.append(dict(component=n, status="skipped"))
                        continue
                    self.checkpoint(s, n, timeout)
                    row = s["components"][n]
                    a["action"] = "target validation"
                    cfg = self.configs[n]
                    target = b.get("targets", {}).get(n, b.get("target_version", row["target_version"]))
                    if not isinstance(target, str) or target in ("", "unknown"):
                        raise ValueError()
                    a["action"] = "migration validation"
                    pending = plan(row, b.get("migrations", {}).get(n, cfg.get("migrations", [])))
                    self.invoke(a, n, "preflight", target_version=target)
                    for m in pending:
                        if self.invoke(a, n, "dry-run", migration=m).get("backward_compatible") is not True:
                            raise ValueError()
                    a["touched"].append(n)
                    self.save(s, s["revision"])
                    for m in pending:
                        self.invoke(a, n, "migrate", migration=m)
                        row["checksums"][str(m["version"])] = m["checksum"]
                        row["schema_version"] = m["version"]
                        s["migrations"].append(dict(component=n, version=m["version"], checksum=m["checksum"],
                                                    rollout_id=a["id"]))
                    self.invoke(a, n, "deploy", target_version=target)
                    h = self.invoke(a, n, "health")
                    if (type(h.get("schema_version")) != int or h.get("version") != target
                            or h.get("schema_version") != row["schema_version"]
                            or h.get("db_read_write") is not True or not 0 <= self.clock() - h["heartbeat"] <= timeout):
                        raise ValueError()
                    row.update(current_version=target, health_status="healthy", safe_mode=False, crashes=[], crash_count=0)
                    steps.append(dict(component=n, status="updated"))
            s["active"] = None
            self.save(s, s["revision"])
            return dict(ok=True, snapshot_id=snap["id"], steps=steps)
        except Busy:
            raise
        except Exception as exc:
            return self.recover(s, "slot timeout" if isinstance(exc, TimeoutError) else "update failed")
