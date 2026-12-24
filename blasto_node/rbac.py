"""Users, roles and permissions. Keep in sync with cloudflare/src/rbac.ts."""

import json
import re

OWNER_ID = "owner"  # the account that signs in to the dashboard

_CORE = ("tasks:read", "tasks:write", "settings:read", "settings:write", "fleet:manage", "users:manage", "mfa:policy")
_VIBE = ("vibe:read", "vibe:chat", "vibe:code", "vibe:admin")
_BOTS = ("bots:read", "bots:chat", "bots:manage", "bots:admin")
_PULSE = ("pulse:read", "pulse:research", "pulse:manage", "pulse:admin")
_COMMAND = ("command_center:read", "command_center:operate", "command_center:manage", "command_center:admin")
_OPERATE = ("admin:read", "admin:operate", "admin:manage", "admin:admin")
_PROJECT = ("project:read", "project:write", "project:approve", "project:manage")
PERMISSIONS = (*_CORE, *_VIBE, *_PROJECT)
CORE_ROLES = {"owner": _CORE, "admin": _CORE[:6], "member": _CORE[:3], "viewer": _CORE[:1], "none": ()}
VIBE_ROLES = {"admin": _VIBE, "developer": _VIBE[:3], "viewer": _VIBE[:1], "none": ()}
PROJECT_ROLES = {"owner": _PROJECT, "maintainer": _PROJECT[:3], "contributor": _PROJECT[:2], "viewer": _PROJECT[:1]}
# The roles of every canonical app, highest first. Only owners get the operator app, admin, without a grant.
APP_ROLES = {
    "core": CORE_ROLES, "vibe": VIBE_ROLES,
    "bots": {"admin": _BOTS, "member": _BOTS[:3], "viewer": _BOTS[:1], "none": ()},
    "pulse": {"admin": _PULSE, "analyst": _PULSE[:2], "viewer": _PULSE[:1], "none": ()},
    "command_center": {"owner": _COMMAND, "admin": _COMMAND, "manager": _COMMAND[:3], "operator": _COMMAND[:2],
                       "viewer": _COMMAND[:1], "none": ()},
    "admin": {"admin": _OPERATE, "operator": _OPERATE[:2], "none": ()},
}
# Full roles stored for the sign-in owner and any other Core owner.
OWNER_APP_ROLES = {
    "core": "owner", "vibe": "admin", "pulse": "admin", "bots": "admin", "command_center": "owner", "admin": "admin",
}

_FIELDS = {"email", "username", "display_name", "core_role", "vibe_role", "projects", "apps", "active"}
_READ_ONLY = {"id", "mfa_methods", "has_token", "has_password", "created_at", "updated_at"}  # ignored, so a GET can be sent back


class Refused(Exception):
    """A request that is understood but not allowed. The control plane answers with code and body."""

    def __init__(self, error, code=403, **body):
        super().__init__(error)
        self.code, self.body = code, {"error": error, **body}


def project_role(user, project):
    """Workspace owners and admins own every project. Everyone else needs a role on it."""
    return "owner" if user["core_role"] in ("owner", "admin") else user["projects"].get(project)


def is_app(value):
    return isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", value) is not None


def fill_owner_apps(user):
    """Fill missing canonical app roles for a Core owner. An explicit grant, including none, stays."""
    if not user or (user.get("core_role") != "owner" and user.get("id") != OWNER_ID):
        return user
    apps = dict(user.get("apps") or {})
    missing = [app for app in OWNER_APP_ROLES if app not in apps]
    if not missing:
        return user
    for app in missing:
        apps[app] = {"role": OWNER_APP_ROLES[app]}
    return {**user, "apps": apps}


def app_grants(user):
    """Return a user's grants by app. core_role and vibe_role are the source of truth for those two apps."""
    filled = fill_owner_apps(user)
    apps = filled.get("apps") or {}
    return {**apps, "core": {**apps.get("core", {}), "role": filled["core_role"]},
            "vibe": {**apps.get("vibe", {}), "role": filled["vibe_role"]}}


def app_access(user, app):
    """Return what a user may do in an app: the permissions of their role, plus allow, minus deny."""
    if not user or not user["active"]:
        return {"allowed": False, "role": "none", "permissions": [], "scopes": {}}
    grant, catalog = app_grants(user).get(app, {}), APP_ROLES.get(app, {})
    role = grant.get("role", "none")
    # Owners hold the top role of every canonical app. An explicit "none" or a deny list can only narrow the others.
    owner = user["core_role"] == "owner" and app in APP_ROLES
    always = owner and app in ("core", "admin")
    if owner and (always or app == "vibe" or "role" not in grant or role != "none"):
        role = next(iter(catalog))
    deny = () if always else grant.get("deny", ())
    allowed = [p for p in dict.fromkeys((*catalog.get(role, ()), *grant.get("allow", ()))) if p not in deny]
    return {"allowed": role != "none" or bool(allowed), "role": role, "permissions": allowed,
            "scopes": grant.get("scopes", {})}


