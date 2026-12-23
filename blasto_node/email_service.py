"""Owner mail and setup state. Only token digests enter the fleet file."""
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from html import escape

from .auth import end_sessions, password_hash
from .contract import DATABASE_OPTIONS, RECOMMENDED_DATABASE, database_choice

outbox = deque(maxlen=100)
_delivery = ThreadPoolExecutor(max_workers=3)
subjects = dict(welcome_signup="Welcome to Blasto Core", email_verification="Verify your email",
                password_reset="Reset your password", security_alert="Security alert",
                invite="Workspace invitation", notification="Workspace update")
categories = ("invite", "human_needed", "activity", "worker_health")
features = dict(api_version=1, capabilities=dict(guided_setup=True, cloudflare_email=True,
                                                 invite_only_signup=True, invite_codes=True, waitlist=True, waitlist_enabled=True,
                                                 password_reset=True, email_verification=True))
steps = dict(owner="Owner account & auth", storage="Storage & database", email="Cloudflare Email Sending",
             worker="Worker connection", services="Blasto Bots & Blasto Vibe", mobile="Mobile app pairing")


events = {
    "project_invite": ("invite", "You are invited to a shared Blasto project."),
    "space_invite": ("invite", "You are invited to a shared space with people and Blasto Bots."),
    "worksheet": ("human_needed", "A Planning Worksheet is awaiting your input."),
    "milestone": ("activity", "Blasto Bots reached a milestone. Review activity in Blasto Core."),
    "rollout": ("worker_health", "Check worker health and rollout status in Blasto Core."),
    "2fa_enabled": ("security", "Two-factor authentication was enabled."),
    "2fa_disabled": ("security", "Two-factor authentication was disabled."),
}


def address(value):
    if isinstance(value, str) and re.fullmatch(r"[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+", value.strip()):
        return value.strip().lower()


