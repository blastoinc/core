"""Persist questions and resume a job on the next scheduling pass."""

import json
import subprocess
from datetime import datetime, timezone

from .i18n import format_datetime, resolve_language, t


def now():
    return datetime.now(timezone.utc).isoformat()


def question(worktree, stdout):
    marker = worktree / "needs_human.json"
    if marker.is_file() and not marker.is_symlink():
        data = json.loads(marker.read_text(encoding="utf-8"))
    else:
        for line in stdout.splitlines():
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if isinstance(obj, dict) and ("needs_human" in obj or obj.get("type") == "needs_human"):
                data = obj.get("needs_human", obj)
                break
        else:
            return None
    if not isinstance(data, dict) or not isinstance(data.get("question"), str) or not data["question"].strip():
        raise ValueError("missing human question")
    options = data.get("options", [])
    if not isinstance(options, list) or not all(isinstance(x, str) for x in options):
        raise ValueError("invalid question options")
    return dict(question=data["question"], options=options, context=data.get("context", ""), asked_at=now())


def notify(command, record, root=None):
    if command:
        try:
            preferences = root / "fleet.json" if root else None
            state = json.loads(preferences.read_bytes()) if preferences and preferences.exists() else {}
            lang = resolve_language(state.get("preferred_language"))
            payload = dict(task_id=record.task_id, **record.human_question)
            payload["preferred_language"] = lang
            payload["subject"] = t("subject", lang, task=record.task_id)
            when = format_datetime(payload.get("asked_at") or now(), lang)
            payload["message"] = t("question", lang, when=when, question=payload["question"])
            subprocess.run(command, shell=isinstance(command, str), timeout=10, text=True,
                           input=json.dumps(payload))
        except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
            pass  # delivery is best effort


class NotQueued(ValueError):
    pass


def append(state, task_id, text, key=None, *, lang="en"):
    """Add instructions to a queued task. A repeated key is a redelivery and is ignored."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError(t("text_required", lang))
    if not state.load(task_id):
        raise NotQueued(t("no_job", lang, task=task_id))
    with state.lock():  # the runner takes it to start a task, so no addition is missed
        record = state.load(task_id)
        if record and key and any(a.get("id") == key for a in record.additions):
            return record
        if not record or record.status != "waiting":
            raise NotQueued(t("not_queued", lang, task=task_id, status=record.status if record else "removed"))
        addition = dict(text=text.strip(), added_at=now())
        record.additions.append(addition | ({"id": key} if key else {}))
        state._write(record)  # already holding the state lock
    return record


def answer(state, task_id, reply, *, lang="en"):
    record = state.load(task_id)
    if not record or record.status != "needs_human":
        raise ValueError(t("not_waiting", lang))
    if not isinstance(reply, str) or not reply.strip():
        raise ValueError(t("answer_required", lang))
    record.human_answer = dict(answer=reply.strip(), answered_at=now())
    record.status = "waiting"
    state.save(record)
    return record
