"""Isolated browser sessions, each controlled by either the AI or a person. Keep in sync with browser.ts."""

import contextlib
import copy
import hmac
import json
import math
import os
import secrets
import tempfile
import threading
import time
from collections import Counter
from html import escape
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote, urlsplit

from .human import now
from .models import _check_name

ACTIONS = ("navigate", "click", "type", "key", "scroll", "screenshot", "dom_snapshot", "back", "forward", "reload")
_BLANK = "about:blank"
_MAX_ACTIONS = 50  # recent actions kept per session
_MAX_CLOSED = 20  # closed sessions kept for inspection
_VIEW_TTL_S = 300


class Refused(Exception):
    """A request that conflicts with the session's state."""

    def __init__(self, status, error, **details):
        super().__init__(error)
        self.status = status
        self.body = {"error": error, **details}


class BrowserDriver(Protocol):
    """Runs one isolated browser context per session, for example over CDP or Playwright.

    session["worker_id"] and session["profile_id"] identify the context. Methods update the
    session's url and title, and may keep JSON state in session["page"], which clients never see.
    Calls are serialized, so a driver must bound how long each one takes.
    """

    def open(self, session: dict[str, Any]) -> None: ...

    def perform(self, session: dict[str, Any], action: str, params: dict[str, Any]) -> dict[str, Any]: ...

    def frame(self, session: dict[str, Any]) -> str: ...  # an image data URL

    def close(self, session: dict[str, Any]) -> None: ...


class MockBrowserDriver:
    """Tracks navigation and input without a browser binary or network access."""

    def open(self, session):
        session["page"] = {"history": [session["url"]], "index": 0}
        self._load(session)

    def _load(self, session):
        page = session["page"]
        url = page["history"][page["index"]]
        page.update(scroll=[0, 0], fields={}, focus="body")
        session.update(url=url, title=urlsplit(url).hostname or "New tab")

    def perform(self, session, action, params):
        page = session["page"]
        match action:
            case "navigate":
                page["history"] = [*page["history"][:page["index"] + 1], params["url"]][-_MAX_ACTIONS:]
                page["index"] = len(page["history"]) - 1
                self._load(session)
            case "back" | "forward":
                index = page["index"] + (1 if action == "forward" else -1)
                if 0 <= index < len(page["history"]):
                    page["index"] = index
                    self._load(session)
            case "reload":
                self._load(session)
            case "click":
                page["focus"] = params.get("selector", "body")
            case "type":
                field = params.get("selector", page["focus"])
                # Keep only the length, because a person may be typing a password.
                page["fields"][field] = page["fields"].get(field, 0) + len(params["text"])
            case "scroll":
                page["scroll"] = [max(0, a + b) for a, b in zip(page["scroll"], (params["x"], params["y"]))]
                return {"scroll": page["scroll"]}
            case "screenshot":
                return {"screenshot": self.frame(session)}
            case "dom_snapshot":
                inputs = "".join(f'<input data-selector="{escape(k)}" data-length="{n}">'
                                 for k, n in page["fields"].items())
                return {"dom": f"<html><head><title>{escape(session['title'])}</title></head>"
                               f"<body>{inputs}</body></html>"}
        return {}

    def frame(self, session):
        size = session["viewport"]
        svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{size["width"]}" height="{size["height"]}">'
               '<rect width="100%" height="100%" fill="#f7f6f2"/><g font-family="sans-serif" fill="#302d29">'
               f'<text x="24" y="48" font-size="24">{escape(session["title"])}</text>'
               f'<text x="24" y="80" font-size="14">{escape(session["url"])}</text></g></svg>')
        return "data:image/svg+xml," + quote(svg)

    def close(self, session):
        pass


def _check_url(url):
    if url != _BLANK:
        parts = urlsplit(url) if isinstance(url, str) else None
        if not parts or parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
            raise ValueError("expected an HTTP or HTTPS URL without credentials")
    return url


