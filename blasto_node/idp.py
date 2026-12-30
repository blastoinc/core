"""Core as the OpenID Connect provider of the Blasto stack. Keep in sync with cloudflare/src/idp.ts."""

import base64
import hmac
import json
import logging
import os
import re
import time
import urllib.request
from dataclasses import dataclass
from html import escape
from urllib.parse import parse_qsl, unquote_plus, urlencode, urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from . import access, auth, sso
from .i18n import resolve_language, t
from .rbac import OWNER_ID, Refused, app_access, is_app

CODE_S, TOKEN_S, REFRESH_S = 60, 300, 7 * 86400
SURFACES = ("web", "mobile", "desktop", "carplay")
CONFIGURATION, JWKS = "/.well-known/openid-configuration", "/.well-known/jwks.json"
ROUTES = {CONFIGURATION: ("GET",), JWKS: ("GET",), "/authorize": ("GET", "POST"), "/token": ("POST",),
          "/userinfo": ("GET",), "/introspect": ("POST",), "/revoke": ("POST",), "/logout": ("GET", "POST")}
PAGE_HEADERS = {
    "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff",
    # No form-action: browsers apply it to the redirect back to the app as well.
}


def page_headers():
    from .turnstile import idp_csp

    return {**PAGE_HEADERS, "Content-Security-Policy": idp_csp()}


class Page(str):
    """An HTML response body."""


class Form(dict):
    """The fields of a form post, which a browser follows with a redirect instead of JSON."""

    def __bool__(self):
        return True


@dataclass
class Context:
    s: dict
    base: str
    lang: str
    service: bool  # the installation bearer
    session: dict | None  # from the Core cookie
    caller: access.Caller | None
    cookies: str
    mfa: str  # the MFA session token
    ip: str = ""
    scope: str = "core"


def handles(path):
    return path in ROUTES


def manages(path):
    return re.fullmatch(r"/api/admin/sso/(?:clients|sessions)(?:/[^/]+)?", path) is not None


def check(valid, message="invalid request"):
    if not valid:
        raise ValueError(message)


def issuer(base):
    """Return the public origin that names this Core in its tokens."""
    parts = urlsplit(base)
    return f"{parts.scheme}://{parts.netloc}"


def _live(s, name):
    now = time.time()
    return {k: v for k, v in s.get(name, {}).items() if v["expires"] > now}


# Signing keys and tokens