def configured():
    return all(os.getenv(k) for k in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_EMAIL_API_TOKEN", "EMAIL_FROM"))


def send(to, kind, message):
    subject = "Blasto Core · " + subjects[kind]
    payload = {"to": [to], "from": {"address": os.getenv("EMAIL_FROM") or "hello@blasto.dev",
                                      "name": os.getenv("EMAIL_FROM_NAME") or "Blasto Core"},
               "reply_to": os.getenv("EMAIL_REPLY_TO") or os.getenv("EMAIL_FROM") or "hello@blasto.dev",
               "subject": subject, "text": subject + "\n\n" + message,
               "html": f'<h2 style="color:#4255ce">{subject}</h2><p>{escape(message)}</p>'}
    if not configured():
        outbox.append(dict(payload, kind=kind))
        return True
    from .fleet import NoRedirect
    try:
        url = f'https://api.cloudflare.com/client/v4/accounts/{os.environ["CLOUDFLARE_ACCOUNT_ID"]}/email/sending/send'
        req = urllib.request.Request(url, json.dumps(payload).encode(), {
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_EMAIL_API_TOKEN"], "Content-Type": "application/json"})
        with urllib.request.build_opener(NoRedirect).open(req, timeout=8) as response:
            return json.load(response).get("success") is True
    except (OSError, ValueError, AttributeError):
        return False


def deliver(messages):
    for args in messages:
        if configured():
            _delivery.submit(send, *args)
        else:
            send(*args)


def queue(state, kind, message, category=None, owner_user_id="owner"):
    owner = state.get("owner") or {}
    if owner_user_id != "owner":
        owner = state.get("tenant_users", {}).get(owner_user_id) or state.get("users", {}).get(owner_user_id, {})
    preferences = state.get("user_email_preferences", {}).get(owner_user_id, owner.get("preferences", {}))
    if owner.get("email") and (not category or preferences.get(category, True)):
        state.setdefault("_mail", []).append((owner["email"], kind, message))


def task_update(state, task_id, status, owner_user_id="owner"):
    category = "human_needed" if status == "needs_human" else "activity"
    queue(state, "notification", f"Open Blasto Core to review task {task_id} ({status}).", category, owner_user_id)


def local_update(root, record):
    try:
        state = json.loads((root / "fleet.json").read_text())
    except (OSError, ValueError):
        return
    task_update(state, record.task_id, record.status)
    deliver(state.get("_mail", []))


def issue(state, kind):
    owner = state["owner"]
    now = time.time()
    if owner.get(kind, {}).get("issued", 0) > now - 60:
        return
    code = secrets.token_urlsafe(32)
    owner[kind] = dict(issued=now, expires=now + 1800, digest=hashlib.sha256(code.encode()).hexdigest())
    queue(state, kind, "Enter this one-time code in Blasto Core within 30 minutes: " + code)


def handle(state, method, path, data, admin, connected, stored, owner_user_id="owner"):
    from .fleet import Denied
    owner = state.get("owner") or {}
    email = owner.get("email")
    if method == "POST" and path in ("/api/auth/forgot-password", "/api/auth/verify-email/request"):
        reset = path.endswith("forgot-password")
        if email and email == address(data.get("email")) and (reset or not owner.get("verified")):
            issue(state, "password_reset" if reset else "email_verification")
        return {"ok": True}
    if method == "POST" and path in ("/api/auth/reset-password", "/api/auth/verify-email/confirm"):
        reset = path.endswith("reset-password")
        kind = "password_reset" if reset else "email_verification"
        token = owner.get(kind)
        if not token or token["expires"] <= time.time() or not hmac.compare_digest(
                token["digest"], hashlib.sha256(str(data.get("token")).encode()).hexdigest()):
            return 400, {"error": "Invalid or expired code"}, ""
        if reset:
            salt = secrets.token_hex(16)
            owner.update(password=password_hash(data.get("password"), salt), salt=salt, key=secrets.token_hex(32))
            state.pop("gh_flow", None)
            end_sessions(state, lambda _: True)
            queue(state, "security_alert", "Your password was reset. All browser sessions were signed out.")
        else:
            owner["verified"] = True
        del owner[kind]
        return {"ok": True}
    if not admin:
        raise Denied()
    if method == "GET" and path == "/api/capabilities":
        return features
    if method == "GET" and path == "/api/email/status":
        return dict(features, configured=configured(), mode="cloudflare" if configured() else "outbox",
                    email=email, verified=bool(owner.get("verified")), tested=owner.get("tested"))
    if path == "/api/notifications/email/preferences" and method in ("GET", "PUT"):
        preferences = state.setdefault("user_email_preferences", {})
        legacy = owner.get("preferences", {}) if owner_user_id == "owner" else {}
        saved = preferences.get(owner_user_id, legacy)
        prefs = {k: saved.get(k, True) for k in categories}
        if method == "PUT":
            prefs.update({k: data[k] for k in categories if isinstance(data.get(k), bool)})
            preferences[owner_user_id] = prefs
            if owner_user_id == "owner":
                owner["preferences"] = prefs
        return prefs
    if not owner and path != "/api/email/test":
        if path != "/api/setup/walkthrough" or method != "GET":
            raise Denied()
    if path == "/api/email/event" and method == "POST":
        category, message = events[data["event"]]
        if category == "invite" and data.get("to"):
            to = address(data["to"])
            if not to:
                raise ValueError()
            if to != email:
                state.setdefault("_mail", []).append((to, "invite", message))
                return {"ok": True}
        if category == "security":
            queue(state, "security_alert", message)
        else:
            queue(state, "invite" if category == "invite" else "notification", message, category, owner_user_id)
        return {"ok": True}
    if path == "/api/email/test" and method == "POST":
        to = address(data.get("to") or email)
        if not to:
            raise ValueError()
        ok = send(to, "notification", "Your Blasto Core test email arrived.")
        owner["tested"] = configured() and ok
        return dict(ok=ok, mode="cloudflare" if configured() else "outbox")
    if (method, path) in (("GET", "/api/setup/walkthrough"), ("POST", "/api/setup/walkthrough/progress")):
        mobile_clients = ("bots-mobile", "vibe-mobile", "bots-app", "vibe-app")
        progress = owner.get("progress", dict(dismissed=False, completed=[], clients=[]))
        if method == "POST":
            if isinstance(data.get("dismissed"), bool):
                progress["dismissed"] = data["dismissed"]
            if isinstance(data.get("completed"), list):
                progress["completed"] = [k for k in steps if k in data["completed"]]
            client = data.get("client")
            if client in ("bots", "vibe", *mobile_clients) and client not in progress["clients"]:
                progress["clients"].append(client)
            owner["progress"] = progress
        clients = set(progress["clients"])
        checks = dict(owner=bool(state.get("owner")), storage=stored, email=configured() and owner.get("tested"),
                      worker=connected(), services={"bots", "vibe"} <= clients, mobile=not clients.isdisjoint(mobile_clients))
        return dict(features, progress=progress, backend="fleet.json", database=database_choice(state.get("storage", {})),
                    database_options=list(DATABASE_OPTIONS), recommended_database=RECOMMENDED_DATABASE, steps=[
            dict(id=k, title=v, status="complete" if checks[k] else "optional" if k in ("services", "mobile") else "pending")
            for k, v in steps.items()])
    raise Denied()
