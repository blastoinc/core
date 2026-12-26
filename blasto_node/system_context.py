"""Personal and organization context, with independent revisions and clear barriers."""

import fcntl
import hashlib
import hmac
import json
import logging
import os
import secrets
import tempfile
import threading
import urllib.request
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from cryptography.exceptions import InvalidTag

from . import environment, tenants
from .cleanup import clean_context
from .context_prompt import build_context_prompt
from .i18n import t
from .redaction import redact_context
from .secrets_vault import seal, unseal

API_VERSION = "2026-12-22"
BASE = "/api/context/system"
ORG_ID = "default"
CAPABILITIES = ["system_context", "context_global", "memory_clear", "memory_export", "memory_import", "clear_epoch"]
CATEGORIES = ("background", "interest", "preference", "convention", "project_learning", "goal")
SERVICES = ("core", "vibe", "bots", "vibe-mobile", "bots-mobile", "vibe-app", "bots-app", "pulse",
            "command-center", "pulse-mobile", "pulse-app", "command-center-mobile", "command-center-app",
            "core-desktop", "vibe-desktop", "bots-desktop", "pulse-desktop", "command-center-desktop")
PEERS = ("core", "vibe", "bots", "pulse", "command_center")
PEER_URLS = {name + "_url": "" for name in PEERS}
RESERVED = {"learn", "settings", "sync", "clear", "export", "import", "global"}
EDITABLE = {"content", "category", "confidence", "pinned", "active"}
GLOBAL_FIELDS = {"global_entries", "global_clear_epoch", "global_cleared_at"}
PERSONAL_FIELDS = {"entries", "clear_epoch", "cleared_at"}


class ContextError(ValueError):
    def __init__(self, code, status=400):
        self.code, self.status = code, status


def global_context_admin(role):
    return role in ("owner", "admin")


def failure(code, message):
    return dict(ok=False, api_version=API_VERSION, error=dict(code=code, message=message))


def normalized(value):
    return " ".join(value.lower().split())


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc(value):
    dt = datetime.fromisoformat(value)
    if dt.tzinfo != timezone.utc or "T" not in value:
        raise ValueError()
    return dt


def counter(value):
    if type(value) is not int or not 0 <= value < 2**53:
        raise ValueError()
    return value


def validate(e):
    for field in ("id", "category", "content", "source_service", "source_ref", "updated_at"):
        if not isinstance(e[field], str):
            raise ValueError()
    e["content"] = e["content"].strip()
    e["category"] = e["category"].strip().lower()
    if (not e["id"].strip() or not e["content"] or e["category"] not in CATEGORIES
            or e["source_service"] not in SERVICES or type(e["confidence"]) not in (int, float)
            or not 0 <= e["confidence"] <= 1 or not counter(e["version"])
            or any(type(e[k]) is not bool for k in ("active", "pinned"))
            or e["status"] not in ("approved", "suggested") or type(e.get("required", False)) is not bool):
        raise ValueError()
    counter(e["clear_epoch"])
    utc(e["updated_at"])
    if e["scope"] == "global":
        for key in ("id", "content", "source_ref"):
            if redact_context(e[key], company=True) != e[key]:
                raise ContextError("secret_detected")
    elif "required" in e or e["status"] != "approved":
        raise ValueError()
    e["pinned"] = e["active"] and e["pinned"]
    return e


def rank(e):
    # Equal versions always favor a tombstone, even over a later live copy.
    return e["version"], not e["active"], utc(e["updated_at"]), e["pinned"]


def peer_entries(entries):
    """Peer sync attributes changes at the receiver. Keep local audit identities private."""
    return [{k: v for k, v in e.items() if k != "updated_by"} for e in entries]


def sync_scope(body):
    """Infer which stores a legacy or mixed snapshot addresses before resolving its user."""
    scope = body.get("scope", "user")
    if scope not in ("user", "global", "all"):
        raise ValueError()
    entries = body.get("entries", [])
    if not isinstance(entries, list) or any(not isinstance(e, dict) for e in entries):
        raise ValueError()
    company = (scope != "user" or bool(GLOBAL_FIELDS & body.keys())
               or any(e.get("scope") == "global" for e in entries))
    personal = (scope == "all" or "clear_epoch" in body or "cleared_at" in body
                or any(e.get("scope", "user") == "user" for e in entries))
    return ("all" if personal else "global") if company else "user"


