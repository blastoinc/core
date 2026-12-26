"""System-wide context shared across projects, including forget tombstones."""

import fcntl
import json
import logging
import os
import tempfile
import threading
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

API_VERSION = "2026-12-22"
BASE = "/api/context/system"
CATEGORIES = ("background", "interest", "preference", "convention", "project_learning", "goal")
SERVICES = ("core", "vibe", "bots", "vibe-mobile", "bots-mobile", "vibe-app", "bots-app")
EDITABLE = {"content", "category", "confidence", "pinned", "active"}


def failure(code, message):
    return dict(ok=False, api_version=API_VERSION, error=dict(code=code, message=message))


def normalized(value):
    return " ".join(value.lower().split())


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def validate(e):
    for field in ("id", "category", "content", "source_service", "source_ref", "updated_at"):
        if not isinstance(e[field], str):
            raise ValueError()
    e["content"] = e["content"].strip()
    e["category"] = e["category"].strip().lower()
    if (not e["id"].strip() or not e["content"] or e["category"] not in CATEGORIES
            or e["source_service"] not in SERVICES or type(e["confidence"]) not in (int, float)
            or not 0 <= e["confidence"] <= 1 or type(e["version"]) is not int or e["version"] < 1
            or any(type(e[k]) is not bool for k in ("active", "pinned"))
            or datetime.fromisoformat(e["updated_at"]).tzinfo != timezone.utc):
        raise ValueError()
    if not e["active"]:
        e["pinned"] = False
    return e


def rank(e):
    return e["version"], datetime.fromisoformat(e["updated_at"]), not e["active"]


