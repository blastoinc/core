"""Blasto Core owner workspace connectors. Called under the fleet lock."""

import base64
import hashlib
import hmac
import http.client
import imaplib
import ipaddress
import json
import os
import re
import secrets
import smtplib
import socket
import tempfile
import time
import urllib.error
from email.message import EmailMessage
from urllib.parse import quote, urlencode, urlsplit
from cryptography.fernet import Fernet, InvalidToken

from . import connector_rules as rules, databases, environment, signing
from .connections import CATALOG, broker_url, grant_due, oauth_client
from .auth import challenge, exchange
from .human import now
from .i18n import CATALOGS, t

TYPES = ["mcp", "rest", "mail_dav", "webhook"]
META = dict(
    api_version="2026-12-22",
    capabilities=[
        "accounts",
        "oauth",
        "mail",
        "calendar",
        "files",
        "contacts",
        "tasks",
        "apple/device-bridge",
        "actions",
        "custom",
    ],
)
BRIDGE = ["events", "contacts", "reminders", "notes"]
FIELDS = "id provider account_label email scopes status auth_mode last_sync_at health category type".split()
ROUTES = {
    "mail/messages": ["GET"],
    "mail/drafts": ["POST"],
    "mail/send": ["POST"],
    "calendar/calendars": ["GET"],
    "calendar/events": ["GET", "POST", "PATCH"],
    "files": ["GET"],
    "contacts": ["GET"],
    "tasks": ["GET", "POST"],
    "actions/invoke": ["POST"],
}


class ConnectorError(ValueError):
    """A failure the user can fix. The key names its message in the catalogs, and the field names a label in them."""

    def __init__(self, key, status=0, field=None):
        super().__init__(key)
        self.key, self.status, self.field = key, status, field

    def text(self, lang):
        return t(self.key, lang, status=self.status, field=t(self.field, lang) if self.field else "")


class HttpError(ValueError):
    """A refused request, or status 0 when nobody answered. The code and message only help the rules to explain it."""

    def __init__(self, status=0, reply=None, step=""):
        super().__init__("Request failed")
        reply = reply if isinstance(reply, dict) else {}
        detail = reply.get("detail")
        codes = (reply.get("name"), detail.get("status") if isinstance(detail, dict) else None, reply.get("error"), reply.get("code"))
        self.status, self.step = status, step
        # A sign-in server accepted the saved credentials before the service refused this request.
        self.exchanged = False
        self.code = next((x for x in codes if isinstance(x, str)), "")[:200]
        self.detail = reply["message"][:200] if isinstance(reply.get("message"), str) else ""


class Note:
    """A test that passed with something the user should know."""

    def __init__(self, key):
        self.key = key


def secrets_of(provider):
    return [f["name"] for f in CATALOG.get(provider, {}).get("fields", []) if f.get("secret")]


def main_secret(a, saved, given=None):
    """Where the main secret of a pasted key is. It can be saved or sent under another name than the one in the catalog."""
    def texts(c):
        names = ("access_token", "token", "api_key", "api_key_secret", "auth_token")
        return {k: isinstance(c[k], str) and bool(c[k].strip()) for k in names if k in c}

    return rules.secret(dict(auth_mode=a["auth_mode"], fields=secrets_of(a["provider"]), saved=texts(saved), given=texts(given or {})))


def tidy(a):
    """Trim pasted keys and drop empty values."""
    def state(v):
        if not isinstance(v, str):
            return "none" if v is None else "other"
        return "text" if v.strip() else "blank" if v else "empty"

    steps = rules.credentials(dict(auth_mode=a["auth_mode"], fields=secrets_of(a["provider"]),
                                   credentials=[dict(name=k, state=state(v)) for k, v in a["credentials"].items()]))
    a["credentials"] = {k: v.strip() if step == "trim" else v
                        for (k, v), step in zip(a["credentials"].items(), steps) if step != "remove"}


def label_of(provider, name):
    return next((k for k in (f"field_{provider}_{name}", "field_" + name) if k in CATALOGS["en"]), "field_token")


def check(ok):
    if not ok:
        raise ValueError()


def category_of(provider):
    return CATALOG.get(provider, {}).get("category", "Custom")


def verify_webhook(secret, body, signature):
    return hmac.compare_digest(
        "sha256=" + hmac.new(secret.encode(), body, "sha256").hexdigest(), signature
    )


def validate_url(url, allow_local=False):
    u = urlsplit(url)
    check(
        u.scheme in ("http", "https")
        and u.hostname
        and u.username is None
        and not u.fragment
        and not re.search(r"[\\\s\x00-\x1f]", url)
    )
    host = u.hostname.rstrip(".").lower()
    check(u.port != 0 and "%" not in host)
    if allow_local or os.getenv("BLASTO_ALLOW_LOCAL_CONNECTORS") == "1":
        return u
    check(
        host not in ("localhost", "metadata.google.internal")
        and not host.endswith((".localhost", ".local", ".internal"))
    )
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        try:
            ip = ipaddress.ip_address(socket.inet_aton(host))
        except OSError:
            check("." in host and re.fullmatch("[a-z0-9.-]+", host))
            return u
    check(ip.is_global and not ip.is_multicast and not getattr(ip, "ipv4_mapped", None))
    return u


def streamed(raw):
    """The JSON-RPC response in an event stream. A server can send empty events and notifications before it."""
    events = [parsed(x[5:]) for x in raw.splitlines() if x.startswith(b"data:")]
    events = [x for x in events if isinstance(x, dict)]
    kinds = ["answer" if "result" in x or "error" in x else "message" if x else "" for x in events]
    kind = rules.stream("answer" in kinds, "message" in kinds)
    return events[kinds.index(kind)] if kind else {}


def parsed(raw):
    return json.loads(raw) if raw.lstrip().startswith((b"{", b"[")) else {}


