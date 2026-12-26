"""Owner mail and setup state. Only token digests enter the fleet file."""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import smtplib
import ssl
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from email.message import EmailMessage
from html import escape

from .auth import end_sessions, password_hash
from .connections import CATALOG
from .connectors import validate_url
from .contract import DATABASE_OPTIONS, RECOMMENDED_DATABASE, database_choice
from .environment import secret_key
from .mail_adapter import Submission, endpoint
from .secrets_vault import seal, unseal

outbox = deque(maxlen=100)
_delivery = ThreadPoolExecutor(max_workers=3)
subjects = dict(welcome_signup="Welcome to Blasto Core", email_verification="Verify your email",
                password_reset="Reset your password", security_alert="Security alert",
                invite="Workspace invitation", notification="Workspace update",
                waitlist_approved="You are approved")
categories = ("invite", "human_needed", "activity", "worker_health")
PROVIDERS = ("cloudflare", "gmail", "microsoft", "apple", "smtp")
features = dict(api_version=1, capabilities=dict(guided_setup=True, cloudflare_email=True, multi_provider_email=True,
                                                 invite_only_signup=False, invite_codes=True, waitlist=True, waitlist_enabled=True,
                                                 password_reset=True, email_verification=True))
steps = dict(owner="Owner account & auth", storage="Storage & database", email="Email delivery",
             worker="Worker connection", services="Blasto Bots & Blasto Vibe", mobile="Mobile app pairing")
SECRETS = ("token", "password", "app_password", "api_token")
PUBLIC = ("provider", "from", "from_name", "reply_to", "username", "smtp_host", "smtp_port", "transport",
          "account_id")
CONTEXT = "system_email"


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


def _key(state, create=False):
    key = secret_key() or os.getenv("BLASTO_CONNECTOR_KEY")
    if key:
        return key
    if state.get("email_local_key"):
        return state["email_local_key"]
    if create:
        return state.setdefault("email_local_key", secrets.token_hex(32))
    return ""


def _saved(state):
    return (state or {}).get("email_provider") or {}


def _secrets(state):
    saved = _saved(state)
    if not saved.get("sealed"):
        return {}
    try:
        key = _key(state)
        if not key:
            return {}
        return unseal(key, saved["sealed"], CONTEXT)
    except (ValueError, KeyError, TypeError):
        return {}


def public_config(state):
    saved = _saved(state)
    secrets_ = _secrets(state) if saved.get("sealed") else {}
    shown = {k: saved[k] for k in PUBLIC if saved.get(k) not in (None, "")}
    shown.update(has_token=bool(secrets_.get("token") or secrets_.get("api_token")),
                 has_password=bool(secrets_.get("password") or secrets_.get("app_password")))
    return shown


def _env_config():
    provider = (os.getenv("EMAIL_PROVIDER") or "").strip().lower()
    if provider == "gmail" and (os.getenv("GMAIL_TOKEN") or os.getenv("GOOGLE_TOKEN") or os.getenv("APP_PASSWORD")):
        return dict(provider="gmail", token=os.getenv("GMAIL_TOKEN") or os.getenv("GOOGLE_TOKEN"),
                    username=os.getenv("EMAIL") or os.getenv("SMTP_USERNAME"),
                    password=os.getenv("APP_PASSWORD") or os.getenv("SMTP_PASSWORD"),
                    transport="smtp" if os.getenv("APP_PASSWORD") and not (os.getenv("GMAIL_TOKEN") or os.getenv("GOOGLE_TOKEN")) else "api",
                    **_from_env())
    if provider == "microsoft" and (os.getenv("MICROSOFT_TOKEN") or os.getenv("APP_PASSWORD") or os.getenv("SMTP_PASSWORD")):
        return dict(provider="microsoft", token=os.getenv("MICROSOFT_TOKEN"),
                    username=os.getenv("EMAIL") or os.getenv("SMTP_USERNAME"),
                    password=os.getenv("APP_PASSWORD") or os.getenv("SMTP_PASSWORD"),
                    transport="smtp" if not os.getenv("MICROSOFT_TOKEN") else "graph", **_from_env())
    if provider == "apple" and os.getenv("EMAIL") and os.getenv("APP_PASSWORD"):
        return dict(provider="apple", username=os.getenv("EMAIL"), password=os.getenv("APP_PASSWORD"), **_from_env())
    if provider == "smtp" and os.getenv("SMTP_HOST") and (os.getenv("SMTP_PASSWORD") or os.getenv("APP_PASSWORD")):
        return dict(provider="smtp", smtp_host=os.getenv("SMTP_HOST"), smtp_port=os.getenv("SMTP_PORT") or "587",
                    username=os.getenv("SMTP_USERNAME") or os.getenv("EMAIL"),
                    password=os.getenv("SMTP_PASSWORD") or os.getenv("APP_PASSWORD"), **_from_env())
    if _cloudflare_env():
        return dict(provider="cloudflare", account_id=os.environ["CLOUDFLARE_ACCOUNT_ID"],
                    api_token=os.environ["CLOUDFLARE_EMAIL_API_TOKEN"], **_from_env())
    return {}


