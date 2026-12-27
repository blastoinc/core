"""Project-scoped connections. Only an executing worker needs resolved values."""

import base64
import contextlib
import fcntl
import threading
import hmac
import json
import os
import re
import secrets
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from cryptography.fernet import Fernet, InvalidToken

_held = threading.local()

from . import ai_keys, connector_rules, environment
from .human import now
from .i18n import t
from .models import _check_name

CATALOG = {item["provider"]: item for item in json.loads(Path(__file__).with_name("catalog.json").read_text())}
OAUTH_REASON = ("OAuth requires a stable HTTPS callback URL and OAuth client credentials. "
                "API Key / Token works anywhere immediately.")


def broker_url():
    return os.getenv("BLASTO_OAUTH_BROKER_URL", "https://oauth.blasto.dev").rstrip("/")


def oauth_client(provider, app=None):
    if "oauth" not in CATALOG.get(provider, {}):
        return None
    prefix = "FOREMAN_OAUTH_" + provider.upper() + "_CLIENT_"
    if os.getenv(prefix.replace("FOREMAN_", "BLASTO_") + "ID"):
        prefix = prefix.replace("FOREMAN_", "BLASTO_")
    key, secret = os.getenv(prefix + "ID"), os.getenv(prefix + "SECRET")
    if provider == "github" and not (key and secret):
        key, secret = os.getenv("GITHUB_CLIENT_ID"), os.getenv("GITHUB_CLIENT_SECRET")
        if app and not (key and secret):
            key, secret = app["id"], app["secret"]
    base = (os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL", "")).rstrip("/")
    broker = os.getenv("BLASTO_OAUTH_MODE") == "broker"
    if broker and key and not secret:
        secret = ""
    if not (key and key.strip() and (broker or secret and secret.strip())) or re.search(r"\s", base):
        return None
    try:
        parts = urlsplit(base)
        if parts.port == 0:
            return None
    except ValueError:
        return None
    if ((parts.scheme == "https" or broker and parts.scheme == "http" and parts.hostname in ("127.0.0.1","localhost")) and parts.hostname and parts.username is None
            and not (parts.query or parts.fragment or parts.path)):
        return key, secret, base + "/api/connections/oauth/" + provider + "/callback"


def catalog(app=None):
    result = []
    for provider, item in CATALOG.items():
        if "legacy_auth_modes" not in item:
            continue
        item = dict(item, auth_modes=item["legacy_auth_modes"])
        available = "oauth" in item["auth_modes"] and bool(oauth_client(provider, app))
        reason = OAUTH_REASON if "oauth" in item["auth_modes"] else "This provider uses API Key / Token."
        result.append({k: v for k, v in item.items() if k not in ("oauth", "operations", "legacy_auth_modes", "fields")} |
                      dict(oauth_available=available, oauth_reason=None if available else reason))
    return result


def redact(data, values, *, keys=True):
    return make_redactor(values, keys=keys)(data)


def make_redactor(values, *, keys=True):
    """Scrub structured events and both literal and JSON-escaped subprocess output."""
    patterns = set()
    for value in values:
        if isinstance(value, str) and len(value) >= 6:
            patterns.update((value, json.dumps(value)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1]))
    if not patterns:
        return lambda item: item
    ordered = sorted(patterns, key=len, reverse=True)

    def clean(item):
        if isinstance(item, str):
            for pattern in ordered:
                item = item.replace(pattern, "[REDACTED]")
        elif isinstance(item, dict):
            return {(clean(k) if keys else k): clean(v) for k, v in item.items()}
        elif isinstance(item, list):
            return [clean(v) for v in item]
        return item

    return clean


# Version 1 encrypts the complete document. Derive separate keys per random nonce,
# use HMAC-SHA256 as a counter stream, then authenticate the ciphertext before decoding.
def _key(key, purpose, nonce):
    return hmac.digest(key, b"foreman-secrets-v1/" + purpose + nonce, "sha256")


def _crypt(data, key, nonce):
    stream = _key(key, b"stream", nonce)
    result = bytearray()
    for offset in range(0, len(data), 32):
        block = hmac.digest(stream, offset.to_bytes(8), "sha256")
        result.extend(x ^ y for x, y in zip(data[offset:offset + 32], block))
    return bytes(result)