def request(method, url, headers, body=None, seen=None):
    u = validate_url(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    try:
        addr = socket.getaddrinfo(u.hostname, port, type=socket.SOCK_STREAM)[0][4][0]
    except OSError:
        raise HttpError() from None
    validate_url("http://" + ("[" + addr + "]" if ":" in addr else addr))
    conn = (
        http.client.HTTPSConnection
        if u.scheme == "https"
        else http.client.HTTPConnection
    )(u.hostname, port, timeout=15)
    # Connect only to the validated address, preserving hostname verification and SNI.
    conn._create_connection = lambda *args, **kwargs: socket.create_connection(
        (addr, port), 15
    )
    try:
        conn.request(
            method, (u.path or "/") + ("?" + u.query if u.query else ""), body, headers
        )
        r = conn.getresponse()
        raw = r.read(4_000_001)
        if not 200 <= r.status < 300:
            try:
                reply = parsed(raw)
            except ValueError:
                reply = {}
            raise HttpError(r.status, reply)
        check(len(raw) <= 4_000_000)
        if seen is not None:
            seen["session"] = r.getheader("Mcp-Session-Id")
        if not raw or method == "HEAD":
            return {}
        if method in ("PROPFIND", "REPORT"):
            from .mail_adapter import multistatus

            return multistatus(raw)
        return streamed(raw) if "event-stream" in r.getheader("Content-Type", "") else parsed(raw)
    except (OSError, http.client.HTTPException):
        raise HttpError() from None
    finally:
        conn.close()


def sign_in(url, form, http, headers=None):
    """Ask a sign-in server for an access token."""
    try:
        reply = http("POST", url, {"Content-Type": "application/x-www-form-urlencoded"} | (headers or {}), urlencode(form).encode())
    except HttpError as e:
        raise HttpError(e.status, step="exchange") from None
    token = reply.get("access_token") if isinstance(reply, dict) else None
    found = rules.grant(200, isinstance(token, str) and bool(token.strip()))
    if not found["ok"]:
        raise HttpError(found["status"], step="exchange")
    return token


def client(provider, app):
    c = oauth_client(provider, app)
    if not c:
        return
    key, secret, redirect = c
    o = CATALOG[provider]["oauth"].copy()
    if "{tenant}" in o["authorize"]:
        tenant = os.getenv("BLASTO_OAUTH_" + provider.upper() + "_TENANT", "")
        if not re.fullmatch("[a-z0-9-]+", tenant):
            return
        for k in ("authorize", "token"):
            o[k] = o[k].replace("{tenant}", tenant)
    callback = redirect.replace("/connections/", "/connectors/")
    broker = os.getenv("BLASTO_OAUTH_MODE") == "broker"
    return (
        key,
        secret,
        o,
        callback,
        broker_url() + "/callback/" + provider if broker else callback,
    )


def providers(app=None):
    rows = []
    for p, item in CATALOG.items():
        o = item.get("oauth", {})
        mode = (
            ("broker" if os.getenv("BLASTO_OAUTH_MODE") == "broker" else "direct")
            if client(p, app)
            else "unconfigured"
        )
        rows.append(
            {
                k: v
                for k, v in item.items()
                if k not in ("legacy_auth_modes", "operations", "oauth")
            }
            | dict(
                oauth_mode=mode,
                oauth_available=mode != "unconfigured",
                broker_url=broker_url(),
                required_scopes=o.get("scope", "").replace(",", " ").split(),
                capabilities=item.get("capabilities", list(item.get("operations", {}))),
            )
        )
    return dict(
        providers=rows,
        categories=list(dict.fromkeys(x["category"] for x in rows)),
        custom_types=TYPES,
        broker_url=broker_url(),
    )


def safe_result(x):
    if isinstance(x, dict):
        return {
            k: safe_result(v)
            for k, v in x.items()
            if not re.search(
                "token|secret|password|api.?key|authorization|cookie|headers|credentials",
                k,
                re.I,
            )
        }
    if isinstance(x, list):
        return list(map(safe_result, x))
    return x


def redact(data, secrets, *, keys=True):
    def clean(value):
        if isinstance(value, list):
            return [clean(v) for v in value]
        if isinstance(value, dict):
            return {(clean(k) if keys else k): clean(v) for k, v in value.items()}
        if isinstance(value, str):
            for secret in secrets:
                value = value.replace(secret, "[REDACTED]")
        return value

    return clean(data)


def values(x):
    if isinstance(x, dict):
        for v in x.values():
            yield from values(v)
    elif isinstance(x, list):
        for v in x:
            yield from values(v)
    elif isinstance(x, str) and x:
        yield x


def validate_custom(a):
    if a.get("credentials", {}).get("authorize_url"):
        auth = validate_url(a["credentials"]["authorize_url"])
        check(not auth.query and auth.scheme == "https")
    if a.get("credentials", {}).get("token_url"):
        validate_url(a["credentials"]["token_url"])
    for k in ("url", "base_url"):
        if a.get(k):
            validate_url(a[k])
    if a["type"] == "mail_dav":
        found = False
        for k in ("imap", "smtp", "caldav", "carddav", "imap_host", "smtp_host"):
            if v := a.get(k):
                if isinstance(v, dict):
                    v = v["host"]
                validate_url(v if "://" in v else "https://" + v)
                found = True
        check(found)
    else:
        validate_url(a.get("url") or a["base_url"])


def mailbox(*args):
    """Use the built-in mail adapter and report its failures like those of a web service."""
    from .mail_adapter import mail

    try:
        return mail(*args)
    except (imaplib.IMAP4.error, smtplib.SMTPAuthenticationError):
        raise HttpError(401) from None
    except OSError:
        raise HttpError() from None


def custom(a, test, d, http):
    validate_custom(a)
    c = a["credentials"]
    url = a.get("url") or a.get("base_url")
    kind = a["type"]
    if kind == "mail_dav":
        route = "test" if test else d["action"]
        check(
            route
            in (
                "test",
                "mail/messages",
                "calendar/calendars",
                "calendar/events",
                "contacts",
                "tasks",
            )
        )
        return mailbox(a, route, "GET", d, http)
    mode = a.get("auth_mode")
    h = {"Content-Type": "application/json", **c.get("headers", {})}
    check(
        all(
            re.fullmatch("[a-zA-Z0-9_-]+", k)
            and k.lower()
            not in ("host", "content-length", "transfer-encoding", "connection")
            and not re.search("[\r\n]", v)
            for k, v in h.items()
        )
    )
    if mode == "basic":
        h["Authorization"] = (
            "Basic "
            + base64.b64encode((c["username"] + ":" + c["password"]).encode()).decode()
        )
    elif mode == "api_key":
        h["X-API-Key"] = c["api_key"]
    elif mode == "oauth2_client_credentials":
        h["Authorization"] = "Bearer " + sign_in(
            c["token_url"],
            dict(grant_type="client_credentials", client_id=c["client_id"], client_secret=c["client_secret"]),
            http,
        )
    elif c.get("token") or c.get("access_token"):
        h["Authorization"] = "Bearer " + (c.get("token") or c["access_token"])
    method = "POST"
    payload = d.get("payload", d.get("input", {}))
    if kind == "rest" and not test:
        action = a.get("actions", {}).get(d.get("action"))
        if not action:
            for path, ops in a.get("openapi", {}).get("paths", {}).items():
                for verb, entry in ops.items():
                    if (
                        isinstance(entry, dict)
                        and entry.get("operationId") == d.get("action")
                        and d.get("action")
                    ):
                        action = dict(method=verb, path=path)
        if action:
            method = action["method"].upper()
            check(method in ("POST", "GET", "PATCH", "PUT", "DELETE"))
            url = url.rstrip("/") + "/" + action["path"].lstrip("/")
        else:
            check(not d.get("action"))
    validate_url(url)

    def send(method, payload, *seen):
        body = (
            None
            if method in ("GET", "HEAD")
            else json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        )
        if mode == "hmac" or c.get("hmac_secret"):
            h["X-Blasto-Signature"] = (
                "sha256="
                + hmac.new(
                    (c.get("hmac_secret") or c["secret"]).encode(), body or b"", "sha256"
                ).hexdigest()
            )
        sent = [h.get(k) or "" for k in ("Authorization", "X-Blasto-Signature", "Mcp-Session-Id")]
        return redact(http(method, url, h, body, *seen), list(values([c, sent[0].partition(" ")[2], sent])))

    if kind == "mcp":
        return mcp(send, h, test, d.get("action"), payload)
    if kind != "rest" or not test:
        return send(method, payload)
    method = "HEAD"
    while True:
        try:
            return send(method, payload)
        except HttpError as e:
            step = rules.probe(method, e.status)
            if step == "note":
                return Note("hub_note_post_only")
            if step != "GET":
                raise
            method = step


def mcp(send, h, test, name, given):
    """Open an MCP session when the server has them, then list its tools or call one."""
    info = dict(name="Blasto Core", version=META["api_version"])
    call = dict(
        jsonrpc="2.0",
        id=1,
        method="tools/list" if test else "tools/call",
        params={} if test else dict(name=name, arguments=given),
    )
    check(test or isinstance(name, str))
    h["Accept"] = "application/json, text/event-stream"
    seen, refused, hello = {}, None, {}
    try:
        hello = send("POST", dict(jsonrpc="2.0", id=0, method="initialize",
                                  params=dict(protocolVersion="2025-11-25", capabilities={}, clientInfo=info)), seen)
    except HttpError as e:
        refused = e
    result, session = hello.get("result") if isinstance(hello, dict) else None, seen.get("session") or ""
    chosen = rules.handshake(bool(result), refused.status if refused else 200,
                             result.get("protocolVersion") if isinstance(result, dict) else None,
                             dict(given=bool(session), visible=not re.search(r"[^\x21-\x7e]", session)))
    if not chosen["version"]:
        raise refused
    h["MCP-Protocol-Version"] = chosen["version"]
    if chosen["stateless"]:
        h["Mcp-Method"] = call["method"]
        if not test:
            h["Mcp-Name"] = name
        call["params"]["_meta"] = {
            "io.modelcontextprotocol/protocolVersion": chosen["version"],
            "io.modelcontextprotocol/clientInfo": info,
            "io.modelcontextprotocol/clientCapabilities": {},
        }
    else:
        if chosen["session"]:
            h["Mcp-Session-Id"] = session
        try:
            send("POST", dict(jsonrpc="2.0", method="notifications/initialized"))
        except HttpError:
            pass  # The next request reports a server that does not answer.
    reply = send("POST", call)
    if not rules.tools_reply(test, isinstance(reply, dict) and bool(reply.get("error"))):
        raise HttpError(200, step="reply")
    return reply


def replied(result, provider):
    """Whether a provider reply reports success. Cloudflare sends "errors": [] with every success."""
    if result.get("ok") is False or result.get("errors"):
        return False
    return result.get("success") is not False or not (
        provider == "cloudflare" or isinstance(result.get("errors"), list)
    )


def cloudflare_account(value):
    return isinstance(value, str) and bool(re.fullmatch("[0-9a-fA-F]{32}", value))


def cloudflare_checks(account_id, account_token):
    """The API paths that can verify a token, in order, and the message when none does."""
    if account_id:
        if not cloudflare_account(account_id):
            return [], "hub_account_id_invalid"
        base = "accounts/" + account_id
        paths = [base + "/tokens/verify", base]
        # Account tokens belong to an account, so the user endpoint never accepts them.
        return paths + ([] if account_token else ["user/tokens/verify"]), "hub_cloudflare_rejected"
    if account_token:
        return ["accounts"], "hub_account_id_needed"
    return ["user/tokens/verify", "accounts"], "hub_cloudflare_rejected"


def verify_cloudflare(a, token, http):
    paths, advice = cloudflare_checks(a.get("account_id"), token.startswith("cfat_"))
    headers = {"Authorization": "Bearer " + token, "User-Agent": "Blasto Core"}
    for path in paths:
        try:
            reply = http("GET", "https://api.cloudflare.com/client/v4/" + path, headers, None)
        except Exception:
            continue  # Refused here. Try the next check.
        if not isinstance(reply, dict) or not replied(reply, "cloudflare"):
            continue
        result = reply.get("result")
        if path.endswith("/tokens/verify"):
            status = result.get("status") if isinstance(result, dict) else None
            if status == "active":
                return {}
            if status in ("disabled", "expired"):
                break
        elif path != "accounts" or isinstance(result, list) and result:
            return {}
    raise ConnectorError(advice)


def signed(sign, *given):
    try:
        return sign(*given)
    except Exception:
        raise ConnectorError("hub_private_key_invalid") from None


def operation(a, route, method, d, http):
    p = a["provider"]
    c = a["credentials"]
    if p in ("apple", "imap_smtp"):
        return mailbox(a, route, method, d, http)
    token = next((x for x in map(c.get, ("access_token", "token", "api_key")) if isinstance(x, str) and x), "")
    action = "profile" if route == "test" else d.get("action") if route == "actions/invoke" else None
    keys = [str(c.get(k) or "") for k in secrets_of(p) if k not in ("service_account_json", "private_key")]
    account, key_file = signing.service_account(c.get("service_account_json"))
    scheme = re.match(r"(bearer|bot|flyv1)\s", token, re.I)
    plan = rules.plan(dict(
        provider=p, auth_mode=a["auth_mode"], profile=action == "profile", settings=a.get("settings"), has=c, token=bool(token),
        broken=any(re.search(r"[^\x20-\x7e]", x) for x in [token, *keys]), key_file=key_file, pem="PRIVATE KEY" in str(c.get("private_key")),
        personal=token.startswith("pk_"), pair=":" in token, scheme=scheme[1].lower() if scheme else "",
        tenant=os.getenv("BLASTO_OAUTH_" + p.upper() + "_TENANT", ""), company=bool(d.get("company")),
        base=os.getenv("ORIGIN_API_URL", "").rstrip("/") if p == "origin" else "",
    ))
    if plan["missing"]:
        raise ConnectorError("hub_fields_needed", field=label_of(p, plan["missing"]))
    if plan["advice"]:
        raise ConnectorError(plan["advice"])
    if plan["exchange"] == "database":
        check(action == "profile")
        local = os.getenv("BLASTO_ALLOW_LOCAL_CONNECTORS") == "1"
        if failed := databases.test(p, c, a.get("settings") or {}, validate_url, http, local):
            raise ConnectorError(failed)
        return {"signed_in": True}
    # OAuth grants keep the plain profile request. Pasted tokens can lack access to it and still be valid.
    if p == "cloudflare" and route == "test" and a["auth_mode"] != "oauth":
        return verify_cloudflare(a, token, http)
    if plan["strip"]:
        token = token[len(plan["strip"]):].strip()
    exchanged = False
    if plan["exchange"] in ("client_credentials", "refresh_token"):
        ident, headers = dict(client_id=a["settings"]["client_id"], client_secret=c["client_secret"]), {}
        if plan.get("style") == "basic":
            headers["Authorization"] = "Basic " + base64.b64encode(":".join(ident.values()).encode()).decode()
            ident = {}
        more = dict(scope=plan["scope"], audience=plan.get("audience"),
                    refresh_token=c["refresh_token"] if plan["exchange"] == "refresh_token" else "")
        token = sign_in(plan["address"], dict(grant_type=plan["exchange"], **ident) | {k: v for k, v in more.items() if v},
                        http, headers)
        exchanged = True
    if plan["exchange"] == "service_account":
        try:
            assertion = signing.google_assertion(account, plan["scope"], plan["address"])
        except Exception:
            raise ConnectorError("hub_key_file_invalid") from None
        token = sign_in(plan["address"], dict(
            grant_type="urn:ietf:params:oauth:grant-type:jwt-bearer", assertion=assertion), http)
        exchanged = True
    if plan["exchange"] == "apple":
        # Signed here, so Apple has not accepted it yet.
        token = signed(signing.apple_token, c["private_key"], a["settings"]["key_id"], plan["issuer"],
                       plan.get("audience"), plan.get("bundle"))
        if plan.get("note"):
            return Note(plan["note"]) if route == "test" else {}
    if plan.get("signed_in"):
        return {"signed_in": exchanged}
    filled = {str(k): str(v) for k, v in c.items()} | dict(token=token)
    h = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Blasto Core",
        **{k: re.sub(r"{(\w+)}", lambda m: filled[m[1]], v) for k, v in plan["headers"].items()},
    }
    if plan["basic"]:
        # Some services want the key as the user name. The plan then holds the whole pair and names no secret.
        pair = f"{plan['basic']}:{filled[plan['secret']]}" if plan["secret"] else plan["basic"].replace("{token}", token)
        h["Authorization"] = "Basic " + base64.b64encode(pair.encode()).decode()
    ops = CATALOG[p].get("operations", {})
    body = d.get("input", {})
    if route in ("actions/invoke", "test"):
        check(action in ("profile", "repos", "channels", "teams"))
        url = action == "profile" and plan["profile"] or ops[action]
        method = "GET"
        if " " in url:
            method, url = url.split()
        if plan["query"]:
            body = {"query": plan["query"]}
        elif "body" in plan:
            body = plan["body"]
        elif p == "dropbox":
            body = None
    else:
        key = route
        if route == "tasks" and method == "POST" and "create" in ops:
            key = "create"
        if d.get("id") and (route in ("mail/messages", "files") or method == "PATCH"):
            key += "/:id"
        url = ops.get(key) or ops[route] + ("/{id}" if key.endswith("/:id") else "")
        check(method != "PATCH" or d.get("id"))
        if route in ("mail/send", "mail/drafts"):
            to = d["to"] if isinstance(d["to"], list) else [d["to"]]
            if p == "google":
                msg = EmailMessage()
                msg["To"] = ", ".join(to)
                msg["Subject"] = d["subject"]
                msg.set_content(d["body"])
                body = dict(raw=base64.urlsafe_b64encode(msg.as_bytes()).decode())
            else:
                body = dict(
                    subject=d["subject"],
                    body=dict(contentType="Text", content=d["body"]),
                    toRecipients=[dict(emailAddress=dict(address=x)) for x in to],
                )
            if (p == "google") == (route == "mail/drafts"):
                body = dict(message=body)
        if route == "calendar/events" and method != "GET":
            body = {
                ("summary" if p == "google" else "subject"): d["title"],
                **{
                    k: dict(dateTime=d[k], timeZone=d.get("timezone", "UTC"))
                    for k in ("start", "end")
                    if k in d
                },
            }
        if route == "tasks":
            title = d.get("title")
            if method == "POST":
                check(title)
                body = {
                    "microsoft": dict(title=title),
                    "asana": dict(
                        data=dict(name=title, projects=[d.get("project_id")])
                    ),
                    "clickup": dict(name=title),
                    "trello": dict(name=title, idList=d.get("list_id")),
                    "jira": dict(
                        fields=dict(
                            summary=title,
                            project=dict(key=d.get("project_id")),
                            issuetype=dict(name="Task"),
                        )
                    ),
                }.get(p, {})
            if p in ("linear", "monday"):
                query = (
                    "{ issues { nodes { id title } } }"
                    if p == "linear"
                    else "{ boards { items_page { items { id name } } } }"
                )
                if title and method == "POST":
                    ident = json.dumps(str(d["list_id"]))
                    query = (
                        "mutation { issueCreate(input:{teamId:"
                        + ident
                        + ",title:"
                        + json.dumps(title)
                        + "}) { issue { id title } } }"
                        if p == "linear"
                        else "mutation { create_item(board_id:"
                        + ident
                        + ",item_name:"
                        + json.dumps(title)
                        + ") { id name } }"
                    )
                body = dict(query=query)
                method = "POST"
        if p == "dropbox":
            method = "POST"
            body = dict(path=d.get("id", ""))
            if d.get("q") and not d.get("id"):
                url = url.replace("list_folder", "search_v2")
                body = dict(query=d["q"])
        elif d.get("q") and method == "GET":
            if p == "box":
                url = "https://api.box.com/2.0/search"
            if p == "microsoft" and route == "files":
                url = url.replace("root/children", "root/search(q='{q}')")
            elif p == "google" and route == "contacts":
                url = (
                    url.split("?")[0].replace("/me/connections", ":searchContacts")
                    + "?readMask=names,emailAddresses&"
                    + urlencode(dict(query=d["q"]))
                )
            else:
                url += ("&" if "?" in url else "?") + urlencode(
                    {
                        {"microsoft": "$search", "box": "query", "jira": "jql"}.get(
                            p, "q"
                        ): d["q"]
                    }
                )
        if p == "asana" and method == "GET":
            url += "?project={project_id}"

    def sub(m):
        k = m[1]
        v = str(d.get(k, "primary" if k == "calendar_id" else ""))
        check(v and v not in (".", ".."))
        return quote(v, safe="")

    if plan["from"] and plan["to"]:
        url = url.replace(plan["from"], plan["to"])
    url = re.sub(r"{(\w+)}", sub, url)
    if plan.get("key"):
        url += ("&" if "?" in url else "?") + urlencode({plan["key"]: token})
    if plan["exchange"] == "aws":
        h |= signing.aws_headers(url, plan.get("service", "sts"), plan["region"], c)
    if plan["exchange"] == "cloudkit":
        h |= signed(signing.cloudkit_headers, url, a["settings"]["key_id"], c["private_key"])
    try:
        result = http(
            method, url, h, json.dumps(body).encode() if method != "GET" else None
        )
    except HttpError as e:
        e.exchanged = exchanged
        raise
    if isinstance(result, dict) and not replied(result, p):
        raise HttpError(200, result, "reply")
    return redact(result, [token]) if token else result


