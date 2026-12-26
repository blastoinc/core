"""Owner waitlist review. Public joins stay here unless the operator configured an Admin."""

import re
from datetime import datetime, timezone
from urllib.parse import parse_qs

from . import email_service
from .i18n import normalize_language, t

PAGE_SIZE = 20
MAX_PAGE = 100
MAX_BULK = 100
APPROVE = re.compile(r"/api/waitlist/([\w.-]+)/approve")
ENTRY = re.compile(r"/api/waitlist/([\w.-]+)")


def _now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _rows(state):
    rows = state.get("waitlist")
    return rows if isinstance(rows, list) else []


def record(state, data, request_id):
    """Keep a local copy of a successful public waitlist join."""
    email = email_service.address(data.get("email"))
    name = data.get("name")
    if not request_id or not email or not isinstance(name, str) or not name.strip():
        return None
    rows = _rows(state)
    now = _now()
    lang = normalize_language(data.get("language")) or "en"
    current = next((row for row in rows if row.get("id") == request_id), None)
    if current is None:
        current = next((row for row in rows if row.get("email") == email and row.get("status") == "pending"), None)
    fields = dict(name=name.strip(), email=email, language=lang, updated_at=now)
    for key in ("company", "use_case", "source"):
        if isinstance(data.get(key), str):
            fields[key] = data[key]
    if current:
        if current.get("status") != "pending":
            return current
        current.update(fields)
        current["id"] = request_id
    else:
        current = dict(id=request_id, status="pending", created_at=now, company="", use_case="", source="")
        current.update(fields)
        rows.append(current)
    state["waitlist"] = rows
    return current


def _page(query):
    params = {k: v[0] for k, v in parse_qs(query).items()} if isinstance(query, str) else dict(query or {})
    paginate = "page" in params or "limit" in params
    try:
        page = max(1, int(params.get("page") or 1))
        limit = int(params.get("limit") or PAGE_SIZE)
    except (TypeError, ValueError):
        raise ValueError("invalid pagination")
    if limit < 1:
        raise ValueError("invalid pagination")
    return paginate, page, min(limit, MAX_PAGE)


def listing(state, query=""):
    rows = sorted(_rows(state), key=lambda row: row.get("created_at") or "", reverse=True)
    status = ""
    if isinstance(query, str):
        status = (parse_qs(query).get("status") or [""])[0]
    elif isinstance(query, dict):
        status = query.get("status") or ""
    if status:
        rows = [row for row in rows if row.get("status") == status]
    paginate, page, limit = _page(query)
    total = len(rows)
    if not paginate:
        page, limit = 1, max(total, 1)
        sliced = rows
    else:
        start = (page - 1) * limit
        sliced = rows[start:start + limit]
    pages = max(1, (total + limit - 1) // limit) if paginate else 1
    return dict(ok=True, requests=sliced, total=total, page=page, page_size=limit if paginate else total,
                total_pages=pages, has_next=page < pages, has_prev=page > 1)


def _origin(base):
    return (base or "").rstrip("/") + "/"


def notify(entry, state, base):
    if not email_service.configured(state):
        return "skipped"
    lang = normalize_language(entry.get("language")) or "en"
    message = t("waitlist_approved_email", lang, name=entry.get("name") or "", link=_origin(base))
    try:
        return "sent" if email_service.send(entry["email"], "waitlist_approved", message, state) else "error"
    except (OSError, ValueError, KeyError, TypeError):
        return "error"


def _fail(status, error="Not found"):
    return status, {"ok": False, "error": error}, ""


def approve(state, request_id, base):
    row = next((item for item in _rows(state) if item.get("id") == request_id), None)
    if not row:
        return _fail(404)
    if row.get("status") == "approved":
        return dict(ok=True, request=row, email="skipped", already_approved=True)
    if row.get("status") != "pending":
        return _fail(409, "Invalid input")
    row["status"] = "approved"
    row["updated_at"] = _now()
    return dict(ok=True, request=row, email=notify(row, state, base))


def remove(state, request_id):
    rows = _rows(state)
    kept = [row for row in rows if row.get("id") != request_id]
    if len(kept) == len(rows):
        return _fail(404)
    state["waitlist"] = kept
    return dict(ok=True, id=request_id)


def bulk(state, data, base):
    ids = data.get("ids") if isinstance(data, dict) else None
    if not isinstance(ids, list) or not ids or len(ids) > MAX_BULK or any(not isinstance(item, str) or not item for item in ids):
        return _fail(400, "Invalid input")
    approved, already, failed = [], [], []
    emails_sent = email_errors = 0
    seen = set()
    for request_id in ids:
        if request_id in seen:
            continue
        seen.add(request_id)
        result = approve(state, request_id, base)
        if isinstance(result, tuple):
            failed.append(request_id)
        elif result.get("already_approved"):
            already.append(request_id)
        else:
            approved.append(request_id)
            if result.get("email") == "sent":
                emails_sent += 1
            elif result.get("email") == "error":
                email_errors += 1
    return dict(ok=True, approved=approved, already_approved=already, skipped=already, failed=failed,
                emails_sent=emails_sent, email_errors=email_errors)


def route(state, method, path, query, data, base):
    if method == "GET" and path == "/api/waitlist":
        try:
            return listing(state, query)
        except ValueError:
            return _fail(400, "Invalid input")
    if method == "POST" and path == "/api/waitlist/bulk-approve":
        return bulk(state, data, base)
    if method == "POST" and (match := APPROVE.fullmatch(path)):
        return approve(state, match[1], base)
    if method == "DELETE" and (match := ENTRY.fullmatch(path)):
        return remove(state, match[1])
    return _fail(404)
