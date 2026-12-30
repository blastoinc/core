"""Who is calling, what they may do, and their second factor. Keep in sync with cloudflare/src/access.ts."""

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from urllib.parse import urlsplit

from . import mfa, tenants
from .auth import cookie, credentials, end_sessions, password_hash, read_cookie, start_session
from .human import now as timestamp
from .rbac import (APP_ROLES, OWNER_APP_ROLES, OWNER_ID, PERMISSIONS, Refused, app_access, app_grants,
                   change_new_user_defaults, delete_user, fill_owner_apps, has_permission, is_app, new_user_data,
                   new_user_defaults, persist_apps, permissions, require_permission, roles, save_user)

MFA_COOKIE = "blasto_core_mfa"
CHALLENGE_S, SESSION_S = 300, 43200
MAX_FAILURES, LOCK_S = 5, 300
THEMES = ("system", "light", "dark")
THEME_PATH = "/api/profile/theme"
CHAT_SEND_MODES = ("queue", "steer")
CHAT_PATH = "/api/profile/chat"
_PRIVATE = {"mfa", "token", "failures", "token_surface", "password", "salt"}
_METHOD_PRIVATE = {"secret", "public_key", "last_counter"}


def _digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def users_of(s):
    """Return users by ID. The account that signs in is always listed, as an active owner."""
    users = {k: dict(u) for k, u in s.get("users", {}).items()}
    name = (s.get("owner") or {}).get("username", OWNER_ID)
    users[OWNER_ID] = fill_owner_apps({
        "id": OWNER_ID, "email": None, "display_name": None, "projects": {}, "created_at": None, "updated_at": None,
        "mfa": [], **users.get(OWNER_ID, {}),
        "username": name, "core_role": "owner", "vibe_role": "admin", "active": True,
    })
    for key, user in list(users.items()):
        if key != OWNER_ID and user.get("core_role") == "owner":
            users[key] = fill_owner_apps(user)
    return users


def backfill_owner_apps(s):
    """Persist missing owner app roles so existing installs match a fresh bootstrap."""
    if not s.get("owner"):
        return
    stored, users = s.setdefault("users", {}), users_of(s)
    for key, user in users.items():
        if user.get("core_role") != "owner":
            continue
        before = (stored.get(key) or {}).get("apps") or {}
        if key not in stored or any(app not in before for app in OWNER_APP_ROLES):
            stored[key] = {**stored.get(key, {}), **user, "apps": persist_apps(user)}


def user_theme(s, uid):
    return s.get("user_preferences", {}).get(uid, {}).get("theme_preference", "system")


def user_chat_send_mode(s, uid):
    """What a message to a running Blasto Vibe task does when it names no mode of its own."""
    return s.get("user_preferences", {}).get(uid, {}).get("chat_send_mode", "queue")


def save_preference(s, uid, **values):
    saved = s.setdefault("user_preferences", {})
    saved[uid] = {**saved.get(uid, {}), **values}


def theme_cookie(theme, base):
    """Share the choice with every Blasto app on this domain. The page script reads it, so it is not HttpOnly."""
    url = urlsplit(base)
    host = url.hostname or ""
    shared = host == "blasto.dev" or host.endswith(".blasto.dev")
    return (f"blasto_theme_preference={theme}; Path=/; Max-Age=31536000; SameSite=Lax"
            + ("; Domain=.blasto.dev" if shared else "") + ("; Secure" if url.scheme == "https" else ""))


def public_method(method):
    return {k: v for k, v in method.items() if k not in _METHOD_PRIVATE}


def public_user(user):
    return {**{k: v for k, v in user.items() if k not in _PRIVATE}, "apps": app_grants(user),
            "has_token": bool(user.get("token")), "has_password": user["id"] == OWNER_ID or bool(user.get("password")),
            "mfa_methods": [public_method(m) for m in user["mfa"]]}


