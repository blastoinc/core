"""Browser authentication and server-side provider credentials."""

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.request
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, quote, urlencode


def configured():
    return all(os.getenv(k) for k in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "ALLOWED_GITHUB_USERS"))


def client(s):
    """OAuth client ID and secret, from the environment or the app created during setup."""
    if configured():
        return os.environ["GITHUB_CLIENT_ID"], os.environ["GITHUB_CLIENT_SECRET"]
    app = (s or {}).get("gh_app")
    return (app["id"], app["secret"]) if app else None


def mode(s):
    """Which sign-in page to show, or None for an open standalone dashboard."""
    if configured():
        return "env"
    if client(s):
        return "ready"
    if os.getenv("FOREMAN_API_TOKEN"):
        # GitHub needs a stable public callback origin
        return "setup" if os.getenv("FOREMAN_PUBLIC_URL") else "token"
    return None


def allowed(login, s=None):
    names = os.getenv("ALLOWED_GITHUB_USERS", "").split(",")
    if not configured():
        names.extend((s or {}).get("gh_users", {}).values())
    return bool(login) and login.lower() in {name.strip().lower() for name in names}


def sign_session(login, expires=None):
    key = os.getenv("SESSION_SECRET") or os.getenv("FOREMAN_API_TOKEN")
    if not key:
        raise ValueError("missing signing secret")
    value = f"{login}.{int(time.time() + 86400) if expires is None else expires}"
    return value + "." + hmac.digest(key.encode(), value.encode(), "sha256").hex()


def verify_session(value, s=None):
    try:
        login, expires, _ = value.split(".")
        if client(s) and allowed(login, s) and int(expires) > time.time():
            if hmac.compare_digest(sign_session(login, expires), value):
                return login
    except (TypeError, ValueError):
        pass


def challenge(verifier):
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


def cookie(name, value, age):
    return f"{name}={value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={age}"


def read_cookie(header, name):
    item = SimpleCookie(header).get(name)
    return item.value if item else ""


def exchange(url, data):
    from .fleet import NoRedirect

    req = urllib.request.Request(url, json.dumps(data).encode(), {
        "Accept": "application/json", "Content-Type": "application/json",
    })
    with urllib.request.build_opener(NoRedirect).open(req, timeout=15) as response:
        return json.load(response)


OPENROUTER_KEYS = "https://openrouter.ai/api/v1/auth/keys"


def begin(s, flow, **extra):
    state = secrets.token_urlsafe(32)
    s[flow] = {"state": state, "expires": time.time() + 600, **extra}
    return state, cookie(flow, state, 600)


def finish(s, flow, query, cookies):
    """Consume a pending flow. Returns (pending, code), or None if the state does not match."""
    params, pending = parse_qs(query), s.get(flow)
    if (not pending or pending["expires"] <= time.time() or params.get("state") != [pending["state"]]
            or read_cookie(cookies, flow) != pending["state"]):
        return None
    del s[flow]
    return pending, params["code"][0]


def github_login(s, base, link=False):
    state, header = begin(s, "gh_flow", link=link)
    params = dict(client_id=client(s)[0], state=state, redirect_uri=base + "/auth/github/callback")
    if configured():
        params["scope"] = "repo"
    return "https://github.com/login/oauth/authorize?" + urlencode(params), header


def github_setup(s, base):
    """Link another account, or ask the browser to register a sign-in only GitHub App."""
    if client(s):
        target, header = github_login(s, base, link=True)
        return 200, {"url": target}, header
    if not os.getenv("FOREMAN_PUBLIC_URL"):
        raise ValueError("set FOREMAN_PUBLIC_URL")
    state, header = begin(s, "gh_setup")
    manifest = {
        "name": "agent-foreman-" + secrets.token_hex(4),
        "url": base,
        "hook_attributes": {"url": base + "/auth/github/hook", "active": False},
        "redirect_url": base + "/auth/github/app",
        "callback_urls": [base + "/auth/github/callback"],
        "public": True,  # lets teammates authorize it, access still requires linking
        "default_permissions": {},
        "default_events": [],
    }
    return 200, {"action": "https://github.com/settings/apps/new?state=" + state, "manifest": manifest}, header


