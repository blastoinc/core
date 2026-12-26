"""Optional Cloudflare Turnstile checks and public-form rate limits."""

import json
import os
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlencode, urlsplit

from .i18n import t

SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
TOKEN = "cf-turnstile-response"
WINDOW_S = 900
LIMITS = {
    "/auth/login": 20,
    "/authorize": 20,
    "/api/auth/qr/create": 20,
    "/api/auth/qr/redeem": 20,
    "/api/auth/forgot-password": 8,
    "/api/auth/reset-password": 10,
    "/api/auth/verify-email/request": 10,
    "/api/auth/verify-email/confirm": 10,
    "/api/v1/waitlist": 10,
    "/api/waitlist": 10,
}
ACTIONS = {
    "/auth/login": "login",
    "/auth/setup": "setup",
    "/api/auth/forgot-password": "recovery",
    "/api/auth/verify-email/request": "recovery",
    "/api/v1/waitlist": "waitlist",
    "/api/waitlist": "waitlist",
    "/authorize": "authorize",
    "/token": "authorize",
}
_hits = {}
_lock = threading.Lock()


def _value(name):
    return os.getenv(name, "").strip()


def site_key():
    return _value("TURNSTILE_SITE_KEY")


def secret_key():
    return _value("TURNSTILE_SECRET_KEY")


def required():
    return _value("TURNSTILE_REQUIRED").lower() == "true"


def mode():
    site, secret = site_key(), secret_key()
    if site and secret:
        return "enabled"
    if not site and not secret and not required():
        return "disabled"
    return "misconfigured"


def hostname_of(base):
    return (urlsplit(base).hostname or "").lower()


def login_csp():
    policy = ("default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
              "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    if site_key():
        policy = ("default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; "
                  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                  "connect-src 'self' https://challenges.cloudflare.com; "
                  "frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'none'")
    return policy


def idp_csp():
    policy = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
    if site_key():
        policy = ("default-src 'none'; style-src 'unsafe-inline'; script-src https://challenges.cloudflare.com; "
                  "frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; "
                  "frame-ancestors 'none'; base-uri 'none'")
    return policy


def widget(action):
    key = site_key()
    if not key:
        return ""
    from html import escape

    return (f'<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
            f'<div class="cf-turnstile" data-sitekey="{escape(key, quote=True)}" data-action="{escape(action, quote=True)}"></div>')


def allow(scope, ip, path):
    limit = LIMITS.get(path)
    if not limit:
        return True
    now, key = time.time(), (str(scope), ip or "local", path)
    with _lock:
        window = [stamp for stamp in _hits.get(key, []) if stamp > now - WINDOW_S]
        if len(window) >= limit:
            _hits[key] = window
            return False
        window.append(now)
        _hits[key] = window
        return True


def failure(status, code, lang, key):
    return status, {"ok": False, "error": t(key, lang), "code": code}, ""


def verify_turnstile(token, env, ip, expected_action, hostname=""):
    """Return None when the token is accepted. env is unused; Python reads process settings."""
    del env
    state = mode()
    if state == "disabled":
        return None
    if state == "misconfigured":
        return failure(503, "TURNSTILE_MISCONFIGURED", "en", "turnstile_misconfigured")
    if not isinstance(token, str) or not token.strip():
        return failure(400, "TURNSTILE_FAILED", "en", "turnstile_failed")
    payload = urlencode({"secret": secret_key(), "response": token.strip(), **({"remoteip": ip} if ip else {})})
    request = urllib.request.Request(SITEVERIFY, payload.encode(), {"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            result = json.load(response)
    except (OSError, ValueError, urllib.error.URLError, TimeoutError):
        return failure(403, "TURNSTILE_FAILED", "en", "turnstile_failed")
    if result.get("success") is not True:
        return failure(403, "TURNSTILE_FAILED", "en", "turnstile_failed")
    found = str(result.get("hostname") or "").lower()
    if not hostname or found != hostname.lower():
        return failure(403, "TURNSTILE_FAILED", "en", "turnstile_failed")
    if expected_action and result.get("action") != expected_action:
        return failure(403, "TURNSTILE_FAILED", "en", "turnstile_failed")
    return None


def guard(path, data, ip, hostname, lang="en", scope="core", password_grant=False):
    password_path = path in ("/authorize", "/token")
    if path in LIMITS and (not password_path or password_grant) and not allow(scope, ip, path):
        return failure(429, "RATE_LIMITED", lang, "too_many_attempts")
    action = ACTIONS.get(path)
    if not action:
        return None
    if password_path and not password_grant:
        return None
    checked = verify_turnstile((data or {}).get(TOKEN), None, ip, action, hostname)
    if not checked:
        return None
    status, body, cookie = checked
    body["error"] = t("turnstile_misconfigured" if status == 503 else "turnstile_failed", lang)
    return status, body, cookie