def profile(s, user):
    """Return who a user is and the role they have in each app they may open."""
    access = {app: app_access(user, app) for app in {**APP_ROLES, **(user.get("apps") or {})}}
    email = user["email"] or ((s.get("owner") or {}).get("email") if user["id"] == OWNER_ID else None)
    return {"id": user["id"], "username": user["username"], "email": email or None, "display_name": user["display_name"],
            "core_role": user["core_role"], "apps": {app: a["role"] for app, a in access.items() if a["allowed"]},
            "permissions": list(permissions(user)), "theme_preference": user_theme(s, user["id"])}


# Managers who are not owners may not hand out or take over access they do not have themselves.
def _effective(user, app):
    return app_access(user and {**user, "active": True}, app)


def _guard(caller, before, after):
    if caller["core_role"] == "owner":
        return
    if after["core_role"] == "owner" or _effective(before, "admin") != _effective(after, "admin"):
        raise Refused("Only an owner can change this access")
    held = {*permissions(caller), *_effective(before, "core")["permissions"]}
    if any(p in PERMISSIONS and p not in held for p in _effective(after, "core")["permissions"]):
        raise Refused("You cannot grant a permission you do not have")


def _protect(caller, target):
    if caller["core_role"] == "owner" or caller["id"] == target["id"]:
        return
    held = permissions(caller)
    if _effective(target, "admin")["allowed"] or any(
            p in PERMISSIONS and p not in held for p in _effective(target, "core")["permissions"]):
        raise Refused("Only an owner can change this user's credentials")


@dataclass
class Caller:
    user: dict
    kind: str  # service (installation bearer), session (browser or SSO), token (personal bearer) or app (app access token)


def identify(s, auth, service, session):
    """Return the caller, or None for workers and strangers."""
    backfill_owner_apps(s)
    users = users_of(s)
    if service or session:
        return Caller(users[OWNER_ID], "service" if service else "session")
    if auth.startswith("Bearer "):
        hashed = _digest(auth[7:])
        for user in users.values():
            if user.get("token") and hmac.compare_digest(user["token"], hashed) and user["active"]:
                return Caller(user, "token")
    return None


def session_caller(s, item):
    """Return the caller of a Core sign-in session, or None without one."""
    if not item:
        return None
    backfill_owner_apps(s)
    return Caller(users_of(s)[item["user_id"]], "session")


def mfa_status(s, user, token, now):
    """Apply the policy to a user and the MFA session token they sent."""
    found = s.get("mfa_sessions", {}).get(_digest(token)) if token else None
    live = found and found["user"] == user["id"] and found["expires"] > now
    method = next((m["id"] for m in user["mfa"] if live and m["id"] == found["method"]), None)
    return {**mfa.enforce_mfa_policy(user, mfa.resolve_policy(s.get("mfa_policy")), method), "verified": bool(method)}


def _needs(method, path, pid):
    """Return the project and permissions a request needs. Permissions are None for owner-only requests."""
    read = method == "GET"
    tasks = ("tasks:read", "project:read") if read else ("tasks:write", "project:write")
    match path.split("/")[2:]:
        case ["connectors", "shared"] if method in ("GET", "POST"):
            return pid, ("tasks:read" if read else "tasks:write",)
        case ["intake", "settings"]:
            return "default", ("settings:read" if read else "settings:write",)
        case ["intake", *_]:
            return "default", tasks
        case ["v1", "schedules", *_]:
            return pid, tasks[:1]  # Check each stored project inside the schedule route.
        case ["trust", *_]:
            return pid, ("fleet:manage",)
        case ["admin", "sso", "clients" | "sessions", *_]:
            return pid, ("settings:write",)
        case ["rbac", "defaults"]:
            return pid, ("users:manage",) if read else None
        case ["rbac", _] | ["auth", "me"] | ["context", "system", *_]:
            # System context applies its scope-specific authorization after MFA.
            return pid, ()
        case ["mfa", "policy"]:
            return pid, () if read else ("mfa:policy",)
        case ["connections", "context"] if read:
            return pid, tasks
        case ["ai", "models"] if read:
            return pid, ("settings:read",)
        case ["ai", "keys", "user", _]:
            return pid, ("settings:read",)
        case ["connectors", "shares"] | ["connectors", "1password", *_]:
            return pid, None  # These reach the owner's own accounts and vault.
        case ["connections" | "connectors" | "secrets", *_]:
            return pid, ("connections:manage",)
        case ["config" | "voice-models" | "update", *_]:
            return pid, ("settings:read" if read else "settings:write",)
        case ["tenants", "me"] | ["projects", "shared"] | ["github", "app"] if read:
            return pid, ()
        case ["projects", key, "shares", *_]:
            return key, ("project:manage",)
        case ["projects"]:
            return pid, ("tasks:read" if read else "settings:write",)
        case ["projects", key]:
            return key, ("project:manage",)
        case ["nodes"] if read:
            return pid, ("tasks:read",)
        case ["nodes" | "control" | "sync", *_]:
            return pid, ("fleet:manage",)
        case ["review"] | ["github", "pulls", "merge" | "link"]:
            return pid, ("tasks:write", "project:approve")
        case ["state" | "events" | "jobs" | "tasks" | "github", *_]:
            return pid, tasks
    return pid, None