def normalize(result):
    if isinstance(result, dict):
        for (
            k
        ) in "value messages items files entries connections contacts tasks issues data matches".split():
            if isinstance(result.get(k), list):
                result = result[k]
                break
        else:
            data = result.get("data", {})
            if "issues" in data:
                result = data["issues"]["nodes"]
            elif "boards" in data:
                result = [i for b in data["boards"] for i in b["items_page"]["items"]]

    def item(x):
        if not isinstance(x, dict):
            return x
        return dict(
            x,
            title=x.get("title")
            or x.get("subject")
            or x.get("summary")
            or x.get("name")
            or x.get("displayName")
            or x.get("fields", {}).get("summary"),
            id=x.get("id") or x.get("resourceName"),
        )

    return (
        dict(items=list(map(item, result)))
        if isinstance(result, list)
        else dict(item=item(result))
    )


def github_credentials(root):
    """Every user's connected GitHub credentials. Tasks can receive them, so worker reports are redacted with them."""
    values = []
    for path in (root / "connectors.enc", *root.glob("hub*.enc")):
        hub = Hub(root)
        hub.path = path
        values += [v for a in hub.github() for k in ("access_token", "token", "api_key", "GITHUB_TOKEN", "refresh_token")
                   if isinstance(v := a["credentials"].get(k), str) and v]
    return values


