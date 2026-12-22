"""Outbound workers and the local fleet control plane."""

import contextlib
import copy
import fcntl
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import shlex
import shutil
import socket
import tempfile
import threading
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from . import USER_AGENT, __version__, auth as browser_auth, events, reviews
from .connections import SecretStore, catalog, oauth_client, redact
from .auto import tier_models
from .contract import metadata
from .health import heartbeat, recover_offline_workers, worker_metrics
from .state_sync import latest_checkpoint, save_checkpoint, scope_id
from .storage import Storage
from .storage_policy import check_worker_storage_policy
from .human import now as timestamp
from .models import Project, QueueConfig, Task, _check_name, apply_dependencies, check_repo, task_title, transition, with_additions
from .providers import OpenAICompatibleProvider
from .pulls import PublishError, check_pr_url, github_repo, open_pr
from .router import TaskRouter
from .runner import GitError, QueueRunner, StateStore, _git

DEFAULT = {
    "providers": {
        "codex": {"options": {"stream_json": True}},
        "claude": {"options": {"stream_json": True}},
        "grok": {},
    },
    "max_jobs": 4,
    "coordinator": {"auto_pr": False, "auto_merge": False},
}


def merge_config(global_cfg, local_override_cfg):
    result = copy.deepcopy(global_cfg)
    for key, value in local_override_cfg.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merge_config(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def strings(values):
    if not isinstance(values, list) or not all(isinstance(x, str) for x in values):
        raise ValueError("expected a list of strings")
    return values


def validate(cfg):
    def check(x):
        if isinstance(x, dict):
            for k, v in x.items():
                if k == "api_key_env" and isinstance(v, str) and re.fullmatch(r"[A-Za-z_]\w*", v):
                    continue
                if re.search(
                    "apikey|token|secret|password|authorization|privatekey", re.sub("[^a-z]", "", k.lower())
                ):
                    raise ValueError("credentials are local only")
                check(v)
        elif isinstance(x, list):
            for v in x:
                check(v)

    check(cfg)
    for rule in cfg.get("routes", []):
        for field in ("providers", "tags", "fallback"):
            strings(rule.get(field, []))
    for field in ("default_providers", "default_fallback"):
        strings(cfg.get(field, []))
    if cfg.keys() - {
        "providers",
        "allow_paid_fallback",
        "routes",
        "default_providers",
        "default_fallback",
        "policy",
        "max_jobs",
        "timeout_s",
        "stream_concurrency",
        "coordinator",
        "planner_provider",
        "quota_cooldown_s",
        "rate_limit_cooldown_s",
        "router",
    }:
        raise ValueError("unsupported global setting")
    for name, spec in cfg["providers"].items():
        types = (*DEFAULT["providers"], "gemini_cli", "openrouter", "ollama", "openai_compatible")
        if spec.get("type", name) not in types or spec.keys() - {
            "type",
            "model",
            "options",
            "included_only",
            "proxy_passthrough",
            "max_concurrency",
            "weight",
            "cost",
            "priority",
            "fallback_order",
        }:
            raise ValueError("use local config for commands and environment")
        if not isinstance(spec.get("options", {}), dict) or not isinstance(spec.get("model", ""), str):
            raise TypeError("invalid provider settings")
        if type(spec.get("max_concurrency", 1)) != int:
            raise ValueError("invalid concurrency")
    if type(cfg.get("max_jobs", 4)) != int:
        raise ValueError("invalid max_jobs")
    QueueRunner(QueueConfig.from_dict(cfg))


class Denied(Exception):
    pass


class Conflict(Exception):
    pass


@dataclass
class LocalJob:
    """Defer reading the local job, artifacts and logs until the fleet lock is released."""

    task_id: str
    reviews: dict


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request_json(url, token, data=None, method=None):
    req = urllib.request.Request(
        url,
        None if data is None else json.dumps(data).encode(),
        {"User-Agent": USER_AGENT, "Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method=method,
    )
    with urllib.request.build_opener(NoRedirect).open(req, timeout=15) as response:
        return json.load(response)


def github(store, project, path, data, query):
    params = parse_qs(query)
    account_id = data.get("account_id") or params.get("account_id", [None])[0]
    try:
        account = store.github(project, account_id)
    except PermissionError:
        raise Denied() from None
    if account_id and not account:
        raise Denied()
    token = account["env"]["GITHUB_TOKEN"] if account else None
    if path == "status":
        return {
            "connected": bool(account),
            "login": account["account_label"] if account else "",
            "auth_mode": account["auth_mode"] if account else None,
            "token_masked": "****" if account else None,
            "oauth_configured": bool(oauth_client("github", store.app)),
            "browser_login": browser_auth.legacy_github(),
        }
    api = "https://api.github.com/"
    if not token:
        raise ValueError()
    if path == "repos":
        result = []
        for page in range(1, 101):
            batch = request_json(api + f"user/repos?per_page=100&page={page}", token)
            result.extend(batch)
            if len(batch) < 100:
                break
        return result
    repo = data.get("repo") or parse_qs(query)["repo"][0]
    check_repo(repo)
    url = api + "repos/" + repo + "/pulls"
    if path == "pulls":
        return request_json(url + "?per_page=100", token)
    if path == "pulls/merge":
        if not isinstance(data["sha"], str) or not data["sha"]:
            raise ValueError()
        return request_json(url + f"/{int(data['number'])}/merge", token, {"sha": data["sha"]}, "PUT")
    raise ValueError()


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def release(job):
    for key in ("lease_id", "lease_expires_at", "node_id"):
        job.pop(key, None)
    if job["status"] == "running":
        job["status"] = "waiting"


def node_secrets(state, store, node_id, data, now):
    """Derive the project from exactly one live claim, ignoring any supplied project."""
    node = state["nodes"].get(node_id)
    if not node or node.get("revoked") or data.get("node_id", node_id) != node_id:
        raise Denied()
    if not data.get("lease_id") and not data.get("task_id"):
        raise Denied()
    matches = [
        pid for pid, queue in state.get("queues", {}).items() for job in queue.values()
        if job.get("node_id") == node_id and job.get("status") == "running"
        and job.get("lease_id") and job.get("lease_expires_at", 0) > now
        and all(job[k] == data[k] for k in ("task_id", "lease_id") if k in data)
    ]
    if len(matches) != 1:
        raise Denied()
    requested = [strings(data[k]) for k in ("connection_ids", "secret_ids") if k in data]
    ids = [key for group in requested for key in group] if requested else None
    try:
        return {"env": store.resolve(matches[0], ids)}
    except PermissionError:
        raise Denied() from None


class Fleet:
    def __init__(self, root, ttl=120):
        if ttl <= 0:
            raise ValueError("invalid lease TTL")
        self.root = Path(root)
        self.ttl = ttl

    def peek(self):
        path = self.root / "fleet.json"  # replaced atomically, so no lock is needed to read
        state = json.loads(path.read_text()) if path.exists() else {}
        if app := SecretStore(self.root).app or (state.get("owner") or {}).get("github"):
            state["gh_app"] = app
        return state

    def authorize(self, auth, cookies, assertion=""):
        """Require the signed-in owner, the admin token, or the owner's API token."""
        owner = self.peek().get("owner")
        admin = os.getenv("FOREMAN_API_TOKEN", "")
        if admin and hmac.compare_digest(auth.encode(), ("Bearer " + admin).encode()):
            return
        if owner and owner.get("token") and auth.startswith("Bearer ") and \
                hmac.compare_digest(owner["token"], digest(auth[7:])):
            return
        if not auth.startswith("Bearer ") and browser_auth.signed_in(owner, cookies, assertion):
            return
        raise Denied()

    @contextlib.contextmanager
    def _lock(self):
        self.root.mkdir(parents=True, exist_ok=True)
        from .connections import _held
        depth = getattr(_held, "depth", 0)
        if depth:
            _held.depth = depth + 1
            try:
                yield
            finally:
                _held.depth -= 1
            return
        with (self.root / "fleet.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _held.depth = 1
            try:
                yield
            finally:
                _held.depth = 0

    def handle(self, method, url, data, auth, base, cookies="", assertion="", origin=None):
        path = self.root / "fleet.json"
        # Atomic replacement lets readers take a snapshot without creating a lock file.
        read_only = method == "GET" and not url.startswith(
            ("/auth/github/", "/api/connections/oauth/", "/api/openrouter/oauth/"))
        with contextlib.nullcontext() if read_only else self._lock():
            state = (
                json.loads(path.read_text())
                if path.exists()
                else {"tokens": {}, "nodes": {}, "jobs": {}, "config": DEFAULT, "config_version": 1}
            )
            before = None if read_only else json.dumps(state)
            store = SecretStore(self.root)
            if store.app or (state.get("owner") or {}).get("github"):
                state["gh_app"] = store.app or state["owner"]["github"]
            result = self.dispatch(state, store, method, url, data, auth, base, cookies, assertion, origin)
            if read_only:
                if url.startswith(("/api/connections", "/api/secrets")):
                    return result  # already projected to public metadata
                return redact(result, store.values(), keys=False)
            # Keep application credentials out of fleet.json, including on upgrades.
            app = state.pop("gh_app", None)
            if app != store.app:
                store.set_app(app)
            # Never republish an old shared token to newly scoped workers.
            if store.changed:
                for key in ("github", "login", "github_mode", "openrouter", "or_flow"):
                    state.pop(key, None)
            after = json.dumps(state, allow_nan=False)
            if before != after:
                if state.get("storage", {}).get("database", "durable_object") != "durable_object":
                    storage = Storage(self.root, state["storage"])
                    storage.save("state", "fleet", {k: state.get(k) for k in ("projects", "queues", "checkpoints")})
                    storage.save("health", "fleet", dict(nodes=state["nodes"], events=state.get("recoveries", [])))
                with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as tmp:
                    tmp.write(after.encode())
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.replace(tmp.name, path)
                if not (self.root / ".gitignore").exists():
                    (self.root / ".gitignore").write_text("*\n")
            return result

    def dispatch(self, s, store, method, url, data, auth, base, cookies="", assertion="", origin=None):
        path, _, query = url.partition("?")
        nodes, tokens = s["nodes"], s["tokens"]
        now = time.time()
        admin = os.getenv("FOREMAN_API_TOKEN", "")
        bearer = bool(admin and hmac.compare_digest(auth.encode(), ("Bearer " + admin).encode()))
        owner = s.get("owner")
        if owner and owner.get("token") and auth.startswith("Bearer "):
            bearer |= hmac.compare_digest(owner["token"], digest(auth[7:]))
        api_client = auth.startswith("Bearer ") and path.startswith("/api/") and not path.startswith("/api/auth/")
        signed = not api_client and browser_auth.signed_in(owner, cookies, assertion)
        if path in ("/", "/security"):
            if signed:
                return "settings" if path == "/security" else "dashboard"
            if not owner:
                return "protected" if admin or browser_auth.legacy_github() else "setup"
            return "github" if owner["github"] else "login"
        if method != "GET" and (signed or path.startswith("/auth/")) and origin != base.rstrip("/"):
            return 403, {}, ""
        if method == "GET" and path == "/api/capabilities":
            return metadata()
        privileged = bearer or signed
        if path.startswith(("/auth/", "/api/openrouter/", "/api/auth/")):
            return browser_auth.browser(s, method, path, query, base, cookies, privileged, signed, data)
        if oauth := re.fullmatch(r"/api/connections/oauth/([a-z0-9]+)/(start|callback)", path):
            return browser_auth.connection_oauth(
                s, store, oauth[1], oauth[2], method, data, query, cookies, privileged
            )
        pid = parse_qs(query).get("project", [data.get("project", "default")])[0]
        if endpoint := re.fullmatch(r"/api/(connections|secrets)(?:/([\w.-]+))?", path):
            if not privileged:
                raise Denied()
            collection, key = endpoint.groups()
            if method == "GET":
                if path == "/api/connections/catalog":
                    return {"catalog": catalog(s.get("gh_app"))}
                if path == "/api/connections/context":
                    return store.context(pid)
                if not key:
                    return {collection: store.list()}
            if key and method in ("DELETE", "PATCH", "PUT"):
                try:
                    return store.delete(key) if method == "DELETE" else store.update(key, data)
                except KeyError:
                    return 404, {}, ""
            if not key and method == "POST":
                if data.get("auth_mode", "api_key") != "api_key":
                    raise ValueError("Use the OAuth start endpoint")
                return store.create(data)
            return 404, {}, ""
        worker = re.fullmatch(r"/api/nodes/([\w.-]+)/(claim|heartbeat|complete)", path)
        fetch_secrets = path == "/api/nodes/secrets" and method == "POST"
        latest = re.fullmatch(r"/api/state/checkpoints/([\w.:-]+)/latest", path)
        checkpoint = (latest and method == "GET") or (path == "/api/state/checkpoints" and method == "POST")
        if (fetch_secrets or worker or (checkpoint and not privileged) or path == "/api/nodes/register"
                or (path == "/api/config" and method == "GET" and not privileged)):
            if not auth.startswith("Bearer "):
                raise Denied()
            token = auth.removeprefix("Bearer ")
            entry = tokens.get(token.partition(".")[0])
            if not entry or not hmac.compare_digest(entry["hash"], digest(token)):
                raise Denied()
            if fetch_secrets:
                return node_secrets(s, store, entry.get("node_id"), data, now)
            if checkpoint:
                node_id = entry.get("node_id")
                if not node_id or nodes[node_id].get("revoked"):
                    raise Denied()
            if worker or path == "/api/nodes/register":
                data = redact(data, [token, *store.values()])
            node_id = entry.get("node_id") if checkpoint else worker[1] if worker else data.get("node_id")
            if path != "/api/config":
                _check_name("node", node_id)
                if entry.get("node_id") not in (None, node_id) or (worker and not entry.get("node_id")):
                    raise Denied()
        elif not privileged:
            raise Denied()
        if "projects" not in s:
            s["projects"] = {"default": asdict(Project("default", "Default", []))}
            s["queues"] = {"default": s.pop("jobs")}
        projects, queues = s["projects"], s["queues"]
        if path.startswith("/api/storage/"):
            from .control_plane import storage_request
            return storage_request(s, self.root, method, path, data)
        configured = s["config"].get("providers", {})
        if path == "/api/projects" and method == "POST":
            project = Project(
                data["id"], data["name"], data["repos"], data.get("primary_repo"), data.get("tasks_url"),
                provider=data.get("provider"), model=data.get("model"),
                max_active_tasks=data.get("max_active_tasks"),
            )
            if project.provider and project.provider not in configured:
                raise ValueError()
            if project.id in projects:
                raise Conflict()
            queues[project.id] = {}
            projects[project.id] = asdict(project)
            return projects[project.id]
        if method == "PUT" and (update := re.fullmatch(r"/api/projects/([\w.-]+)", path)):
            key = update[1]
            if data.keys() - {"name", "repos", "primary_repo", "tasks_url", "max_active_tasks", "provider", "model"}:
                raise ValueError()
            if data.get("provider") and data["provider"] not in configured:
                raise ValueError()
            projects[key] = asdict(Project(**(projects[key] | data)))
            return projects[key]
        project, jobs = projects[pid], queues[pid]
        if path == "/api/projects" and method == "GET":
            choices = {n: {"type": p.get("type", n), "model": p.get("model")} for n, p in configured.items()}
            return {"projects": list(projects.values()), "active_project": pid, "providers": choices}
        all_jobs = [job for queue in queues.values() for job in queue.values()]
        manual = re.fullmatch(r"/api/workers/([\w.-]+)/recover", path) if method == "POST" else None
        if manual and manual[1] not in nodes:
            return 404, {}, ""
        if worker and worker[2] == "heartbeat":
            # A late heartbeat cannot renew leases that expired while the worker was away.
            if now - nodes[node_id]["last_heartbeat"] >= self.ttl:
                recover_offline_workers(s, all_jobs, now, self.ttl, release)
            heartbeat(nodes[node_id], data, now)
        if worker and worker[2] == "claim":
            nodes[node_id]["last_heartbeat"] = now
        health = recover_offline_workers(s, all_jobs, now, self.ttl, release, manual[1] if manual else None)
        if manual or (method == "GET" and path == "/api/health/fleet"):
            return metadata() | health
        for j in all_jobs:
            migrate_result_model(j)
            if not j.get("title"):
                j["title"] = task_title(j.get("prompt", ""), j["task_id"])
            if j.get("lease_expires_at", now + 1) <= now:
                release(j)
        running = [j for j in all_jobs if j["status"] == "running"]
        if checkpoint:
            scope = latest[1] if latest else data["scope_id"]
            if not privileged and not any(
                j.get("node_id") == node_id and scope_id(j) == scope
                and (latest or j["lease_id"] == data.get("lease_id")) for j in running
            ):
                raise Denied()
            if latest:
                return latest_checkpoint(s, self.root, scope)
            return save_checkpoint(s, self.root, redact(data, [auth[7:], *store.values()]), now)
        paused = (self.root / "STOP").exists()
        if path == "/api/config" and method in ("GET", "PUT"):
            if method == "PUT":
                cfg = data.get("config", data)
                validate(cfg)
                s.update(config=cfg, config_version=s["config_version"] + 1)
            return {"config": s["config"], "config_version": s["config_version"]}
        if path.startswith("/api/github/"):
            action = path[12:]
            if (method == "GET" and action in ("status", "repos", "pulls")
                    or method == "POST" and action == "pulls/merge"):
                if action.startswith("pulls") and project["repos"]:
                    repo = data.get("repo") or parse_qs(query)["repo"][0]
                    if repo not in project["repos"]:
                        raise ValueError()
                result = github(store, pid, action, data, query)
                return redact(result, store.values(), keys=False) if action == "pulls/merge" else result
        entries = s.get("reviews", {}).get(pid, {})
        if method == "POST" and path == "/api/review":
            updated = reviews.update(data, pid, entries, jobs, StateStore(self.root))
            if updated is None:
                raise Conflict()
            s.setdefault("reviews", {})[pid] = entries
            return {"ok": True, "count": len(updated), "items": updated}
        if method == "GET" and path in ("/api/state", "/api/nodes"):
            listing = []
            metrics = {}
            for name, node in nodes.items():
                age = now - node["last_heartbeat"]
                status = (
                    "offline"
                    if node.get("health") == "offline"
                    else "stale"
                    if age > self.ttl / 2
                    else "online"
                )
                leases = [
                    {k: j[k] for k in ("task_id", "lease_id", "lease_expires_at")}
                    | {"project": j.get("project", "default")}
                    | ({"title": j["title"]} if j.get("project", "default") == pid else {})
                    for j in running
                    if j["node_id"] == name
                ]
                listing.append(dict(node, status=status, active_leases=leases))
                for p, m in node.get("provider_metrics", {}).items():
                    metrics[name + "/" + p] = dict(
                        m, cooldown_remaining_s=max(0, m.get("cooldown_remaining_s", 0) - age)
                    )
            if path == "/api/nodes":
                return {"nodes": listing}
            return {
                "project": pid,
                "nodes": listing,
                "provider_metrics": metrics,
                "reviews": entries,
                "jobs": [
                    {k: v for k, v in reviews.present(j, pid, entries).items()
                     if k not in ("events", "patch", "report", "tasks")}
                    for j in jobs.values()
                ],
            }
        match = re.fullmatch(r"/api/jobs/([\w.-]+)(?:/(answer|append|pause|resume|stop|delete))?", path)
        if match and match[1] in jobs:
            j = jobs[match[1]]
            if method == "GET":
                return reviews.present(j, pid, entries)
            if method != "POST" or not match[2]:
                raise ValueError()
            if match[2] == "append":
                text = data["text"].strip()
                if not text:
                    raise ValueError()
                if j["status"] != "waiting":
                    raise Conflict()
                j.setdefault("additions", []).append({"text": text, "added_at": timestamp()})
                return {"ok": True}
            if match[2] != "answer":
                status = transition(match[2], j["status"])
                if status == "deleted":
                    del jobs[match[1]]
                    return {"ok": True}
                if j["status"] == "needs_human":  # any earlier answer was to another question
                    j.pop("human_answer", None)
                release(j)  # the worker sees its lease is gone and kills the agent
                j.update(status=status, error=None)
                return {"ok": True}
            if j["status"] != "needs_human" or not data["answer"].strip():
                raise ValueError()
            j.update(human_answer={"answer": data["answer"]}, status="waiting")
            return {"ok": True}
        if match and pid != "default":
            return 404, {}, ""
        if match and method == "GET" and not match[2]:
            return LocalJob(match[1], entries)
        if method != "POST":
            return None
        if path == "/api/nodes/container":
            name = data["name"]
            _check_name("node", name)
            if name in nodes:
                raise Conflict()
            capacity = data.get("max_concurrency", 1)
            providers = strings(data.get("providers", ["openrouter"]))
            if type(capacity) != int or capacity < 1 or not providers:
                raise ValueError()
            for provider in providers:
                _check_name("provider", provider)
                kind = s["config"]["providers"].get(provider, {}).get("type", provider)
                if kind not in ("openrouter", "openai_compatible"):
                    raise ValueError()
            nodes[name] = dict(node_id=name, managed=True, kind="container", last_heartbeat=0,
                               labels=strings(data.get("labels", [])), providers=providers,
                               repo=project["primary_repo"], max_concurrency=capacity)
            return {"node": nodes[name], "status": "setup_required",
                    "hint": "Enable the FOREMAN_CONTAINER binding in Cloudflare to launch this worker."}
        if path == "/api/nodes/tokens":
            tid = secrets.token_hex(12)
            token = tid + "." + secrets.token_urlsafe(32)
            tokens[tid] = {"hash": digest(token)}
            return {
                "token_id": tid,
                "token": token,
                "join_command": f"agent-foreman worker --control-plane {shlex.quote(base)} --token {token} --execute",
            }
        if path == "/api/tasks/submit":
            strings(data.get("labels", []))
            if data.get("provider") and data["provider"] not in configured:
                raise ValueError()
            tasks = []
            for raw in data.get(
                "tasks",
                [
                    {
                        **({"id": data["id"]} if "id" in data else {}),
                        "prompt": data.get("spec") or data.get("spec_url") or data.get("prompt"),
                        "title": data.get("title"),
                        "kind": data.get("kind", "code"),
                        "difficulty": data.get("difficulty", "auto"),
                    }
                ],
            ):
                fields = {"id": secrets.token_hex(8)} | raw
                if fields.get("repo") is None:
                    fields["repo"] = data.get("repo") or project["primary_repo"]
                fields["provider"], fields["model"] = resolve_pick(raw, data, project)
                task = Task(**fields)
                if task.provider and task.provider not in configured:
                    raise ValueError()
                if project["repos"] and task.repo not in project["repos"]:
                    raise ValueError()
                tasks.append(task)
            if not tasks:
                raise ValueError()
            apply_dependencies(tasks, data)
            for task in tasks:
                if task.id in jobs:
                    raise Conflict()
                jobs[task.id] = dict(
                    asdict(task),
                    task_id=task.id,
                    status="waiting",
                    events=[],
                    labels=data.get("labels", []),
                    project=pid,
                )
            return {"task_ids": [task.id for task in tasks]}
        if match := re.fullmatch(r"/api/nodes/([\w.-]+)/revoke", path):
            name = match[1]
            nodes[name]["revoked"] = True
            for tid in list(tokens):
                if tokens[tid].get("node_id") == name:
                    del tokens[tid]
            for j in running:
                if j["node_id"] == name:
                    release(j)
            return {"ok": True}
        if worker or path == "/api/nodes/register":
            for name, metric in data.get("provider_metrics", {}).items():
                _check_name("provider", name)
                if not isinstance(metric.get("cooldown_remaining_s", 0), (float, int)):
                    raise TypeError()
        if path == "/api/nodes/register":
            if node_id in nodes and not entry.get("node_id") and not nodes[node_id].get("revoked"):
                raise Conflict()
            strings(data["providers"])
            strings(data.get("requires_model", []))
            for name, variable in data.get("requires_env", {}).items():
                _check_name("provider", name)
                if not re.fullmatch("[A-Za-z_][A-Za-z_0-9]*", variable):
                    raise ValueError("invalid variable name")
            strings(data.get("labels", []))
            capacity = data.get("max_concurrency", 1)
            if type(capacity) != int or capacity < 1:
                raise ValueError()
            entry["node_id"] = node_id
            node = {
                k: data[k]
                for k in (
                    "hostname",
                    "labels",
                    "repo",
                    "version",
                    "providers",
                    "requires_model",
                    "requires_env",
                    "max_concurrency",
                    "provider_metrics",
                )
                if k in data
            }
            if nodes.get(node_id, {}).get("managed"):
                node.update(managed=True, kind="container")
            heartbeat(node, data, now)
            nodes[node_id] = dict(node, node_id=node_id)
            return {"ok": True, "config_version": s["config_version"]}
        if not worker:
            return None
        node = nodes[node_id]
        node["last_heartbeat"] = now
        if "provider_metrics" in data:
            node["provider_metrics"] = data["provider_metrics"]
        own = [j for j in running if j["node_id"] == node_id]
        if worker[2] == "heartbeat":
            for j in own:
                if j["lease_id"] in data.get("lease_ids", [data.get("lease_id")]):
                    j["lease_expires_at"] = now + self.ttl
                    j["events"] = data.get("streams", {}).get(j["lease_id"], j["events"])[-100:]
            return {
                "ok": True,
                "config_version": s["config_version"],
                "paused": paused,
                "revoked": False,
                "lease_ids": [j["lease_id"] for j in own],
                "ttl": self.ttl,
            }
        if worker[2] == "claim":
            if node["health"] == "healthy" and not paused and len(own) < node.get("max_concurrency", 1):
                router = TaskRouter(QueueConfig.from_dict(s["config"]))
                active = Counter(j.get("project", "default") for j in running)
                full = {
                    key for key, p in projects.items()
                    if p.get("max_active_tasks") and active[key] >= p["max_active_tasks"]
                }
                for j in all_jobs:
                    if j.get("project", "default") in full:
                        continue
                    if j["status"] != "waiting" or not set(j["labels"]) <= set(node.get("labels", [])):
                        continue
                    queue = queues[j.get("project", "default")]
                    if any(queue.get(dep, {}).get("status") not in ("review", "completed")
                           for dep in j.get("depends_on", [])):
                        continue
                    if j["repo"] and j["repo"] != node.get("repo"):
                        continue
                    task = task_from(j)
                    pool = [task.provider] if task.provider else router.preview(task)
                    project_id = j.get("project", "default")
                    required = node.get("requires_env", {})
                    env = store.resolve(project_id) if required else {}
                    if not any(
                        p in configured and router.permits(p, task) and p in node["providers"]
                        and (p not in required or required[p] in env)
                        and (p not in node.get("requires_model", []) or (task.provider == p and task.model))
                        and node.get("provider_metrics", {}).get(p, {}).get("cooldown_remaining_s", 0) <= 0
                        for p in pool
                    ):
                        continue
                    j.update(
                        status="running",
                        node_id=node_id,
                        lease_id=secrets.token_hex(16),
                        lease_expires_at=now + self.ttl,
                        events=[],
                    )
                    snippet = store.context(project_id, selected=True)["prompt_snippet"]
                    claimed = j | {"prompt_snippet": snippet} if snippet else j
                    if scope_id(j) in s.get("checkpoints", {}):
                        claimed = claimed | {"checkpoint_scope": scope_id(j)}
                    return dict(task=claimed, **{k: j[k] for k in ("lease_id", "node_id", "lease_expires_at")})
            return {"task": None}
        j = next((j for j in own if j["lease_id"] == data["lease_id"]), None)
        if not j:
            raise Conflict()
        if data["status"] not in ("review", "needs_human", "blocked", "waiting", "completed"):
            raise ValueError()
        if data["status"] == "needs_human":
            question = data.get("human_question") or data.get("needs_human")
            if isinstance(question, str):
                question = {"question": question}
            if not question["question"].strip() or not isinstance(question.get("options", []), list):
                raise ValueError()
            data["human_question"] = question
        if "pr_url" in data:
            check_pr_url(data["pr_url"])
        j.update(
            {
                k: data[k]
                for k in (
                    "status",
                    "patch",
                    "branch",
                    "pr_url",
                    "pr_error",
                    "report",
                    "tasks",
                    "human_question",
                    "error",
                    "events",
                    "attempts",
                    "duration_s",
                    "routing_reason",
                )
                if k in data
            }
        )
        # What ran, kept apart from the job's own pick so that a retry still honors the pick.
        j.update(result_provider=data.get("provider"), result_model=data.get("model"))
        release(j)
        return {"ok": True}


def resolve_pick(*levels):
    """Return (provider, model) from the most specific level that names a provider.

    A more specific level may name only a model, which then replaces the inherited one.
    """
    model = None
    for level in levels:
        model = model or level.get("model") or None
        if level.get("provider"):
            return level["provider"], model
    return None, model


def migrate_result_model(job):
    # Before model picks, completion wrote the attempted model into model.
    if job.get("model") and "result_model" not in job and ("result_provider" in job or not job.get("provider")):
        job["result_model"], job["model"] = job["model"], None


def task_from(j):
    migrate_result_model(j)
    fields = {k: j[k] for k in Task.__dataclass_fields__ if k in j}
    return Task(**fields)


class Worker:
    def __init__(self, args):
        self.args = args
        url = urlsplit(args.control_plane)
        if url.scheme != "https" or not url.hostname or url.username or url.fragment:
            raise ValueError("worker requires an HTTPS control plane")
        self.base = args.control_plane.split("?")[0].rstrip("/") + "/api/"
        self.query = "?" + url.query if url.query else ""
        self.name = args.node_id or socket.gethostname()
        _check_name("node", self.name)
        self.prefix = "nodes/" + self.name + "/"
        self.version = 0
        self.active = {}
        self.sessions = {}
        self.failures = 0
        self.pool = None

    def api(self, path, data=None):
        return request_json(self.base + path + self.query, self.args.token, data)

    def reload(self):
        doc = self.api("config")
        local = json.loads(Path(self.args.local_config).read_text()) if self.args.local_config else {}
        self.quota = local.pop("provider_metrics", {})
        validate(doc["config"])
        cfg = QueueConfig.from_dict(merge_config(doc["config"], local))
        if self.args.auto_pr:
            cfg.coordinator.auto_pr = True
        runner = QueueRunner(cfg)
        if self.pool is None or not hasattr(self, "runner") or self.runner.config.max_jobs != cfg.max_jobs:
            if self.pool:
                self.pool.shutdown()
            self.pool = ThreadPoolExecutor(max_workers=cfg.max_jobs)
        # HTTP credentials can come from a lease, and a job or automatic routing can supply the model.
        http = {n: p for n, p in runner.providers.items() if isinstance(p, OpenAICompatibleProvider)}
        available = [n for n, p in runner.providers.items() if n in http or p.check_available()]
        if selected := os.getenv("FOREMAN_PROVIDERS"):
            available = [n for n in available if n in selected.split(",")]
        requires_env = {n: p.key_env for n, p in http.items() if n in available and not p.has_credentials()}
        no_model = [n for n, p in http.items() if not p.config.model and (p.has_credentials() or n in requires_env)]
        # Any tier model covers every difficulty, so only the rest need a job that picks a model.
        requires_model = [
            n for n in no_model
            if not (cfg.router.auto_model_selection and tier_models(cfg.providers[n]))
        ]
        runner.router.quota = self.quota
        gate = runner.router._gate
        runner.router._gate = lambda p, t: (
            p.name in available and (p.name not in no_model or bool(p.model)) and (not gate or gate(p, t))
        )
        repo = None
        with contextlib.suppress(GitError, OSError):
            repo = github_repo(runner.repo)
        self.api(
            "nodes/register",
            {
                "node_id": self.name,
                "hostname": socket.gethostname(),
                "repo": repo,
                "labels": list(filter(None, self.args.labels.split(","))),
                "version": __version__,
                "providers": available,
                "requires_model": requires_model,
                "requires_env": requires_env,
                "max_concurrency": cfg.max_jobs,
                "provider_metrics": self.quota,
            },
        )
        if hasattr(self, "runner"):
            for name, old in self.runner.router.states.items():
                if name in runner.router.states:
                    runner.router.states[name] = old
        self.runner = runner
        self.version = doc["config_version"]

    def execute(self, job, runner, cancel):
        from .control_plane import fetch_node_secrets
        from .ui import artifacts

        task = task_from(job)
        if job.get("repo"):
            origin = _git(runner.repo, "remote", "get-url", "origin").decode().strip().removesuffix(".git")
            if not origin.replace(":", "/").endswith("/" + job["repo"]):
                return {"status": "blocked", "error": "Checkout does not match selected repository"}
        env = fetch_node_secrets(self.api, job)
        github_token = env.get("GITHUB_TOKEN") or env.get("GH_TOKEN")
        if re.fullmatch(r"https://\S+", task.prompt.strip()):
            from .sources import read_text

            task.prompt = read_text(task.prompt.strip(), github_token=github_token)
        task.prompt = with_additions(task.prompt, job.get("additions"))
        if job.get("human_answer"):
            task.prompt += (
                "\nQuestion: "
                + job["human_question"]["question"]
                + "\nAnswer: "
                + job["human_answer"]["answer"]
            )
        sha = runner.resolve_ref()
        credentials = runner.task_secrets(env, job.get("prompt_snippet"), [self.args.token])
        if scope := job.get("checkpoint_scope"):
            previous = self.api("state/checkpoints/" + scope + "/latest")
            task.prompt += "\nPrevious run context:\n" + str(previous.get("context_summary", ""))
            if previous.get("diff"):
                task.prompt += "\nPrevious workspace diff:\n" + previous["diff"]
        job["git_ref"] = sha
        record = runner.run_task(task, sha, cancel, secrets=credentials)
        directory = runner.state.job_dir(task.id)
        result = dict(
            status=record.status,
            provider=record.provider,
            model=record.model,
            attempts=record.attempts,
            routing_reason=record.routing_reason,
            duration_s=record.duration_s,
            error=record.error,
            human_question=record.human_question,
            **artifacts(directory),
            events=events.recent(directory),
        )

        if (runner.config.coordinator.auto_pr and task.kind == "code" and record.status == "review"
                and result.get("patch", "").strip() and not cancel.is_set()):
            try:
                token = github_token or os.getenv("GH_TOKEN") or os.getenv("GITHUB_TOKEN")
                if not token:
                    raise PublishError("No GitHub credential available for this project")
                patch = (directory / "change.patch").read_bytes()
                result.update(open_pr(runner, task, sha, patch, token, request_json))
            except HTTPError as exc:
                exc.close()
                result["pr_error"] = f"GitHub credential or PR request failed (HTTP {exc.code})"
            except PublishError as exc:
                result["pr_error"] = str(exc)
            except Exception:
                result["pr_error"] = "Could not open GitHub PR. Check credentials and repository settings."
        return credentials.clean(result)

    def tick(self):
        if not self.version:
            self.reload()
        metrics = merge_config(self.runner.router.metrics(), self.quota)
        streams = {lid: events.recent(directory) for lid, (_, directory, _) in self.active.items()}
        root = self.runner.state.root
        health = dict(worker_metrics(root), failure_streak=self.failures)
        policy = check_worker_storage_policy("git_checkout", disk_free_pct=health["disk_free_pct"])
        leases = root / "leases"
        if leases.is_dir():
            for path in leases.iterdir():
                if path.name in self.active or path.is_symlink() or not path.is_dir():
                    continue
                age = max(0, time.time() - path.stat().st_mtime)
                if check_worker_storage_policy("scratch_tmp", age_seconds=age)["evict"]:
                    shutil.rmtree(path, ignore_errors=True)
        hb = self.api(
            self.prefix + "heartbeat",
            {"health": health, "lease_ids": list(self.active), "streams": streams, "provider_metrics": metrics},
        )
        for lid, (future, _, cancel) in list(self.active.items()):
            if lid not in hb["lease_ids"]:
                cancel.set()
            elif future.done():
                result = (
                    {"status": "blocked", "error": "Worker execution failed"}
                    if future.exception()
                    else future.result()
                )
                self.checkpoint(lid, streams[lid], result)
                self.failures = self.failures + 1 if result["status"] == "blocked" else 0
                self.api(self.prefix + "complete", dict(result, lease_id=lid, provider_metrics=metrics))
            else:
                self.checkpoint(lid, streams[lid])
                continue
            self.sessions.pop(lid, None)
            del self.active[lid]
        if hb["config_version"] != self.version:
            if self.active:
                return hb["ttl"]
            self.reload()
        if self.failures and self.failures == health["failure_streak"] and not self.active:
            self.failures -= 1
        if not self.failures and policy["allowed"] and not hb["paused"] and self.args.execute:
            while len(self.active) < self.runner.config.max_jobs:
                claim = self.api(self.prefix + "claim", {})
                job = claim["task"]
                if not job:
                    break
                lid = claim["lease_id"]
                runner = copy.copy(self.runner)
                runner.state = StateStore(runner.state.root / "leases" / lid)
                cancel = threading.Event()
                self.sessions[lid] = (job, runner)
                self.active[lid] = (
                    self.pool.submit(self.execute, job, runner, cancel),
                    runner.state.job_dir(job["id"]),
                    cancel,
                )
                if not job.get("checkpoint_scope"):
                    self.checkpoint(lid, [])
        return hb["ttl"]

    def checkpoint(self, lid, stream, result=None):
        job, runner = self.sessions[lid]
        if not result and time.monotonic() < job.get("next_sync", 0):
            return
        try:
            sha = job.get("git_ref") or runner.resolve_ref()
            diff = (result or {}).get("patch", "")
            tree = getattr(runner, "active_tree", None)
            if tree and tree.exists():
                diff = _git(tree, "diff", "--no-ext-diff", "--no-textconv", sha).decode(errors="replace")
            summary = job["prompt"][:2048] + "\n" + "\n".join(str(e.get("summary", "")) for e in stream[-8:])[-4096:]
            self.api("state/checkpoints", dict(scope_id=scope_id(job), lease_id=lid,
                     task_state=(result or {}).get("status", "running"), context_summary=summary,
                     workspace={"git_ref": sha}, session={"worker": self.name, "task_id": job["id"]}, diff=diff))
            job["next_sync"] = time.monotonic() + 30
        except (OSError, ValueError, GitError):
            logging.warning("Checkpoint sync failed for %s", job["id"])

    def run(self):
        try:
            while True:
                delay = self.args.poll_interval
                try:
                    delay = min(delay, self.tick() / 3, 1 if self.active else delay)
                except HTTPError as exc:
                    if exc.code in (401, 403):
                        raise ValueError("worker token rejected") from None
                    if exc.code == 409:
                        if not self.version:
                            raise ValueError("node ID in use, choose a unique --node-id") from None
                    elif exc.code < 500:
                        raise ValueError(f"worker request rejected ({exc.code})") from None
                except (FileNotFoundError, PermissionError):
                    raise ValueError("cannot read worker configuration or state directory") from None
                except OSError:
                    pass
                time.sleep(delay)
        finally:
            for _, _, cancel in self.active.values():
                cancel.set()
            if self.pool:
                self.pool.shutdown()