def _open(caller, status, method, path):
    """Tell whether a request must work before MFA, because it is how a caller completes MFA."""
    own = f"/api/users/{caller.user['id']}/mfa"
    return (method, path) in (
        ("GET", "/api/mfa/policy"), ("GET", "/api/auth/me"), ("GET", own),
        ("POST", own + "/challenge"), ("POST", own + "/verify"),
        # Only the first method can be added without proving an earlier one.
        *([("POST", own)] if status["verified"] or not caller.user["mfa"] else []),
    )


def authorize(s, caller, method, path, pid, token, now):
    """Raise Refused unless the caller passed MFA, where it applies, and holds the permissions needed.

    MFA is optional by default. Trust, Vibe and owner or admin calls proceed when the saved policy
    does not require a second factor, including when the user has not enrolled.
    """
    status = mfa_status(s, caller.user, token, now)
    # idp.app_caller has checked the second factor of an app's session.
    if caller.kind not in ("service", "app") and not status["permitted"] and not _open(caller, status, method, path):
        raise Refused("MFA required", mfa=status)
    if path == "/api/users" or path.startswith("/api/users/"):
        return  # handle() decides per user
    if caller.kind == "app" and (method, path) == ("POST", "/api/v1/ai/route"):
        return  # The route checks which app asks for what. Only an app that proved its client secret gets here as one.
    if path in (THEME_PATH, CHAT_PATH) or (method, path) in (
        ("GET", "/api/app-switcher"), ("GET", "/api/help/docs"), ("POST", "/api/help/ask"), ("POST", "/api/auth/sso/link/confirm"),
        ("POST", "/api/auth/qr/create"), ("POST", "/api/auth/qr/approve"), ("POST", "/api/auth/qr/redeem"),
        ("GET", "/api/auth/qr/status"),
    ):
        return
    project, needed = _needs(method, path, pid)
    if needed is None and caller.user["core_role"] != "owner":
        raise Refused("Only an owner can do this")
    for permission in needed or ():
        require_permission(caller.user, permission, project)


def handles(path):
    return re.fullmatch(r"/api/(?:users(?:/.*)?|rbac/(?:roles|check|defaults)|mfa/policy|auth/me)", path)


