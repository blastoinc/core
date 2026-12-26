"""Short-lived, single-use QR login. Keep in sync with cloudflare/src/qr_login.ts."""

import hashlib
import hmac
import secrets
import time
from datetime import datetime, timezone
from urllib.parse import quote, parse_qs

from . import access, auth, idp
from .qr_svg import svg

TTL_S = 180
STORE = "qr_challenges"
PUBLIC = {
    ("POST", "/api/auth/qr/create"),
    ("POST", "/api/auth/qr/redeem"),
    ("GET", "/api/auth/qr/status"),
}
SIGNED = {
    ("POST", "/api/auth/qr/create"),
    ("POST", "/api/auth/qr/approve"),
}
PATHS = PUBLIC | SIGNED


def handles(method, path):
    return (method, path) in PATHS


def public(method, path):
    return (method, path) in PUBLIC


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def iso(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def prune(state, now):
    live = {key: item for key, item in state.get(STORE, {}).items()
            if item.get("expires", 0) > now and not item.get("consumed")}
    state[STORE] = live
    return live


def core_url(base):
    return (base or "").rstrip("/")


def qr_uri(base, mode, **query):
    params = {"v": "1", "core": core_url(base), "mode": mode, **query}
    return "blasto://qr-login?" + "&".join(f"{key}={quote(str(value), safe='')}" for key, value in params.items())


def payload(state, base, user, session, surface, client_id=""):
    who = access.profile(state, user)
    tokens = idp.qr_tokens(state, base, user, session, surface, client_id)
    url = core_url(base)
    return {
        "baseUrl": url, "coreUrl": url, "email": who["email"] or "",
        "displayName": who["display_name"] or who["username"] or who["email"] or "",
        "avatarUrl": "", "tokens": tokens,
    }


def client_of(data):
    if not isinstance(data, dict):
        return ""
    value = data.get("clientId") or data.get("client_id") or ""
    return value if isinstance(value, str) else ""


def proven_amr(state, user, session, mfa_token, now):
    amr = list((session or {}).get("amr") or ["qr"])
    if user:
        status = access.mfa_status(state, user, mfa_token or "", now)
        if status.get("verified") and "mfa" not in amr:
            amr.append("mfa")
    return amr


def user_of(state, user_id):
    found = access.users_of(state).get(user_id)
    return found if found and found.get("active") else None


def create(state, data, base, user, now, amr=None):
    mode = data.get("mode") if isinstance(data, dict) else None
    prune(state, now)
    challenge_id, expires = secrets.token_urlsafe(24), now + TTL_S
    if mode == "link":
        if not user:
            return 401, {}, ""
        code = secrets.token_urlsafe(32)
        state[STORE][challenge_id] = {
            "mode": "link", "expires": expires, "user_id": user["id"], "code": digest(code),
            "core": core_url(base), "consumed": False, "amr": list(amr or ["qr"]),
        }
        uri = qr_uri(base, "link", code=code)
        return 200, {"challengeId": challenge_id, "qrUri": uri, "qrSvg": svg(uri), "expiresAt": iso(expires)}, ""
    if mode == "approve":
        poll = secrets.token_urlsafe(32)
        state[STORE][challenge_id] = {
            "mode": "approve", "expires": expires, "poll": digest(poll),
            "core": core_url(base), "consumed": False, "approved": False,
        }
        uri = qr_uri(base, "approve", challenge=challenge_id)
        return 200, {"challengeId": challenge_id, "pollToken": poll, "qrUri": uri, "qrSvg": svg(uri),
                     "expiresAt": iso(expires)}, ""
    return 400, {"error": "invalid_request"}, ""


def redeem(state, data, base, now):
    code = data.get("code") if isinstance(data, dict) else None
    if not isinstance(code, str) or not code:
        return 400, {"error": "invalid_request"}, ""
    hashed = digest(code)
    live = prune(state, now)
    found = next(((key, item) for key, item in live.items()
                  if item.get("mode") == "link" and hmac.compare_digest(item.get("code", ""), hashed)), None)
    if not found:
        return 400, {"error": "invalid_or_expired"}, ""
    key, item = found
    user = user_of(state, item["user_id"])
    if not user:
        state[STORE].pop(key, None)
        return 400, {"error": "invalid_or_expired"}, ""
    item["consumed"] = True
    state[STORE].pop(key, None)
    session, cookie = auth.start_session(state, user["id"], item.get("amr") or ["qr"])
    return 200, payload(state, item.get("core") or base, user, session, "mobile", client_of(data)), cookie


def approve(state, data, user, now, amr=None):
    challenge_id = data.get("challengeId") if isinstance(data, dict) else None
    if not user:
        return 401, {}, ""
    if not isinstance(challenge_id, str) or not challenge_id:
        return 400, {"error": "invalid_request"}, ""
    item = prune(state, now).get(challenge_id)
    if not item or item.get("mode") != "approve" or item.get("approved"):
        return 400, {"error": "invalid_or_expired"}, ""
    item.update(approved=True, user_id=user["id"], amr=list(amr or ["qr"]))
    return 200, {"ok": True}, ""


def status(state, query, poll, base, now, client_id=""):
    challenge_id = (parse_qs(query).get("challengeId") or [""])[0]
    if not challenge_id or not isinstance(poll, str) or not poll:
        return 401, {"error": "unauthorized"}, ""
    item = state.get(STORE, {}).get(challenge_id)
    if not item or item.get("mode") != "approve" or not hmac.compare_digest(item.get("poll", ""), digest(poll)):
        return 401, {"error": "unauthorized"}, ""
    if item.get("consumed") or item.get("expires", 0) <= now:
        state.get(STORE, {}).pop(challenge_id, None)
        return 200, {"status": "expired"}, ""
    if not item.get("approved"):
        return 200, {"status": "pending"}, ""
    user = user_of(state, item.get("user_id"))
    if not user:
        state[STORE].pop(challenge_id, None)
        return 200, {"status": "expired"}, ""
    item["consumed"] = True
    state[STORE].pop(challenge_id, None)
    session, cookie = auth.start_session(state, user["id"], item.get("amr") or ["qr"])
    return 200, {"status": "approved", **payload(state, item.get("core") or base, user, session, "web", client_id)}, cookie


def route(state, method, path, query, data, base, user, poll, now=None, amr=None, mfa_token="", session=None):
    now = time.time() if now is None else now
    proved = proven_amr(state, user, session, mfa_token, now) if user else amr
    if method == "POST" and path == "/api/auth/qr/create":
        mode = data.get("mode") if isinstance(data, dict) else None
        if mode == "link" and not user:
            return 401, {}, ""
        return create(state, data, base, user, now, proved)
    if method == "POST" and path == "/api/auth/qr/redeem":
        return redeem(state, data, base, now)
    if method == "POST" and path == "/api/auth/qr/approve":
        return approve(state, data, user, now, proved)
    if method == "GET" and path == "/api/auth/qr/status":
        parsed = parse_qs(query)
        client_id = (parsed.get("clientId") or parsed.get("client_id") or [""])[0]
        return status(state, query, poll, base, now, client_id)
    return 405, {}, ""
