"""Blasto Core owner workspace connectors. Called under the fleet lock."""

import base64
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import tempfile
import time
from email.message import EmailMessage
from urllib.parse import quote, urlencode, urlsplit
from cryptography.fernet import Fernet

from . import environment
from .connections import CATALOG, broker_url, oauth_client
from .auth import challenge, exchange
from .i18n import t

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
    """A failure the user can fix. The key names its message in the catalogs."""

    def __init__(self, key):
        super().__init__(key)
        self.key = key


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


def request(method, url, headers, body=None):
    u = validate_url(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    addr = socket.getaddrinfo(u.hostname, port, type=socket.SOCK_STREAM)[0][4][0]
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
        check(200 <= r.status < 300)
        raw = r.read(4_000_001)
        check(len(raw) <= 4_000_000)
        if not raw or method == "HEAD":
            return {}
        if method in ("PROPFIND", "REPORT"):
            from .mail_adapter import multistatus

            return multistatus(raw)
        if "event-stream" in r.getheader("Content-Type", ""):
            raw = next(x[5:] for x in raw.splitlines() if x.startswith(b"data:"))
        return json.loads(raw) if raw.lstrip().startswith((b"{", b"[")) else {}
    finally:
        conn.close()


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


def custom(a, test, d, http):
    validate_custom(a)
    c = a["credentials"]
    url = a.get("url") or a.get("base_url")
    kind = a["type"]
    if kind == "mail_dav":
        from .mail_adapter import mail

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
        return mail(a, route, "GET", d, http)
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
        token = http(
            "POST",
            c["token_url"],
            {"Content-Type": "application/x-www-form-urlencoded"},
            urlencode(
                dict(
                    grant_type="client_credentials",
                    client_id=c["client_id"],
                    client_secret=c["client_secret"],
                )
            ).encode(),
        )
        h["Authorization"] = "Bearer " + token["access_token"]
    elif c.get("token") or c.get("access_token"):
        h["Authorization"] = "Bearer " + (c.get("token") or c["access_token"])
    method = "HEAD" if test else "POST"
    payload = d.get("payload", d.get("input", {}))
    if kind == "mcp":
        method = "POST"
        h["Accept"] = "application/json, text/event-stream"
        payload = dict(
            jsonrpc="2.0",
            id=1,
            method="tools/list" if test else "tools/call",
            params={} if test else dict(name=d["action"], arguments=payload),
        )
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
    if kind == "webhook":
        method = "POST"
    validate_url(url)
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
    return redact(http(method, url, h, body), list(values(h)))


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


def operation(a, route, method, d, http):
    p = a["provider"]
    c = a["credentials"]
    if p in ("apple", "imap_smtp"):
        from .mail_adapter import mail

        return mail(a, route, method, d, http)
    token = c.get("access_token") or c.get("token") or c.get("api_key")
    check(token)
    # OAuth grants keep the plain profile request. Pasted tokens can lack access to it and still be valid.
    if p == "cloudflare" and route == "test" and a["auth_mode"] != "oauth":
        return verify_cloudflare(a, token, http)
    h = {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "User-Agent": "Blasto Core",
        "Notion-Version": "2022-06-28",
    }
    if p == "trello":
        check(c.get("api_key"))
        h["Authorization"] = (
            'OAuth oauth_consumer_key="'
            + c["api_key"]
            + '", oauth_token="'
            + token
            + '"'
        )
    if p == "linear" and a["auth_mode"] == "api_key":
        h["Authorization"] = token
    if p == "shopify":
        h["X-Shopify-Access-Token"] = token
    ops = CATALOG[p].get("operations", {})
    body = d.get("input", {})
    if route in ("actions/invoke", "test"):
        action = "profile" if route == "test" else d["action"]
        check(action in ("profile", "repos", "channels", "teams"))
        url = ops[action]
        method = "GET"
        if " " in url:
            method, url = url.split()
        if p in ("linear", "monday"):
            body = {
                "query": "{ " + ("viewer" if p == "linear" else "me") + " { id name } }"
            }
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
        if k == "tenant":
            t = os.environ["BLASTO_OAUTH_" + p.upper() + "_TENANT"]
            check(re.fullmatch("[a-z0-9-]+", t))
            return t
        v = str(d.get(k, "primary" if k == "calendar_id" else ""))
        check(v and v not in (".", ".."))
        return quote(v, safe="")

    url = re.sub(r"{(\w+)}", sub, url)
    result = http(
        method, url, h, json.dumps(body).encode() if method != "GET" else None
    )
    if isinstance(result, dict):
        check(replied(result, p))
    return result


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

    def public(self, a):
        row = {k: a[k] for k in FIELDS if k in a} | dict(category=category_of(a["provider"]))
        if a.get("account_id"):
            row["provider_account_id"] = a["account_id"]
        return redact(
            row,
            list(values(a["credentials"])),
            keys=False,
        )

    def handle(self, method, path, data, lang="en"):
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
            result = self.run(method, path, data)
            if isinstance(result, tuple):
                return result
            return META | result
        except Exception as exc:
            key = exc.key if isinstance(exc, ConnectorError) else "hub_failure"
            return (
                400,
                META | dict(error=t(key, lang)),
                "",
            )

    def run(self, m, path, d):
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
                        result = (
                            custom(a, parts[2] == "test", d, self.http)
                            if kind == "custom"
                            else operation(a, "test", m, d, self.http)
                        )
                    if parts[2] == "invoke":
                        return dict(
                            result=redact(
                                safe_result(result), list(values(a["credentials"]))
                            )
                        )
                    a["health"] = "ok"
                    self.save()
                    return dict(ok=True, health="ok", account=self.public(a))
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
            a["credentials"].update(d.get("credentials", {}))
            for (
                k
            ) in "token api_key access_token password app_password headers hmac_secret".split():
                if k in d:
                    a["credentials"][k] = d[k]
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
        result = operation(a, route, m, d, self.http)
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
            c = a["credentials"]
            check(
                a["auth_mode"] == "oauth2_pkce"
                and validate_url(c["token_url"]).scheme == "https"
            )
            key, secret = c["client_id"], c.get("client_secret")
            o = dict(
                authorize=c["authorize_url"],
                token=c["token_url"],
                scope=" ".join(a["scopes"]),
            )
            base = (
                os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL", "")
            ).rstrip("/")
            check(urlsplit(base).scheme == "https" and urlsplit(base).hostname)
            callback = redirect = base + "/api/connectors/oauth/custom/callback"
        else:
            key, secret, o, callback, redirect = client(p, self.app)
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
                params.update(
                    client_id=key,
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
                    for k in ("access_token", "refresh_token"):
                        a["credentials"].pop(k, None)
                else:
                    del self.db["accounts"][a["id"]]
                self.save()
                return dict(ok=True)
            check(action == "refresh")
            payload = dict(
                grant_type="refresh_token",
                refresh_token=a["credentials"]["refresh_token"],
            )
        style = o.get("style")
        basic = style in ("basic", "basic_form")
        if not basic:
            payload.update(client_id=key)
            if secret:
                payload.update(client_secret=secret)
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
        check(isinstance(result["access_token"], str) and result["access_token"])
        credentials = {
            k: result[k] for k in ("access_token", "refresh_token") if result.get(k)
        }
        if p == "custom":
            a["credentials"].update(credentials)
            self.save()
            return dict(connector=self.public(a))
        if action == "callback":
            return self.run(
                "POST",
                "accounts",
                dict(
                    provider=p,
                    auth_mode="oauth",
                    credentials=credentials,
                    account_label=flow["label"],
                    scopes=result.get("scope", o["scope"]).split(),
                ),
            )
        a["credentials"].update(credentials)
        self.save()
        return dict(account=self.public(a))
