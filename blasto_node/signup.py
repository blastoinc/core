"""First-owner invite codes and public waitlist requests. Both stay on this deployment by default."""

import http.client
import json
import os
import urllib.error
from uuid import uuid4

from .auth import exchange
from .email_service import address
from .i18n import normalize_language, t

WAITLIST = ("/api/v1/waitlist", "/api/waitlist")


def failure(status, error, lang, key):
    return status, dict(ok=False, api_version="1", error=error, message=t(key, lang), locale=lang)


def invites():
    """Codes the operator chose for the first owner. Setup asks for one only when some are set."""
    return {code.strip().upper() for code in os.getenv("BLASTO_INVITE_CODES", "").split(",") if code.strip()}


def invited(raw, lang):
    """Return why the first owner cannot be saved, or None."""
    codes = invites()
    code = raw.strip().upper() if isinstance(raw, str) else ""
    if codes and not code:
        return failure(400, "INVITE_REQUIRED", lang, "signup_required")
    if codes and code not in codes:
        return failure(404, "INVITE_INVALID", lang, "signup_invalid")
    return None


def admin_url():
    """The Admin that receives waitlist requests, when the operator configured one."""
    return os.getenv("ADMIN_API_URL") or os.getenv("BLASTO_ADMIN_URL")


def forward(origin, payload, lang):
    """Send a request to the Admin that the operator configured."""
    try:
        try:
            body = exchange(origin.rstrip("/") + "/api/v1/waitlist", payload)
        except urllib.error.HTTPError as exc:
            with exc:
                error = json.load(exc)
            if (400 <= exc.code < 600 and isinstance(error, dict) and error.get("ok") is False
                    and isinstance(error.get("error"), str)):
                return exc.code, error
        else:
            data = body.get("data") if isinstance(body, dict) else None
            if isinstance(data, dict) and body.get("ok") is True:
                request = data.get("request")
                if isinstance(request, dict) and request.get("status") == "pending" and request.get("id"):
                    return 200, body
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return failure(502, "ADMIN_UNAVAILABLE", lang, "signup_unavailable")


def waitlist(data, lang):
    name, email = data.get("name"), address(data.get("email"))
    lang = normalize_language(data.get("language")) or lang
    if not isinstance(name, str) or not name.strip() or not email:
        return failure(400, "Invalid input", lang, "signup_fields")
    fields = {k: data[k] for k in ("company", "use_case", "source") if isinstance(data.get(k), str)}
    if origin := admin_url():
        return forward(origin, dict(name=name.strip(), email=email, language=lang, **fields), lang)
    return 200, dict(ok=True, api_version="1", data=dict(request=dict(id=str(uuid4()), status="pending")))