class Tier:
    """Mutate a snapshot under its store lock. Only validated entries reach save()."""

    def __init__(self, state, scope, actor):
        self.state, self.scope, self.actor = state, scope, actor
        self.company = scope == "global"
        prefix = "global_" if self.company else ""
        self.epoch = prefix + "clear_epoch"
        self.cleared = prefix + "cleared_at"
        self.automatic = prefix + "auto_learn"
        self.entries = state["entries"]
        self.positions = {e["id"]: i for i, e in enumerate(self.entries)}
        self.changed = []
        self.advanced = False
        for e in self.entries:
            e.update(scope=scope)
            e.setdefault("status", "approved")
            e.setdefault("clear_epoch", 0)
            if self.company:
                e.update(org_id=ORG_ID)
                e.setdefault("required", False)

    def find(self, key):
        return self.entries[self.positions[key]] if key in self.positions else None

    def save(self, old, entry):
        if self.company:
            entry.update(org_id=ORG_ID, updated_by=self.actor)
        if old:
            self.entries[self.positions[old["id"]]] = entry
        else:
            self.positions[entry["id"]] = len(self.entries)
            self.entries.append(entry)
        self.state["revision"] += 1
        self.state["changes"][entry["id"]] = self.state["revision"]
        self.changed.append(entry)
        return entry

    def edit(self, old, edits, when=None):
        if old is None:
            raise LookupError()
        return self.save(old, validate(dict(old, **edits, updated_at=when or stamp(),
                                            clear_epoch=self.state[self.epoch], version=old["version"] + 1)))

    def clear(self, body):
        if body.get("confirm") != "CLEAR":
            raise ContextError("confirmation_required")
        if type(body.get("disable_auto_learn", False)) is not bool:
            raise ValueError()
        if body.get("disable_auto_learn"):
            self.state[self.automatic] = False
        self.state[self.epoch] += 1
        self.advanced = True
        self.state[self.cleared] = stamp()
        for old in self.entries:
            if old["active"]:
                self.edit(old, {"active": False}, self.state[self.cleared])
        return dict(cleared_count=len(self.changed))

    def stale(self, e):
        return (e["active"] and e["clear_epoch"] < self.state[self.epoch]
                and utc(e["updated_at"]) <= utc(self.state[self.cleared]))

    def merge_barrier(self, body):
        epoch = counter(body.get(self.epoch, 0))
        at = body.get(self.cleared)
        if not epoch and not at:
            return
        when = utc(at)
        if not epoch:
            raise ValueError()
        previous = self.state[self.epoch]
        if epoch > previous or epoch == previous and when > utc(self.state[self.cleared]):
            self.advanced = True
            self.state.update({self.epoch: epoch, self.cleared: at})
            for old in self.entries:
                if self.stale(old):
                    self.edit(old, {"active": False}, at)

    def receive(self, item, *, sync=False, automatic=False):
        if item.get("scope", self.scope) != self.scope:
            raise ValueError()
        old = self.find(item.get("id"))
        fields = dict(id=uuid4().hex, category="preference", content="", source_service="core", source_ref="",
                      confidence=1, pinned=False, active=True, updated_at=stamp(), version=1)
        if sync and not fields.keys() <= item.keys():
            raise ValueError()
        keys = fields.keys() | {"required", "status", "clear_epoch"}
        values = {k: item[k] for k in keys & item.keys()}
        if not sync:
            counter(item.get("clear_epoch", 0))
            for key in ("updated_at", "version", "clear_epoch"):
                values.pop(key, None)
            values.setdefault("active", True)
        fields.update(scope=self.scope, clear_epoch=0 if sync else self.state[self.epoch], status="approved")
        if self.company:
            fields["required"] = False
        entry = validate({**fields, **({} if sync or not old else old), **values})
        if automatic and not self.state[self.automatic]:
            return
        if automatic or not old:
            content = normalized(entry["content"])
            for e in self.entries:
                if e["category"] == entry["category"] and normalized(e["content"]) == content:
                    if automatic and not e["active"]:
                        return
                    old = old or e
                    if not automatic:
                        break
        if old:
            entry["id"] = old["id"]
        if sync:
            if self.stale(entry):
                entry.update(active=False, pinned=False, clear_epoch=self.state[self.epoch])
            if old and rank(entry) <= rank(old):
                return
        else:
            if automatic and old and (not old["active"] or self.company):
                return
            values["status"] = "suggested" if self.company and automatic else "approved"
            if old:
                return self.edit(old, values | {"id": old["id"]})
            entry.update(status=values["status"])
        return self.save(old, entry)


