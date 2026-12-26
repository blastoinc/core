"""External memory import. Only reviewed, scrubbed candidates enter the explicit learn path."""

import io
import json
import re
import struct
import time
import zipfile
import zlib
from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
from uuid import uuid4

from .redaction import redact_context, scrub_memory
from .system_context import CATEGORIES, ContextError, normalized, snapshot

TEXT_LIMIT = 1024**2
UPLOAD_LIMIT = 20 * TEXT_LIMIT
MULTIPART_LIMIT = UPLOAD_LIMIT + TEXT_LIMIT
UNPACKED_LIMIT = 50 * TEXT_LIMIT
ENTRY_LIMIT = 2000
ITEM_LIMIT = 1000
PREVIEW_TTL = 30 * 60
PREVIEWS = "memory_import_previews.json"
FORMATS = ("auto", "chatgpt", "chatgpt_export", "chatgpt_memory", "claude", "cursor", "blasto",
           "generic", "text", "markdown", "json")
PHRASES = {
    "preference": ("i prefer", "my preference is"),
    "background": ("my background is", "i work as", "my name is", "i am a", "i am an"),
    "convention": ("always use", "never use", "we use", "our convention is"),
    "goal": ("my goal is", "our goal is", "i aim to"),
    "interest": ("i love", "i am interested in", "i'm interested in"),
}


def multipart(content_type, data):
    message = BytesParser(policy=policy.default).parsebytes(
        b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + data)
    fields = {}
    for part in message.iter_parts():
        key = part.get_param("name", header="content-disposition")
        raw = part.get_payload(decode=True)
        if key in fields or not isinstance(raw, bytes):
            raise ValueError()
        if key == "file":
            fields[key] = (part.get_filename(), raw)
        elif key in ("format", "scope", "source"):
            fields[key] = raw.decode()
    if "file" not in fields:
        raise ValueError()
    return fields


def limit(value, maximum):
    if value > maximum:
        raise ContextError("import_too_large", 413)


def check_directory(raw):
    """Bound the number of ZipInfo objects before ZipFile allocates the entire directory."""
    # Standard ZIP has a 22-byte end record and at most 65535 bytes of comment.
    end = raw.rfind(b"PK\x05\x06", max(0, len(raw) - 65557))
    if end < 0 or end + 22 > len(raw):
        raise ValueError()
    disk, start_disk, disk_files, count, size, offset, comment = struct.unpack_from("<4HIIH", raw, end + 4)
    if disk or start_disk or disk_files != count or offset + size != end or end + 22 + comment != len(raw):
        raise ValueError()
    limit(count, ENTRY_LIMIT)
    # ZipFile reads until the end of the directory, regardless of its advertised count.
    for _ in range(count):
        if offset + 46 > end or raw[offset:offset + 4] != b"PK\x01\x02":
            raise ValueError()
        offset += 46 + sum(struct.unpack_from("<HHH", raw, offset + 28))
    if offset != end:
        raise ValueError()


def documents(body):
    """Never extract to disk. Account for every entry, even those we won't read."""
    if "file" not in body:
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ValueError()
        limit(len(text.encode()), TEXT_LIMIT)
        yield "", text.lstrip("\ufeff")
        return
    name, raw = body["file"]
    if not isinstance(name, str) or not isinstance(raw, bytes):
        raise ValueError()
    limit(len(raw), UPLOAD_LIMIT)
    name = name.lower()
    if not name.endswith(".zip") and not raw.startswith(b"PK\x03\x04"):
        if not name.endswith((".txt", ".md", ".json", ".mdc", "/.cursorrules")) and name != ".cursorrules":
            raise ValueError()
        yield name, raw.decode("utf-8-sig")
        return
    check_directory(raw)
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            files = archive.infolist()
            limit(len(files), ENTRY_LIMIT)
            limit(sum(f.file_size for f in files), UNPACKED_LIMIT)
            for entry in files:
                path = entry.filename.lower().replace("\\", "/")
                if ".." in path or path.startswith("/") or ":" in path or "\0" in entry.orig_filename or entry.is_dir():
                    continue
                if path.endswith(".zip"):
                    raise ValueError()
                if not re.search(r"(?:^|/)(?:conversations\.json|\.cursorrules|\.cursor/rules/[^/]+\.mdc)$", path):
                    continue
                if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or entry.flag_bits & 1:
                    raise ValueError()
                # Bound the inflater as well as the declared sizes in the directory.
                with archive.open(entry) as source:
                    data = source.read(entry.file_size + 1)
                if len(data) != entry.file_size or data.startswith(b"PK\x03\x04"):
                    raise ValueError()
                yield path, data.decode("utf-8-sig")
    except (zipfile.BadZipFile, EOFError, RuntimeError, zlib.error) as exc:
        raise ValueError() from exc