def browser(s, method, path, query, base, cookies, privileged, login, bearer=False):
    from .fleet import Denied, request_json

    get = method == "GET"
    base = base.rstrip("/")
    if get and path == "/api/auth/me":
        return {"authenticated": privileged, "login": login, "sign_in": bool(mode(s))}
    if method == "POST" and path == "/auth/logout":
        return 200, {"ok": True}, cookie("foreman", "", 0)
    if method == "POST" and path in ("/auth/github/setup", "/auth/github/reset"):
        if not bearer:  # a browser session cannot add or remove administrators
            raise Denied()
        if configured():
            raise ValueError("GitHub sign-in is managed by environment variables")
        if path == "/auth/github/setup":
            return github_setup(s, base)
        for key in ("gh_app", "gh_users", "gh_setup", "gh_flow"):
            s.pop(key, None)
        return {"ok": True}
    if get and path == "/auth/github/app":
        done = None if configured() else finish(s, "gh_setup", query, cookies)
        if not done:
            return 403, {}, ""
        app = exchange(f"https://api.github.com/app-manifests/{quote(done[1], safe='')}/conversions", {})
        s["gh_app"] = {"id": app["client_id"], "secret": app["client_secret"]}
        return 302, *github_login(s, base, link=True)
    github = path.startswith("/auth/github/")
    prefix = "/auth/github/" if github else "/api/openrouter/oauth/"
    if github and not client(s):
        raise Denied()
    if not github and not privileged and path != prefix + "callback":
        raise Denied()
    if path == "/api/openrouter/status" and get:
        connected = bool(s.get("openrouter"))
        return {"connected": connected, "key_masked": "sk-or-****" if connected else None}
    if path == "/api/openrouter/disconnect" and method == "POST":
        s.pop("openrouter", None)
        s.pop("or_flow", None)
        return {"ok": True}
    if not get:
        raise Denied()
    callback = base + prefix + "callback"
    flow = "gh_flow" if github else "or_flow"
    if path == prefix + ("login" if github else "start"):
        if github:
            target, header = github_login(s, base)
        else:
            verifier = secrets.token_urlsafe(48)
            state, header = begin(s, flow, verifier=verifier)
            target = "https://openrouter.ai/auth?" + urlencode(dict(
                callback_url=callback + "?state=" + state, code_challenge=challenge(verifier),
                code_challenge_method="S256",
            ))
        if "json" in parse_qs(query, keep_blank_values=True):
            return 200, {"url": target}, header
        return 302, target, header
    done = finish(s, flow, query, cookies) if path == prefix + "callback" else None
    if not done:
        return 403, {}, ""
    pending, code = done
    if github:
        client_id, client_secret = client(s)
        token = exchange("https://github.com/login/oauth/access_token", dict(
            client_id=client_id, client_secret=client_secret, code=code, redirect_uri=callback,
        ))["access_token"]
        account = request_json("https://api.github.com/user", token)
        user = account["login"]
        if configured():
            if not allowed(user):
                return 403, {}, ""
            s.update(github=token, login=user, github_mode="oauth")
        else:
            # Match on the numeric ID: a released username can be claimed by someone else.
            users, key = s.setdefault("gh_users", {}), str(account["id"])
            if pending.get("link") or key in users:
                users[key] = user
            elif not allowed(user):  # only ALLOWED_GITHUB_USERS, not linked names
                return 302, "/#unlinked", cookie(flow, "", 0)
        return 302, "/", cookie("foreman", sign_session(user), 86400)
    key = exchange(OPENROUTER_KEYS, dict(
        code=code, code_verifier=pending["verifier"], code_challenge_method="S256",
    ))["key"]
    if not isinstance(key, str) or not key:
        raise ValueError()
    s["openrouter"] = key
    return 302, "/#settings", cookie(flow, "", 0)
