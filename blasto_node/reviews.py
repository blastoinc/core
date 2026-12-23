"""Project-scoped review metadata, independent of job execution and worker routing."""

import json
import re
import secrets
from dataclasses import asdict

from .models import _check_name
from .sources import digest


PR_FIELDS = {"pr", "pr_url", "pr_head", "pr_title", "branch", "merge_status", "merge_commit", "pr_unlinked"}


def _entry(job, project, entries, local):
    # A runner may replace job.json within the same second as the original result.
    # Include the file generation as well as the record in the result identity.
    task_id = job["task_id"]
    stamp = (local.job_dir(task_id) / "job.json").stat().st_mtime_ns if local else None
    original = job
    if job.get("resolved") is None:  # records from before this field existed keep their review
        job = {k: v for k, v in job.items() if k != "resolved"}
    # Linking, refreshing or merging a PR changes PR fields only; that is not a new result.
    stable = {k: v for k, v in job.items() if k not in PR_FIELDS}
    result = digest(json.dumps([project, stamp, stable], sort_keys=True))
    saved = entries.get(task_id)
    if saved and saved["result"] != result:
        # Entries saved before PR fields were excluded fingerprinted the entire job.
        # Local JobRecord also gained two optional fields after those entries were saved.
        previous = {k: v for k, v in job.items() if k not in ("merge_status", "merge_commit")}
        if any(saved["result"] == digest(json.dumps([project, stamp, candidate], sort_keys=True))
               for candidate in (original, job, previous)):
            saved = saved | {"result": result}
            entries[task_id] = saved
    if saved and saved["result"] == result:
        return saved
    return {
        "result": result,
        "review": dict(cleared=False, trashed=False, folder="", labels=[], version=result),
    }


def present(job, project, entries, local=None):
    if job["status"] not in ("review", "completed"):
        return job
    return dict(job, review=_entry(job, project, entries, local)["review"])


def update(data, project, entries, jobs, local):
    """Apply a batch under the fleet lock. Return new versions, or None on conflict."""
    action, items = data["action"], data["items"]
    named = action in ("move", "add_label", "remove_label")
    if not named and action not in ("approve", "reopen", "trash", "restore"):
        raise ValueError("invalid review action")
    if data.keys() - {"action", "items", "project", "value"} or named != ("value" in data):
        raise ValueError("invalid review parameters")
    if named:
        value = data["value"]
        if not isinstance(value, str) or re.search(r"[\x00-\x1f\x7f-\x9f]", value):
            raise ValueError("invalid name")
        value = value.strip()
        if len(value) > 48 or (not value and action != "move"):
            raise ValueError("invalid name")

    if not isinstance(items, list) or not items:
        raise ValueError("select at least one item")
    versions = {}
    for item in items:
        if not isinstance(item, dict) or item.keys() != {"task_id", "version"}:
            raise ValueError("invalid review item")
        task_id, version = item["task_id"], item["version"]
        _check_name("task id", task_id)
        if task_id in versions or not isinstance(version, str) or not version:
            raise ValueError("invalid review item")
        versions[task_id] = version

    changes = {}
    for task_id, version in versions.items():
        job = jobs.get(task_id)
        store = None
        if job is None and project == "default":
            store = local
            if record := store.load(task_id):
                job = asdict(record)
        if not job or job["status"] not in ("review", "completed"):
            return None
        entry = _entry(job, project, entries, store)
        review = entry["review"].copy()
        if version != review["version"] or review["trashed"] != (action == "restore"):
            return None
        if action in ("approve", "reopen"):
            if review["cleared"] == (action == "approve"):
                return None
            review["cleared"] = action == "approve"
        elif action in ("trash", "restore"):
            review["trashed"] = action == "trash"
        elif action == "move":
            review["folder"] = value
        elif action == "add_label" and value not in review["labels"]:
            review["labels"] = [*review["labels"], value]
        elif action == "remove_label":
            review["labels"] = [label for label in review["labels"] if label != value]
        review["version"] = secrets.token_hex(16)
        changes[task_id] = dict(entry, review=review)
    entries.update(changes)
    return [{"task_id": key, "version": entry["review"]["version"]} for key, entry in changes.items()]