def detect(name, text, requested):
    automatic = requested in ("auto", "generic")
    mdc = re.match(r"^---\s*\n(?:description|globs|alwaysApply):", text)
    if automatic and (name.endswith((".cursorrules", ".mdc")) or mdc):
        return "cursor", text
    if requested in ("cursor", "text", "markdown", "chatgpt_memory"):
        return requested, text
    require_json = name.endswith(".json") or requested in ("json", "chatgpt_export", "blasto")
    if require_json or text.lstrip().startswith(("[", "{")):
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            if require_json:
                raise
        except RecursionError as exc:
            raise ValueError() from exc
        else:
            rows = value.get("conversations", value.get("entries", [value])) if isinstance(value, dict) else value
            if not isinstance(rows, list):
                raise ValueError()
            entries = isinstance(value, dict) and isinstance(value.get("entries"), list)
            if requested == "json" and not isinstance(value, list):
                raise ValueError()
            if requested == "blasto" and not (entries or isinstance(value, list)):
                raise ValueError()
            if not automatic:
                return ("chatgpt_export" if requested == "chatgpt" else requested), rows
            if entries:
                return "blasto", rows
            conversation = name.endswith("conversations.json")
            for row in rows:
                if not isinstance(row, dict):
                    continue
                messages = row.get("messages")
                first = messages[0] if isinstance(messages, list) and messages else None
                if ("sender" in row or "chat_messages" in row or "project_instructions" in row or "instructions" in row
                        or isinstance(first, dict) and "sender" in first):
                    return "claude", rows
                if any(k in row for k in ("mapping", "messages", "author", "role")):
                    conversation = True
            if not conversation and not isinstance(value, list):
                raise ValueError()
            return ("chatgpt_export" if conversation else "json"), rows
    if requested == "chatgpt":
        return "chatgpt_memory", text
    if requested == "claude":
        return requested, text
    markdown = name.endswith(".md") or re.search(r"(?m)^#{1,6}\s", text)
    return ("markdown" if markdown else "text"), text


def conversation_records(fmt, value):
    for record in value:
        if not isinstance(record, dict):
            continue
        instructions = record.get("project_instructions") or record.get("instructions")
        if not instructions and isinstance(record.get("project"), dict):
            instructions = record["project"].get("instructions")
        if fmt == "claude" and isinstance(instructions, str):
            yield instructions, {"category": "convention"}, False
        if isinstance(record.get("mapping"), dict):
            messages = [node.get("message") for node in record["mapping"].values() if isinstance(node, dict)]
        else:
            messages = record.get("chat_messages", record.get("messages", [record]))
        if not isinstance(messages, list):
            raise ValueError()
        for message in messages:
            if not isinstance(message, dict):
                continue
            author = message.get("author")
            role = author.get("role") if isinstance(author, dict) else author
            role = role or message.get("role") or message.get("sender")
            content = message.get("text") or message.get("content")
            if isinstance(content, dict):
                content = content.get("parts", content.get("text"))
            if isinstance(content, list):
                parts = [p.get("text") if isinstance(p, dict) else p for p in content]
                content = "\n".join(p for p in parts if isinstance(p, str))
            if isinstance(content, str):
                yield content, {"role": role}, True


def records(fmt, value):
    if fmt == "cursor":
        value = re.sub(r"\A\s*---\s*\n.*?\n---[ \t]*(?:\r?\n|$)", "", value, count=1, flags=re.S)
    if fmt == "chatgpt_export" or fmt == "claude" and not isinstance(value, str):
        yield from conversation_records(fmt, value)
    elif fmt in ("blasto", "json"):
        for item in value:
            if isinstance(item, str):
                yield item, {}, False
            elif isinstance(item, dict) and isinstance(item.get("content"), str):
                yield item["content"], item, False
    elif isinstance(value, str):
        yield value, {}, False
    else:
        raise ValueError()


def statements(text, conversation):
    # Scrub whole blocks (notably PEM keys) before splitting into individual statements.
    for line in redact_context(text).splitlines():
        line = line.strip()
        if not line or re.match(r"#{1,6}\s", line):
            continue
        for part in re.split(r"(?<=[.!?])\s+", line) if conversation or len(line) > 500 else [line]:
            part = re.sub(r"^(?:[-*+•>]|\d+[.)])\s+", "", part).strip(" \t\"'“”‘’")
            remember = re.search(r"\bremember that\s+", part, re.I) if conversation else None
            if remember:
                part = part[remember.end():]
            value = normalized(part)
            category = next((c for c, prefixes in PHRASES.items()
                             if any(value.startswith(p + " ") for p in prefixes)), None)
            if len(part) < 3 or conversation and not (category or remember):
                yield None, None
            else:
                yield part, category