def handle(s, caller, method, path, data, base, token, now):
    """Serve the users, RBAC and MFA endpoints. Failed checks return instead of raising, so they are counted."""
    users, user = users_of(s), caller.user
    if (method, path) == ("GET", "/api/auth/me"):
        return {"authenticated": True, "login": user["username"] if caller.kind == "session" else None,
                "user": profile(s, user)}
    if (method, path) == ("GET", "/api/rbac/roles"):
        return {**roles(), "permissions": list(PERMISSIONS)}
    if (method, path) == ("POST", "/api/rbac/check"):
        key, permission, project = data.get("user_id") or user["id"], data.get("permission"), data.get("project")
        if key != user["id"]:
            require_permission(user, "users:manage")
        if "app" in data:
            if not is_app(data["app"]) or not isinstance(permission, (str, type(None))):
                raise ValueError("invalid app")
            found = app_access(users.get(key), data["app"])
            return {**found, "allowed": permission in found["permissions"] if permission else found["allowed"],
                    "user_id": key, "app": data["app"], "permission": permission, "project": project}
        allowed = has_permission(users.get(key), permission, project)
        return {"allowed": allowed, "user_id": key, "permission": permission, "project": project,
                "permissions": list(permissions(users.get(key), project))}
    if path == "/api/rbac/defaults" and method in ("GET", "PUT"):
        saved, projects = s.get("new_user_defaults"), s.get("projects") or {"default": {}}
        if method == "GET":
            return new_user_defaults(saved, projects)
        s["new_user_defaults"] = change_new_user_defaults(saved, data, projects)
        return s["new_user_defaults"]
    if path == "/api/mfa/policy" and method in ("GET", "PUT"):
        policy = mfa.resolve_policy(s.get("mfa_policy"))
        if method == "PUT":
            policy = s["mfa_policy"] = mfa.resolve_policy({**policy, **data})
        return {"policy": policy, "status": mfa_status(s, user, token, now)}
    parts = path.split("/")[3:]
    if path.startswith("/api/users"):
        return _users(s, users, caller, method, parts, data, base, token, now)
    return 404, {}, ""


def _users(s, users, caller, method, parts, data, base, token, now):
    manage = has_permission(caller.user, "users:manage")
    owner = caller.user["core_role"] == "owner"
    if not parts:
        require_permission(caller.user, "users:manage")
        if method == "GET":
            return {"users": [public_user(u) for u in users.values()]}
        if method != "POST":
            return 404, {}, ""
    key, rest = (parts[0], parts[1:]) if parts else (data.get("id") or secrets.token_hex(8), [])
    own, target = key == caller.user["id"], users.get(key)
    data = dict(data)
    password, current = data.pop("password", ...), data.pop("current_password", None)
    if not manage and not (own and (method == "GET" or rest[:1] in (["mfa"], ["password"]))):
        raise Refused("Missing permission users:manage", permission="users:manage")
    if method == "GET" and rest == ["workspaces"]:
        return tenants.route(s, method, f"/api/users/{key}/workspaces", data, caller.user["id"])
    if method != "GET" and not owner and (
            data.get("core_role") == "owner" or target and target["core_role"] == "owner"):
        raise Refused("Only an owner can change an owner")
    secret = {}
    if password is not ... and method in ("POST", "PUT", "PATCH") and rest in ([], ["password"]):
        if key == OWNER_ID:
            raise Refused("Change the sign-in owner's password under Auth & Security", 409)
        secret = credentials(password)
    if not parts:
        if target:
            raise Refused("That user ID is taken", 409)
        projects = s.get("projects") or {"default": {}}
        defaults = new_user_defaults(s.get("new_user_defaults"), projects)
        user = save_user(users, key, new_user_data(data, defaults), projects, timestamp())
        _guard(caller.user, None, user)
        user.update(secret)
        s.setdefault("users", {})[key] = user
        return public_user(user)
    if not target:
        return 404, {}, ""
    if not rest:
        if method == "GET":
            return public_user(target)
        if method in ("PUT", "PATCH"):
            user = save_user(users, key, data, s.get("projects") or {"default": {}}, timestamp())
            _guard(caller.user, target, user)
            if secret:
                _protect(caller.user, target)
            user.update(secret)
            s.setdefault("users", {})[key] = user
            if secret or not user["active"]:
                end_sessions(s, lambda item: item["user_id"] == key)
            return public_user(users_of(s)[key])
        if method == "DELETE":
            delete_user(users, key)
            s["users"].pop(key, None)
            s.get("user_preferences", {}).pop(key, None)
            end_sessions(s, lambda item: item["user_id"] == key)
            for name in ("mfa_sessions", "mfa_challenges", "sso_sessions", "sso_links", "sso_handoffs"):
                s[name] = {k: v for k, v in s.get(name, {}).items() if v["user"] != key}
            return {"ok": True}
    if (method, rest) == ("POST", ["password"]):
        if not secret:
            raise ValueError("a password is required")
        if not manage and not (target.get("password") and isinstance(current, str) and current and hmac.compare_digest(
                password_hash(current, target["salt"]), target["password"])):
            raise Refused("Enter your current password")
        _protect(caller.user, target)
        target.update(secret, updated_at=timestamp())
        s["users"][key] = target
        end_sessions(s, lambda item: item["user_id"] == key)
        renewed = start_session(s, key, ["pwd"])[1] if own and caller.kind == "session" else ""
        return 200, {"ok": True, "has_password": bool(target["password"])}, renewed
    if (method, rest) == ("POST", ["token"]):
        if key == OWNER_ID:
            raise Refused("Manage the sign-in owner's token under Auth & Security", 409)
        _protect(caller.user, target)
        issued = None if data.get("revoke") else secrets.token_urlsafe(32)
        target["token_surface"] = "carplay" if str(data.get("surface")).strip().lower() == "carplay" else None
        target["token"] = _digest(issued) if issued else None
        s["users"][key] = target
        return {"token": issued}
    if rest[:1] == ["mfa"] and len(rest) < 3:
        return _mfa(s, caller, target, method, rest[1:], data, base.rstrip("/"), token, now)
    return 404, {}, ""


