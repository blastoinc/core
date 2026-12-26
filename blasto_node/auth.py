"""Browser authentication and server-side provider credentials."""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import urllib.request
from http.cookies import CookieError, SimpleCookie
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode

from . import connector_rules, environment
from .connections import CATALOG, broker_url, OAUTH_REASON, account_options, oauth_client, oauth_tokens
from .i18n import t
from .models import _check_name
from .rbac import Refused


SESSION_COOKIE = "blasto_core"


def session_cookie(cookies):
    return read_cookie(cookies, SESSION_COOKIE) or read_cookie(cookies, "foreman")


def mfa_header(headers):
    return headers.get("X-Blasto-MFA") or headers.get("X-Foreman-MFA", "")


def legacy_github():
    """An older deployment protected by GitHub sign-in through environment variables."""
    return all(os.getenv(k) for k in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "ALLOWED_GITHUB_USERS"))


def password_hash(password, salt):
    if not isinstance(password, str) or not password:
        raise ValueError()
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 210000).hex()


SESSION_S = 86400
APP_SESSION_S = 7 * SESSION_S  # after using an app


def sessions(s):
    """Return the live sign-in sessions by ID. Every app session belongs to one, so ending it signs the user out."""
    now = time.time()
    return {k: v for k, v in s.get("idp_sessions", {}).items() if v["expires"] > now and not v.get("revoked")}


def live_session(s, sid):
    """Return the session with this ID, if it is still good and its user is active."""
    from .access import users_of

    found = sessions(s).get(sid) if isinstance(sid, str) else None
    if not found or not (users_of(s).get(found["user_id"]) or {}).get("active"):
        return None
    parent = s.get("sso_sessions", {}).get(found["sso"]) if found.get("sso") else None
    return None if found.get("sso") and not (parent and parent["expires"] > time.time()) else found


def cookie_session(s, cookies):
    """Return the session of a "<sid>.<expires>.<signature>" cookie."""
    owner, value = s.get("owner"), session_cookie(cookies)
    sid, _, rest = value.partition(".")
    expires = rest.partition(".")[0]
    if not owner or value.count(".") != 2 or not re.fullmatch(r"[0-9]{1,12}", expires) or int(expires) <= time.time():
        return None
    signed = hmac.compare_digest(value.encode(), sign_session(owner, sid + "." + expires).encode())
    return live_session(s, sid) if signed else None


def _session_life(s, sid, kept, app, holder, broker):
    """Return when a session ends and its new browser cookie, which is empty if there is none to send."""
    now = int(time.time())
    expires = max(int(kept), now + (APP_SESSION_S if app else SESSION_S))
    # Never give the cookie to an app's server that redeems a code or refresh token.
    # A session from the identity broker keeps the broker cookie, which ends with the broker session.
    if not holder or broker:
        return expires, ""
    return expires, cookie(SESSION_COOKIE, sign_session(s["owner"], f"{sid}.{expires}"), expires - now)


def extend_session(s, sid, holder):
    """Extend a live session for app use. Return a new cookie if this browser holds the session and needs one, or ""."""
    found = sessions(s)[sid]
    expires, renewed = _session_life(s, sid, found["expires"], True, holder, bool(found.get("sso")))
    s["idp_sessions"][sid] = {**found, "expires": expires}
    return renewed


def start_session(s, user_id, amr, old=None, sso=None):
    """Start a session and return it with its cookie. The same user signing in again keeps the old session."""
    kept = old if old and old["user_id"] == user_id else None
    if old and not kept:
        end_sessions(s, lambda item: item["sid"] == old["sid"])
    sid = kept["sid"] if kept else secrets.token_urlsafe(32)
    expires, started = _session_life(s, sid, kept["expires"] if kept else 0, False, True, bool(sso))
    found = {"sid": sid, "user_id": user_id, "auth_time": int(time.time()), "expires": expires,
             "amr": amr, **({"sso": sso} if sso else {})}
    s["idp_sessions"] = {**sessions(s), sid: found}
    return found, started


def end_sessions(s, match):
    """End the matching sessions with everything issued from them. Apps are told after the fleet lock is released."""
    live = sessions(s)
    ended = {k: v for k, v in live.items() if match(v)}
    if not ended:
        return
    parents = {v.get("sso") for v in ended.values()}
    s["idp_sessions"] = {k: v for k, v in live.items() if k not in ended}
    for name in ("idp_codes", "idp_refresh"):
        s[name] = {k: v for k, v in s.get(name, {}).items() if v["sid"] not in ended}
    if "sso_sessions" in s:
        s["sso_sessions"] = {k: v for k, v in s["sso_sessions"].items() if k not in parents}
    s.setdefault("_logout", []).extend(ended.values())


