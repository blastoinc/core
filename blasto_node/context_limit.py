"""Limits on submitted jobs: the model context ceiling and attachment metadata.

Keep in sync with cloudflare/src/context_limit.ts. The windows and the token estimate match Blasto Bots.
"""

import json
import re

from .trust import Reject

OPTIONS = ("context_window", "max_context_tokens")  # provider options that state the window, in order
DEFAULT_WINDOW = 128_000
WINDOWS = [(re.compile(pattern, re.I | re.A), window) for pattern, window in (
    (r"claude|anthropic", 200_000),
    (r"llama|mistral|mixtral|qwen|gemma|deepseek|local|model_server|(?:^|[/-])phi-?\d|@cf/", 32_000),
    (r"gpt-4\.1|gpt-[56]|(?:^|/)o[34](?![a-z\d])|gemini-(?:2\.[05]|3\.5|4)", 200_000),
    (r"grok", 128_000),
)]

MAX_ATTACHMENTS = 64
MAX_ATTACHMENT_CHARS = 128_000  # JSON metadata of one attachments list
# A path or service route. No scheme, other host or parent folder.
_PATH = re.compile(r"(?![/\\]{2}|[a-z][a-z\d+.-]*:)(?!(?:.*[/\\])?\.\.(?:[/\\]|$))", re.I | re.S)


def context_window(model=None, kind="", options=None):
    """Return the configured window, else the one known for the model or its provider type."""
    for key in OPTIONS:
        if (options or {}).get(key):
            return options[key]
    name = f"{kind}/{model or ''}"
    return next((window for pattern, window in WINDOWS if pattern.search(name)), DEFAULT_WINDOW)


def reply_budget(window):
    # A tiny configured window still needs room for the question.
    return min(max(4_096, min(16_384, window // 5)), window // 2)


def estimate_tokens(text):
    """Count four ASCII characters or one other UTF-16 unit per token, plus 10%."""
    ascii_chars = len(text.encode("ascii", "ignore"))
    other = len(text.encode("utf-16-le", "surrogatepass")) // 2 - ascii_chars
    return (11 * (ascii_chars + 4 * other) + 39) // 40


def enforce(prompt, model=None, kind="", options=None):
    """Reject a prompt that leaves the model no room to reply. Never shorten it."""
    window = context_window(model, kind, options)
    budget = reply_budget(window)
    tokens = estimate_tokens(prompt)
    if tokens > window - budget:
        raise Reject("CONTEXT_LIMIT_EXCEEDED", model=model or "default", estimated_tokens=tokens,
                     max_input_tokens=window - budget, context_window=window, reply_budget=budget)


def bound_attachments(item):
    """Bound item's attachment metadata in place and count the files left out."""
    files = item.pop("attachments", None)
    if files is None:
        return
    if not isinstance(files, list) or not all(isinstance(file, dict) for file in files):
        raise ValueError("attachments must be a list of objects")
    item.pop("attachments_omitted", None)
    kept, room = [], MAX_ATTACHMENT_CHARS
    for file in files:
        # Inline image data does not belong in durable job state.
        file = {k: v for k, v in file.items() if k != "image_data_url"}
        path = file.get("download_path", "")
        size = len(json.dumps(file, ensure_ascii=False, separators=(",", ":")))
        if len(kept) < MAX_ATTACHMENTS and size <= room and isinstance(path, str) and _PATH.match(path):
            kept.append(file)
            room -= size
    if files:
        item["attachments"] = kept
    if len(kept) < len(files):
        item["attachments_omitted"] = len(files) - len(kept)


def job_attachments(*levels):
    """Return the attachment fields of the most specific level that has any."""
    level = next((level for level in levels if "attachments" in level), {})
    return {k: level[k] for k in ("attachments", "attachments_omitted") if k in level}