def _mfa(s, caller, user, method, rest, data, origin, token, now):
    policy, own = mfa.resolve_policy(s.get("mfa_policy")), user["id"] == caller.user["id"]
    methods = user["mfa"]
    if method == "GET" and not rest:
        return {"methods": [public_method(m) for m in methods], "status": mfa_status(s, user, token, now)}
    s.setdefault("users", {})[user["id"]] = user
    if method == "POST" and rest == ["challenge"]:
        return _challenge(s, user, policy, data, origin, now)
    if method == "POST" and rest in ([], ["verify"]):
        failures = user.get("failures") or {"count": 0, "until": 0}
        if failures["until"] > now:
            return 429, {"error": "Too many failed codes. Try again in a few minutes."}, ""
        try:
            found = _prove(s, user, policy, data, origin, now, enroll=not rest)
        except (ValueError, KeyError, TypeError, AttributeError, IndexError):
            count = failures["count"] + 1
            locked = count >= MAX_FAILURES
            user["failures"] = {"count": 0 if locked else count, "until": now + LOCK_S if locked else 0}
            return 403, {"error": "That code or security key was not accepted. Try again."}, ""
        user.pop("failures", None)
        # An administrator adding a method for someone else does not become verified as them.
        if not rest and not own:
            return {"method": public_method(found)}
        issued = secrets.token_urlsafe(32)
        live = {k: v for k, v in s.get("mfa_sessions", {}).items() if v["expires"] > now}
        s["mfa_sessions"] = {**live, _digest(issued): {
            "user": user["id"], "method": found["id"], "expires": now + SESSION_S}}
        body = {"method": public_method(found), "mfa_token": issued, "expires_at": now + SESSION_S,
                "status": mfa_status(s, user, issued, now)}
        return 200, body, cookie(MFA_COOKIE, issued, SESSION_S) if own and caller.kind == "session" else ""
    found = next((m for m in methods if rest == [m["id"]]), None)
    if not found:
        return 404, {}, ""
    if method == "PATCH":
        found["label"] = _label(data["label"])
        return public_method(found)
    if method == "DELETE":
        left = {**user, "mfa": [m for m in methods if m is not found]}
        override = data.get("override") is True and has_permission(caller.user, "users:manage")
        if (mfa.qualifying_methods(user, policy) and not mfa.user_satisfies_mfa_policy(left, policy)
                and not override):
            raise Refused("MFA is required, so the last accepted method cannot be removed", 409)
        s["users"][user["id"]] = left
        return {"ok": True}
    return 404, {}, ""


def _label(value):
    mfa.check(isinstance(value, str) and 0 < len(value.strip()) <= 100 and value.isprintable(), "invalid label")
    return value.strip()