class Hub:
    def __init__(self, root, app=None, http=None, owner_user_id="owner"):
        from .tenants import validate_user_id

        self.owner_user_id = validate_user_id(owner_user_id)
        self.path = root / "connectors.enc"
        if owner_user_id != "owner":
            suffix = hashlib.sha256(owner_user_id.encode()).hexdigest()
            self.path = root / f"hub.{suffix}.enc"
        elif (root / "hub.enc").exists():
            self.path = root / "hub.enc"
        self.http = http or request
        self.app = app

    def load(self):
        key = os.getenv("BLASTO_CONNECTOR_KEY") or environment.secret_key()
        if not key:
            file = self.path.with_suffix(".key")
            if not file.exists():
                with os.fdopen(
                    os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb"
                ) as f:
                    f.write(Fernet.generate_key())
            key = file.read_text()
        self.cipher = Fernet(
            base64.urlsafe_b64encode(hashlib.sha256(key.encode()).digest())
        )
        self.db = (
            json.loads(self.cipher.decrypt(self.path.read_bytes()))
            if self.path.exists()
            else dict(accounts={}, custom={}, pending={})
        )

    def save(self):
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as f:
            f.write(self.cipher.encrypt(json.dumps(self.db).encode()))
        os.replace(f.name, self.path)

    def github(self, lock=None):
        """The user's GitHub accounts. With a lock, first renew the sign-ins that are about to expire."""

        def rows():
            return [a for a in self.db["accounts"].values() if a["provider"] == "github"]

        def due():
            return [a for a in rows() if a["auth_mode"] == "oauth" and grant_due(a["credentials"])]

        if not self.path.exists():
            return []
        try:
            self.load()
        except (InvalidToken, OSError, ValueError):
            return []  # A changed key must not hide the accounts in Connections.
        if lock and due():
            with lock():
                # An earlier request may have renewed the sign-in. A refresh token can work only once.
                self.load()
                for a in due():
                    try:
                        self.renew(a, "before")
                    except Exception:
                        pass  # keep the stored token; the GitHub call reports any failure
        return rows()

    def public(self, a):
        row = {k: a[k] for k in FIELDS if k in a} | dict(category=category_of(a["provider"]))
        if a.get("account_id"):
            row["provider_account_id"] = a["account_id"]
        if a.get("settings"):
            row["settings"] = a["settings"]
        names = secrets_of(a["provider"])
        main = main_secret(a, a["credentials"])["field"] if names else ""
        if saved := [k for k in names if a["credentials"].get(k) or k == main]:
            row["credential_fields"] = saved
        return redact(
            row,
            list(values(a["credentials"])),
            keys=False,
        )

    def handle(self, method, path, data, lang="en"):
        reply = self.answer(method, path, data, lang)
        code = reply[0] if isinstance(reply, tuple) else 200
        location = rules.callback_return(f"{method} {path} {code}")
        return (302, location, "") if location else reply

    def answer(self, method, path, data, lang):
        if path == "providers" and method == "GET":
            return META | providers(self.app)
        if path == "mail/send" and data.get("confirm_send") is not True:
            return (
                400,
                META | dict(error=t("hub_confirm", lang)),
                "",
            )
        try:
            self.load()
            result = self.run(method, path, data, lang)
            if isinstance(result, tuple):
                return result
            return META | result
        except Exception as exc:
            text = exc.text(lang) if isinstance(exc, ConnectorError) else t("hub_failure", lang)
            return (
                400,
                META | dict(error=text),
                "",
            )

    def custom_client(self, a):
        """The OAuth client that a custom connection describes."""
        c = a["credentials"]
        check(a["auth_mode"] == "oauth2_pkce" and validate_url(c["token_url"]).scheme == "https")
        o = dict(authorize=c["authorize_url"], token=c["token_url"], scope=" ".join(a["scopes"]))
        base = (os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL", "")).rstrip("/")
        callback = base + "/api/connectors/oauth/custom/callback"
        return c["client_id"], c.get("client_secret"), o, callback, callback

    def token(self, p, connected, payload):
        """Send one request to the token endpoint of a client and return the grant to keep."""
        key, secret, o, *_ = connected
        style = o.get("style")
        basic = style in ("basic", "basic_form")
        if not basic:
            payload[rules.client_field(p)] = key
            if secret:
                payload.update(client_secret=secret)
        try:
            result = (
                self.http(
                    "POST",
                    o["token"],
                    {"Content-Type": "application/x-www-form-urlencoded"},
                    urlencode(payload).encode(),
                )
                if p == "custom"
                else exchange(
                    o["token"],
                    payload,
                    form=style not in ("basic", "json"),
                    basic=key + ":" + secret if basic else None,
                )
            )
        except HttpError as e:
            raise HttpError(e.status, step="refresh") from None
        except urllib.error.HTTPError as e:
            raise HttpError(e.code, step="refresh") from None
        except OSError:
            raise HttpError(step="refresh") from None
        found = rules.grant(200, isinstance(result.get("access_token"), str) and bool(result["access_token"].strip()))
        if not found["ok"]:
            raise HttpError(found["status"], step="refresh")
        grant = {k: result[k] for k in ("access_token", "refresh_token") if result.get(k)}
        ends = rules.expiry(dict(expires_in=result.get("expires_in"), now=time.time()))["expires_at"]
        if ends is not None:
            grant["expires_at"] = ends
        return grant, result

    def renew(self, a, stage, status=0, retried=False):
        """Renew a sign-in when the policy says so for this stage of a request. Returns whether it changed."""
        c, custom_type = a["credentials"], a.get("type")
        connected = None
        if a["auth_mode"] == "oauth":
            connected = client(a["provider"], self.app)
        elif a["auth_mode"] == "oauth2_pkce":
            validate_custom(a)
            connected = self.custom_client(a)
        expires = c.get("expires_at")
        facts = dict(auth_mode=a["auth_mode"], refresh_token=bool(c.get("refresh_token")), client=bool(connected),
                     expires_at=expires if isinstance(expires, (int, float)) else None, now=time.time(),
                     stage=stage, status=status, retried=retried)
        step = rules.refresh(facts)
        if step == "none":
            return False
        if step == "reconnect":
            raise ConnectorError("hub_reconnect")
        try:
            grant, _ = self.token("custom" if custom_type else a["provider"], connected,
                                  dict(grant_type="refresh_token", refresh_token=c["refresh_token"]))
        except HttpError as e:
            if rules.refresh(facts | dict(failed=True, now=time.time())) == "none":
                return False
            raise self.explain(a, e) from None
        c.pop("expires_at", None)
        c.update(grant)
        self.save()
        return True

    def explain(self, a, e, test=False):
        found = rules.outcome(dict(
            provider=a["provider"], cause=e.step, status=e.status, code=e.code, message=e.detail, test=test,
            oauth=a["auth_mode"] in ("oauth", "oauth2_pkce"),
            exchanged=e.exchanged))
        return Note(found["key"]) if found["ok"] else ConnectorError(found["key"], e.status)

    def attempt(self, a, test, work):
        """Send a request with a current sign-in and explain a refusal."""
        self.renew(a, "before")
        retried = False
        while True:
            try:
                return work()
            except HttpError as e:
                if self.renew(a, e.step or "service", e.status, retried):
                    retried = True
                    continue
                found = self.explain(a, e, test)
                if isinstance(found, ConnectorError):
                    raise found from None
                return found

    def details(self, a, d):
        """Keep the details that are not secret, such as a region, apart from the credentials."""
        given = {}
        for source in (d.get("credentials") or {}, d.get("settings") or {}, d):
            for k in rules.DETAILS.get(a["provider"], []):
                if k in source:
                    given[k] = str(source[k]) if type(source[k]) is int else source[k]
        for k in rules.DETAILS.get(a["provider"], []):
            a["credentials"].pop(k, None)
        if not given:
            return
        kept = rules.settings(a["provider"], given)
        if kept["invalid"]:
            raise ConnectorError("hub_detail_invalid", field=label_of(a["provider"], kept["invalid"]))
        a["settings"] = {k: v for k, v in (a.get("settings", {}) | kept["settings"]).items() if v}
        if "email" in kept["settings"]:
            a["email"] = kept["settings"]["email"]

    def run(self, m, path, d, lang="en"):
        parts = path.split("/")
        kind = parts[0]
        if kind == "oauth":
            _, p, action = parts
            return self.oauth(p, action, m, d)
        if path == "apple/device-bridge":
            if m == "GET":
                return dict(collections=BRIDGE, mode="snapshot")
            check(m == "POST")
            snapshot = d["snapshot"]
            check(all(k in BRIDGE and isinstance(v, list) for k, v in snapshot.items()))
            self.db["snapshot"] = snapshot
            self.save()
            return dict(synced={k: len(v) for k, v in snapshot.items()})
        if kind in ("accounts", "custom"):
            rows = self.db[kind]
            if len(parts) == 1 and m == "GET":
                return {kind: [self.public(a) for a in rows.values()]}
            if len(parts) == 1:
                check(m == "POST")
                p = d["provider"] if kind == "accounts" else d["type"]
                if kind == "custom":
                    check(p in TYPES)
                spec = CATALOG[p] if kind == "accounts" else {}
                a = dict(
                    id=secrets.token_hex(16),
                    owner_user_id=self.owner_user_id,
                    provider=p,
                    category=category_of(p),
                    account_label=spec.get("display_name", p),
                    email="",
                    auth_mode=(
                        "none"
                        if not spec
                        else spec["auth_modes"][-1] if p != "apple" else "app_password"
                    ),
                    scopes=[],
                    health="unknown",
                    status="connected",
                    last_sync_at=None,
                    created_at=now(),
                    credentials={},
                )
                if kind == "custom":
                    a["type"] = p
            else:
                a = rows[parts[1]]
                if len(parts) == 3:
                    check(
                        m == "POST"
                        and (
                            parts[2] == "test"
                            or kind == "custom"
                            and parts[2] == "invoke"
                        )
                    )
                    if a["provider"] == "apple" and a["auth_mode"] == "device_bridge":
                        check("snapshot" in self.db)
                        result = {}
                    else:
                        test = parts[2] == "test"
                        result = self.attempt(
                            a,
                            test,
                            lambda: custom(a, test, d, self.http)
                            if kind == "custom"
                            else operation(a, "test", m, d, self.http),
                        )
                    if parts[2] == "invoke":
                        return dict(
                            result=redact(
                                safe_result(result), list(values(a["credentials"]))
                            )
                        )
                    a["health"] = "ok"
                    self.save()
                    note = dict(note=t(result.key, lang)) if isinstance(result, Note) else {}
                    return dict(ok=True, health="ok", account=self.public(a)) | note
                check(len(parts) == 2)
                if m == "DELETE":
                    del rows[a["id"]]
                    self.save()
                    return dict(ok=True)
                check(m == "PATCH")
            for k in (
                "email",
                "account_label",
                "auth_mode",
                "scopes",
                "preset",
                "tls",
                "imap",
                "smtp",
                "caldav",
                "carddav",
                "imap_host",
                "smtp_host",
                "actions",
                "openapi",
                "tools",
                "url",
                "base_url",
            ):
                if k in d:
                    a[k] = d[k]
            if "label" in d:
                a["account_label"] = d["label"]
            for k in ("email", "account_label", "auth_mode"):
                check(isinstance(a[k], str))
            check(
                isinstance(a["scopes"], list)
                and all(isinstance(s, str) for s in a["scopes"])
            )
            saved, given = a["credentials"], dict(d.get("credentials") or {})
            for (
                k
            ) in "token api_key access_token password app_password headers hmac_secret".split() + secrets_of(a["provider"]):
                if k in d:
                    given[k] = d[k]
            a["credentials"] = saved | given
            # An empty account ID removes the saved one, so read it before the empty values go.
            if a["provider"] == "cloudflare":
                for source in (a["credentials"], d):
                    for k in ("CLOUDFLARE_ACCOUNT_ID", "account_id"):
                        if k not in source:
                            continue
                        value = source[k].strip() if isinstance(source[k], str) else source[k]
                        if source is not d:
                            del source[k]
                        if value and not cloudflare_account(value):
                            raise ConnectorError("hub_account_id_invalid")
                        a["account_id"] = value or None
            if kind == "accounts":
                # The secret moves to the name in the catalog, and a new one also replaces a secret saved under another name.
                main = main_secret(a, saved, given)
                for k in main["drop"]:
                    a["credentials"].pop(k, None)
                if main["source"]:
                    a["credentials"][main["field"]] = (given if main["source"] == "given" else saved)[main["name"]]
                tidy(a)
                self.details(a, d)
            if kind == "custom":
                check(
                    a["auth_mode"]
                    in (
                        "none",
                        "api_key",
                        "bearer",
                        "basic",
                        "oauth2_pkce",
                        "oauth2_client_credentials",
                        "hmac",
                        "app_password",
                    )
                )
                validate_custom(a)
            else:
                check(a["auth_mode"] in CATALOG[a["provider"]]["auth_modes"])
                check(a["credentials"] or a["auth_mode"] == "device_bridge")
                if a["provider"] == "apple" and a["auth_mode"] != "device_bridge":
                    validate_custom(
                        dict(CATALOG["apple"]["endpoints"], **a, type="mail_dav")
                    )
                if a["provider"] == "imap_smtp":
                    preset = CATALOG["imap_smtp"]["presets"][a.get("preset", "custom")]
                    if a.get("preset", "custom") != "custom":
                        a.update(preset)
                    validate_custom(dict(a, type="mail_dav"))
            a["updated_at"] = now()
            rows[a["id"]] = a
            self.save()
            return {"account" if kind == "accounts" else "connector": self.public(a)}
        route = path
        if re.fullmatch(r"(mail/messages|files)/[^/]+", path):
            route, d["id"] = path.rsplit("/", 1)
            check(m == "GET")
        check(m in ROUTES[route])
        a = self.db["accounts"][d["account_id"]]
        if (
            a["provider"] == "apple"
            and a["auth_mode"] == "device_bridge"
            and m == "GET"
            and route in ("calendar/events", "tasks", "contacts")
        ):
            return normalize(
                safe_result(self.db.get("snapshot", {})).get(
                    {"calendar/events": "events", "tasks": "reminders"}.get(
                        route, route
                    ),
                    [],
                )
            )
        result = self.attempt(a, False, lambda: operation(a, route, m, d, self.http))
        result = redact(safe_result(result), list(values(a["credentials"])))
        return dict(result=result) if route == "actions/invoke" else normalize(result)

    def oauth(self, p, action, m, d):
        if p == "custom":
            ident = (
                self.db["pending"][d["state"]]["custom"]
                if action == "callback"
                else d["account_id"]
            )
            a = self.db["custom"][ident]
            validate_custom(a)
            connected = self.custom_client(a)
            check(urlsplit(connected[3]).scheme == "https" and urlsplit(connected[3]).hostname)
        else:
            connected = client(p, self.app)
        key, secret, o, callback, redirect = connected
        check(m == "POST" or m == "GET" and action in ("callback", "start"))
        pending = self.db["pending"]
        if action == "start":
            verifier = secrets.token_urlsafe(48)
            state = secrets.token_urlsafe(32)
            self.db["pending"] = {
                k: v for k, v in pending.items() if v["exp"] > time.time()
            }
            self.db["pending"][state] = dict(
                provider=p,
                custom=ident if p == "custom" else None,
                exp=time.time() + 600,
                verifier=verifier,
                redirect=redirect,
                label=d.get("account_label", CATALOG[p]["display_name"]),
            )
            self.save()
            params = dict(
                code_challenge=challenge(verifier), code_challenge_method="S256"
            )
            if redirect != callback:
                url = broker_url() + "/start/" + p
                params.update(return_url=callback, client_state=state)
            else:
                url = o["authorize"]
                params[rules.client_field(p)] = key
                params.update(
                    response_type="code",
                    state=state,
                    redirect_uri=callback,
                    **o.get("params", {}),
                )
                if o["scope"]:
                    params["scope"] = o["scope"]
            url += "?" + urlencode(params)
            return (
                (302, url, "")
                if m == "GET"
                else dict(
                    authorize_url=url,
                    state=state,
                    oauth_mode="broker" if redirect != callback else "direct",
                )
            )
        if action == "callback":
            flow = pending[d["state"]]
            if m == "GET" and (d.get("error") or not d.get("code")):
                check(
                    flow["exp"] > time.time()
                    and flow["provider"] == p
                    and flow["redirect"] == redirect
                )
                del pending[d["state"]]
                self.save()
                return 302, "/?oauth=connect#settings", ""
            flow = pending.pop(d["state"])
            check(
                flow["exp"] > time.time()
                and flow["provider"] == p
                and flow["redirect"] == redirect
                and d["code"]
            )
            self.save()
            payload = dict(
                code=d["code"],
                redirect_uri=redirect,
                grant_type="authorization_code",
                code_verifier=flow["verifier"],
            )
        else:
            if p != "custom":
                a = self.db["accounts"][d["account_id"]]
                check(a["provider"] == p and a["auth_mode"] == "oauth")
            if action == "revoke":
                if o.get("revoke"):
                    params = dict(token=a["credentials"]["access_token"])
                    if p == "discord":
                        params.update(client_id=key, client_secret=secret)
                    self.http(
                        "POST",
                        o["revoke"],
                        {"Content-Type": "application/x-www-form-urlencoded"},
                        urlencode(params).encode(),
                    )
                if p == "custom":
                    for k in ("access_token", "refresh_token", "expires_at"):
                        a["credentials"].pop(k, None)
                else:
                    del self.db["accounts"][a["id"]]
                self.save()
                return dict(ok=True)
            check(action == "refresh" and self.renew(a, "asked"))
            return {"connector" if p == "custom" else "account": self.public(a)}
        credentials, result = self.token(p, connected, payload)
        if p == "custom":
            a["credentials"].update(credentials)
            self.save()
            return dict(connector=self.public(a))
        company = d.get("realmId")
        return self.run(
            "POST",
            "accounts",
            dict(
                provider=p,
                auth_mode="oauth",
                credentials=credentials,
                account_label=flow["label"],
                scopes=result.get("scope", o["scope"]).split(),
                # QuickBooks names the company only in this redirect.
                **(dict(settings=dict(realm_id=company)) if rules.callback_company(p, company) else {}),
            ),
        )


def github_request(account, action, repo, args, http):
    """Only fixed GitHub operations on the repository stored in the grant."""
    credentials = account["credentials"]
    token = credentials.get("access_token") or credentials.get("token") or credentials.get("api_key")
    check(token)
    headers = {"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
               "User-Agent": "Blasto Core", "Content-Type": "application/json"}
    base = "https://api.github.com/repos/" + repo
    if action == "read":
        path = args.get("path", "")
        check(isinstance(path, str) and len(path) <= 500)
        if path:
            check(all(re.fullmatch(r"[a-zA-Z0-9_.-]+", part) and part not in (".", "..") for part in path.split("/")))
        result = http("GET", base + "/contents/" + path, headers)
        def entry(row):
            return {k: row[k] for k in ("name", "path", "type", "sha", "size", "encoding", "content") if k in row}
        return [entry(row) for row in result] if isinstance(result, list) else entry(result)
    branch = args["branch"]
    check(re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", branch))
    if action == "branch":
        check(re.fullmatch("[a-fA-F0-9]{40}", args["sha"]))
        path, body = "/git/refs", dict(ref="refs/heads/" + branch, sha=args["sha"])
    else:
        check(action == "pull" and re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", args["base"]))
        check(isinstance(args["title"], str) and 0 < len(args["title"]) <= 256)
        path, body = "/pulls", dict(title=args["title"], head=branch, base=args["base"])
    result = http("POST", base + path, headers, json.dumps(body).encode())
    return {k: result[k] for k in ("ref", "number", "html_url") if k in result}