def merge_snapshot(personal, org, body):
    entries, shared = body.get("entries", []), body.get("global_entries", [])
    if not isinstance(shared, list) or any(not isinstance(e, dict) for e in entries + shared):
        raise ValueError()
    for tier in filter(None, (personal, org)):
        tier.merge_barrier(body)
    for item in entries:
        tier = org if item.get("scope") == "global" else personal
        if tier is None:
            raise ValueError()
        tier.receive(item, sync=True)
    for item in shared:
        org.receive(item, sync=True)


def peer_reply(data, payload, pull):
    """Return what a peer synced and the reply to merge, or fail. Match contextPeer in context.blasto."""
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise ValueError()
    personal = "entries" in payload
    rows, shared = data.get("entries"), data.get("global_entries")
    if rows is None:
        rows = data.get("delta")
    if pull and personal:
        if not isinstance(rows, list) or any(not isinstance(e, dict) for e in rows):
            raise ValueError()
        # Older peers hold the owner's memory alone and name no user.
        if data.get("user_ref", "owner") != payload["user_ref"]:
            raise ValueError()
    company = ("global_entries" in payload and "global" not in data.get("unsupported_scopes", [])
               and (isinstance(shared, list) or "context_global" in data.get("capabilities", [])))
    if pull and company and data.get("org_id") != ORG_ID:
        raise ValueError()
    return personal, company, dict(data, entries=rows if personal else [],
                                   global_entries=[] if shared is None or not company else shared)


@contextmanager
def snapshot(path, defaults, read_only):
    if path is None:
        state = deepcopy(defaults)
        yield state
        if not read_only:
            defaults.update(state)
        return
    # Peer addresses belong to the organization. Only a personal store can hold retired ones.
    clean = clean_context if "peers" not in defaults else lambda state: False
    if read_only:
        # Atomic replacement permits lock-free reads without creating files.
        state = json.loads(path.read_text()) if path.exists() else {}
        if not clean(state):
            yield defaults | state
            return
    path.parent.mkdir(parents=True, exist_ok=True)
    ignore = path.parent / ".gitignore"
    if not ignore.exists():
        ignore.write_text("*\n")
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = deepcopy(defaults) | (json.loads(path.read_text()) if path.exists() else {})
        before = deepcopy(state)
        clean(state)
        yield state
        if state != before:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                tmp.write(json.dumps(state, allow_nan=False).encode())
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, path)