def _seal(document, key):
    nonce = secrets.token_bytes(32)
    data = _crypt(json.dumps(document).encode(), key, nonce)
    tag = hmac.digest(_key(key, b"mac", nonce), data, "sha256")
    return {"version": 1, "encrypted": base64.b64encode(nonce + tag + data).decode()}


def _open(envelope, key):
    if envelope.get("version") != 1 or not key:
        raise ValueError(t("secret_store_key_error"))
    raw = base64.b64decode(envelope["encrypted"], validate=True)
    nonce, tag, data = raw[:32], raw[32:64], raw[64:]
    if not hmac.compare_digest(tag, hmac.digest(_key(key, b"mac", nonce), data, "sha256")):
        raise ValueError("Secret store authentication failed")
    return json.loads(_crypt(data, key, nonce))


# Connection fields that identify or configure an account but are not credentials.
NON_SECRET_FIELDS = frozenset({
    "AWS_DEFAULT_REGION", "CLOUDFLARE_ACCOUNT_ID", "AZURE_CLIENT_ID", "AZURE_TENANT_ID",
    "AZURE_SUBSCRIPTION_ID", "GOOGLE_CLOUD_PROJECT", "JIRA_BASE_URL", "JIRA_EMAIL", "DD_SITE",
    "TWILIO_ACCOUNT_SID",
})


def oauth_tokens(result):
    """Keep the refresh token and expiry of an OAuth grant next to its access token."""
    info = {}
    if isinstance(result.get("refresh_token"), str) and result["refresh_token"].strip():
        info["refresh_token"] = result["refresh_token"]
    ends = connector_rules.expiry(dict(expires_in=result.get("expires_in"), now=time.time()))["expires_at"]
    if ends is not None:
        info["expires_at"] = ends
    return info


def grant_due(info):
    """Whether to renew a sign-in now: it has a refresh token and expires within a minute."""
    return bool(info.get("refresh_token")) and info.get("expires_at", float("inf")) <= time.time() + 60


def account_options(data, fallback, previous=None):
    previous = previous or {}
    label = data.get("account_label", data.get("label", previous.get("account_label", fallback))).strip() or fallback
    if len(label) > 100 or not label.isprintable():
        raise ValueError("Invalid account label")
    projects = data.get("projects", data.get("scopes", previous.get("projects", ["*"])))
    if not isinstance(projects, list) or not projects:
        raise ValueError("Choose at least one project")
    if projects != ["*"]:
        for project in projects:
            _check_name("project", project)
    default = data.get("is_default", previous.get("is_default", False))
    if not isinstance(default, bool):
        raise ValueError("Invalid default")
    return dict(account_label=label, projects=list(dict.fromkeys(projects)), is_default=default)


def _environment(data, provider, mode, previous):
    spec = CATALOG[provider]
    updates = data.get("env", data.get("values", {}))
    if not isinstance(updates, dict) or mode not in spec["auth_modes"]:
        raise ValueError("Invalid credentials")
    if provider == "custom":
        name = data.get("name", next(iter(previous or updates), ""))
        if not re.fullmatch("[A-Za-z_][A-Za-z_0-9]*", name) or set(updates) - {name}:
            raise ValueError("Invalid variable name")
        env = {name: data.get("value", updates.get(name, next(iter(previous.values()), None)))}
    else:
        fields = [spec["oauth"]["env_var"]] if mode == "oauth" else spec["env_vars"]
        if "value" in data or "token" in data:
            updates = {**updates, fields[0]: data.get("value", data.get("token"))}
        if provider == "github" and "GH_TOKEN" in updates:
            updates = updates.copy()
            alias = updates.pop("GH_TOKEN")
            if alias and updates.get("GITHUB_TOKEN", alias) != alias:
                raise ValueError("Conflicting GitHub aliases")
            if alias:
                updates["GITHUB_TOKEN"] = alias
        if set(updates) - set(fields):
            raise ValueError("Unknown credential field")
        env = {**previous, **updates}
        for name in spec["optional"]:
            if env.get(name) is None:
                env.pop(name, None)
        if set(fields) - set(spec["optional"]) - env.keys():
            raise ValueError("Missing required credential")
    if not all(isinstance(v, str) and v.strip() and "\0" not in v for v in env.values()):
        raise ValueError("Invalid secret value")
    return env