def preview(body, tier):
    requested = body.get("format", body.get("source", "auto"))
    if requested not in FORMATS:
        raise ValueError()
    known = {(e["category"], normalized(e["content"])): e for e in tier.entries}
    counts = dict(new=0, duplicate=0, forgotten_before=0, secret_removed=0, dropped_secret=0, skipped=0)
    items, formats = [], []
    for name, text in documents(body):
        fmt, value = detect(name, text, requested)
        formats.append(fmt)
        default = "convention" if tier.company or fmt == "cursor" else "preference"
        for raw, metadata, conversation in records(fmt, value):
            if conversation and metadata["role"] not in ("human", "user"):
                counts["skipped"] += 1
                continue
            for line, category in statements(raw, conversation):
                if line is None:
                    counts["skipped"] += 1
                    continue
                limit(len(items) + 1, ITEM_LIMIT)
                if metadata.get("category") in CATEGORIES:
                    category = metadata["category"]
                content, removed = scrub_memory(line, company=tier.company)
                content = content[:500].strip()
                old = known.get((category or default, normalized(content)))
                status = removed or "new"
                if old and not removed:
                    status = "duplicate" if old["active"] else "forgotten_before"
                counts[status] += 1
                item = dict(index=len(items), candidate_id=f"c{len(items) + 1}", category=category or default,
                            content=content, confidence=0.7 if category or fmt == "cursor" else 0.4, status=status,
                            duplicate_of=redact_context(old["id"], tier.company) if old else None,
                            redactions=["secret"] if removed else [], selected=status == "new",
                            pinned=fmt == "blasto" and metadata.get("pinned") is True)
                if fmt == "blasto" and metadata.get("scope") == "global" and not tier.company:
                    item["note"] = "company_as_personal"
                items.append(item)
    if not formats:
        raise ValueError()
    fmt = formats[0]
    source = "chatgpt" if fmt.startswith("chatgpt") else fmt if fmt in ("claude", "cursor", "blasto") else "generic"
    counts.update(previously_forgotten=counts["forgotten_before"], redacted=counts["secret_removed"])
    expires = datetime.fromtimestamp(time.time() + PREVIEW_TTL, timezone.utc).isoformat(timespec="milliseconds")
    return dict(preview_id="imp_" + uuid4().hex, expires_at=expires.replace("+00:00", "Z"), scope=tier.scope,
                source=source, format_detected=fmt, items=items, counts=counts)


def commit(body, tier, saved):
    selections = body.get("items", body.get("selected_indices"))
    if not isinstance(selections, list) or not isinstance(body.get("sync", True), bool):
        raise ValueError()
    limit(len(selections), ITEM_LIMIT)
    candidates = saved["items"]
    indices = {item["candidate_id"]: item["index"] for item in candidates}
    imported = merged = skipped = 0
    seen = set()
    for edit in selections:
        if type(edit) is int:
            edit = {"index": edit}
        if not isinstance(edit, dict) or type(edit.get("selected", True)) is not bool:
            raise ValueError()
        index = edit.get("index", indices.get(edit.get("candidate_id")))
        if (type(index) is not int or not 0 <= index < len(candidates)
                or "candidate_id" in edit and indices.get(edit["candidate_id"]) != index):
            raise ValueError()
        candidate = candidates[index]
        if candidate["status"] == "dropped_secret" or index in seen or not edit.get("selected", True):
            skipped += 1
            continue
        category = edit.get("category", candidate["category"])
        value = edit.get("content", candidate["content"])
        if category not in CATEGORIES or not isinstance(value, str):
            raise ValueError()
        content, status = scrub_memory(value.strip(), company=tier.company)
        content = content[:500].strip()
        if len(content) < 3 or status == "dropped_secret" or redact_context(content, tier.company) != content:
            skipped += 1
            continue
        record = dict(category=category, content=content, confidence=candidate["confidence"], source_service="core",
                      source_ref=f"import:{saved['source']}:{saved['preview_id']}")
        if candidate.get("pinned"):
            record["pinned"] = True
        seen.add(index)
        size = len(tier.entries)
        tier.receive(record)
        if size == len(tier.entries):
            merged += 1
        else:
            imported += 1
    return dict(imported_count=imported, merged_count=merged, skipped_count=skipped, peers={}, peer_status={})


def purge(pending):
    now = time.time()
    for key, value in list(pending.items()):
        if datetime.fromisoformat(value["expires_at"]).timestamp() <= now:
            del pending[key]


def expire_previews(root):
    """Purge abandoned previews, even for tenants that don't import again."""
    for path in (root / PREVIEWS, *root.glob("users/*/" + PREVIEWS)):
        if path.is_file():
            with snapshot(path, {}, False) as state:
                purge(state["pending"])


def handle(path, defaults, action, body, tier):
    # The preview file is always personal, even when the target is Company.
    path = path.with_name(PREVIEWS) if path else None
    draft = preview(body, tier) if action == "import/preview" else None
    with snapshot(path, defaults, False) as state:
        pending = state["pending"]
        purge(pending)
        if draft is not None:
            pending[draft["preview_id"]] = draft
            candidates = [dict(i, status="previously_forgotten") if i["status"] == "forgotten_before" else i
                          for i in draft["items"]]
            return {k: v for k, v in draft.items() if k != "scope"} | {"candidates": candidates}
        key = body.get("preview_id")
        saved = pending.get(key) if isinstance(key, str) else None
        if saved and saved["scope"] == tier.scope:
            result = commit(body, tier, saved)
            del pending[key]
            return result
    raise LookupError()