def _challenge(s, user, policy, data, origin, now):
    enroll, kind = data["purpose"] == "enroll", data.get("type")
    mfa.check(enroll or data["purpose"] == "verify", "invalid purpose")
    if enroll:
        mfa.check(kind in policy["allowed_methods"], "this MFA method is not allowed")
    elif not any(m["type"] != "totp" for m in user["mfa"]):
        raise Refused("No security key or passkey to verify", 409)
    key, challenge = secrets.token_hex(16), mfa.encode(secrets.token_bytes(32))
    record = {"user": user["id"], "purpose": data["purpose"], "type": kind, "expires": now + CHALLENGE_S}
    result = {"challenge_id": key, "expires_at": record["expires"]}
    if enroll and kind == "totp":
        algorithm = data.get("algorithm", "SHA1")
        mfa.check(algorithm in ("SHA1", "SHA256"), "invalid TOTP algorithm")
        secret = mfa.totp_secret()
        record.update(secret=secret, algorithm=algorithm)
        result.update(secret=secret,
                      otpauth_uri=mfa.totp_uri(secret, user["email"] or user["username"], algorithm=algorithm))
    else:
        record["challenge"] = challenge
        result["options"] = (mfa.creation_options(challenge, origin, user, kind) if enroll
                             else mfa.request_options(challenge, origin, user))
    live = {k: v for k, v in s.get("mfa_challenges", {}).items() if v["expires"] > now}
    # A new challenge replaces the user's earlier one for the same purpose.
    s["mfa_challenges"] = {k: v for k, v in live.items()
                           if (v["user"], v["purpose"]) != (user["id"], data["purpose"])} | {key: record}
    return result


def _take(s, user, data, purpose, now):
    """Consume a WebAuthn challenge. A TOTP setup stays open so that a mistyped code can be corrected."""
    pending = s.get("mfa_challenges", {})
    record = pending.get(data["challenge_id"])
    mfa.check(record and record["user"] == user["id"] and record["purpose"] == purpose and record["expires"] > now,
              "unknown or expired challenge")
    if "challenge" in record:
        del pending[data["challenge_id"]]
    return record


def _prove(s, user, policy, data, origin, now, enroll):
    """Check a code or credential. Return the method it adds or uses."""
    if enroll:
        record = _take(s, user, data, "enroll", now)
        kind = record["type"]
        mfa.check(kind in policy["allowed_methods"], "this MFA method is not allowed")
        if kind == "totp":
            counter = mfa.verify_totp(record["secret"], data["code"], now=now, algorithm=record["algorithm"])
            mfa.check(counter is not None, "wrong code")
            fields = {"secret": record["secret"], "algorithm": record["algorithm"], "last_counter": counter}
        else:
            fields = mfa.verify_registration(data["credential"], record["challenge"], origin, kind)
            mfa.check(all(m.get("credential_id") != fields["credential_id"] for m in user["mfa"]), "already added")
        names = {"totp": "Authenticator app", "security_key": "Security key", "passkey": "Passkey"}
        method = {"id": secrets.token_hex(8), "type": kind, "label": _label(data.get("label") or names[kind]),
                  "created_at": timestamp(), "last_used_at": None, **fields}
        s["mfa_challenges"].pop(data["challenge_id"], None)
        user["mfa"] = [*user["mfa"], method]
        return method
    if "code" in data:
        for method in user["mfa"]:
            if method["type"] != "totp" or data.get("method_id", method["id"]) != method["id"]:
                continue
            counter = mfa.verify_totp(method["secret"], data["code"], now=now, algorithm=method["algorithm"],
                                      last=method["last_counter"])
            if counter is not None:
                method.update(last_counter=counter, last_used_at=timestamp())
                return method
        raise ValueError("wrong code")
    record = _take(s, user, data, "verify", now)
    method = next((m for m in user["mfa"] if m.get("credential_id") == data["credential"]["id"]), None)
    mfa.check(method, "unknown credential")
    method.update(sign_count=mfa.verify_assertion(data["credential"], record["challenge"], origin, method),
                  last_used_at=timestamp())
    return method


def session_token(header, cookies):
    """Return the MFA session token from the X-Blasto-MFA header or the browser's cookie."""
    return header or read_cookie(cookies, MFA_COOKIE) or read_cookie(cookies, "foreman_mfa")
