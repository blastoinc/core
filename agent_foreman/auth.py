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
from urllib.parse import parse_qs, urlencode


def configured():
    return all(os.getenv(k) for k in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "ALLOWED_GITHUB_USERS"))


def allowed(login):
    return bool(login) and login.lower() in {
        name.strip().lower() for name in os.getenv("ALLOWED_GITHUB_USERS", "").split(",")
    }


def sign_session(login, expires=None):
    key = os.getenv("SESSION_SECRET") or os.getenv("FOREMAN_API_TOKEN")
    if not key:
        raise ValueError("missing signing secret")
    value = f"{login}.{int(time.time() + 86400) if expires is None else expires}"
    return value + "." + hmac.digest(key.encode(), value.encode(), "sha256").hex()


def verify_session(value):
    try:
        login, expires, _ = value.split(".")
        if configured() and allowed(login) and int(expires) > time.time():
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


def browser(s, method, path, query, base, cookies, privileged, login):
    from .fleet import Denied, request_json

    get = method == "GET"
    if get and path == "/api/auth/me":
        return {"authenticated": privileged, "login": login}
    if method == "POST" and path == "/auth/logout":
        return 200, {"ok": True}, cookie("foreman", "", 0)
    github = path.startswith("/auth/github/")
    prefix = "/auth/github/" if github else "/api/openrouter/oauth/"
    if github and not configured():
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
    callback = base.rstrip("/") + prefix + "callback"
    flow = "gh_flow" if github else "or_flow"
    if path == prefix + ("login" if github else "start"):
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
        s[flow] = {"state": state, "verifier": verifier, "expires": time.time() + 600}
        if github:
            target = "https://github.com/login/oauth/authorize?" + urlencode(dict(
                client_id=os.environ["GITHUB_CLIENT_ID"], scope="repo", state=state, redirect_uri=callback,
            ))
        else:
            target = "https://openrouter.ai/auth?" + urlencode(dict(
                callback_url=callback + "?state=" + state, code_challenge=challenge(verifier),
                code_challenge_method="S256",
            ))
        header = cookie(flow, state, 600)
        if "json" in parse_qs(query, keep_blank_values=True):
            return 200, {"url": target}, header
        return 302, target, header
    params = parse_qs(query)
    pending = s.get(flow)
    if (path != prefix + "callback" or not pending or pending["expires"] <= time.time()
            or params.get("state") != [pending["state"]] or read_cookie(cookies, flow) != pending["state"]):
        return 403, {}, ""
    del s[flow]
    code = params["code"][0]
    if github:
        token = exchange("https://github.com/login/oauth/access_token", dict(
            client_id=os.environ["GITHUB_CLIENT_ID"], client_secret=os.environ["GITHUB_CLIENT_SECRET"],
            code=code, redirect_uri=callback,
        ))["access_token"]
        user = request_json("https://api.github.com/user", token)["login"]
        if not allowed(user):
            return 403, {}, ""
        s.update(github=token, login=user, github_mode="oauth")
        return 302, "/", cookie("foreman", sign_session(user), 86400)
    key = exchange(OPENROUTER_KEYS, dict(
        code=code, code_verifier=pending["verifier"], code_challenge_method="S256",
    ))["key"]
    if not isinstance(key, str) or not key:
        raise ValueError()
    s["openrouter"] = key
    return 302, "/#settings", cookie(flow, "", 0)
