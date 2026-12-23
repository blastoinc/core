"""Users, roles and permissions. Keep in sync with cloudflare/src/rbac.ts."""

import re

OWNER_ID = "owner"  # the account that signs in to the dashboard

_CORE = ("tasks:read", "tasks:write", "settings:read", "settings:write", "fleet:manage", "users:manage", "mfa:policy")
_VIBE = ("vibe:read", "vibe:chat", "vibe:code", "vibe:admin")
_PROJECT = ("project:read", "project:write", "project:approve", "project:manage")
PERMISSIONS = (*_CORE, *_VIBE, *_PROJECT)
CORE_ROLES = {"owner": _CORE, "admin": _CORE[:6], "member": _CORE[:3], "viewer": _CORE[:1]}
VIBE_ROLES = {"admin": _VIBE, "developer": _VIBE[:3], "viewer": _VIBE[:1], "none": ()}
PROJECT_ROLES = {"owner": _PROJECT, "maintainer": _PROJECT[:3], "contributor": _PROJECT[:2], "viewer": _PROJECT[:1]}

_FIELDS = {"email", "username", "display_name", "core_role", "vibe_role", "projects", "active"}
_READ_ONLY = {"id", "mfa_methods", "has_token", "created_at", "updated_at"}  # ignored, so a GET can be sent back


class Refused(Exception):
    """A request that is understood but not allowed. The control plane answers with code and body."""

    def __init__(self, error, code=403, **body):
        super().__init__(error)
        self.code, self.body = code, {"error": error, **body}


def project_role(user, project):
    """Workspace owners and admins own every project. Everyone else needs a role on it."""
    return "owner" if user["core_role"] in ("owner", "admin") else user["projects"].get(project)


def permissions(user, project=None):
    """Return everything an active user may do, with project permissions if a project is given."""
    if not user or not user["active"]:
        return ()
    vibe = "admin" if user["core_role"] == "owner" else user["vibe_role"]
    role = project_role(user, project) if project else None
    return (*CORE_ROLES[user["core_role"]], *VIBE_ROLES[vibe], *PROJECT_ROLES.get(role, ()))


def has_permission(user, permission, project=None):
    if permission not in PERMISSIONS:
        raise ValueError("unknown permission")
    return permission in permissions(user, project)


def require_permission(user, permission, project=None):
    if not has_permission(user, permission, project):
        raise Refused(f"Missing permission {permission}", permission=permission)


def roles():
    """Return every role with its permissions."""
    return {
        "core": {k: list(v) for k, v in CORE_ROLES.items()},
        "vibe": {k: list(v) for k, v in VIBE_ROLES.items()},
        "project": {k: list(v) for k, v in PROJECT_ROLES.items()},
    }


def is_owner(user):
    return bool(user and user["active"] and user["core_role"] == "owner")


def _name(value, limit=100):
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit or not value.isprintable():
        raise ValueError("invalid name or email")
    return value.strip()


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
    for field, limit in (("email", 254), ("username", 100), ("display_name", 100)):
        user[field] = _name(user[field], limit)
    if user["email"] and not re.fullmatch(r"[^\s@]+@[^\s@]+", user["email"]):
        raise ValueError("invalid email")
    if not user["email"] and not user["username"]:
        raise ValueError("email or username is required")
    if user["core_role"] not in CORE_ROLES or user["vibe_role"] not in VIBE_ROLES or type(user["active"]) is not bool:
        raise ValueError("invalid role")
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
