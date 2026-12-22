"""Public signup requests to Blasto Admin."""

import http.client
import json
import os
import urllib.error

from .auth import exchange
from .email_service import address
from .i18n import normalize_language, t

WAITLIST = ("/api/v1/waitlist", "/api/waitlist")


def failure(status, error, lang, key):
    return status, dict(ok=False, api_version="1", error=error, message=t(key, lang), locale=lang)


def admin(path, payload, lang):
    origin = os.getenv("ADMIN_API_URL") or os.getenv("BLASTO_ADMIN_URL") or "https://admin.blasto.dev"
    try:
        try:
            body = exchange(origin.rstrip("/") + "/api/v1/" + path, payload)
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
                if path == "invites/redeem":
                    if data.get("redeemed") is True:
                        return 200, body
                elif isinstance(request, dict) and request.get("status") == "pending" and request.get("id"):
                    return 200, body
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return failure(502, "ADMIN_UNAVAILABLE", lang, "signup_unavailable")


def redeem(code, username, email, lang):
    codes = os.getenv("BLASTO_INVITE_CODES", "").strip()
    if codes:
        if code not in {item.strip().upper() for item in codes.split(",")}:
            return failure(404, "INVITE_INVALID", lang, "signup_invalid")
        return None
    result = admin("invites/redeem", dict(code=code, username=username, email=email or "", product="core"), lang)
    return result if result[0] != 200 else None


def waitlist(data, lang):
    name, email = data.get("name"), address(data.get("email"))
    lang = normalize_language(data.get("language")) or lang
    if not isinstance(name, str) or not name.strip() or not email:
        return failure(400, "Invalid input", lang, "signup_fields")
    fields = {k: data[k] for k in ("company", "use_case", "source") if isinstance(data.get(k), str)}
    return admin("waitlist", dict(name=name.strip(), email=email, language=lang, **fields), lang)