class SystemContextStore:
    def __init__(self, root=None, *, current="owner", core_role=None, actor=None, audit=None, received=None):
        self.current = tenants.validate_user_id(current)
        if core_role is None:
            core_role = "owner" if current == "owner" else "member"
        self.admin = global_context_admin(core_role)
        self.actor = actor or current
        # received reports company changes pulled from a peer, after the caller released its locks.
        self.audit, self.received = audit, received
        self.path = tenants.user_root(Path(root), current) / "system_context.json" if root is not None else None
        self.company_path = Path(root) / "org_context" / f"{ORG_ID}.json" if root is not None else None
        self.lock = threading.Lock()
        self.state = dict(revision=0, entries=[], changes={}, auto_learn=True, clear_epoch=0, cleared_at=None)
        self.previews = {"pending": {}}
        self.company = dict(revision=0, entries=[], changes={}, global_auto_learn=False,
                            global_clear_epoch=0, global_cleared_at=None, peers={})
        self.local_key = secrets.token_hex(32) if root is None else None

    def _key(self, local, create=False):
        if not local:
            key = environment.secret_key()
            if not key:
                raise OSError()
            return key
        if self.local_key:
            return self.local_key
        path = self.company_path.with_suffix(".key")
        if create and not path.exists():
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
                out.write(secrets.token_hex(32))
        return path.read_text()

    def peer(self, token):
        if token:
            digest = hashlib.sha256(token.encode()).hexdigest()
            with snapshot(self.company_path, self.company, True) as state:
                for name, saved in state.get("peer_tokens", {}).items():
                    if hmac.compare_digest(digest, saved["digest"]):
                        return name.removesuffix("_token")

    def request(self, method, action="", body=None, query=None, *, lang=None, peer=False, service=False, defer=False,
                report=None):
        body = {} if body is None else body
        query = query or {}
        if not isinstance(body, dict):
            raise ValueError()
        scope = query.get("scope", body.get("scope", "user"))
        sync = (method, action) == ("POST", "sync")
        if action == "learn" and "scope" not in query and "scope" not in body:
            if any(isinstance(e, dict) and e.get("scope") == "global"
                   for e in [body.get("entry"), *body.get("entries", [])]):
                scope = "global"
        if action == "global/approve":
            scope = "global"
        if sync:
            scope = sync_scope(body)
        if scope not in ("user", "global") and not (scope == "all" and (method == "GET" or sync)):
            raise ValueError()
        settings = (method, action) == ("PUT", "settings")
        shared = settings and bool(({"global_auto_learn", "peers", "peer_tokens"} | PEER_URLS.keys()) & body.keys())
        if method != "GET" and (scope != "user" or shared) and not self.admin and not (sync and (peer or service)):
            raise ContextError("forbidden", 403)
        if "source_service" in body and body["source_service"] not in SERVICES:
            raise ValueError()
        if any(type(body[k]) is not bool for k in ("explicit", "required") if k in body):
            raise ValueError()
        counter(body.get("revision", 0))
        counter(body.get("global_revision", 0))
        if method == "GET" and action not in ("", "export"):
            raise LookupError()
        preview = (method, action) == ("POST", "import/preview")
        commit = (method, action) == ("POST", "import/commit")
        read_company = method == "GET" or preview or scope == "user" and not shared
        read_user = method == "GET" or preview or ("auto_learn" not in body if settings else scope == "global")
        # An organization-only peer has no personal identity, even for epoch metadata.
        user_path = None if peer and scope == "global" else self.path
        with (self.lock, snapshot(self.company_path, self.company, read_company) as company,
              snapshot(user_path, self.state, read_user) as user):
            personal = Tier(user, "user", self.actor)
            org = Tier(company, "global", self.actor)
            tier = org if scope == "global" else personal
            tokens = company.get("peer_tokens", {})
            peers = {k: company["peers"].get(k, "") for k in PEER_URLS}
            if settings:
                self._settings(body, user, company, peers, tokens)
            data = self._apply(method, action, scope, body, query, personal, org)
            if action == "export" and query.get("format") == "markdown":
                return markdown(data["entries"], lang)
            if (method == "GET" and not action) or settings:
                data.update(auto_learn=user["auto_learn"], peers=peers,
                            peer_auth={name: bool(tokens.get(name + "_token")) for name in PEERS})
            response = dict(ok=True, api_version=API_VERSION, capabilities=CAPABILITIES, scope=scope,
                            revision=tier.state["revision"], global_revision=company["revision"],
                            can_edit_global=self.admin, global_auto_learn=company["global_auto_learn"],
                            clear_epoch=user["clear_epoch"], cleared_at=user["cleared_at"],
                            global_clear_epoch=company["global_clear_epoch"],
                            global_cleared_at=company["global_cleared_at"], **data)
            if report is not None:
                return deepcopy(response) | report
            push = not peer and (action == "clear" or sync and not (GLOBAL_FIELDS | PERSONAL_FIELDS) & body.keys()
                                 or commit and tier.changed and body.get("sync", True))
            if push:
                payload = dict(scope=scope, source_service="core", revision=response["revision"])
                if scope != "global":
                    payload.update(entries=user["entries"], user_ref=self.current,
                                   clear_epoch=user["clear_epoch"], cleared_at=user["cleared_at"])
                if scope != "user":
                    payload.update(global_entries=peer_entries(company["entries"]), org_id=ORG_ID,
                                   global_clear_epoch=company["global_clear_epoch"],
                                   global_cleared_at=company["global_cleared_at"])
        if self.audit and (shared or org.changed or org.advanced):
            verb = {"PATCH": "edit", "DELETE": "forget"}.get(method, action.rsplit("/", 1)[-1])
            self.audit(verb, [e["id"] for e in org.changed])
        if push:
            # Fleet resolves this callback only after releasing its process lock.
            def dispatch():
                if not sync:
                    result = deepcopy(response) | push_peers(peers, tokens, payload, self._key)
                    return result | {"peers": result["peer_status"]} if commit else result
                pulled = push_peers(peers, tokens, payload, self._key, self._pull)
                # Answer from the stores as they are after the peers' changes.
                return self.request(method, action, body, query, lang=lang, service=service, report=pulled)
            return dispatch if defer else dispatch()
        return deepcopy(response)

    def _pull(self, name, reply, personal, company):
        """Merge a peer's reply under fresh locks. One invalid entry leaves both stores unchanged."""
        actor = "peer:" + name
        with (self.lock, snapshot(self.company_path, self.company, not company) as shared,
              snapshot(self.path, self.state, not personal) as user):
            own, org = Tier(user, "user", actor), Tier(shared, "global", actor)
            merge_snapshot(own if personal else None, org if company else None, reply)
        if self.received and (org.changed or org.advanced):
            self.received(actor, [e["id"] for e in org.changed])
        return len(own.changed) + len(org.changed)

    def _settings(self, body, user, company, peers, tokens):
        for state, key in ((user, "auto_learn"), (company, "global_auto_learn")):
            if key in body:
                if type(body[key]) is not bool:
                    raise ValueError()
                state[key] = body[key]
                state["revision"] += 1
        urls = body.get("peers", {})
        updates = body.get("peer_tokens", {})
        if (not isinstance(urls, dict) or urls.keys() - PEER_URLS.keys() or not isinstance(updates, dict)
                or updates.keys() - {name + "_token" for name in PEERS}):
            raise ValueError()
        for key in PEER_URLS:
            if key in urls or key in body:
                url = urls.get(key, body.get(key))
                if not isinstance(url, str):
                    raise ValueError()
                if url:
                    peer_url(url)
                peers[key] = url.rstrip("/")
                company["peers"][key] = peers[key]
        if urls or body.keys() & PEER_URLS.keys() or updates:
            company["revision"] += 1
        if updates:
            local = not environment.secret_key()
            for key, value in updates.items():
                if not isinstance(value, str) or not value.isascii() or any(not 33 <= ord(c) <= 126 for c in value):
                    raise ValueError()
                if value:
                    tokens[key] = dict(local=local, digest=hashlib.sha256(value.encode()).hexdigest(),
                                       sealed=seal(self._key(local, create=True), value, ORG_ID + ":" + key))
                else:
                    tokens.pop(key, None)
            company["peer_tokens"] = tokens

    def _apply(self, method, action, scope, body, query, personal, org):
        tier = org if scope == "global" else personal
        if method == "GET":
            if action and query.get("format", "json") not in ("json", "markdown"):
                raise ValueError()
            if query.get("source_service") and query["source_service"] not in SERVICES:
                raise ValueError()
            if query.get("pinned", "") not in ("", "true", "false"):
                raise ValueError()
            q = normalized(query.get("q", ""))
            forgotten = any(query.get(k) == "true" for k in ("include_inactive", "include_forgotten"))
            suggested = not action and self.admin and query.get("include_suggested") == "true"
            entries = []
            for e in org.entries + personal.entries if scope == "all" else tier.entries:
                if (not e["active"] and not forgotten or e["status"] != "approved" and not suggested
                        or query.get("pinned") and e["pinned"] != (query["pinned"] == "true")
                        or any(query.get(k) and query[k] != e[k] for k in ("category", "source_service"))
                        or q not in normalized(e["content"])):
                    continue
                item = dict(e)
                if not self.admin:
                    item.pop("updated_by", None)
                if action:
                    for key in ("id", "content", "source_ref", "updated_by"):
                        if key in item:
                            item[key] = redact_context(item[key], company=e["scope"] == "global")
                entries.append(item)
            return dict(service="core", entries=entries)
        if method == "PUT" and action == "settings":
            return {}
        if method == "POST":
            if action in ("import/preview", "import/commit"):
                from . import memory_import
                return memory_import.handle(self.path, self.previews, action, body, tier)
            if action == "clear":
                return tier.clear(body)
            if action == "global/approve":
                ids = body.get("ids")
                if not isinstance(ids, list) or any(not isinstance(i, str) for i in ids):
                    raise ValueError()
                for e in org.entries:
                    if e["id"] in ids and e["status"] == "suggested" and e["active"]:
                        org.edit(e, {"status": "approved"})
                return dict(approved=org.changed)
            if action == "learn":
                if not isinstance(body.get("entries", []), list):
                    raise ValueError()
                batch = ([body["entry"]] if "entry" in body else []) + body.get("entries", [])
                if not batch and "content" in body:
                    batch = [body]
                if any(not isinstance(e, dict) for e in batch):
                    raise ValueError()
                automatic = body.get("explicit", tier.company) is not True or any(
                    e.get("status") == "suggested" for e in batch)
                for item in batch:
                    if "required" in body:
                        item = {"required": body["required"], **item}
                    tier.receive(item, automatic=automatic)
                if automatic and not tier.state[tier.automatic]:
                    return dict(skipped=True, learned=[])
                return dict(learned=tier.changed, entries=[e for e in tier.entries if e["active"] and
                                                          (e["status"] == "approved" or self.admin)])
            if action == "sync":
                cursor = counter(body.get("revision", 0))
                if scope != "user" and body.get("org_id", ORG_ID) != ORG_ID:
                    raise ContextError("forbidden", 403)
                merge_snapshot(personal, org, body)
                entries = personal.entries if scope != "global" else []
                result = dict(service="core", entries=entries, unsupported_scopes=[],
                              merged_count=len(personal.changed) + len(org.changed),
                              delta=[e for e in entries if personal.state["changes"].get(e["id"], 0) > cursor])
                if scope != "global":
                    result.update(user_ref=self.current)
                if scope != "user":
                    result.update(org_id=ORG_ID, global_entries=org.entries if self.admin else peer_entries(org.entries))
                return result
        pin = method == "POST" and action.endswith("/pin")
        key = action.removesuffix("/pin") if pin else action
        if not key or "/" in key or key in RESERVED or not (pin or method in ("PATCH", "DELETE")):
            raise LookupError()
        if method == "DELETE":
            return dict(entry=tier.edit(tier.find(key), {"active": False}), forgotten=True)
        edits = {"pinned": body.get("pinned", True)} if pin else {
            k: body[k] for k in (EDITABLE | {"required"}) & body.keys()}
        return dict(entry=tier.edit(tier.find(key), edits))

    def auto_learn_from_job(self, job_or_event):
        job = job_or_event if isinstance(job_or_event, dict) else {
            k: getattr(job_or_event, k, None) for k in ("status", "task_id", "kind", "provider", "convention", "preference")
        }
        if job.get("status") not in ("completed", "review") and job.get("event") not in ("routing", "completed"):
            return
        items = []
        for key in ("convention", "preference"):
            if isinstance(job.get(key), str) and job[key].strip():
                items.append(dict(category=key, content=job[key]))
        provider = job.get("result_provider") or job.get("provider")
        if provider:
            items.append(dict(category="preference", content=f"Use {provider} for {job.get('kind') or 'code'} tasks"))
        for item in items:
            item.update(source_ref=job.get("task_id") or job.get("id") or "", confidence=0.8)
        if items:
            return self.request("POST", "learn", dict(entries=items))