def _metadata(item):
    env = item["env"]
    source = {"source": item["source"]} if "source" in item else {}
    return {k: item[k] for k in ("id", "provider", "account_label", "is_default", "auth_mode",
                                 "projects", "created_at", "updated_at")} | dict(
        env_vars=list(env), status="connected",
        masked_preview={k: "****" + (v[-4:] if len(v) >= 6 else "") for k, v in env.items()},
    ) | source


def _group(item):
    return (item["provider"], next(iter(item["env"])) if item["provider"] == "custom" else None)


def _names(item):
    return {"GITHUB_TOKEN", "GH_TOKEN"} if item["provider"] == "github" else item["env"].keys()


class SecretStore:
    """An atomic snapshot. Fleet serializes mutations under its existing process lock."""

    def __init__(self, root):
        self.request_user_id = "owner"
        self.path = Path(root) / "secrets.json"
        self.changed = False
        self._key = environment.secret_key().encode()
        document = {"connections": []}
        if self.path.exists():
            document = json.loads(self.path.read_bytes())
            if "fernet" in document:
                try:
                    cipher = Fernet(self.path.with_suffix(".key").read_bytes())
                    document = json.loads(cipher.decrypt(document["fernet"].encode()))
                except (InvalidToken, OSError) as exc:
                    raise ValueError("Cannot decrypt local connections") from exc
            elif "encrypted" in document:
                document = _open(document, self._key)
        self._items = document["connections"]
        # GitHub accounts from Connectors. They are never saved here or sent to workers.
        self._linked = []
        # Server-only OAuth application credentials never participate in worker resolution.
        self.app = document.get("github_app")
        self.workers_ai = document.get("workers_ai")
        self.user_workers_ai = document.get("user_workers_ai", {})
        self.ai_defaults = document.get("ai_defaults", {})
        self.user_ai_keys = document.get("user_ai_keys", {})

    def _owned(self, owner_user_id):
        return [i for i in self._items if i.get("owner_user_id", "owner") == owner_user_id]

    def _links(self, owner_user_id):
        return [i for i in self._linked if i["owner_user_id"] == owner_user_id]

    def link(self, owner_user_id="owner", *, refresh=True):
        """Offer the user's GitHub accounts from Connectors after the ones saved here, once per token."""
        from .connectors import Hub

        hub = Hub(self.path.parent, self.app, owner_user_id=owner_user_id)
        self._linked = []
        for account in hub.github(self._mutation_lock if refresh else None):
            credentials = account["credentials"]
            token = next((v for k in ("access_token", "token", "api_key", "GITHUB_TOKEN")
                          if isinstance(v := credentials.get(k), str) and v.strip()), None)
            github = [i for i in self._owned(owner_user_id) + self._linked if i["provider"] == "github"]
            if account["status"] != "connected" or not token or any(i["env"]["GITHUB_TOKEN"] == token for i in github):
                continue
            item = {k: account[k] for k in ("id", "provider", "account_label", "auth_mode")} | dict(
                owner_user_id=owner_user_id, projects=["*"], is_default=not github, source="connectors",
                created_at=account.get("created_at", ""), updated_at=account.get("updated_at", ""),
                env={"GITHUB_TOKEN": token})
            if credentials.get("refresh_token"):
                item["oauth"] = {"refresh_token": credentials["refresh_token"]}
            self._linked.append(item)

    def _cipher(self):
        """The key file of a store without FOREMAN_SECRET_KEY, created on first use."""
        root, key_file = self.path.parent, self.path.with_suffix(".key")
        root.mkdir(parents=True, exist_ok=True)
        if not (root / ".gitignore").exists():
            (root / ".gitignore").write_text("*\n")
        if not key_file.exists():
            with os.fdopen(os.open(key_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
                f.write(Fernet.generate_key())
        return Fernet(key_file.read_bytes())

    def seal(self, value):
        """Encrypt a value that waits outside this store, such as the code of a sign-in in progress."""
        return _seal(value, self._key) if self._key else {"fernet": self._cipher().encrypt(json.dumps(value).encode()).decode()}

    def unseal(self, sealed):
        try:
            return _open(sealed, self._key) if "encrypted" in sealed else json.loads(self._cipher().decrypt(sealed["fernet"].encode()))
        except InvalidToken as exc:
            raise ValueError("Cannot decrypt a pending sign-in") from exc

    def _save(self):
        document = dict(connections=self._items, github_app=self.app, workers_ai=self.workers_ai,
                        user_workers_ai=self.user_workers_ai, ai_defaults=self.ai_defaults,
                        user_ai_keys=self.user_ai_keys)
        if self._key:
            document = _seal(document, self._key)
        root = self.path.parent
        root.mkdir(parents=True, exist_ok=True)
        if not (root / ".gitignore").exists():
            (root / ".gitignore").write_text("*\n")
        if not self._key:
            document = {"fernet": self._cipher().encrypt(json.dumps(document).encode()).decode()}
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            try:
                os.fchmod(tmp.fileno(), 0o600)
                tmp.write(json.dumps(document).encode())
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, self.path)
            finally:
                Path(tmp.name).unlink(missing_ok=True)

    def set_ai_key(self, provider, key, uid=None):
        """Only an explicit deployment default uses the global namespace."""
        keys = self.ai_defaults if uid is None else self.user_ai_keys.setdefault(uid, {})
        if key is None:
            keys.pop(provider, None)
        else:
            keys[provider] = key
        if uid is not None and not keys:
            self.user_ai_keys.pop(uid)
        self._save()

    def clear_ai_keys(self, uid):
        if self.user_ai_keys.pop(uid, None):
            self._save()

    def set_workers_ai(self, credentials, owner_user_id="owner"):
        if owner_user_id == "owner":
            self.workers_ai = credentials
        elif credentials:
            self.user_workers_ai[owner_user_id] = credentials
        else:
            self.user_workers_ai.pop(owner_user_id, None)
        self._save()

    def set_app(self, app):
        self.app = app
        self._save()

    @contextlib.contextmanager
    def _mutation_lock(self):
        """Share the fleet mutation lock; reentrant because fleet requests already hold it."""
        root = self.path.parent
        depth = getattr(_held, "depth", 0)
        if depth:
            _held.depth = depth + 1
            try:
                yield
            finally:
                _held.depth -= 1
            return
        root.mkdir(parents=True, exist_ok=True)
        with (root / "fleet.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _held.depth = 1
            try:
                yield
            finally:
                _held.depth = 0

    def refresh(self, items, owner_user_id="owner"):
        """Renew OAuth access tokens that expire within a minute when a refresh token exists."""
        def due(item):
            return grant_due(item.get("oauth") or {})

        items = [i for i in items if i.get("owner_user_id", "owner") == owner_user_id]
        if not any(due(i) for i in items):
            return
        with self._mutation_lock():
            # Reload under the lock so concurrent vault edits are never overwritten.
            current = SecretStore(self.path.parent)
            fresh = {i["id"]: i for i in current._owned(owner_user_id)}
            before, renewed = {}, {}
            for item in items:
                latest = fresh.get(item["id"])
                if not latest:
                    continue
                info = latest.get("oauth") or {}
                client = oauth_client(latest["provider"], current.app) if due(latest) else None
                if client:
                    client_id, secret, _ = client
                    oauth = CATALOG[latest["provider"]]["oauth"]
                    style = oauth.get("style")
                    payload = dict(grant_type="refresh_token", refresh_token=info["refresh_token"])
                    if style not in ("basic", "basic_form"):
                        payload.update(client_id=client_id, client_secret=secret)
                    try:
                        from .auth import exchange
                        result = exchange(oauth["token"], payload, form=style not in ("json", "basic"),
                                          basic=f"{client_id}:{secret}" if style in ("basic", "basic_form") else None)
                        token = result["access_token"]
                        if isinstance(token, str) and token.strip():
                            before[latest["id"]] = info["refresh_token"]
                            latest["env"][oauth["env_var"]] = token
                            # The end of the replaced token never applies to the new one.
                            latest["oauth"] = {k: v for k, v in info.items() if k != "expires_at"} | oauth_tokens(result)
                            renewed[latest["id"]] = latest
                    except Exception:
                        pass  # keep the stored token; the provider call reports any failure
                item["env"].update(latest["env"])
                if latest.get("oauth"):
                    item["oauth"] = latest["oauth"]
            if renewed:
                # Merge onto whatever is stored now so edits made meanwhile survive.
                latest_store = SecretStore(self.path.parent)
                for item in latest_store._owned(owner_user_id):
                    source = renewed.get(item["id"])
                    if source and (item.get("oauth") or {}).get("refresh_token") == before[item["id"]]:
                        var = CATALOG[item["provider"]]["oauth"]["env_var"]
                        item["env"][var] = source["env"][var]
                        item["oauth"] = source["oauth"]
                latest_store._save()
            # Keep this snapshot current for any later save by the same request.
            self._items = [fresh.get(i["id"], i) if any(i is x for x in items) else i for i in self._items]

    def values(self, owner_user_id="owner"):
        credentials = self.workers_ai if owner_user_id == "owner" else self.user_workers_ai.get(owner_user_id)
        return self._values(self._owned(owner_user_id) + self._links(owner_user_id), [credentials]) + list(
            self.user_ai_keys.get(owner_user_id, {}).values())

    def redaction_values(self):
        """Worker reports can include output from concurrent leases for different users."""
        return self._values(self._items, [self.workers_ai, *self.user_workers_ai.values()]) + [
            key for keys in self.user_ai_keys.values() for key in keys.values()]

    def _values(self, items, credentials):
        values = [v for item in items for k, v in item["env"].items() if k not in NON_SECRET_FIELDS]
        values += [i["oauth"]["refresh_token"] for i in items if (i.get("oauth") or {}).get("refresh_token")]
        values.extend(self.ai_defaults.values())
        values.extend(os.environ[k].strip() for k in ai_keys.ENV if k in os.environ)
        values.extend(v for k, v in os.environ.items() if k in environment.CREDENTIAL_NAMES or k in (
            "BLASTO_CONNECTOR_KEY",
            "CLOUDFLARE_EMAIL_API_TOKEN", "CLOUDFLARE_API_TOKEN", "GITHUB_CLIENT_SECRET", "SESSION_SECRET",
            "GOOGLE_TOKEN", "GMAIL_TOKEN", "MICROSOFT_TOKEN", "APP_PASSWORD", "SMTP_PASSWORD"
        ) or k.startswith(("FOREMAN_OAUTH_", "BLASTO_OAUTH_")) and k.endswith("_CLIENT_SECRET"))
        values.extend(c["token"] for c in credentials if c)
        if self.app:
            values.append(self.app["secret"])
        return values

    def list(self, owner_user_id="owner"):
        items = self._owned(owner_user_id) + self._links(owner_user_id)
        return redact([_metadata(item) for item in items], self.values(owner_user_id), keys=False)

    def create(self, data, owner_user_id="owner"):
        return self._upsert(data, None, owner_user_id)

    def _find(self, key, owner_user_id="owner"):
        for item in self._owned(owner_user_id):
            if item["id"] == key:
                return item
        raise KeyError("Unknown connection")

    def sign_in(self, provider, person, options, env, oauth, owner_user_id="owner"):
        """Save a sign-in. person is the ID that the service gives the user. The same person signing in again renews
        the saved sign-in with its label and projects instead of adding a second one."""
        data = dict(provider=provider, auth_mode="oauth", env=env, oauth=oauth)
        plan = connector_rules.returning(person, bool(options["is_default"]), [
            dict(id=i["id"], oauth=i["auth_mode"] == "oauth", person=i.get("person", ""), is_default=bool(i["is_default"]))
            for i in self._owned(owner_user_id) if i["provider"] == provider])
        if plan["options"] == "given":
            data = options | data
        old = self._find(plan["id"], owner_user_id) if plan["id"] else None
        return self._upsert(data | dict(is_default=plan["is_default"]), old, owner_user_id, person)

    def update(self, key, data, owner_user_id="owner"):
        return self._upsert(data, self._find(key, owner_user_id), owner_user_id)

    def _upsert(self, data, old, owner_user_id, person=""):
        prev = old or {}
        provider = data.get("provider", prev.get("provider", "custom"))
        mode = data.get("auth_mode", prev.get("auth_mode", "api_key"))
        if old and (provider != old["provider"] or mode != old["auth_mode"]):
            raise ValueError("Cannot change provider or authentication mode")
        env = _environment(data, provider, mode, prev.get("env", {}))
        fallback = next(iter(env)) if provider == "custom" else CATALOG[provider]["display_name"]
        options = account_options(data, fallback, prev)
        stamp = now()
        item = dict(owner_user_id=owner_user_id, id=prev.get("id") or secrets.token_hex(16), provider=provider, auth_mode=mode,
                    env=env, created_at=prev.get("created_at", stamp), updated_at=stamp, **options)
        if mode == "oauth" and (data.get("oauth") or prev.get("oauth")):
            item["oauth"] = data.get("oauth") or prev["oauth"]
        if person or prev.get("person"):
            item["person"] = person or prev["person"]
        for other in self._owned(owner_user_id):
            if other is old or other["provider"] == provider:
                continue
            a, b = item["projects"], other["projects"]
            if _names(item) & _names(other) and ("*" in a or "*" in b or set(a) & set(b)):
                raise ValueError("Variable already provided in this project")
        if old:
            self._items[self._items.index(old)] = item
        else:
            self._items.append(item)
        self._defaults(owner_user_id, stamp, item if item["is_default"] else None)
        self._save()
        self.changed = self.changed or owner_user_id == "owner"
        return redact(_metadata(item), self.values(owner_user_id), keys=False)

    def _defaults(self, owner_user_id, stamp, preferred=None):
        winners = {_group(preferred): preferred} if preferred else {}
        for item in self._owned(owner_user_id):
            if item["is_default"]:
                winners.setdefault(_group(item), item)
        for item in self._owned(owner_user_id):
            default = winners.setdefault(_group(item), item) is item
            if item["is_default"] != default:
                item.update(is_default=default, updated_at=stamp)

    def delete(self, key, owner_user_id="owner"):
        self._items.remove(self._find(key, owner_user_id))
        self._defaults(owner_user_id, now())
        self._save()
        self.changed = self.changed or owner_user_id == "owner"
        return {"ok": True}

    def _scoped(self, project, ids=None, selected=True, owner_user_id="owner"):
        _check_name("project", project)
        items = [i for i in self._owned(owner_user_id) if "*" in i["projects"] or project in i["projects"]]
        if ids is not None:
            items = [i for i in items if i["id"] in ids]
            if len(items) != len(ids) or len({_group(i) for i in items}) != len(items):
                raise PermissionError("Connection outside project")
        if not selected:
            return items
        chosen = {}
        for item in items:
            if item["is_default"] or _group(item) not in chosen:
                chosen[_group(item)] = item
        return list(chosen.values())

    def resolve(self, project="default", ids=None, owner_user_id="owner", *, refresh=True):
        """Status and API key lookups skip unrelated OAuth refreshes."""
        items = self._scoped(project, ids, owner_user_id=owner_user_id)
        if refresh:
            self.refresh(items, owner_user_id)
        return {k: v for item in items for k, v in item["env"].items()}

    def github(self, project, account_id=None, owner_user_id="owner"):
        try:
            account = self.vcs(project, "github", account_id, owner_user_id)
        except PermissionError:
            account = None
        return account or next((i for i in self._links(owner_user_id) if account_id in (None, "", i["id"])), None)

    def vcs(self, project, provider, account_id=None, owner_user_id="owner"):
        items = self._scoped(project, [account_id] if account_id else None, owner_user_id=owner_user_id)
        self.refresh(items, owner_user_id)
        return next((i for i in items if i["provider"] == provider), None)

    def context(self, project="default", selected=False, owner_user_id="owner"):
        result = dict(project=project, connections=[], custom_secrets=[], prompt_snippet="")
        lines = []
        for item in self._scoped(project, selected=selected, owner_user_id=owner_user_id):
            provider = item["provider"]
            summary = {k: item[k] for k in ("id", "provider", "account_label", "is_default", "auth_mode")}
            summary.update(env_vars=list(item["env"]), status="connected")
            if provider == "custom":
                result["custom_secrets"].append(dict(summary, name=summary["env_vars"][0], label=item["account_label"]))
            else:
                result["connections"].append(summary)
            name = CATALOG[provider]["display_name"]
            tag = ", default" if item["is_default"] else ""
            lines.append(f"- {name} ({item['account_label']}{tag}): {', '.join(item['env'])}")
        if lines:
            result["prompt_snippet"] = (
                "Available environment variables (never print or commit values):\n" + "\n".join(lines)
            )
        return redact(result, self.values(owner_user_id), keys=False)
