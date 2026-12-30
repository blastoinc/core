"""Per-attempt event sink and provider wire formats."""

import json
from collections import deque
from contextlib import suppress
from contextvars import ContextVar
from threading import Lock

from .connections import make_redactor
from .human import now
from .redaction import scrub

current_sink = ContextVar("sink", default=None)


def event_sink(directory, task_id, provider, values=()):
    """Capture the redaction set here since CLI readers run on other threads."""
    lock = Lock()
    clean = make_redactor(values)

    def emit(kind, summary, data=None):
        event = dict(timestamp=now(), type=clean(kind), task_id=clean(task_id), provider=clean(provider),
                     summary=clean(str(summary)), data=clean(data or {}))
        with lock, (directory / "events.jsonl").open("a", encoding="utf-8") as out:
            out.write(json.dumps(scrub(event)) + "\n")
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


class Draft:
    """The message a CLI is writing now. It stays in memory and never becomes an event."""

    def __init__(self):
        self.lock = Lock()
        self.text = ""

    def add(self, line):
        """Take a piece of a message. Return False for every other line."""
        if '"stream_event"' not in line and '"assistant"' not in line:
            return False
        obj = None
        with suppress(ValueError, KeyError, TypeError, AttributeError):
            obj = json.loads(line)
            event = obj.get("event", obj)
            if obj.get("parent_tool_use_id"):
                pass  # a subagent, which does not write to the person
            elif event["type"] == "content_block_delta":
                self.text += event["delta"].get("text", "")
            elif event["type"] in ("message_start", "content_block_start", "assistant"):
                self.text = ""  # another message starts, or this line has the whole one
        return isinstance(obj, dict) and obj.get("type") == "stream_event"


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


def _messages(stdout):
    return [(text, data) for line in stdout.splitlines() for kind, text, data in parse_line(line)
            if kind in ("message", "result") and isinstance(text, str)]


def final_text(stdout):
    messages = _messages(stdout)
    return messages[-1][0] if messages else stdout


def final_message(stdout):
    """The last message of an agent with structured output, or nothing. A result without text only has its type."""
    return next((text for text, data in reversed(_messages(stdout)) if text != data.get("type")), "")