def credentials(password):
    """Return the stored fields for a new user password. None removes it."""
    if password is None:
        return {"password": None, "salt": None}
    if not isinstance(password, str) or not 8 <= len(password) <= 1024:
        raise ValueError("use 8 to 1024 characters")
    salt = secrets.token_hex(16)
    return {"password": password_hash(password, salt), "salt": salt}


def authenticate(s, login, password):
    """Return the active user with this username or email and password. The sign-in owner wins a tie."""
    from .access import users_of

    owner = s.get("owner")
    if not owner or not isinstance(login, str) or not login.strip() or not isinstance(password, str) or not password:
        return None
    name, users = login.strip().lower(), users_of(s)

    def named(user):
        return name in ((user.get(field) or "").strip().lower() for field in ("username", "email"))

    # The owner user record can hold a different email from the recovery email. Password reset accepts both.
    if named(owner) or named(users["owner"]):
        user, saved = users["owner"], owner
    else:
        user = saved = next((u for u in users.values() if u["id"] != "owner" and u["active"] and u.get("password")
                             and u.get("salt") and named(u)), None)
    # Unknown names cost the same as wrong passwords.
    hashed = password_hash(password, saved["salt"] if saved else secrets.token_hex(16))
    return user if saved and hmac.compare_digest(hashed, saved["password"]) else None


def sign_session(owner, expires=None):
    value = str(int(time.time() + 86400) if expires is None else expires)
    return value + "." + hmac.digest(bytes.fromhex(owner["key"]), value.encode(), "sha256").hex()


_jwks = {}


def decode(value):
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def access_login(config, assertion):
    from .fleet import NoRedirect
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    try:
        header, payload, signature = assertion.split(".")
        info, claims = json.loads(decode(header)), json.loads(decode(payload))
        issuer = "https://" + config["domain"]
        now = time.time()
        aud = claims["aud"]
        if (not info.get("kid") or info["alg"] != "RS256" or claims["iss"] != issuer or
                config["aud"] not in (aud if isinstance(aud, list) else [aud]) or
                type(claims.get("nbf", 0)) not in (int, float) or type(claims["exp"]) not in (int, float) or
                not 0 <= claims.get("nbf", 0) <= now < claims["exp"] < float("inf") or
                claims["email"].lower() != config["email"].lower()):
            return False
        expires, keys = _jwks.get(issuer, (0, []))
        if expires <= now:
            with urllib.request.build_opener(NoRedirect).open(issuer + "/cdn-cgi/access/certs", timeout=5) as res:
                keys = json.load(res)["keys"]
            _jwks[issuer] = now + 300, keys
        jwk = next(k for k in keys if k["kid"] == info["kid"] and k["kty"] == "RSA")
        key = rsa.RSAPublicNumbers(*(int.from_bytes(decode(jwk[k]), "big") for k in ("e", "n"))).public_key()
        key.verify(decode(signature), (header + "." + payload).encode(), padding.PKCS1v15(), hashes.SHA256())
        return True
    except Exception:
        return False


def signed_in(owner, cookies, assertion):
    if not owner:
        return False
    value = session_cookie(cookies)
    expires = value.partition(".")[0]
    if (expires.isascii() and expires.isdigit() and len(expires) <= 12 and int(expires) > time.time()
            and hmac.compare_digest(value.encode(), sign_session(owner, expires).encode())):
        return True
    return bool(assertion and owner.get("access") and access_login(owner["access"], assertion))