class SystemContextStore:
    def __init__(self, root=None):
        self.path = Path(root) / "system_context.json" if root is not None else None
        self.lock = threading.Lock()
        self.state = dict(revision=0, entries=[], changes={}, auto_learn=True,
                          peers=dict(core_url="", vibe_url="", bots_url=""))

    @contextmanager
    def transaction(self, read_only=False):
        with self.lock:
            if self.path is None:
                state = deepcopy(self.state)
                yield state
                self.state = state
                return
            if read_only:
                # Atomic replacement lets GET take a snapshot without creating a lock file.
                yield json.loads(self.path.read_text()) if self.path.exists() else self.state
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            ignore = self.path.parent / ".gitignore"
            if not ignore.exists():
                ignore.write_text("*\n")
            with self.path.with_suffix(".lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                state = json.loads(self.path.read_text()) if self.path.exists() else deepcopy(self.state)
                before = state["revision"]
                yield state
                if before != state["revision"]:
                    with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as tmp:
                        tmp.write(json.dumps(state, allow_nan=False).encode())
                        tmp.flush()
                        os.fsync(tmp.fileno())
                    os.replace(tmp.name, self.path)

    def request(self, method, action="", body=None, query=None):
        with self.transaction(read_only=method == "GET") as state:
            result = self._apply(state, method, action, body or {}, query or {})
            return deepcopy(dict(ok=True, api_version=API_VERSION, revision=state["revision"], **result))

    def _apply(self, state, method, action, body, query):
        entries = state["entries"]

        def find(key):
            return next((e for e in entries if e["id"] == key), None)

        def save(old, entry):
            if old:
                entries[entries.index(old)] = entry
            else:
                entries.append(entry)
            state["revision"] += 1
            state["changes"][entry["id"]] = state["revision"]

        peers = dict(state["peers"])
        discovered = dict(core_url=os.getenv("BLASTO_PUBLIC_URL") or os.getenv("CORE_PUBLIC_URL") or os.getenv("CORE_URL") or "",
                          vibe_url=os.getenv("VIBE_PUBLIC_URL") or os.getenv("VIBE_URL") or "",
                          bots_url=os.getenv("BOTS_PUBLIC_URL") or os.getenv("BOTS_URL") or "")
        for key, url in discovered.items():
            if not peers.get(key) and url:
                peers[key] = url.rstrip("/")
        settings = dict(auto_learn=state["auto_learn"], peers=peers)
        if method == "GET" and not action:
            q = normalized(query.get("q", ""))
            return dict(service="core", capabilities=["system_context"], **settings, entries=[
                e for e in entries if (e["active"] or query.get("include_forgotten") == "true")
                and (not query.get("category") or query["category"] == e["category"])
                and q in normalized(e["content"])
            ])
        if method == "PUT" and action == "settings":
            if type(body.get("auto_learn", True)) is not bool or not isinstance(body.get("peers", {}), dict):
                raise ValueError()
            state["auto_learn"] = body.get("auto_learn", state["auto_learn"])
            for key, current in state["peers"].items():
                url = body.get("peers", {}).get(key, body.get(key, current))
                if not isinstance(url, str):
                    raise ValueError()
                parts = urlsplit(url)
                if url and (parts.scheme not in ("http", "https") or not parts.hostname
                            or parts.username is not None or parts.query or parts.fragment):
                    raise ValueError()
                state["peers"][key] = url.rstrip("/")
            state["revision"] += 1
            return dict(auto_learn=state["auto_learn"], peers=state["peers"])
        if method in ("PATCH", "DELETE") and action:
            old = find(action)
            if not old:
                raise LookupError()
            forget = method == "DELETE"
            edits = {"active": False} if forget else {k: body[k] for k in EDITABLE & body.keys()}
            entry = validate(dict(old, **edits, updated_at=stamp(), version=old["version"] + 1))
            save(old, entry)
            return dict(entry=entry, forgotten=True) if forget else dict(entry=entry)
        if method != "POST" or action not in ("learn", "sync"):
            raise LookupError()
        sync = action == "sync"
        automatic = not sync and body.get("explicit") is not True
        if automatic and not state["auto_learn"]:
            return dict(skipped=True, learned=[])
        batch = body.get("entries", [])
        cursor = body.get("revision", 0)
        if not isinstance(batch, list) or type(cursor) is not int or cursor < 0:
            raise ValueError()
        if not sync and "entry" in body:
            batch = [body["entry"], *batch]
        learned = []
        for item in batch:
            if not isinstance(item, dict):
                raise ValueError()
            old = find(item.get("id"))
            defaults = dict(id=uuid4().hex, category="preference", content="", source_service="core",
                            source_ref="", confidence=1, pinned=False, active=True, updated_at=stamp(), version=1)
            if sync and not defaults.keys() <= item.keys():
                raise ValueError()
            if not sync:
                item = {k: item[k] for k in (defaults.keys() & item.keys()) - {"updated_at", "version"}}
            candidate = validate({k: item.get(k, (old or defaults)[k]) for k in defaults})
            if not old:
                old = next((e for e in entries if e["category"] == candidate["category"]
                            and normalized(e["content"]) == normalized(candidate["content"])), None)
            if old:
                candidate["id"] = old["id"]
                if sync:
                    if rank(candidate) < rank(old):
                        continue
                    candidate["pinned"] = candidate["active"] and (candidate["pinned"] or old["pinned"])
                    if rank(candidate) == rank(old) and candidate["pinned"] == old["pinned"]:
                        continue
                else:
                    if automatic and not old["active"]:
                        continue
                    candidate = validate({**old, "active": True, **item,
                                          "id": old["id"], "updated_at": stamp(), "version": old["version"] + 1})
            save(old, candidate)
            learned.append(candidate)
        if sync:
            return dict(service="core", entries=entries, merged_count=len(learned),
                        delta=[e for e in entries if state["changes"][e["id"]] > cursor])
        return dict(learned=learned, entries=[e for e in entries if e["active"]])

    def auto_learn_from_job(self, job_or_event):
        job = job_or_event if isinstance(job_or_event, dict) else {
            k: getattr(job_or_event, k, None) for k in ("status", "task_id", "kind", "provider", "convention", "preference")
        }
        if job.get("status") not in ("completed", "review") and job.get("event") not in ("routing", "completed"):
            return
        items = []
        for key in ("convention", "preference"):
            if isinstance(job.get(key), str) and job[key].strip():
                items.append(dict(category=key, content=job[key]))
        provider = job.get("result_provider") or job.get("provider")
        if provider:
            items.append(dict(category="preference", content=f"Use {provider} for {job.get('kind') or 'code'} tasks"))
        for item in items:
            item.update(source_ref=job.get("task_id") or job.get("id") or "", confidence=0.8)
        if items:
            return self.request("POST", "learn", dict(entries=items))


def record_job(root, job):
    try:
        SystemContextStore(root).auto_learn_from_job(job)
    except (OSError, ValueError, KeyError, TypeError):
        logging.warning("Could not save system context")
