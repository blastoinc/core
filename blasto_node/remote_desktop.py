"""Owner-only remote control. Durable records are sealed per workspace."""

import math
import os
import re
import time
import uuid
from urllib.parse import parse_qsl

from . import environment
from .onepassword import Connector
from .secrets_vault import host, matches, seal, totp, unseal, vault
from .webauthn_bridge import bridge

INFO = dict(
    api_version="2026-12-22",
    capabilities="remote_desktop_control onepassword_connector core_secrets_vault remote_credential_fill remote_webauthn_bridge".split(),
)
LIMITS = dict(
    fps=(1, 60),
    quality=(1, 100),
    scale=(0.1, 4),
    viewport_width=(1, 16384),
    viewport_height=(1, 16384),
)
CONTROL = dict(takeover="human", release_to_ai="ai", pause_ai="paused", resume_ai="ai")


def settings(s, b):
    for k, (lo, hi) in LIMITS.items():
        if k in b:
            v = b[k]
            if (
                type(v) not in (int, float)
                or not lo <= v <= hi
                or k != "scale"
                and v != int(v)
            ):
                raise ValueError()
            s[k] = v
    for k in ("title", "url", "app_name", "mode", "window_id"):
        if k in b:
            if not isinstance(b[k], str):
                raise ValueError()
            s[k] = b[k]
    if s["mode"] not in ("browser", "desktop", "app"):
        raise ValueError()


def event(b, s):
    t = b.get("type") or b.get("action")
    if (
        t
        not in "mouse_move mouse_down mouse_up click double_click right_click drag scroll key_down key_up type_text shortcut".split()
    ):
        raise ValueError()
    e = {
        k: b[k]
        for k in ("button", "dx", "dy", "key", "text", "shortcut", "keys", "modifiers")
        if k in b
    }
    e.update(type=t, source=b.get("source", "human"))
    for prefix in ("", "to_"):
        for axis, size in (("x", s["viewport_width"]), ("y", s["viewport_height"])):
            p, n = prefix + axis, prefix + "n" + axis
            if n in b or p in b:
                fraction = b[n] if n in b else b[p] / size
                if not 0 <= fraction <= 1:
                    raise ValueError()
                e[p], e[n] = math.floor(fraction * size + 0.5), fraction
    return e


def public(s):
    return {
        "pending_count": len(s["queue"]),
        "display_pending": any(e["type"] != "webauthn" for e in s["queue"]),
        **{k: v for k, v in s.items() if k not in ("queue", "challenges")},
    }


def sessions(state, method, path, b, now, connector, frames):
    sessions = state["sessions"]
    _, *parts = path.split("/")
    if not parts:
        if method == "GET":
            return dict(INFO, sessions=list(map(public, sessions.values())))
        if method != "POST":
            raise ValueError()
        s = dict(
            id=uuid.uuid4().hex,
            worker=b.get("worker", "default"),
            mode="desktop",
            title="",
            url="",
            app_name="",
            viewport_width=1280,
            viewport_height=720,
            fps=15,
            quality=80,
            scale=1,
            controller="ai",
            controlOwner="ai",
            windows=[],
            active_window_id=None,
            audit_trail=[],
            queue=[],
            challenges=[],
            created_at=now,
            updated_at=now,
        )
        settings(s, b)
        sessions[s["id"]] = s
        return dict(session=public(s))
    id = parts.pop(0)
    if id not in sessions:
        return None
    s = sessions[id]
    queue = s["queue"]
    queue[:] = [e for e in queue if e.get("expires_at", now + 1) > now]
    route = "/".join(parts)

    def audit(action, **extra):
        s["audit_trail"].append(dict(action=action, at=now, **extra))
        s["audit_trail"] = s["audit_trail"][-200:]

    def control(action):
        s["controller"] = CONTROL[action]
        s["controlOwner"] = "ai" if s["controller"] == "ai" else "user"
        queue[:] = [
            e for e in queue if "source" not in e or e["source"] == s["controller"]
        ]
        audit(action, actor=b.get("actor", "human"), reason=b.get("reason", ""))

    if route == "frame" and method in ("GET", "POST"):
        f = frames.get(
            id,
            dict(
                seq=0,
                width=s["viewport_width"],
                height=s["viewport_height"],
                updated_at=now,
            ),
        )
        if method == "POST":
            f = {
                k: b[k]
                for k in (
                    "frame_data_url",
                    "frame_url",
                    "width",
                    "height",
                    "scale",
                    "fps",
                    "quality",
                )
                if k in b
            }
            f.update(seq=frames.get(id, {}).get("seq", 0) + 1, updated_at=now)
            frames[id] = f
        frame = (
            dict(width=s["viewport_width"], height=s["viewport_height"])
            | {k: s[k] for k in ("scale", "quality", "fps")}
            | f
        )
        if method == "POST":
            return {"seq": f["seq"], "updated_at": now}
        return dict(frame, frame=frame)
    if route == "windows" and method in ("GET", "POST"):
        if method == "POST":
            if not isinstance(b["windows"], list):
                raise ValueError()
            s.update(windows=b["windows"], active_window_id=b.get("active_window_id"))
        return dict(windows=s["windows"], active_window_id=s["active_window_id"])
    if parts[:2] == ["webauthn", "challenges"]:
        return bridge(s, method, parts[2:], b, now, queue)
    if method == "GET" and not route:
        return dict(session=public(s))
    if method == "DELETE" and not route:
        del sessions[id]
        frames.pop(id, None)
        return {}
    if method == "PATCH" and not route or method == "POST" and route == "focus":
        if route and "mode" not in b:
            if "url" in b:
                s["mode"] = "browser"
            elif "window_id" in b or "app_name" in b:
                s["mode"] = "app"
        settings(s, b)
        if "window_id" in b:
            s["active_window_id"] = b["window_id"]
        if route:
            queue.append(
                {
                    "type": "focus",
                    **{
                        k: s[k]
                        for k in ("mode", "app_name", "url", "window_id")
                        if k in s
                    },
                }
            )
        audit(route or "settings")
    elif method != "POST":
        raise ValueError()
    elif route == "control":
        control(b["action"])
    elif route == "input":
        e = event(b, s)
        if e["source"] == "human" and (
            b.get("takeover") is True or b.get("allow_override") is True
        ):
            control("takeover")
        if e["source"] not in ("ai", "human") or e["source"] != s["controller"]:
            return 409, {}, ""
        if len(queue) >= 512:
            raise ValueError()
        queue.append(e)
        return dict(input=e)
    elif route == "pending":
        if b["worker"] != s["worker"]:
            raise ValueError()
        commands = []
        retained = []
        for e in queue:
            if (b.get("display_only") and e["type"] == "webauthn") or (
                b.get("webauthn_only") and e["type"] != "webauthn"
            ):
                retained.append(e)
                continue
            if e["type"] == "fill":
                e = dict(e)
                e["sealed"] = seal(os.environ["BLASTO_WORKER_KEY"], e.pop("values"), id)
            commands.append(e)
        queue[:] = retained
        return dict(commands=commands)
    elif route == "fill-credential":
        if s["controller"] == "paused":
            return 409, {}, ""
        provider = b["provider"]
        if provider == "1password":
            item = connector.resolve(b.get("vault_id"), b["item_id"])
        elif (
            provider == "core_secrets"
            and state["items"][b["item_id"]]["kind"] == "login"
        ):
            item = state["items"][b["item_id"]]
        else:
            raise ValueError()
        if (
            s["url"]
            and (item.get("domains") or item.get("urls"))
            and not matches(item, s["url"])
        ):
            raise ValueError()
        fields = b.get("fields", ["username", "password"])
        if (
            not isinstance(fields, list)
            or not fields
            or not set(fields) <= {"username", "password", "totp"}
        ):
            raise ValueError()
        values = [totp(item["totp_secret"]) if k == "totp" else item[k] for k in fields]
        if not all(values):
            raise ValueError()
        queue.append(
            dict(
                type="fill",
                masked=True,
                fields=fields,
                values=values,
                url=s["url"],
                expires_at=now + 30000,
            )
        )
        audit(
            "fill-credential",
            provider=provider,
            fields=fields,
            masked=True,
            domain=host(s["url"]),
        )
        return {"masked": True}
    else:
        raise ValueError()
    s["updated_at"] = now
    return dict(session=public(s))