def providers(data, owner):
    github, access = data.get("github"), data.get("access")
    if github is not None:
        secret = github.get("secret") or (owner.get("github") or {}).get("secret")
        github = dict(id=github["id"].strip(), secret=secret.strip(), user=github["user"].strip())
        if not all(github.values()):
            raise ValueError()
    if access is not None:
        access = {k: access[k].strip() for k in ("domain", "aud", "email")}
        access["domain"] = access["domain"].lower()
        if not all(access.values()) or not re.fullmatch(
                r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com", access["domain"]):
            raise ValueError()
    return dict(github=github, access=access)


def account(s, method, path, data, signed, privileged, lang="en", current=None):
    from .fleet import Denied, digest
    from .email_service import address, issue, queue
    from .signup import failure as signup_failure, redeem

    owner = s.get("owner")
    if method == "GET" and path == "/api/auth/settings" and signed:
        gh = owner["github"]
        return dict(username=owner["username"], github=gh and dict(id=gh["id"], user=gh["user"]),
                    access=owner["access"], token=bool(owner.get("token")))
    if method != "POST":
        raise Denied()
    if path == "/auth/logout":
        if current:
            end_sessions(s, lambda item: item["sid"] == current["sid"])
        return 200, {"ok": True}, cookie(SESSION_COOKIE, "", 0)
    if path == "/auth/setup":
        if owner:
            return 409, {}, ""
        admin = environment.api_token()
        if not admin and legacy_github():
            raise Denied()  # previously GitHub-protected deployment: set CORE_API_TOKEN to claim it
        if admin and not hmac.compare_digest(admin.encode(), str(data.get("setup_token", "")).encode()):
            raise Denied()
        raw = data.get("invite_code") or data.get("inviteCode")
        code = raw.strip().upper() if isinstance(raw, str) else ""
        if not code:
            return (*signup_failure(400, "INVITE_REQUIRED", lang, "signup_required"), "")
        owner = providers(data, {})
    elif path == "/auth/login":
        user = authenticate(s, data.get("username") or data.get("email"), data.get("password"))
        if not user:
            raise Denied()
        if user["id"] == "owner":
            queue(s, "security_alert", "New password login to Blasto Core.")
        return 200, {}, start_session(s, user["id"], ["pwd"], current)[1]
    elif not signed:
        raise Denied()
    elif path == "/api/auth/providers":
        owner.update(providers(data, owner))
        s.pop("gh_flow", None)
        return {"ok": True}
    elif path == "/api/auth/token":
        token = None if data.get("revoke") else secrets.token_urlsafe(32)
        owner["token"] = digest(token) if token else None
        return {"token": token}
    elif path != "/api/auth/password" or not hmac.compare_digest(
            password_hash(data["current"], owner["salt"]), owner["password"]):
        return 403, {}, ""
    username = data["username"].strip()
    if not username:
        raise ValueError()
    salt = secrets.token_hex(16)
    owner.update(username=username, salt=salt, password=password_hash(data["password"], salt), key=secrets.token_hex(32))
    if path == "/auth/setup":
        email = address(data.get("email")) or address(username) or address((owner["access"] or {}).get("email"))
        if error := redeem(code, username, email, lang):
            return (*error, "")
        s["owner"] = owner
        from .access import backfill_owner_apps
        backfill_owner_apps(s)
        if email:
            owner["email"] = email
            queue(s, "welcome_signup", "Your workspace is ready. Open Settings to finish setup.")
            issue(s, "email_verification")
    else:
        if not owner.get("email") and address(data.get("email")):
            owner["email"] = address(data["email"])
            issue(s, "email_verification")
        owner.pop("password_reset", None)
        # The new key already voids every cookie. This also ends the app sessions behind them.
        end_sessions(s, lambda _: True)
        queue(s, "security_alert", "Your Blasto Core password changed.")
    s.pop("gh_flow", None)
    return 200, {}, cookie(SESSION_COOKIE, sign_session(owner), 86400)


def challenge(verifier):
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


def cookie(name, value, age):
    return f"{name}={value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={age}"


def read_cookie(header, name):
    try:
        item = SimpleCookie(header).get(name)
    except CookieError:
        return ""
    return item.value if item else ""


def exchange(url, data, *, form=False, basic=None, headers=None):
    from .fleet import NoRedirect

    mime = "application/x-www-form-urlencoded" if form else "application/json"
    body = urlencode(data) if form else json.dumps(data)
    req = urllib.request.Request(url, body.encode(), {"Accept": "application/json", "Content-Type": mime})
    for name, value in (headers or {}).items():
        req.add_unredirected_header(name, value)
    if basic:
        req.add_unredirected_header("Authorization", "Basic " + base64.b64encode(basic.encode()).decode())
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
    code = (params.get("code") or [None])[0]
    return pending, None if params.get("error") or not code else code


def browser(s, method, path, query, base, cookies, privileged, signed, data, lang="en", current=None):
    from .fleet import Denied, request_json

    get = method == "GET"
    base = base.rstrip("/")
    if path.startswith("/api/auth/") or path in ("/auth/setup", "/auth/login", "/auth/logout"):
        return account(s, method, path, data, signed, privileged, lang, current)
    client = s.get("owner", {}).get("github")
    github = path.startswith("/auth/github/")
    prefix = "/auth/github/" if github else "/api/openrouter/oauth/"
    if github and not client:
        raise Denied()
    if not github and not privileged:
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
            state, header = begin(s, flow)
            target = "https://github.com/login/oauth/authorize?" + urlencode(dict(
                client_id=client["id"], state=state, redirect_uri=callback))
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
        return (302, "/?oauth=error", "") if github else (403, {}, "")
    pending, code = done
    if not code:
        return (302, "/?oauth=error", cookie(flow, "", 0)) if github else (302, "/?oauth=connect#settings", cookie(flow, "", 0))
    if github:
        client_id, client_secret = client["id"], client["secret"]
        token = exchange("https://github.com/login/oauth/access_token", dict(
            client_id=client_id, client_secret=client_secret, code=code, redirect_uri=callback,
        ))["access_token"]
        profile = request_json("https://api.github.com/user", token)
        user = profile["login"]
        if user.lower() != client["user"].lower():
            return 302, "/?oauth=error", ""
        from .email_service import queue
        queue(s, "security_alert", "New GitHub login to Blasto Core.")
        return 302, "/", start_session(s, "owner", ["fed"], current)[1]
    key = exchange(OPENROUTER_KEYS, dict(
        code=code, code_verifier=pending["verifier"], code_challenge_method="S256",
    ))["key"]
    if not isinstance(key, str) or not key:
        raise ValueError()
    s["openrouter"] = key
    return 302, "/#settings", cookie(flow, "", 0)


def device_client():
    """The public client ID for signing in to GitHub with a code. It has no secret, so an installation can use the shipped one."""
    names = ("BLASTO_OAUTH_GITHUB_DEVICE_CLIENT_ID", "", "BLASTO_OAUTH_GITHUB_CLIENT_ID",
             "FOREMAN_OAUTH_GITHUB_CLIENT_ID", "GITHUB_CLIENT_ID")
    shipped = CATALOG["github"]["oauth"]["device_client_id"]
    found = [os.getenv(name, "") if name else shipped for name in names]
    return next((value.strip() for value in found if value.strip()), None)


def device_request(url, data):
    """Return the HTTP status and the reply. Status 0 means that the service did not answer."""
    try:
        status, reply = 200, exchange(url, data)
    except HTTPError as exc:
        status = exc.code
        try:
            reply = json.loads(exc.read())
        except (OSError, ValueError):
            reply = {}
    except (OSError, ValueError):
        return 0, {}
    return status, reply if isinstance(reply, dict) else {}


def connection_device(s, store, poll, data, owner_user_id="owner", lang=None):
    """Sign in to GitHub with a code. No callback address or secret is needed, so it works on every installation."""
    from .fleet import request_json

    if owner_user_id != "owner":
        s = s.setdefault("connection_flows", {}).setdefault(owner_user_id, {})
    flow, client, oauth = "device_github", device_client(), CATALOG["github"]["oauth"]

    unavailable = 409, {"error": t("github_device_unavailable", lang), "code": "device_unavailable"}, ""
    if not client:
        return unavailable
    saved, stamp = s.get(flow) or {}, time.time()
    plan = connector_rules.device_step(dict(
        action="poll" if poll else "start", same_app=saved.get("client") == client, left=saved.get("expires", 0) - stamp,
        code="code" in saved, result="result" in saved, due=saved.get("next", 0) - stamp, interval=saved.get("interval", 0)))
    if not poll:
        options = account_options(data, "GitHub")
        options["named"] = bool(str(data.get("account_label", data.get("label", ""))).strip())
        if plan["step"] == "new":
            status, reply = device_request(oauth["device"], dict(client_id=client, scope=oauth["scope"]))
            code = reply.get("device_code")
            start = connector_rules.device_start(reply | dict(
                status=status, device_code=isinstance(code, str) and bool(code.strip()), page=oauth["device_page"]))
            if start["reason"] == "busy":
                raise Refused(t("github_device_busy", lang), 503, code="device_busy")
            if not start["ok"]:
                return unavailable
            saved = s[flow] = dict(
                code=store.seal(code), client=client, options=options, user_code=reply["user_code"],
                verification_uri=reply["verification_uri"], interval=start["interval"],
                expires=stamp + start["expires_in"], next=stamp + start["interval"])
        return dict(user_code=saved["user_code"], verification_uri=saved["verification_uri"],
                    expires_in=int(saved["expires"] - stamp), interval=saved["interval"])
    if plan["step"] == "expired":
        return {"status": "expired"}
    if plan["step"] == "result":
        return saved["result"]
    if plan["step"] == "wait":
        return dict(status="pending", interval=saved["interval"])
    status, reply = device_request(oauth["token"], dict(
        client_id=client, device_code=store.unseal(saved["code"]), grant_type="urn:ietf:params:oauth:grant-type:device_code"))
    token = reply.get("access_token")
    answer = connector_rules.device_poll(status, reply.get("error"), isinstance(token, str) and bool(token.strip()),
                                         saved["interval"])
    if answer["status"] == "pending":
        saved.update(interval=answer["interval"], next=time.time() + answer["interval"])
        return answer
    if answer["status"] != "connected":
        del s[flow]
        return unavailable if answer["status"] == "unavailable" else {"status": answer["status"]}
    # GitHub gives the token once. Keep it even when the name of the account cannot be read.
    try:
        user = request_json("https://api.github.com/user", token)
        login, number = user["login"], user["id"]
    except (OSError, ValueError, KeyError, TypeError):
        login = number = None
    label = login if isinstance(login, str) and len(login) <= 100 and login.isprintable() else ""
    person = str(number) if type(number) is int else ""
    options = dict(saved["options"])
    if not options.pop("named") and label:
        options["account_label"] = label
    account = store.sign_in("github", person, options, {oauth["env_var"]: token}, oauth_tokens(reply), owner_user_id)
    result = {"status": "connected", "account": account}
    s[flow] = dict(client=client, expires=saved["expires"], result=result)
    return result


def connection_oauth(s, store, provider, action, method, data, query, cookies, privileged, owner_user_id="owner"):
    """Start with an administrator POST. Bind the callback to that browser and provider."""
    from .fleet import Denied

    start = method == "POST" and action == "start"
    if not (start and privileged or method == "GET" and action == "callback"):
        raise Denied()
    client_info = oauth_client(provider, s.get("gh_app"))
    if not client_info:
        return 400, {"error": OAUTH_REASON}, ""
    client_id, secret, callback = client_info
    spec = CATALOG[provider]
    oauth = spec["oauth"]
    style = oauth.get("style")
    flow = "connection_" + provider
    if not start and not privileged:
        # Locate the initiating tenant, then let finish validate and consume the state.
        state = read_cookie(cookies, flow)
        for uid, flows in s.get("connection_flows", {}).items():
            if flows.get(flow, {}).get("state") == state:
                owner_user_id = uid
                break
    if owner_user_id != "owner":
        s = s.setdefault("connection_flows", {}).setdefault(owner_user_id, {})
    if start:
        params = dict(client_id=client_id, response_type="code", redirect_uri=callback)
        if oauth["scope"]:
            params["scope"] = oauth["scope"]
        if provider == "gcp":
            params.update(access_type="offline", prompt="consent")  # ask Google for a refresh token
        if style == "basic":
            params["owner"] = "user"
        verifier = None
        if oauth.get("pkce"):
            verifier = secrets.token_urlsafe(48)
            params.update(code_challenge=challenge(verifier), code_challenge_method="S256")
        options = account_options(data, spec["display_name"])
        project = parse_qs(query).get("project", [data.get("project", "default")])[0]
        _check_name("project", project)
        params["state"], header = begin(s, flow, options=options, verifier=verifier, project=project)
        params.update(oauth.get("params", {}))
        if os.getenv("BLASTO_OAUTH_MODE") == "broker":
            params = dict(client_state=params["state"], return_url=callback,
                          code_challenge=params["code_challenge"], code_challenge_method="S256")
            return 200, {"url": broker_url() + "/start/" + provider + "?" + urlencode(params)}, header
        return 200, {"url": oauth["authorize"] + "?" + urlencode(params)}, header

    done = finish(s, flow, query, cookies)
    if not done:
        return 403, {}, ""
    pending, code = done
    if not code:
        project = pending.get("project", "default")
        target = "/?oauth=connect" if project == "default" else "/?" + urlencode({"project": project, "oauth": "connect"})
        return 302, target + "#settings", cookie(flow, "", 0)
    if os.getenv("BLASTO_OAUTH_MODE") == "broker":
        callback = broker_url() + "/callback/" + provider
    payload = dict(code=code, redirect_uri=callback, grant_type="authorization_code")
    if style not in ("basic", "basic_form"):
        payload.update(client_id=client_id, client_secret=secret)
    if pending["verifier"]:
        payload["code_verifier"] = pending["verifier"]
    clear = cookie(flow, "", 0)
    try:
        result = exchange(oauth["token"], payload, form=style not in ("json", "basic"),
                          basic=f"{client_id}:{secret}" if style in ("basic", "basic_form") else None)
        store.create(dict(provider=provider, auth_mode="oauth", **pending["options"],
                          env={oauth["env_var"]: result["access_token"]}, oauth=oauth_tokens(result)),
                     owner_user_id=owner_user_id)
    except (OSError, ValueError, KeyError, TypeError):
        # Persist consumption of state even when the upstream exchange fails.
        return 400, {"error": "Could not connect account"}, clear
    project = pending["project"]
    target = "/" if project == "default" else "/?" + urlencode({"project": project})
    return 302, target + "#settings", clear