def permissions(user, project=None):
    """Return everything an active user may do, with project permissions if a project is given."""
    if not user or not user["active"]:
        return ()
    role = project_role(user, project) if project else None
    # Custom grants never reach project permissions, which need a role on that project.
    return (*(p for app, known in (("core", _CORE), ("vibe", _VIBE))
              for p in app_access(user, app)["permissions"] if p in known), *PROJECT_ROLES.get(role, ()))


def has_permission(user, permission, project=None):
    if permission not in PERMISSIONS:
        raise ValueError("unknown permission")
    return permission in permissions(user, project)


def require_permission(user, permission, project=None):
    if not has_permission(user, permission, project):
        raise Refused(f"Missing permission {permission}", permission=permission)


def roles():
    """Return every role with its permissions."""
    apps = {app: {k: list(v) for k, v in catalog.items()} for app, catalog in APP_ROLES.items()}
    return {**apps, "apps": apps, "project": {k: list(v) for k, v in PROJECT_ROLES.items()}}


def is_owner(user):
    return bool(user and user["active"] and user["core_role"] == "owner")


def _name(value, limit=100):
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit or not value.isprintable():
        raise ValueError("invalid name or email")
    return value.strip()


def _app_grant(app, value):
    if not is_app(app) or not isinstance(value, dict) or value.keys() - {"role", "allow", "deny", "scopes"}:
        raise ValueError("invalid app grant")
    grant = {"role": value.get("role", "none")}
    if not isinstance(grant["role"], str) or not (
            grant["role"] in APP_ROLES[app] if app in APP_ROLES else is_app(grant["role"])):
        raise ValueError("invalid app role")
    for field in ("allow", "deny"):
        items = value.get(field, [])
        if not isinstance(items, list) or len(items) > 100 or not all(
                isinstance(p, str) and re.fullmatch(r"[\x21-\x7e]{1,100}", p) for p in items):
            raise ValueError("invalid app permission")
        if items:
            grant[field] = list(dict.fromkeys(items))
    scopes = value.get("scopes", {})
    if not isinstance(scopes, dict) or len(json.dumps(scopes)) > 8192:
        raise ValueError("invalid app scopes")
    return {**grant, "scopes": scopes} if scopes else grant


def save_user(users, key, data, projects, now):
    """Create users[key], or change the given fields of an existing user, and return it."""
    old = users.get(key)
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", key):
        raise ValueError("invalid user ID")
    if data.keys() - _FIELDS - _READ_ONLY or data.get("id", key) != key:
        raise ValueError("invalid user field")
    user = {
        "id": key, "email": None, "username": None, "display_name": None, "core_role": "member", "vibe_role": "none",
        "projects": {}, "active": True, "created_at": now, "mfa": [],
        **(old or {}), **{k: v for k, v in data.items() if k in _FIELDS}, "updated_at": now,
    }
    if "apps" in data:
        if not isinstance(data["apps"], dict) or len(data["apps"]) > 50:
            raise ValueError("invalid app grant")
        user["apps"] = {app: _app_grant(app, value) for app, value in data["apps"].items()}
        # A changed core_role or vibe_role wins, so that a client may edit it and send a whole user back.
        for app, field in (("core", "core_role"), ("vibe", "vibe_role")):
            if "role" in data["apps"].get(app, {}) and (field not in data or data[field] == (old or {}).get(field)):
                user[field] = data["apps"][app]["role"]
    for field, limit in (("email", 254), ("username", 100), ("display_name", 100)):
        user[field] = _name(user[field], limit)
    if user["email"] and not re.fullmatch(r"[^\s@]+@[^\s@]+", user["email"]):
        raise ValueError("invalid email")
    if not user["email"] and not user["username"]:
        raise ValueError("email or username is required")
    if user["core_role"] not in CORE_ROLES or user["vibe_role"] not in VIBE_ROLES or type(user["active"]) is not bool:
        raise ValueError("invalid role")
    user["apps"] = app_grants(user)
    if not isinstance(user["projects"], dict) or any(
            p not in projects or r not in PROJECT_ROLES for p, r in user["projects"].items()):
        raise ValueError("invalid project role")
    for field in ("email", "username"):
        if user[field] and any(
                u["id"] != key and (u[field] or "").lower() == user[field].lower() for u in users.values()):
            raise Refused(f"That {field} is taken", 409)
    _keep_owner(users, key, user)
    users[key] = user
    return user


def delete_user(users, key):
    _keep_owner(users, key, None)
    del users[key]


def _keep_owner(users, key, after):
    """Refuse a change that takes owner access from the sign-in account or the last active owner."""
    others = any(is_owner(u) for k, u in users.items() if k != key)
    if is_owner(users.get(key)) and not is_owner(after) and (key == OWNER_ID or not others):
        raise Refused("The last owner and the sign-in owner cannot be demoted, deactivated or removed", 409)
