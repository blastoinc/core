"""Per-attempt event sink and provider wire formats."""

import json
from collections import deque
from contextvars import ContextVar
from threading import Lock

from .human import now

current_sink = ContextVar("sink", default=None)


def event_sink(directory, task_id, provider):
    lock = Lock()

    def emit(kind, summary, data=None):
        event = dict(timestamp=now(), type=kind, task_id=task_id, provider=provider,
                     summary=str(summary), data=data or {})
        with lock, (directory / "events.jsonl").open("a", encoding="utf-8") as out:
            out.write(json.dumps(event) + "\n")
    return emit


def recent(directory, limit=100):
    events = []
    try:
        with (directory / "events.jsonl").open(encoding="utf-8") as log:
            for line in deque(log, limit):
                if line.endswith("\n"):
                    events.append(json.loads(line))
    except FileNotFoundError:
        pass
    return events


def parse_line(line):
    try:
        obj = json.loads(line)
        if obj["type"] == "assistant":
            return [({"thinking": "thinking", "tool_use": "tool_call"}.get(b["type"], "message"),
                     b.get("thinking") or b.get("text") or b.get("name"), b)
                    for b in obj["message"]["content"]]
        item = obj.get("item", obj)
        kind = {"reasoning": "thinking", "command_execution": "command",
                "mcp_tool_call": "tool_call", "web_search": "tool_call",
                "file_change": "file_edit", "agent_message": "message",
                "result": "result", "error": "error"}.get(item["type"], "status")
        summary = (item.get("text") or item.get("command") or item.get("result")
                   or item.get("tool") or item.get("changes") or item["type"])
        return [(kind, summary, obj)]
    except (ValueError, KeyError, TypeError, AttributeError):
        return [("stdout", line, {})]


def final_text(stdout):
    messages = [text for line in stdout.splitlines() for kind, text, _ in parse_line(line)
                if kind in ("message", "result") and isinstance(text, str)]
    return messages[-1] if messages else stdout
