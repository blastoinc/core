"""Persist questions and resume a job on the next scheduling pass."""

import json
import subprocess
from datetime import datetime, timezone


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


def notify(command, record):
    if command:
        try:
            subprocess.run(command, shell=isinstance(command, str), timeout=10, text=True,
                           input=json.dumps(dict(task_id=record.task_id, **record.human_question)))
        except (OSError, subprocess.TimeoutExpired):
            pass  # delivery is best effort


def answer(state, task_id, reply):
    record = state.load(task_id)
    if not record or record.status != "needs_human":
        raise ValueError("task is not awaiting an answer")
    if not isinstance(reply, str) or not reply.strip():
        raise ValueError("answer required")
    record.human_answer = dict(answer=reply.strip(), answered_at=now())
    record.status = "waiting"
    state.save(record)
    return record