def _encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def _signing_key(s):
    if "idp_key" not in s:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        numbers = key.public_key().public_numbers()
        public = {name: _encode(value.to_bytes((value.bit_length() + 7) // 8, "big"))
                  for name, value in (("n", numbers.n), ("e", numbers.e))}
        pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode()
        s["idp_key"] = {"kid": sso.random(), "privatePem": pem, "publicJwk": {"kty": "RSA", **public}}
    return s["idp_key"]


def _sign(s, claims, typ="JWT"):
    saved = _signing_key(s)
    key = serialization.load_pem_private_key(saved["privatePem"].encode(), None)
    message = ".".join(_encode(json.dumps(part, separators=(",", ":")).encode())
                       for part in ({"alg": "RS256", "kid": saved["kid"], "typ": typ}, claims))
    return message + "." + _encode(key.sign(message.encode(), padding.PKCS1v15(), hashes.SHA256()))


def _verify(s, token, use, stale=False):
    """Return the claims of a token this Core signed, or None. stale accepts an expired one, to end its session."""
    try:
        head, body, signature = str(token).split(".")
        saved, header = _signing_key(s), json.loads(auth.decode(head))
        check((header["alg"], header["kid"], header["typ"]) == ("RS256", saved["kid"], "JWT"))
        key = serialization.load_pem_private_key(saved["privatePem"].encode(), None).public_key()
        key.verify(auth.decode(signature), f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
        claims = json.loads(auth.decode(body))
        check(claims["token_use"] == use and (stale or claims["exp"] > time.time()))
        return claims
    except Exception:
        return None


# Clients

_LOOPBACK = ("http://127.0.0.1:*/auth/callback", "http://localhost:*/auth/callback")


def _web_uri(value):
    check(isinstance(value, str) and len(value) <= 2000 and re.fullmatch(r"[\x21-\x7e]+", value)
          and not re.search(r"[*#\\]", value), "invalid client URL")
    parts = urlsplit(value)
    check(parts.hostname and "@" not in parts.netloc and (parts.scheme == "https" or parts.scheme == "http" and re.fullmatch(
        r"127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost", parts.hostname)), "invalid client URL")
    parts.port  # raises ValueError if it is out of range
    return value


def _app_uris(values):
    check(isinstance(values, list) and len(values) <= 50 and all(isinstance(v, str) for v in values), "invalid client URL")
    return list(dict.fromkeys(
        v if v in _LOOPBACK or re.fullmatch(r"blasto-[a-z-]{1,40}://auth/callback", v) else _web_uri(v) for v in values))


def registered(uris, uri):
    """Tell whether a URI is registered exactly, or is any port of a registered loopback pattern."""
    if not isinstance(uri, str) or "*" in uri:
        return False
    loop = re.fullmatch(r"http://(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})/auth/callback", uri)
    return uri in uris or bool(loop and int(loop[2]) <= 65535 and f"http://{loop[1]}:*/auth/callback" in uris)


def _client(data):
    key, app, name, public = data.get("client_id"), data.get("app"), data.get("name"), data.get("public", False)
    secret, hashed, backchannel = data.get("client_secret"), data.get("secret_hash"), data.get("backchannel_logout_uri")
    check(isinstance(key, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}", key), "invalid client ID")
    check(is_app(app) and type(public) is bool, "invalid client app")
    check(name is None or isinstance(name, str) and name.strip() and len(name) <= 100 and name.isprintable(),
          "invalid client name")
    check("client_secret" not in data or not public and isinstance(secret, str) and 16 <= len(secret) <= 200,
          "use a client secret of 16 to 200 characters")
    check(hashed is None or isinstance(hashed, str) and re.fullmatch(r"[0-9a-f]{64}", hashed), "invalid client secret hash")
    hashed = sso.digest(secret) if secret else hashed
    return {"client_id": key, "app": app, "name": name, "redirect_uris": _app_uris(data.get("redirect_uris", [])),
            "post_logout_redirect_uris": _app_uris(data.get("post_logout_redirect_uris", [])),
            "backchannel_logout_uri": None if backchannel is None else _web_uri(backchannel), "public": public,
            **({"secret_hash": hashed} if hashed and not public else {})}


def _configured():
    """Return clients from SSO_APP_CLIENTS, an array of clients or a map of them by ID."""
    found = {}
    try:
        entries = json.loads(os.getenv("SSO_APP_CLIENTS") or "[]")
        for item in entries if isinstance(entries, list) else [{"client_id": k, **v} for k, v in entries.items()]:
            client = _client(item)
            found[client["client_id"]] = client
    except (ValueError, TypeError, AttributeError):
        logging.error("SSO_APP_CLIENTS has an invalid client")
    return found


def _native(key, app, name, scheme=None, loopback=False):
    link = [scheme + "://auth/callback"] if scheme else []
    return {"client_id": key, "app": app, "name": name, "redirect_uris": [*_LOOPBACK[:1], *link] if loopback else link,
            "post_logout_redirect_uris": [] if loopback else link, "backchannel_logout_uri": None, "public": True}


# The public clients of the Blasto desktop and mobile apps, which every Core has.
BUILTIN = {client["client_id"]: client for client in (
    _native("vibe-desktop", "vibe", "Blasto Vibe Desktop", "blasto-vibe", loopback=True),
    _native("vibe-mobile", "vibe", "Blasto Vibe Mobile", "blasto-vibe"),
    _native("bots-desktop", "bots", "Blasto Bots Desktop", "blasto-bots", loopback=True),
    _native("bots-mobile", "bots", "Blasto Bots Mobile", "blasto-bots"),
    _native("pulse-desktop", "pulse", "Blasto Pulse Desktop", "blasto-pulse", loopback=True),
    _native("pulse-mobile", "pulse", "Blasto Pulse Mobile", "blasto-pulse"),
    _native("command-center-desktop", "command_center", "Command Center Desktop", loopback=True),
    _native("command-center-mobile", "command_center", "Command Center Mobile", "blasto-command-center"),
    _native("quick-desktop", "core", "Blasto Forge Desktop", loopback=True),
    {**_native("node-desktop", "core", "Blasto Node", "blasto-node"), "post_logout_redirect_uris": []},
)}


def clients(s):
    """Return registered clients by ID. One saved in Core replaces the configured one, and both replace a built-in one."""
    return {**BUILTIN, **_configured(), **s.get("idp_clients", {})}


def _calling_client(c, authorization, data):
    """Return the calling client and whether it proved a secret, or None for wrong credentials."""
    key, secret = data.get("client_id"), data.get("client_secret")
    if basic := re.fullmatch(r"Basic +(\S+)", authorization, re.IGNORECASE):
        try:
            name, colon, value = auth.decode(basic[1].replace("+", "-").replace("/", "_").rstrip("=")).decode().partition(":")
        except ValueError:
            return None
        if not colon or key is not None and key != unquote_plus(name):
            return None
        key, secret = unquote_plus(name), unquote_plus(value)
    client = clients(c.s).get(key)
    matched = bool(client and client.get("secret_hash") and secret is not None
                   and hmac.compare_digest(sso.digest(secret), client["secret_hash"]))
    if secret is not None and not matched or key is not None and not client:
        return None
    return client, matched or c.service


# Sessions and claims

def _resolve(c, sid, app):
    """Return a session, its user and what they may do in an app now, or None if any part of it was withdrawn."""
    session = auth.live_session(c.s, sid)
    if not session:
        return None
    user = access.users_of(c.s)[session["user_id"]]
    found, mfa = app_access(user, app), access.mfa_status(c.s, user, "", time.time())
    second = mfa["permitted"] or mfa["enrolled"] and "mfa" in session["amr"]
    return (session, user, app, found) if found["allowed"] and second else None


def _command_center(found, surface):
    """Command Center reads its tenant, scopes and entitlements from the token. See its web/worker/sso.ts."""
    role, scopes, now = found["role"], found["scopes"], int(time.time())
    tenant_id = scopes.get("tenant_id") or "default"
    products = ["command-center", "core", "vibe", "bots", "pulse"]
    # It refuses "*". For its owners and admins an empty list already means every store and team.
    every = [] if role in ("owner", "admin") else ["*"]
    return {
        "tenant_id": tenant_id, "role": "store_manager" if role == "manager" else role,
        "store_ids": scopes.get("store_ids") or every, "team_ids": scopes.get("team_ids") or every,
        "product_scopes": scopes.get("product_scopes") or products, "surface": scopes.get("surface") or surface,
        "manifest": {
            "status": "active", "plan": "enterprise", "package_tier": "enterprise", "products": products, "limits": {},
            "bots": ["support", "developer", "business", "qa", "design", "chief_of_staff", "outbound_prospecting",
                     "executive_assistant", "custom"],
            "standards": ["pulse", "vibe"], "policy": "fair_use_pause", "revision": 1, "monthly_allowance": 1000000,
            "rpm": 600, "tpm": 1000000, "issued_at": now, "expires_at": now + TOKEN_S, **(scopes.get("manifest") or {}),
            "tenant_id": tenant_id,
        },
    }


def _claims(c, resolved, surface):
    session, user, app, found = resolved
    who, owner = access.profile(c.s, user), c.s["owner"]
    email, username = who["email"], who["username"]
    verified = user["id"] == OWNER_ID and bool(owner.get("verified")) and (email or "").lower() == (owner.get("email") or "").lower()
    return {
        "sub": user["id"], "sid": session["sid"], "auth_time": session["auth_time"], "amr": session["amr"],
        **({"email": email, "email_verified": verified} if email else {}), "preferred_username": username or email,
        "name": who["display_name"] or username or email, "core_role": who["core_role"], "app": app,
        "app_role": found["role"], "permissions": found["permissions"], "apps": who["apps"],
        "theme_preference": who["theme_preference"],
        **(_command_center(found, surface) if app == "command_center" else {}),
    }


QR_CLIENTS = ("bots-mobile", "vibe-mobile", "pulse-mobile", "command-center-mobile",
              "bots-desktop", "vibe-desktop", "pulse-desktop", "command-center-desktop")
# Forge gets tokens only when it asks by name, so the choice made without a name stays the same.
QR_NAMED_CLIENTS = (*QR_CLIENTS, "quick-desktop")


def qr_tokens(s, base, user, session, surface="mobile", client_id=""):
    """Issue app tokens for a QR sign-in. Empty when the user cannot open the requested app."""
    c = Context(s, base.rstrip("/"), "en", False, session, None, "", "")
    known = clients(s)
    wanted = [client_id] if client_id in QR_NAMED_CLIENTS else ([] if client_id else list(QR_CLIENTS))
    for candidate in wanted:
        client = known.get(candidate)
        if not client or not app_access(user, client["app"])["allowed"]:
            continue
        use = surface if surface in SURFACES else ("desktop" if candidate.endswith("-desktop") else "mobile")
        issued = _issue(c, client, session["sid"], use)
        if not issued:
            continue
        tokens = issued[1] if isinstance(issued, tuple) else issued
        now = int(time.time())
        return {"accessToken": tokens["access_token"], "refreshToken": tokens["refresh_token"],
                "expiresAt": iso_expires(now + TOKEN_S)}
    return {"accessToken": "", "refreshToken": "", "expiresAt": iso_expires(int(time.time()))}


def iso_expires(stamp):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _issue(c, client, sid, surface, nonce=None, extra=None):
    """Return the answer with fresh tokens for a session, or None if it may not use the client's app any more."""
    resolved = _resolve(c, sid, client["app"])
    if not resolved:
        return None
    now, refresh = int(time.time()), sso.random()
    body = {**_claims(c, resolved, surface), "iss": issuer(c.base), "aud": client["client_id"], "azp": client["client_id"],
            "iat": now, "exp": now + TOKEN_S}
    renewed = auth.extend_session(c.s, sid, bool(c.session and c.session["sid"] == sid))
    c.s["idp_refresh"] = {**_live(c.s, "idp_refresh"), sso.digest(refresh): {
        "sid": sid, "client_id": client["client_id"], "surface": surface, "expires": now + REFRESH_S}}
    tokens = {"access_token": _sign(c.s, {**body, "token_use": "access"}),
              "id_token": _sign(c.s, {**body, "token_use": "id", **({"nonce": nonce} if nonce else {})}),
              "refresh_token": refresh, "token_type": "Bearer", "expires_in": TOKEN_S,
              "scope": "openid profile email offline_access", **(extra or {})}
    return (200, tokens, renewed) if renewed else tokens


def _copy_proof(s, user_id, proof):
    """Return the cookie of a new second-factor session copied from a live one, or None without one."""
    found = s.get("mfa_sessions", {}).get(proof) if proof else None
    if not found:
        return None
    user, age = access.users_of(s)[user_id], int(found["expires"] - time.time())
    if found["user"] != user_id or age <= 0 or not any(m["id"] == found["method"] for m in user["mfa"]):
        return None
    token = sso.random()
    s["mfa_sessions"] = {**s["mfa_sessions"], access._digest(token): dict(found)}
    return auth.cookie(access.MFA_COOKIE, token, age)


def _node_session(c, sid, proof=None):
    """Sign Blasto Node in with a Core session of its own, as an approved QR code does.

    Node registers nodes, which Core refuses to an app's tokens, so it gets the session cookie instead.
    It also gets its own copy of the browser's second-factor session, which ends when the browser's does.
    Return None if the person may not use Core any more.
    """
    resolved = _resolve(c, sid, "core")
    if not resolved:
        return None
    signed = resolved[0]
    session, cookie = auth.start_session(c.s, signed["user_id"], signed["amr"], None, signed.get("sso"), own=True)
    cookies, second = [cookie], _copy_proof(c.s, signed["user_id"], proof)
    cookies += [second] if second else []
    return 200, {"token_type": "session", "expires_in": max(0, int(session["expires"] - time.time()))}, cookies


def _second_factor(c, user, code):
    """Check a TOTP code. Attempts count toward the same limit as in the dashboard."""
    code, body, _ = access.handle(c.s, access.Caller(user, "session"), "POST", f"/api/users/{user['id']}/mfa/verify",
                                  {"code": code}, c.base, "", time.time())
    return body if code == 200 else None


def _sign_in_alert(c, user):
    from .email_service import queue
    if user["id"] == OWNER_ID:
        queue(c.s, "security_alert", "New password login to Blasto Core.")


# Pages

_STYLE = """:root{color-scheme:light dark}body{max-width:460px;margin:6vh auto;padding:0 20px;font:16px/1.5 system-ui}
h1{margin:.25em 0}label{display:block;margin:.8em 0}
input,button{display:block;box-sizing:border-box;width:100%;padding:.7em;border:1px solid #8888;border-radius:8px;font:inherit}
button{background:#315ac6;color:white;cursor:pointer;margin:1em 0;font-weight:600}a{color:LinkText}
.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:#9b1c1c;color:#fff;border:3px solid #5c1010;border-radius:10px;font-size:1.2rem;font-weight:700;line-height:1.4}
.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:#fff;color:#9b1c1c;display:inline-flex;align-items:center;justify-content:center;font-size:1.15em;font-weight:800}
.login-error strong{font-weight:800}"""


def _banner(message):
    return ('<div id="loginError" class="login-error" role="alert" aria-live="assertive">'
            f'<span class="login-error-icon" aria-hidden="true">!</span><strong>{message}</strong></div>')


def _page(lang, title, body):
    title = escape(t(title, lang))
    return Page(f"""<!doctype html><html lang="{lang}" dir="ltr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{title}</title><style>{_STYLE}</style>
<body><strong>{escape(t("blasto_core", lang))}</strong><h1>{title}</h1>{body}""")


def _hidden(fields):
    return "".join(f'<input type="hidden" name="{escape(k)}" value="{escape(str(v))}">' for k, v in fields.items())


def _target(uri, params):
    return uri + ("&" if "?" in uri else "?") + urlencode({k: v for k, v in params.items() if v}) if any(params.values()) else uri


# Endpoints

_PARAMETERS = ("client_id", "redirect_uri", "response_type", "scope", "state", "nonce", "code_challenge",
               "code_challenge_method", "prompt", "surface")


def _authorize(c, method, data):
    s, lang, post, cookies = c.s, c.lang, method == "POST", []
    client, uri = clients(s).get(data.get("client_id")), data.get("redirect_uri")

    def text(key, **values):
        return escape(t(key, lang, **values))

    # Never redirect to an address that the client did not register.
    if not client or not registered(client["redirect_uris"], uri) or not data.get("state"):
        return 400, _page(lang, "idp_invalid", _banner(text("idp_invalid_body"))), ""

    def answer(**params):
        return 302, _target(uri, {**params, "state": data["state"]}), cookies

    prompts = data.get("prompt", "").split(" ")
    silent, surface = "none" in prompts, data.get("surface") or "web"
    if data.get("response_type") != "code":
        return answer(error="unsupported_response_type")
    if (data.get("code_challenge_method") != "S256" or surface not in SURFACES or silent and len(prompts) > 1
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", data.get("code_challenge", ""))):
        return answer(error="invalid_request")
    if data.get("scope") and "openid" not in data["scope"].split(" "):
        return answer(error="invalid_scope")
    params = {k: data[k] for k in _PARAMETERS if data.get(k)}
    again = "/authorize?" + urlencode({k: v for k, v in params.items() if k != "prompt"})
    label = client["name"] or client["app"]

    def form(body, button):
        return f'<form method="post" action="/authorize">{_hidden(params)}{body}\n<button>{text(button)}</button></form>'

    sso_alert = {"denied": "sso_denied", "login_required": "sso_login_required", "error": "sso_error"}.get(data.get("sso"), "")
    sso_alert = text(sso_alert) if sso_alert else ""

    def sign_in(error=False, alert="", status=None):
        alert = alert or sso_alert
        config = s.get("sso", {})
        broker = config.get("sso_broker_enabled")
        body = f"<p>{text('idp_continue', app=label)}</p>"
        if alert or error:
            body += _banner(alert or text("check_your_credentials_or_sign"))
        if broker:
            body += f'<p><a href="/api/auth/sso/start?{escape(urlencode({"next": again}))}">{text("sso_sign")}</a></p>'
        from .turnstile import widget

        body += form(f"""<label>{text("idp_login")}<input name="username" autocomplete="username" required autofocus></label>
<label>{text("password")}<input name="password" type="password" autocomplete="current-password" required></label>{widget("authorize")}""", "sign_in")
        return (401 if error else 200) if status is None else status, _page(lang, "sign_in", body), ""

    session = c.session
    if post and "username" in data:
        from .turnstile import guard, hostname_of

        blocked = guard("/authorize", data, c.ip, hostname_of(c.base), lang, c.scope, password_grant=True)
        if blocked:
            return sign_in(True, escape(blocked[1]["error"]), blocked[0])
        user = auth.authenticate(s, data["username"], data.get("password"))
        if not user:
            return sign_in(True)
        session, cookie = auth.start_session(s, user["id"], ["pwd"], session)
        cookies.append(cookie)
        _sign_in_alert(c, user)
    elif "login" in prompts and not post:
        return sign_in()
    elif not session and c.caller and c.caller.kind == "session":
        # Another way in, such as the identity broker, that has no session of its own here yet.
        value = auth.session_cookie(c.cookies)
        parent = sso.digest(value) if value.startswith("sso.") else None
        session = next((v for v in auth.sessions(s).values() if parent and v.get("sso") == parent), None)
        if not session:
            session, cookie = auth.start_session(s, c.caller.user["id"], ["fed"] if parent else [], None, parent)
            if not parent:
                cookies.append(cookie)
    if not session:
        return answer(error="login_required") if silent else sign_in()

    user = access.users_of(s)[session["user_id"]]
    if not app_access(user, client["app"])["allowed"]:
        if silent:
            return answer(error="access_denied")
        fields = _hidden({"post_logout_redirect_uri": c.base + again})
        return 403, _page(lang, "idp_denied", _banner(text("idp_denied_body", user=user["username"] or user["email"], app=label)) + f"""
<p><a href="/">{text("idp_back")}</a></p><form method="post" action="/logout">
{fields}<button>{text("sign_out")}</button></form>"""), cookies

    node, proof = client is BUILTIN["node-desktop"], c.mfa
    status, wrong = access.mfa_status(s, user, proof, time.time()), False
    if not status["permitted"] and post and data.get("mfa_code"):
        factor = _second_factor(c, user, data["mfa_code"])
        wrong = not factor
        if factor:
            status, proof = factor["status"], factor["mfa_token"]
            cookies.append(auth.cookie(access.MFA_COOKIE, proof, access.SESSION_S))
    if status["verified"] and status["permitted"] and "mfa" not in session["amr"]:
        s["idp_sessions"][session["sid"]] = {**session, "amr": [*session["amr"], "mfa"]}
    elif not status["permitted"] and (node or not _resolve(c, session["sid"], client["app"])):
        if silent:
            return answer(error="interaction_required")
        body = _banner(text("idp_mfa_wrong")) if wrong else ""
        if status["enrolled"] and "totp" in status["accepted_methods"] and any(m["type"] == "totp" for m in user["mfa"]):
            body += form(f"""<label>{text("idp_mfa_code")}<input name="mfa_code" inputmode="numeric" autocomplete="one-time-code" \
required autofocus></label>""", "sign_in")
        else:
            body += f'<p>{text("idp_mfa_body")}</p><p><a href="/">{text("idp_back")}</a></p>'
        return 401 if wrong else 403, _page(lang, "idp_mfa", body), cookies

    if not _resolve(c, session["sid"], client["app"]):
        return answer(error="login_required") if silent else sign_in()
    code = sso.random()
    s["idp_codes"] = {**_live(s, "idp_codes"), sso.digest(code): {
        "sid": session["sid"], "client_id": client["client_id"], "redirect_uri": uri, "surface": surface,
        "code_challenge": data["code_challenge"], "nonce": data.get("nonce"), "expires": time.time() + CODE_S,
        "proof": access._digest(proof) if node and status["verified"] else None}}
    # The app keeps this session for seven days, so the browser does too. This replaces a cookie from signing in just now.
    if renewed := auth.extend_session(s, session["sid"], True):
        cookies[:] = [*(value for value in cookies if not value.startswith(auth.SESSION_COOKIE + "=")), renewed]
    return answer(code=code)


def _fail(error, code=400):
    return code, {"error": error}, ""


def _token(c, authorization, data):
    calling = _calling_client(c, authorization, data)
    client, proven = calling or (None, False)
    if not client or not client["public"] and not proven:
        return _fail("invalid_client", 401)
    grant_type = data.get("grant_type")
    if grant_type == "authorization_code":
        codes, verifier = _live(c.s, "idp_codes"), data.get("code_verifier", "")
        # Any attempt spends the code.
        grant = codes.pop(sso.digest(data.get("code", "")), None)
        c.s["idp_codes"] = codes
        if (not grant or grant["client_id"] != client["client_id"] or grant["redirect_uri"] != data.get("redirect_uri")
                or not re.fullmatch(r"[A-Za-z0-9_.~-]{43,128}", verifier)
                or not hmac.compare_digest(auth.challenge(verifier), grant["code_challenge"])):
            return _fail("invalid_grant")
        if client is BUILTIN["node-desktop"]:
            return _node_session(c, grant["sid"], grant.get("proof")) or _fail("invalid_grant")
        return _issue(c, client, grant["sid"], grant["surface"], grant["nonce"]) or _fail("invalid_grant")
    if grant_type == "refresh_token":
        grants, key = _live(c.s, "idp_refresh"), sso.digest(data.get("refresh_token", ""))
        grant = grants.get(key)
        if not grant or grant["client_id"] != client["client_id"]:
            return _fail("invalid_grant")
        del grants[key]
        c.s["idp_refresh"] = grants
        return _issue(c, client, grant["sid"], grant["surface"]) or _fail("invalid_grant")
    if grant_type != "password":
        return _fail("unsupported_grant_type")
    from .turnstile import guard, hostname_of, mode

    if mode() != "disabled":
        blocked = guard("/token", data, c.ip, hostname_of(c.base), c.lang, c.scope, password_grant=True)
        if blocked:
            return blocked
    if client["public"] or not proven:
        return _fail("unauthorized_client")
    surface = data.get("surface") or "web"
    if surface not in SURFACES:
        return _fail("invalid_request")
    login = data.get("username") or data.get("email")
    user = auth.authenticate(c.s, login, data.get("password"))
    if not user:
        return _fail("invalid_grant")
    found = app_access(user, client["app"])
    if not found["allowed"]:
        return _fail("access_denied", 403)
    factor = _second_factor(c, user, data["mfa_code"]) if data.get("mfa_code") else None
    status = factor["status"] if factor else access.mfa_status(c.s, user, "", time.time())
    if not status["permitted"]:
        return _fail("mfa_required", 403)
    session, _ = auth.start_session(c.s, user["id"], ["pwd", "mfa"] if factor else ["pwd"])
    issued = _issue(c, client, session["sid"], surface, extra={
        "sid": session["sid"], "user": access.profile(c.s, user), "app": client["app"], "role": found["role"],
        "permissions": found["permissions"]})
    if not issued:
        return _fail("invalid_grant")
    _sign_in_alert(c, user)
    return issued


def _userinfo(c, authorization):
    bearer = re.fullmatch(r"Bearer +(\S+)", authorization, re.IGNORECASE)
    token = _verify(c.s, bearer[1], "access") if bearer else None
    resolved = token and _resolve(c, token["sid"], token["app"])
    if not resolved or resolved[1]["id"] != token["sub"]:
        return _fail("invalid_token", 401)
    return _claims(c, resolved, token.get("surface") or "web")


def app_session(s, base, authorization, clients=None):
    """Return the user and session behind a Blasto app's own access token, or None.

    QR sign-in accepts one from any built-in app. app_caller accepts Forge's for its work requests.

    Keep in sync with qrAppToken in cloudflare/blasto/auth.blasto.
    """
    if not authorization.startswith("Bearer "):
        return None
    token = _verify(s, authorization[7:], "access")
    if not token or token["azp"] not in (clients or BUILTIN):
        return None
    found = _resolve(Context(s, base.rstrip("/"), "en", False, None, None, "", ""), token["sid"], token["app"])
    return (found[1], found[0]) if found and found[1]["id"] == token["sub"] else None


# The work requests Forge sends to Core. Keep in sync with forgeRoute in cloudflare/blasto/auth.blasto.
def _forge_route(method, path):
    match (method, *path.split("/")):
        case ("GET", "", "api", "ai", "models") | ("POST", "", "api", "tasks", "submit"):
            return True
        case ("GET" | "POST", "", "api", "github", "repos"):
            return True
        case ("POST", "", "api", "connectors", "oauth", "github", "start"):
            return True  # Finishing the connection needs a browser session.
        case ("GET", "", "api", "github", "app"):
            return True
        case ("GET", "", "api", "jobs", job) | ("POST", "", "api", "jobs", job, "append"):
            return bool(job)
    return False


def app_caller(s, method, path, authorization):
    """Return the caller behind Forge's own access token on one of its work requests, or None.

    The user's permissions still apply. _resolve has already applied the MFA policy to the app's session.
    Keep in sync with forgeToken in cloudflare/blasto/auth.blasto.
    """
    if not _forge_route(method, path):
        return None
    found = app_session(s, "", authorization, ("quick-desktop",))
    return access.Caller(found[0], "app") if found else None


# The requests Blasto Vibe sends to Core for its Coding page. A star is one ID.
# Keep in sync with vibeRoutes in cloudflare/blasto/auth.blasto.
_VIBE_ROUTES = [re.compile(route.replace("*", "[^/]+").replace(" ", " /api/")) for route in (
    "GET projects", "POST projects", "PUT projects/*", "GET state", "POST control", "POST tasks/submit", "GET jobs/*",
    "POST jobs/*/pause", "POST jobs/*/resume", "POST jobs/*/stop", "POST jobs/*/delete", "POST jobs/*/answer",
    "POST jobs/*/append", "POST review", "GET connections", "GET ai/models", "GET profile/chat",
    "GET github/repos", "POST github/repos", "GET github/files", "GET github/pulls", "POST github/pulls/link",
    "POST github/pulls/merge", "POST nodes/tokens", "POST nodes/model-server", "POST nodes/container",
    "POST nodes/*/revoke", "POST nodes/*/pause", "POST nodes/*/resume", "POST nodes/*/delete", "DELETE nodes/*",
    "POST workers/*/recover", "GET browser/sessions", "GET browser/sessions/*/stream", "POST browser/sessions/*/control",
    "POST browser/sessions/*/action", "GET workspaces", "DELETE workspaces/*", "GET v1/schedules", "POST v1/schedules",
    "PATCH v1/schedules/*", "DELETE v1/schedules/*", "GET v1/schedules/*/runs", "POST v1/schedules/*/pause",
    "POST v1/schedules/*/resume", "POST v1/schedules/*/run", "GET trust/kill-switch", "POST trust/kill-switch/pause",
    "POST trust/kill-switch/resume", "POST trust/approvals/*/approve", "POST trust/approvals/*/deny")]


def _vibe_route(method, path):
    return len(path) <= 1000 and any(route.fullmatch(f"{method} {path}") for route in _VIBE_ROUTES)


def client_caller(s, method, path, authorization, sid):
    """Return the person behind an app's own request and the app's ID, or None.

    Any app may ask the AI route, which decides itself what it answers. Blasto Vibe may also use the routes of its
    Coding page. The app proves its client secret and names a live session. _resolve checks the user, their role in
    that app and the MFA policy, as it does for introspection. The user's permissions still apply.
    Keep in sync with clientCaller in cloudflare/blasto/auth.blasto.
    """
    ai, vibe = (method, path) == ("POST", "/api/v1/ai/route"), _vibe_route(method, path)
    if not sid or not (ai or vibe) or not re.match(r"Basic ", authorization, re.IGNORECASE):
        return None
    c = Context(s, "", "en", False, None, None, "", "")
    client, proven = _calling_client(c, authorization, {}) or (None, False)
    found = _resolve(c, sid, client["app"]) if proven and client and (ai or client["app"] == "vibe") else None
    return (access.Caller(found[1], "app"), client["app"]) if found else None


def _introspect(c, authorization, data):
    client, proven = _calling_client(c, authorization, data) or (None, False)
    if not proven:
        return _fail("invalid_client", 401)
    value = data.get("token", "")
    token = _verify(c.s, value, "access") if "." in value else None
    app = data.get("app") or (client or {}).get("app") or (token or {}).get("app") or "core"
    resolved = None if "." in value and not token else _resolve(c, token["sid"] if token else value, app)
    if not resolved or token and token["sub"] != resolved[1]["id"]:
        return {"active": False}
    who = access.profile(c.s, resolved[1])
    times = ({"client_id": token["azp"], "iss": token["iss"], "iat": token["iat"], "exp": token["exp"]} if token
             else {"exp": int(resolved[0]["expires"])})
    return {"active": True, **_claims(c, resolved, (token or {}).get("surface") or "web"), "username": who["username"],
            "email": who["email"], "display_name": who["display_name"], **times}


def _revoke(c, data):
    value = data.get("token", "")
    if "." in value:
        sid = (_verify(c.s, value, "access", stale=True) or {}).get("sid")
    else:
        sid = _live(c.s, "idp_refresh").get(sso.digest(value), {}).get("sid", value)
    auth.end_sessions(c.s, lambda item: item["sid"] == sid)
    return {"ok": True}


def _logout(c, method, data, origin):
    post, uri = method == "POST", data.get("post_logout_redirect_uri")
    # Another site may send people here with a link, but may not post with their cookie.
    trusted = not post or origin == c.base
    hint = (_verify(c.s, data["id_token_hint"], "id", stale=True) or {}).get("sid") if data.get("id_token_hint") else None
    value = auth.session_cookie(c.cookies) if trusted else ""
    parent = sso.digest(value) if value.startswith("sso.") else None
    ending = {data.get("sid"), hint, c.session["sid"] if trusted and c.session else None}
    auth.end_sessions(c.s, lambda item: item["sid"] in ending or parent and item.get("sso") == parent)
    if parent:
        c.s.get("sso_sessions", {}).pop(parent, None)
    cleared = [auth.cookie(auth.SESSION_COOKIE, "", 0), auth.cookie(access.MFA_COOKIE, "", 0)] if trusted else ""
    if post and not isinstance(data, Form):
        return 200, {"ok": True}, cleared
    if any(registered(client["post_logout_redirect_uris"], uri) for client in clients(c.s).values()):
        return 302, _target(uri, {"state": data.get("state")}), cleared
    local = isinstance(uri, str) and uri.startswith(c.base + "/") and re.fullmatch(r"[\x21-\x7e]+", uri)
    return 302, uri if local else c.base + "/", cleared


def _configuration(c):
    base = issuer(c.base)
    return {
        "issuer": base, "authorization_endpoint": base + "/authorize", "token_endpoint": base + "/token",
        "userinfo_endpoint": base + "/userinfo", "jwks_uri": base + JWKS, "introspection_endpoint": base + "/introspect",
        "revocation_endpoint": base + "/revoke", "end_session_endpoint": base + "/logout",
        "response_types_supported": ["code"], "response_modes_supported": ["query"], "subject_types_supported": ["public"],
        "grant_types_supported": ["authorization_code", "refresh_token", "password"],
        "code_challenge_methods_supported": ["S256"], "id_token_signing_alg_values_supported": ["RS256"],
        "scopes_supported": ["openid", "profile", "email", "offline_access"],
        "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "none"],
        "prompt_values_supported": ["none", "login"], "backchannel_logout_supported": True,
        "backchannel_logout_session_supported": True,
    }


def parse_form(text):
    """Return the fields of a query or form. A repeated parameter is ambiguous, so it is refused."""
    pairs = parse_qsl(text, keep_blank_values=True)
    fields = Form(pairs)
    check(len(fields) == len(pairs))
    return fields


def route(s, method, path, query, base, cookies, authorization, origin, data, *, service, session, caller, mfa, lang,
          ip="", scope="core"):
    if method not in ROUTES[path]:
        return _fail("invalid_request", 405)
    c = Context(s, base.rstrip("/"), resolve_language(lang), service, session, caller, cookies, mfa, ip, scope)
    try:
        if path == CONFIGURATION:
            return _configuration(c)
        if path == JWKS:
            key = _signing_key(s)
            return {"keys": [{**key["publicJwk"], "kid": key["kid"], "use": "sig", "alg": "RS256"}]}
        if path == "/userinfo":
            return _userinfo(c, authorization)
        if path == "/authorize" and method == "POST" and origin != c.base:
            return _fail("invalid_request", 403)
        data = data if method == "POST" else parse_form(query)
        check(all(isinstance(value, str) for value in data.values()))
        if path == "/authorize":
            return _authorize(c, method, data)
        if path == "/token":
            return _token(c, authorization, data)
        if path == "/introspect":
            return _introspect(c, authorization, data)
        return _revoke(c, data) if path == "/revoke" else _logout(c, method, data, origin)
    except (ValueError, KeyError, TypeError, AttributeError):
        return _fail("invalid_request")


def manage(s, caller, method, path, data, session):
    """Client and session management for callers that authorize() let through."""
    kind, key = (path.split("/")[4:] + [None])[:2]
    missing = 404, {"error": "Not found"}, ""
    if kind == "sessions":
        users, found = access.users_of(s), {sso.digest(sid): item for sid, item in auth.sessions(s).items()
                                            if auth.live_session(s, sid)}
        if method == "GET" and not key:
            fields = ("user_id", "auth_time", "expires", "amr")
            return {"sessions": sorted((
                {"id": k, **{f: v[f] for f in fields}, "username": users[v["user_id"]]["username"],
                 "email": users[v["user_id"]]["email"], "current": bool(session and session["sid"] == v["sid"])}
                for k, v in found.items()), key=lambda item: -item["auth_time"])}
        sid = next((v["sid"] for k, v in found.items() if key in (k, v["sid"])), None)
        if method != "DELETE" or not sid:
            return missing
        auth.end_sessions(s, lambda item: item["sid"] == sid)
        return {"ok": True}
    preset, saved = _configured(), s.get("idp_clients", {})
    known = {**preset, **saved}

    def view(client):
        return {**{k: v for k, v in client.items() if k != "secret_hash"}, "has_secret": "secret_hash" in client,
                "configured": client["client_id"] in preset, "builtin": client is BUILTIN.get(client["client_id"])}

    def guard(app):
        if app == "admin" and caller.user["core_role"] != "owner":
            raise Refused("Only an owner can change this client")

    if method == "GET" and not key:
        return {"clients": [view(client) for client in {**BUILTIN, **known}.values()]}
    if method == "POST" and not key:
        rotate, name = data.get("rotate_secret", False), data.get("client_id")
        check(isinstance(name, str) and type(rotate) is bool, "invalid client ID")
        old = known.get(name, {})  # a built-in client is replaced as a whole, never merged
        fields = ("client_id", "app", "name", "redirect_uris", "post_logout_redirect_uris", "backchannel_logout_uri",
                  "public", "client_secret")
        client = {**old, **{k: data[k] for k in fields if k in data}}
        if client.get("public"):
            client.pop("secret_hash", None)
        elif "client_secret" not in client and (rotate or not client.get("secret_hash")):
            client["client_secret"] = sso.random()
        guard(old.get("app"))
        guard(client.get("app"))
        made = _client(client)
        s["idp_clients"] = {**saved, name: made}
        return {**view(made), **({"client_secret": client["client_secret"]} if "client_secret" in client else {})}
    if method == "DELETE" and key in known:
        guard(known[key]["app"])
        if key not in saved:
            raise Refused("This client is set in SSO_APP_CLIENTS", 409)
        s["idp_clients"] = {k: v for k, v in saved.items() if k != key}
        return {"ok": True}
    if method == "DELETE" and key in BUILTIN:
        raise Refused("This client is built in to Core", 409)
    return missing


def notify_logout(s, base, ended):
    """Tell every registered app that these sessions ended. Best effort: apps also check them with Core."""
    from .fleet import NoRedirect
    for client in clients(s).values():
        for item in ended if client["backchannel_logout_uri"] else ():
            now = int(time.time())
            token = _sign(s, {"iss": issuer(base), "sub": item["user_id"], "aud": client["client_id"],
                              "azp": client["client_id"], "sid": item["sid"], "jti": sso.random(), "iat": now,
                              "exp": now + 120, "events": {sso.EVENT: {}}}, "logout+jwt")
            try:
                request = urllib.request.Request(client["backchannel_logout_uri"], urlencode({"logout_token": token}).encode())
                urllib.request.build_opener(NoRedirect).open(request, timeout=5).close()
            except Exception:
                pass  # the app is unreachable or refused it
