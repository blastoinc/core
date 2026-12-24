"""Blasto Core identities and project grants stored in fleet state."""

import hashlib
import re
from urllib.parse import unquote

from .contract import metadata
from .human import now
from .presets import canonical_pick

VERSION = metadata()["api_version"]
CAPABILITIES = metadata()["capabilities"]


def migrated_pick(state, uid, item):
    """Project picks use the reader's settings. Schedules always run as their owner."""
    if not item.get("model"):
        return item
    config = state.get("config", {}) if uid == "owner" else state.get("user_configs", {}).get(uid, {})
    model = canonical_pick(config.get("providers", {}), item.get("provider"), item["model"])
    return item | {"model": model}


def validate_user_id(value):
    if (not isinstance(value, str) or not value.strip() or len(value) > 128
            or not value.isprintable() or any(part in value for part in ("/", "\\", ".."))):
        raise ValueError()
    return value


def user_root(root, uid):
    if uid == "owner":
        return root
    return root / "users" / hashlib.sha256(uid.encode()).hexdigest()


def field(value):
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise ValueError()
    return value.strip()


def workspaces(user_id):
    # Escape uppercase and punctuation (including the escape marker) without collisions.
    slug = re.sub("[^a-z0-9-]", lambda m: f"_{ord(m[0]):x}_", user_id)
    return {service: dict(id=f"ws_{service}_{slug}", service=service, user_id=user_id)
            for service in ("bots", "vibe")}


def identity(user):
    uid = user["id"]
    spaces = workspaces(uid)
    claims = dict(sub=uid, user_id=uid, email=user["email"], display_name=user["display_name"],
                  bots_workspace_id=spaces["bots"]["id"], vibe_workspace_id=spaces["vibe"]["id"],
                  issued_at=now())
    return dict(api_version=VERSION, user=user, workspaces=spaces, claims=claims)


def route(state, method, path, data, current):
    users = state.get("tenant_users", {})
    grants = state.get("project_shares", {})
    projects = state.get("projects", {})

    def profile(uid):
        owner = state.get("owner") or {}
        name = owner.get("username", uid) if uid == "owner" else uid
        role = "owner" if uid == "owner" else "member"
        return users.get(uid) or dict(id=uid, email="", display_name=name, role=role)

    if method == "GET":
        if path == "/api/tenants/me":
            return dict(identity(profile(current)), capabilities=CAPABILITIES)
        if match := re.fullmatch(r"/api/users/([^/]+)/workspaces", path):
            uid = field(unquote(match[1], errors="strict"))
            return dict(api_version=VERSION, user_id=uid, workspaces=workspaces(uid))
        if path == "/api/projects/shared":
            uid = current
            return dict(api_version=VERSION, projects=[
                dict(migrated_pick(state, uid, projects[pid]), role=shares[uid]["role"])
                for pid, shares in grants.items() if uid in shares and pid in projects
            ])

    if method == "POST" and path == "/api/tenants/provision":
        uid = field(data.get("user_id"))
        user = profile(uid).copy()
        for key in ("display_name", "role", "email"):
            if key in data:
                user[key] = field(data[key])
        email = user["email"].lower()
        if email and any(u["email"] == email and u["id"] != uid for u in users.values()):
            return 409, {}, ""
        user["email"] = email
        created = uid not in users
        state.setdefault("tenant_users", {})[uid] = user
        # Bind pending email invitations once, so changing email never transfers access.
        for shares in grants.values():
            if invite := shares.pop("\0" + email, None):
                del invite["pending"]
                shares.setdefault(uid, dict(invite, user_id=uid))
        return dict(identity(user), created=created)

    match = re.fullmatch(r"/api/projects/([\w.-]+)/shares(?:/([^/]+))?", path)
    if not match:
        return
    pid, target = match.groups()
    if pid not in projects:
        return 404, {}, ""
    shares = grants.get(pid, {})
    if target:
        if method == "DELETE":
            key = field(unquote(target, errors="strict"))
            removed = shares.pop(key, None) or shares.pop("\0" + key, None)
            return dict(api_version=VERSION, ok=True, deleted=removed is not None)
        return
    if method == "GET":
        return dict(api_version=VERSION, shares=list(shares.values()))
    if method == "POST":
        role = data.get("role")
        if role not in ("viewer", "collaborator", "editor", "admin"):
            raise ValueError()
        email = field(data["email"]).lower() if "email" in data else ""
        uid = field(data["user_id"]) if "user_id" in data else next(
            (u["id"] for u in users.values() if email and u["email"] == email), None)
        # Pending emails and user IDs occupy separate key spaces.
        key = uid or "\0" + field(email)
        user = profile(uid) if uid else dict(display_name=email)
        share = dict(project_id=pid, user_id=uid or email, role=role, email=email or user["email"],
                     display_name=field(data.get("display_name", user["display_name"])))
        if not uid:
            share["pending"] = True
        state.setdefault("project_shares", {}).setdefault(pid, {})[key] = share
        return dict(api_version=VERSION, share=share)