def record_job(root, job, current="owner"):
    try:
        SystemContextStore(root, current=current).auto_learn_from_job(job)
    except (OSError, ValueError, KeyError, TypeError):
        logging.warning("Could not save system context")


def markdown(entries, lang):
    blocks = []
    for scope, key in (("global", "context_company"), ("user", "context_personal")):
        lines = [f"- [{e['category']}] {e['content']}" for e in entries if e["scope"] == scope]
        if lines:
            blocks.append("## " + t(key, lang) + "\n\n" + "\n".join(lines))
    return "\n\n".join(blocks) + "\n"


def peer_url(url):
    parts = urlsplit(url)
    if (parts.scheme not in ("http", "https") or not parts.hostname or parts.port == 0 or parts.username is not None
            or parts.query or parts.fragment or "\\" in url or any(c.isspace() for c in url)):
        raise ValueError()
    return parts


def push_peers(peers, tokens, payload, key, pull=None):
    """Send one snapshot to every peer. With pull, merge each valid reply before reporting success."""
    from .fleet import NoRedirect

    statuses, unsupported, merged = {}, set(), 0
    for name in PEERS:
        url = peers[name + "_url"]
        if not url:
            continue
        try:
            parts = peer_url(url)
            if parts.scheme != "https" and parts.hostname not in ("localhost", "127.0.0.1", "::1"):
                raise ValueError()
            headers = {"Content-Type": "application/json"}
            if saved := tokens.get(name + "_token"):
                token = unseal(key(saved["local"]), saved["sealed"], ORG_ID + ":" + name + "_token")
                headers["Authorization"] = "Bearer " + token
            req = urllib.request.Request(url + BASE + "/sync", json.dumps(payload).encode(), headers)
            with urllib.request.build_opener(NoRedirect).open(req, timeout=5) as response:
                data = json.loads(response.read(4_000_000))
            personal, company, reply = peer_reply(data, payload, pull)
            if pull:
                merged += pull(name, reply, personal, company)
            missing = ["global"] if "global_entries" in payload and not company else []
            statuses[name] = dict(ok=True, unsupported_scopes=missing)
            unsupported.update(missing)
        except (OSError, HTTPException, InvalidTag, TypeError, ValueError):
            statuses[name] = dict(ok=False)
    report = dict(peer_status=statuses, unsupported_scopes=sorted(unsupported))
    return report | dict(merged_count=merged) if pull else report
