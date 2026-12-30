"""Immutable checkpoint bodies with a lease-fenced latest pointer."""

import json
import os
import re

from .contract import Checkpoint, metadata
from .storage import Storage
from .storage_policy import WORKER_STORAGE_RULES


def scope_id(job):
    return job.get("project", "default") + ":" + job["task_id"]


def earlier_scope(queue, job):
    """Return the checkpoint scope of the failed task that this one continues, if it may read it."""
    earlier = queue.get(job.get("continue_from"))
    if (earlier and earlier["status"] == "blocked" and earlier.get("bot_id") == job.get("bot_id")
            and earlier.get("owner_user_id", "owner") == job.get("owner_user_id", "owner")):
        return scope_id(earlier)


def save_checkpoint(state, root, data: Checkpoint, now: float):
    scope = data.get("scope_id")
    if not isinstance(scope, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,256}", scope) or scope in ("__proto__", "constructor", "prototype"):
        raise ValueError("invalid scope")
    payload = {k: data[k] for k in ("task_state", "context_summary", "workspace", "session", "diff") if k in data}
    if not payload or any(not isinstance(payload.get(k, ""), str) for k in ("diff", "context_summary")):
        raise ValueError("invalid checkpoint payload")
    key = os.urandom(16).hex()
    storage = Storage(root, state.get("storage", {}))
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    record = dict(id=key, scope_id=scope, saved_at=now)
    if payload.get("diff") or len(raw) > WORKER_STORAGE_RULES["max_bytes"]:
        storage.object(key, raw)
        record["object_key"] = key
    else:
        record["payload"] = payload
    storage.save("checkpoints", key, record)
    pointer = record if storage.config["database"] == "durable_object" else {"id": key}
    state.setdefault("checkpoints", {})[scope] = dict(pointer, storage=storage.config)
    return dict(metadata(), id=key, scope_id=scope)


def latest_checkpoint(state, root, scope):
    pointer = state.get("checkpoints", {}).get(scope)
    if not pointer:
        return 404, {}, ""
    storage = Storage(root, pointer["storage"])
    record = dict(pointer)
    del record["storage"]
    if storage.config["database"] != "durable_object":
        rows = storage.query("SELECT data FROM foreman_checkpoints WHERE id=?", (record["id"],))
        if not rows:
            raise ValueError("checkpoint record unavailable")
        record = json.loads(rows[0]["data"])
    if "object_key" in record:
        record["payload"] = json.loads(storage.object(record["object_key"]))
    payload = record.pop("payload")
    return metadata() | record | payload