def _from_env():
    return dict(from_addr=os.getenv("EMAIL_FROM"), from_name=os.getenv("EMAIL_FROM_NAME"),
                reply_to=os.getenv("EMAIL_REPLY_TO"))


def _cloudflare_env():
    return all(os.getenv(k) for k in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_EMAIL_API_TOKEN", "EMAIL_FROM"))


def resolve(state=None):
    saved = _saved(state)
    if saved.get("provider") in PROVIDERS:
        creds = _secrets(state)
        config = {**saved, **creds, "from_addr": saved.get("from") or os.getenv("EMAIL_FROM")}
        if _ready(config):
            return config
    env = _env_config()
    return env if _ready(env) else {}


def _ready(config):
    provider = config.get("provider")
    if provider == "cloudflare":
        return bool(config.get("account_id") and (config.get("api_token") or config.get("token")) and
                    (config.get("from_addr") or config.get("from") or os.getenv("EMAIL_FROM")))
    if provider == "gmail":
        return bool(config.get("token") or (config.get("password") and (config.get("username") or config.get("from_addr"))))
    if provider == "microsoft":
        return bool(config.get("token") or (config.get("password") and (config.get("username") or config.get("from_addr"))))
    if provider == "apple":
        return bool((config.get("username") or config.get("from_addr")) and (config.get("password") or config.get("app_password")))
    if provider == "smtp":
        return bool(config.get("smtp_host") and (config.get("password") or config.get("app_password")))
    return False


def configured(state=None):
    return bool(resolve(state))


def mode(state=None):
    return resolve(state).get("provider") or "outbox"


def save_config(state, data):
    provider = str(data.get("provider") or "").strip().lower()
    if provider not in PROVIDERS:
        raise ValueError()
    previous = _secrets(state)
    creds = {k: previous[k] for k in SECRETS if previous.get(k)}
    for key in SECRETS:
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            creds[key] = value.strip()
    if data.get("password") or data.get("app_password"):
        creds["password"] = (data.get("password") or data.get("app_password")).strip()
    public = dict(provider=provider)
    for key in ("from", "from_name", "reply_to", "username", "smtp_host", "transport", "account_id"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            public[key] = value.strip()
        elif _saved(state).get(key):
            public[key] = _saved(state)[key]
    if data.get("smtp_port") not in (None, ""):
        public["smtp_port"] = int(data["smtp_port"])
    elif _saved(state).get("smtp_port"):
        public["smtp_port"] = _saved(state)["smtp_port"]
    if public.get("from") and not address(public["from"]):
        raise ValueError()
    if public.get("reply_to") and not address(public["reply_to"]):
        raise ValueError()
    if provider == "smtp":
        host = public.get("smtp_host") or ""
        port = int(public.get("smtp_port") or 587)
        validate_url("https://" + host if "://" not in host else host)
        if not 1 <= port <= 65535:
            raise ValueError()
        public["smtp_port"] = port
    if provider == "gmail" and not public.get("transport"):
        public["transport"] = "smtp" if creds.get("password") and not creds.get("token") else "api"
    if provider == "microsoft" and not public.get("transport"):
        public["transport"] = "smtp" if creds.get("password") and not creds.get("token") else "graph"
    if not _ready({**public, **creds, "from_addr": public.get("from") or os.getenv("EMAIL_FROM"),
                   "api_token": creds.get("api_token") or creds.get("token")}):
        raise ValueError()
    state["email_provider"] = {**public, "sealed": seal(_key(state, True), creds, CONTEXT)}
    return public_config(state)


def _sender(config):
    sender = address(config.get("from_addr") or config.get("from") or config.get("username") or os.getenv("EMAIL_FROM")) or "hello@blasto.dev"
    name = config.get("from_name") or os.getenv("EMAIL_FROM_NAME") or "Blasto Core"
    reply = address(config.get("reply_to") or os.getenv("EMAIL_REPLY_TO")) or sender
    return sender, name, reply


def _payload(to, kind, message, config):
    subject = "Blasto Core · " + subjects[kind]
    sender, name, reply = _sender(config)
    return dict(to=to, sender=sender, name=name, reply=reply, subject=subject,
                text=subject + "\n\n" + message,
                html=f'<h2 style="color:#4255ce">{subject}</h2><p>{escape(message)}</p>', kind=kind)


def _mime(payload):
    msg = EmailMessage()
    msg["From"] = f'{payload["name"]} <{payload["sender"]}>'
    msg["To"] = payload["to"]
    msg["Reply-To"] = payload["reply"]
    msg["Subject"] = payload["subject"]
    msg.set_content(payload["text"])
    msg.add_alternative(payload["html"], subtype="html")
    return msg


def smtp_deliver(config, payload):
    account = dict(config)
    provider = config["provider"]
    if provider == "apple":
        account = {**CATALOG["apple"]["endpoints"], **account, "provider": "apple"}
    elif provider == "gmail":
        account["smtp"] = (CATALOG["google"].get("endpoints") or {}).get("smtp") or "smtp.gmail.com:587"
    elif provider == "microsoft":
        account["smtp"] = (CATALOG["microsoft"].get("endpoints") or {}).get("smtp") or "smtp.office365.com:587"
    elif provider == "smtp":
        account["smtp"] = f'{config["smtp_host"]}:{int(config.get("smtp_port") or 587)}'
    user = config.get("username") or config.get("from_addr") or config.get("from")
    password = config.get("password") or config.get("app_password")
    with Submission(*endpoint(account, "smtp"), timeout=15) as server:
        server.starttls(context=ssl.create_default_context())
        server.login(user, password)
        server.send_message(_mime(payload))
    return True


def _post(url, headers, body):
    from .fleet import NoRedirect
    req = urllib.request.Request(url, json.dumps(body).encode(), {**headers, "Content-Type": "application/json"})
    with urllib.request.build_opener(NoRedirect).open(req, timeout=8) as response:
        raw = response.read()
        return json.loads(raw) if raw else {"ok": True}


def send(to, kind, message, state=None):
    config = resolve(state)
    payload = _payload(to, kind, message, config)
    if not config:
        outbox.append(dict(to=[to], **{"from": {"address": payload["sender"], "name": payload["name"]}},
                           reply_to=payload["reply"], subject=payload["subject"], text=payload["text"],
                           html=payload["html"], kind=kind))
        return True
    try:
        provider = config["provider"]
        if provider == "cloudflare":
            body = {"to": [to], "from": {"address": payload["sender"], "name": payload["name"]},
                    "reply_to": payload["reply"], "subject": payload["subject"], "text": payload["text"],
                    "html": payload["html"]}
            token = config.get("api_token") or config.get("token")
            result = _post(f'https://api.cloudflare.com/client/v4/accounts/{config["account_id"]}/email/sending/send',
                           {"Authorization": "Bearer " + token}, body)
            return result.get("success") is True
        if provider == "gmail" and config.get("transport") != "smtp" and config.get("token"):
            raw = base64.urlsafe_b64encode(_mime(payload).as_bytes()).decode()
            url = CATALOG["google"]["operations"]["mail/send"]
            _post(url, {"Authorization": "Bearer " + config["token"]}, {"raw": raw})
            return True
        if provider == "microsoft" and config.get("transport") != "smtp" and config.get("token"):
            url = CATALOG["microsoft"]["operations"]["mail/send"]
            _post(url, {"Authorization": "Bearer " + config["token"]}, dict(
                message=dict(subject=payload["subject"], body=dict(contentType="HTML", content=payload["html"]),
                             toRecipients=[dict(emailAddress=dict(address=to))],
                             replyTo=[dict(emailAddress=dict(address=payload["reply"]))])))
            return True
        return smtp_deliver(config, payload)
    except (OSError, ValueError, AttributeError, smtplib.SMTPException, KeyError):
        return False


def deliver(messages, state=None):
    for args in messages:
        if configured(state):
            _delivery.submit(send, *args, state)
        else:
            send(*args, state)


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
    deliver(state.get("_mail", []), state)


def issue(state, kind, to=None):
    owner = state["owner"]
    now = time.time()
    if owner.get(kind, {}).get("issued", 0) > now - 60:
        return
    code = secrets.token_urlsafe(32)
    owner[kind] = dict(issued=now, expires=now + 1800, digest=hashlib.sha256(code.encode()).hexdigest())
    message = "Enter this one-time code in Blasto Core within 30 minutes: " + code
    if to and to != address(owner.get("email")):
        state.setdefault("_mail", []).append((to, kind, message))
    else:
        queue(state, kind, message)


def handle(state, method, path, data, admin, connected, stored, owner_user_id="owner"):
    from .fleet import Denied
    owner = state.get("owner") or {}
    email = owner.get("email")
    if method == "POST" and path in ("/api/auth/forgot-password", "/api/auth/verify-email/request"):
        reset = path.endswith("forgot-password")
        # Accept the email on the owner user record as well as the saved recovery email.
        account_email = address((state.get("users") or {}).get("owner", {}).get("email"))
        requested = address(data.get("email"))
        target = requested if requested and requested in (address(email), account_email) else None
        if target and (reset or not owner.get("verified")):
            issue(state, "password_reset" if reset else "email_verification", target)
        if reset:
            return {"ok": True, "mail_configured": configured(state), "recovery_email_set": bool(email or account_email)}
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
        current = mode(state)
        return dict(features, configured=configured(state), mode=current, provider=current if current != "outbox" else None,
                    providers=list(PROVIDERS), config=public_config(state),
                    email=email, verified=bool(owner.get("verified")), tested=owner.get("tested"))
    if method == "GET" and path == "/api/email/config":
        return dict(providers=list(PROVIDERS), config=public_config(state), configured=configured(state), mode=mode(state))
    if method == "PUT" and path == "/api/email/config":
        return dict(ok=True, config=save_config(state, data), mode=mode(state), configured=configured(state))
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
        ok = send(to, "notification", "Your Blasto Core test email arrived.", state)
        owner["tested"] = configured(state) and ok
        return dict(ok=ok, mode=mode(state))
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
        checks = dict(owner=bool(state.get("owner")), storage=stored, email=configured(state) and owner.get("tested"),
                      worker=connected(), services={"bots", "vibe"} <= clients, mobile=not clients.isdisjoint(mobile_clients))
        return dict(features, progress=progress, backend="fleet.json", database=database_choice(state.get("storage", {})),
                    database_options=list(DATABASE_OPTIONS), recommended_database=RECOMMENDED_DATABASE, steps=[
            dict(id=k, title=v, status="complete" if checks[k] else "optional" if k in ("services", "mobile") else "pending")
            for k, v in steps.items()])
    raise Denied()