def accepts(path, method, data):
    return (
        re.fullmatch(
            r"/api/(health|capabilities|status|remote-sessions(?:/.*)?|connectors/1password(?:/[^/]+)?)",
            path,
        )
        or path == "/api/secrets"
        and (method == "GET" or method == "POST" and "kind" in data)
        or path == "/api/secrets/match"
        and method == "GET"
        or path.startswith("/api/secrets/core-")
        and method == "DELETE"
    )


def handle(fleet, state, method, path, query, b, store, owner_user_id="owner"):
    path = path.removeprefix("/api/")
    if path in ("health", "status", "capabilities") and method == "GET":
        from .trust import CAPABILITIES
        return dict(INFO, ok=True, trust_guardrails=CAPABILITIES)
    q = dict(parse_qsl(query))
    workspace = (
        q.get("workspace") or b.get("workspace") or q.get("project") or "default"
    )
    if not isinstance(workspace, str) or not workspace:
        raise ValueError()
    owner = (state.get("owner") or {}).get("username", "")
    context = "remote:" + str(len(owner)) + ":" + owner + ":" + workspace
    if owner_user_id != "owner":
        context = f"user:{len(owner_user_id)}:{owner_user_id}:{context}"
    key = (
        os.getenv("BLASTO_MASTER_KEY")
        or environment.secret_key()
        or str(fleet.root.resolve())
    )
    now = time.time_ns() // 1000000
    try:
        data = (
            unseal(key, state[context], context)
            if context in state
            else dict(items={}, sessions={}, config={})
        )
        if path.startswith("secrets"):
            r = vault(data["items"], method, path, b, q, workspace, now)
            # Preserve the original environment-credential listing for unfiltered clients.
            if method == "GET" and path == "secrets" and not (q.keys() - {"project"}):
                r["secrets"].extend(store.list(owner_user_id))
        elif path.startswith("connectors"):
            op = path.split("/")[-1]
            if (method, op) not in (
                ("GET", "status"),
                ("GET", "items"),
                ("GET", "vaults"),
                ("POST", "configure"),
                ("DELETE", "1password"),
            ):
                raise ValueError()
            # A local op session belongs to the installation owner.
            if (owner_user_id != "owner" and op == "configure" and b.get("mode") == "op"
                    and not (b.get("service_account_token") or b.get("connect_url"))):
                raise ValueError()
            r = Connector(b if op == "configure" else data["config"]).handle(
                data, method, op, b, q, now
            )
        else:
            r = sessions(
                data, method, path, b, now, Connector(data["config"]), fleet.frames
            )
        if method == "GET" and path.endswith("/frame") and q.get("compact") and r:
            r = {"frame": r["frame"]}
        if r is None:
            return 404, {}, ""
        if isinstance(r, tuple):
            return r
        if method != "GET" and not path.endswith("/frame"):
            state[context] = seal(key, data, context)
        return dict(r, ok=True)
    except Exception as exc:
        raise ValueError("Invalid remote request") from exc