def _text(value, limit=200):
    if not isinstance(value, str) or not value or len(value) > limit:
        raise ValueError("expected text")
    return value


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("expected a number")
    return value


def _action_params(action, data):
    """Return only the validated parameters of an action."""
    params = {}
    if action in ("click", "type") and data.get("selector") is not None:
        params["selector"] = _text(data["selector"], 1000)
    match action:
        case "navigate":
            params["url"] = _check_url(data["url"])
        case "click" if not params:
            params = {"x": _number(data["x"]), "y": _number(data["y"])}
        case "type":
            params["text"] = _text(data["text"], 100000)
        case "key":
            params["key"] = _text(data["key"])
        case "scroll":
            params = {"x": _number(data.get("x", 0)), "y": _number(data.get("y", 0))}
    return params


def _public(session):
    return {k: v for k, v in session.items() if k != "page"}


class BrowserSessions:
    """Sessions in <root>/browser.json. The control lock is checked and applied atomically."""

    def __init__(self, root, driver: BrowserDriver | None = None):
        self.path = Path(root) / "browser.json"
        self.driver = driver or MockBrowserDriver()
        self._lock = threading.Lock()

    owner_user_id = "owner"

    def for_user(self, owner_user_id):
        # Share the driver and lock across requests without mutating the active identity.
        scoped = copy.copy(self)
        scoped.owner_user_id = owner_user_id
        return scoped

    def _owns(self, session):
        return session.get("owner_user_id", "owner") == self.owner_user_id

    def _read(self):
        # Replaced atomically, so no lock is needed to read.
        return json.loads(self.path.read_text()) if self.path.exists() else {"sessions": {}}

    def _save(self, doc):
        root = self.path.parent
        root.mkdir(parents=True, exist_ok=True)
        if not (root / ".gitignore").exists():
            (root / ".gitignore").write_text("*\n")
        with tempfile.NamedTemporaryFile("w", dir=root, delete=False) as tmp:  # owner-only
            json.dump(doc, tmp, allow_nan=False)
        os.replace(tmp.name, self.path)

    def _find(self, doc, key):
        if key not in doc["sessions"] or not self._owns(doc["sessions"][key]):
            raise Refused(404, "unknown_session")
        return doc["sessions"][key]

    @contextlib.contextmanager
    def _edit(self, key):
        with self._lock:
            doc = self._read()
            session = self._find(doc, key)
            if session["status"] != "active":
                raise Refused(409, "session_closed")
            yield session
            session["updated_at"] = now()
            self._save(doc)

    def _record(self, session, **entry):
        session["actions"] = [*session["actions"], dict(entry, at=now())][-_MAX_ACTIONS:]

    def loads(self):
        """Count active sessions per worker."""
        return Counter(s["worker_id"] for s in self._read()["sessions"].values() if self._owns(s) and s["status"] == "active")

    def list(self, **filters):
        return [_public(s) for s in self._read()["sessions"].values()
                if self._owns(s) and all(s[k] == v for k, v in filters.items())]

    def get(self, key):
        return _public(self._find(self._read(), key))

    def create(self, data, place):
        """Open a session on the worker that place(loads, home) returns."""
        owner = {k: data.get(k) for k in ("bot_id", "workspace_id")}
        for name in (*owner.values(), data.get("worker_id")):
            if name is not None:
                _check_name("browser session owner", name)
        url = _check_url(data.get("initial_url") or _BLANK)
        viewport = data.get("viewport") or {}
        size = {k: viewport.get(k, default) for k, default in (("width", 1280), ("height", 720))}
        if not all(type(v) is int and 1 <= v <= 4096 for v in size.values()):
            raise ValueError("invalid viewport")
        with self._lock:
            doc = self._read()
            sessions = doc["sessions"]
            active = [s for s in sessions.values() if s["status"] == "active"]
            home = next((s["worker_id"] for s in reversed(active)
                         if self._owns(s) and s["workspace_id"] and s["workspace_id"] == owner["workspace_id"]), None)
            worker = place(Counter(s["worker_id"] for s in active), home)
            if not worker:
                raise Refused(409, "no_capable_worker")
            key, stamp = secrets.token_hex(16), now()
            session = dict(owner, owner_user_id=self.owner_user_id, id=key, worker_id=worker["node_id"], profile_id="session-" + key,
                           status="active", controller="ai", url=url, title="", viewport=size,
                           actions=[], created_at=stamp, updated_at=stamp)
            self.driver.open(session)
            sessions[key] = session
            doc.setdefault("key", secrets.token_hex(32))
            self._save(doc)
        return _public(session)

    def close(self, key):
        with self._lock:
            doc = self._read()
            session = self._find(doc, key)
            if session["status"] == "active":
                self.driver.close(session)
                session.pop("page", None)
                session.update(status="closed", updated_at=now())
                closed = [s["id"] for s in doc["sessions"].values()
                          if self._owns(s) and s["status"] == "closed" and s is not session]
                for old in closed[:-_MAX_CLOSED]:
                    del doc["sessions"][old]
                self._save(doc)
        return _public(session)

    def control(self, key, data):
        controller, actor, reason = data["controller"], data.get("actor"), data.get("reason")
        if controller not in ("ai", "human"):
            raise ValueError("invalid controller")
        for note in (actor, reason):
            if note is not None:
                _text(note, 500)
        with self._edit(key) as session:
            # Only a person ends their own takeover.
            if controller == "ai" and actor == "ai":
                self._check_turn(session, "ai")
            session["controller"] = controller
            self._record(session, action="control", controller=controller, actor=actor, reason=reason)
        return _public(session)

    def _check_turn(self, session, actor):
        if session["controller"] != actor:
            error = "paused_for_human" if actor == "ai" else "controlled_by_ai"
            raise Refused(409, error, controller=session["controller"], session_id=session["id"])

    def act(self, key, data):
        action = data["action"]
        if action not in ACTIONS:
            raise ValueError("unknown action")
        actor = "human" if data.get("actor") == "human" else "ai"
        params = _action_params(action, data)
        with self._edit(key) as session:
            self._check_turn(session, actor)
            result = self.driver.perform(session, action, params)
            # Typed text and keys may be credentials, so they never reach the history.
            shown = {k: v for k, v in params.items() if k not in ("text", "key")}
            self._record(session, action=action, actor=actor, **shown)
        return {"ok": True, "action": action, "result": result, "session": _public(session)}

    def _sign(self, key, expires):
        secret = self._read().get("key", "")
        return hmac.digest(secret.encode(), f"{key}.{expires}".encode(), "sha256").hex()

    def view_token(self, key):
        self._find(self._read(), key)
        expires = int(time.time()) + _VIEW_TTL_S
        return f"{expires}.{self._sign(key, expires)}"

    def may_view(self, key, token):
        """Check a token that lets its holder watch one session without signing in."""
        expires, _, signature = token.partition(".")
        return (expires.isascii() and expires.isdigit() and int(expires) > time.time()
                and hmac.compare_digest(signature.encode(), self._sign(key, expires).encode()))

    def viewer(self, key, token):
        if token and self.may_view(key, token):
            session = self._read()["sessions"].get(key)
            if session:
                return self.for_user(session.get("owner_user_id", "owner"))

    def frame(self, key, token=""):
        """Return the current frame. A viewer's own token is returned as is, so it cannot be extended."""
        session = self._find(self._read(), key)
        shown = {k: session[k] for k in (
            "url", "title", "viewport", "controller", "worker_id", "status", "updated_at")}
        image = self.driver.frame(session) if session["status"] == "active" else None
        return dict(shown, session_id=key, frame=image, view_token=token or self.view_token(key))

    def watch(self, key, token="", interval=1):
        """Yield frames until the session closes or the viewer's token expires."""
        while True:
            frame = self.frame(key, token)
            yield frame
            if frame["status"] != "active" or (token and not self.may_view(key, token)):
                return
            time.sleep(interval)
