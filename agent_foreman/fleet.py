"""Outbound workers and the local fleet control plane."""

import contextlib
import copy
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import socket
import tempfile
import threading
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from . import USER_AGENT, __version__, auth as browser_auth, events, reviews
from .human import now as timestamp
from .model_servers import BACKENDS, endpoint_url, model_id, model_state, probe_backend
from .models import Project, QueueConfig, Task, _check_name, apply_dependencies, check_repo, task_title, with_additions
from .providers.http import workers_ai_url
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
    }:
        raise ValueError("unsupported global setting")
    for name, spec in cfg["providers"].items():
        types = (*DEFAULT["providers"], "gemini_cli", "openrouter", "ollama", "openai_compatible",
                 "workers_ai", "model_server")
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
        if spec.get("type", name) in ("workers_ai", "model_server"):
            model_id(spec.get("model"))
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


def request_json(url, token, data=None, method=None, *, timeout=15):
    req = urllib.request.Request(
        url,
        None if data is None else json.dumps(data).encode(),
        {"User-Agent": USER_AGENT, "Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method=method,
    )
    with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as response:
        return json.load(response)


def ai_credentials(state):
    return state.get("workers_ai") or {
        "account_id": os.getenv("CLOUDFLARE_ACCOUNT_ID", ""),
        "token": os.getenv("CLOUDFLARE_API_TOKEN", ""),
    }


def workers_ai_chat(credentials, payload):
    token = credentials["token"]
    if not token or not credentials["account_id"]:
        return 503, {"error": "Workers AI is not connected"}, ""
    try:
        reply = request_json(workers_ai_url(credentials["account_id"]), token, payload, timeout=120)
        message = reply["choices"][0]["message"]
        if isinstance(message["content"], str) and token not in json.dumps(message, ensure_ascii=False):
            return {"choices": [{"message": message}]}
    except HTTPError as exc:
        exc.close()
        return exc.code, {"error": "Workers AI request failed"}, ""
    except (OSError, HTTPException, ValueError, KeyError, TypeError, IndexError):
        pass
    return 502, {"error": "Invalid Workers AI response"}, ""


def permits_model(cfg, name, model):
    if name not in cfg.providers or not cfg.permits(name):
        return False
    p = cfg.providers[name]
    if p.type == "openrouter" and model and model != p.model and not model.endswith(":free"):
        return cfg.allow_paid_fallback and not p.included_only
    return True


def node_status(node, now, ttl):
    age = 0 if node.get("external") else now - node["last_heartbeat"]
    if node.get("revoked") or age >= ttl or node.get("retry_at", 0) > now:
        return "offline"
    if node.get("role") == "model_server" and not node["models"]:
        return "offline"
    return "stale" if age > ttl / 2 else "online"


def model_load(state, now):
    # A heartbeat may include earlier reservations, but cannot include newer ones.
    load = {name: n["active_requests"] for name, n in state["nodes"].items() if n.get("role") == "model_server"}
    reserved = Counter()
    for request in state.get("reservations", {}).values():
        if request["expires"] > now:
            name = request["server"]
            reserved[name] += 1
            if request["started"] >= state["nodes"][name]["last_heartbeat"]:
                load[name] += 1
    return {name: max(count, reserved[name]) for name, count in load.items()}


def select_server(nodes, load, model, now, ttl, exclude=()):
    candidates = (name for name in load if name not in exclude and model in nodes[name]["models"]
                  and node_status(nodes[name], now, ttl) == "online"
                  and load[name] < nodes[name]["max_concurrency"])
    return min(candidates, key=lambda n: (load[n] / nodes[n]["max_concurrency"], n), default=None)


def model_server(data, now, external=False):
    capacity = data.get("max_concurrency", 1)
    if data["backend"] not in BACKENDS or type(capacity) != int or capacity < 1:
        raise ValueError()
    if external and not data["models"]:
        raise ValueError()
    return dict(node_id=data["node_id"], role="model_server", external=external, providers=[],
                endpoint_url=endpoint_url(data["endpoint_url"]), backend=data["backend"],
                labels=strings(data.get("labels", [])), max_concurrency=capacity, last_heartbeat=now,
                **model_state(data["models"], data.get("active_requests", 0)))


def inference(state, node, path, data, now, ttl):
    nodes = state["nodes"]
    owner = node["node_id"]
    reservations = state.get("reservations", {})
    if path == "/api/nodes/model-release":
        rid = data["reservation_id"]
        if rid not in reservations or reservations[rid]["worker"] != owner:
            raise Denied()
        server = reservations.pop(rid)["server"]
        if data.get("failed") and nodes[server].get("role") == "model_server":
            nodes[server]["retry_at"] = now + 30
        return {"ok": True}
    model = model_id(data["model"])
    cfg = QueueConfig.from_dict(state["config"])
    kind = "workers_ai" if path == "/api/nodes/workers-ai" else "model_server"
    if not any(p.type == kind and name in node["providers"] and cfg.permits(name)
               for name, p in cfg.providers.items()):
        raise Denied()
    if kind == "workers_ai":
        messages = data["messages"]
        if not isinstance(messages, list) or not messages:
            raise ValueError()
        # Do not hold the fleet lock during inference.
        credentials = ai_credentials(state)
        return lambda: workers_ai_chat(credentials, {"model": model, "messages": messages})
    for rid in list(reservations):
        if reservations[rid]["expires"] <= now:
            del reservations[rid]
    name = select_server(nodes, model_load(state, now), model, now, ttl, strings(data.get("exclude", [])))
    if not name:
        return {"server": None}
    rid = secrets.token_hex(16)
    state.setdefault("reservations", {})[rid] = dict(worker=owner, server=name, started=now, expires=now + 180)
    return {"reservation_id": rid, "server": {k: nodes[name][k] for k in ("node_id", "endpoint_url", "backend")}}


def github(state, path, data, query):
    token = state.get("github")
    if path == "status":
        return {
            "connected": bool(token),
            "login": state.get("login", ""),
            "auth_mode": state.get("github_mode", "pat") if token else None,
            "token_masked": ("gho_****" if state.get("github_mode") == "oauth" else "ghp_****") if token else None,
            "oauth_configured": browser_auth.configured(),
            "browser_login": browser_auth.configured(),
        }
    if path == "disconnect":
        state.pop("github", None)
        state.pop("login", None)
        return {"ok": True}
    api = "https://api.github.com/"
    if path == "connect":
        token = data["token"].strip()
        if not token:
            raise ValueError()
        state["login"] = request_json(api + "user", token)["login"]
        state.update(github=token, github_mode="pat")
        return {"ok": True}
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


class Fleet:
    def __init__(self, root, ttl=120):
        if ttl <= 0:
            raise ValueError("invalid lease TTL")
        self.root = Path(root)
        self.ttl = ttl

    def sign_in(self, cookies):
        """Sign-in page mode for this browser, or None to open the dashboard."""
        path = self.root / "fleet.json"  # replaced atomically, so no lock is needed to read
        state = json.loads(path.read_text()) if path.exists() else {}
        if browser_auth.verify_session(browser_auth.read_cookie(cookies, "foreman"), state):
            return None
        return browser_auth.mode(state)

    def handle(self, *args):
        self.root.mkdir(parents=True, exist_ok=True)
        path = self.root / "fleet.json"
        with (self.root / "fleet.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = (
                json.loads(path.read_text())
                if path.exists()
                else {"tokens": {}, "nodes": {}, "jobs": {}, "config": DEFAULT, "config_version": 1}
            )
            before = json.dumps(state)
            result = self.dispatch(state, *args)
            after = json.dumps(state, allow_nan=False)
            if before != after:
                with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as tmp:
                    tmp.write(after.encode())
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.replace(tmp.name, path)
                if not (self.root / ".gitignore").exists():
                    (self.root / ".gitignore").write_text("*\n")
        return result() if callable(result) else result

    def dispatch(self, s, method, url, data, auth, base, cookies=""):
        path, _, query = url.partition("?")
        nodes, tokens = s["nodes"], s["tokens"]
        now = time.time()
        admin = os.getenv("FOREMAN_API_TOKEN", "")
        bearer = bool(admin and hmac.compare_digest(auth.encode(), ("Bearer " + admin).encode()))
        login = browser_auth.verify_session(browser_auth.read_cookie(cookies, "foreman"), s)
        privileged = bearer or bool(login)
        if path.startswith(("/auth/", "/api/openrouter/", "/api/auth/")):
            return browser_auth.browser(s, method, path, query, base, cookies, privileged, login, bearer)
        worker = re.fullmatch(r"/api/nodes/([\w.-]+)/(claim|heartbeat|complete)", path)
        github_token = path == "/api/nodes/github-token" and method == "GET"
        infer = method == "POST" and path in ("/api/nodes/model-route", "/api/nodes/model-release",
                                               "/api/nodes/workers-ai")
        if (
            github_token
            or infer
            or worker
            or path == "/api/nodes/register"
            or (path == "/api/config" and method == "GET" and not privileged)
        ):
            if not auth.startswith("Bearer "):
                raise Denied()
            token = auth.removeprefix("Bearer ")
            entry = tokens.get(token.partition(".")[0])
            if not entry or not hmac.compare_digest(entry["hash"], digest(token)):
                raise Denied()
            if path == "/api/config" and entry.get("role") == "model_server":
                raise Denied()
            if github_token or infer:
                node = nodes.get(entry.get("node_id"))
                if not node or node.get("role") == "model_server" or node_status(node, now, self.ttl) == "offline":
                    raise Denied()
                if infer:
                    return inference(s, node, path, data, now, self.ttl)
                if not s.get("github"):
                    return 404, {"error": "GitHub is not connected"}, ""
                return {"token": s["github"]}
            node_id = worker[1] if worker else data.get("node_id")
            if path != "/api/config":
                _check_name("node", node_id)
                if entry.get("node_id") not in (None, node_id) or (worker and not entry.get("node_id")):
                    raise Denied()
        elif not privileged and (
            admin or browser_auth.client(s)
            or (path.startswith("/api/projects") and method != "GET")
            or path.startswith(("/api/nodes", "/api/github", "/api/config", "/api/tasks", "/api/workers-ai/"))
        ):
            raise Denied()
        if method == "POST" and path in ("/api/workers-ai/connect", "/api/workers-ai/disconnect"):
            if path.endswith("/connect"):
                account, token = data["account_id"].strip(), data["token"].strip()
                workers_ai_url(account)
                if not token or not token.isprintable():
                    raise ValueError()
                s["workers_ai"] = dict(account_id=account, token=token)
            else:
                s.pop("workers_ai", None)
            s["config_version"] += 1
            return {"ok": True}
        if path in ("/api/workers-ai/status", "/api/config"):
            credentials = ai_credentials(s)
            connected = bool(credentials["token"] and credentials["account_id"])
            if method == "GET" and path == "/api/workers-ai/status":
                return dict(connected=connected, account_id=credentials["account_id"],
                            token_masked="****" if connected else None)
        if "projects" not in s:
            s["projects"] = {"default": asdict(Project("default", "Default", []))}
            s["queues"] = {"default": s.pop("jobs")}
        projects, queues = s["projects"], s["queues"]
        pid = parse_qs(query).get("project", [data.get("project", "default")])[0]
        if path == "/api/projects" and method == "POST":
            project = Project(
                data["id"], data["name"], data["repos"], data.get("primary_repo"), data.get("tasks_url"),
                max_active_tasks=data.get("max_active_tasks"),
            )
            if project.id in projects:
                raise Conflict()
            queues[project.id] = {}
            projects[project.id] = asdict(project)
            return projects[project.id]
        if method == "PUT" and (update := re.fullmatch(r"/api/projects/([\w.-]+)", path)):
            key = update[1]
            if data.keys() - {"name", "repos", "primary_repo", "tasks_url", "max_active_tasks"}:
                raise ValueError()
            projects[key] = asdict(Project(**(projects[key] | data)))
            return projects[key]
        project, jobs = projects[pid], queues[pid]
        if path == "/api/projects" and method == "GET":
            return {"projects": list(projects.values()), "active_project": pid}
        all_jobs = [job for queue in queues.values() for job in queue.values()]
        for j in all_jobs:
            if not j.get("title"):
                j["title"] = task_title(j.get("prompt", ""), j["task_id"])
            if j.get("lease_expires_at", now + 1) <= now:
                release(j)
        running = [j for j in all_jobs if j["status"] == "running"]
        paused = (self.root / "STOP").exists()
        if path == "/api/config" and method in ("GET", "PUT"):
            if method == "PUT":
                cfg = data.get("config", data)
                validate(cfg)
                s.update(config=cfg, config_version=s["config_version"] + 1)
            return {"config": s["config"], "config_version": s["config_version"],
                    "workers_ai_connected": connected}
        if path.startswith("/api/github/"):
            action = path[12:]
            if method == ("GET" if action in ("status", "repos", "pulls") else "POST"):
                if action.startswith("pulls") and project["repos"]:
                    repo = data.get("repo") or parse_qs(query)["repo"][0]
                    if repo not in project["repos"]:
                        raise ValueError()
                return github(s, action, data, query)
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
            load = model_load(s, now)
            for name, node in nodes.items():
                age = now - node["last_heartbeat"]
                status = node_status(node, now, self.ttl)
                leases = [
                    {k: j[k] for k in ("task_id", "lease_id", "lease_expires_at")}
                    | {"project": j.get("project", "default")}
                    | ({"title": j["title"]} if j.get("project", "default") == pid else {})
                    for j in running
                    if j["node_id"] == name
                ]
                item = dict(node, role=node.get("role", "worker"), status=status, active_leases=leases)
                if name in load:
                    item["active_requests"] = load[name]
                listing.append(item)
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
        match = re.fullmatch(r"/api/jobs/([\w.-]+)(/answer|/append)?", path)
        if match and match[1] in jobs:
            j = jobs[match[1]]
            if method == "GET":
                return reviews.present(j, pid, entries)
            if method == "POST" and match[2] == "/append":
                text = data["text"].strip()
                if not text:
                    raise ValueError()
                if j["status"] != "waiting":
                    raise Conflict()
                j.setdefault("additions", []).append({"text": text, "added_at": timestamp()})
                return {"ok": True}
            if method != "POST" or not match[2] or j["status"] != "needs_human" or not data["answer"].strip():
                raise ValueError()
            j.update(human_answer={"answer": data["answer"]}, status="waiting")
            return {"ok": True}
        if match and pid != "default":
            return 404, {}, ""
        if match and method == "GET" and not match[2]:
            return LocalJob(match[1], entries)
        if method != "POST":
            return None
        if path == "/api/nodes/model-server":
            name = data["node_id"]
            _check_name("node", name)
            if name in nodes and not nodes[name].get("revoked"):
                raise Conflict()
            nodes[name] = model_server(data, now, external=True)
            return {"ok": True}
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
                if kind not in ("openrouter", "openai_compatible", "workers_ai", "model_server"):
                    raise ValueError()
            nodes[name] = dict(node_id=name, role="worker", managed=True, kind="container", last_heartbeat=0,
                               labels=strings(data.get("labels", [])), providers=providers,
                               repo=project["primary_repo"], max_concurrency=capacity)
            return {"node": nodes[name], "status": "setup_required",
                    "hint": "Enable the FOREMAN_CONTAINER binding in Cloudflare to launch this worker."}
        if path == "/api/nodes/tokens":
            if data.get("role", "worker") not in ("worker", "model_server"):
                raise ValueError()
            tid = secrets.token_hex(12)
            token = tid + "." + secrets.token_urlsafe(32)
            tokens[tid] = {"hash": digest(token), "role": data.get("role")}
            result = {"token_id": tid, "token": token, "control_plane": base}
            if data.get("role") != "model_server":
                result["join_command"] = f"agent-foreman worker --control-plane {shlex.quote(base)} --token {token} --execute"
            return result
        if path == "/api/tasks/submit":
            strings(data.get("labels", []))
            if data.get("provider") and data["provider"] not in s["config"]["providers"]:
                raise ValueError()
            model = data.get("model")
            if model is not None and not permits_model(
                QueueConfig.from_dict(s["config"]), data.get("provider"), model_id(model)
            ):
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
                    }
                ],
            ):
                fields = {"id": secrets.token_hex(8)} | raw
                if fields.get("repo") is None:
                    fields["repo"] = data.get("repo") or project["primary_repo"]
                task = Task(**fields)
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
                    provider=data.get("provider"),
                    project=pid,
                )
                if model is not None:
                    jobs[task.id]["requested_model"] = model
            return {"task_ids": [task.id for task in tasks]}
        if match := re.fullmatch(r"/api/nodes/([\w.-]+)/revoke", path):
            name = match[1]
            nodes[name]["revoked"] = True
            for rid, reservation in list(s.get("reservations", {}).items()):
                if name in (reservation["worker"], reservation["server"]):
                    del s["reservations"][rid]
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
            role = data.get("role", "worker")
            if role not in ("worker", "model_server"):
                raise ValueError()
            if entry.get("role") not in (None, role) or (
                entry.get("node_id") and nodes[node_id].get("role", "worker") != role
            ):
                raise Denied()
            entry.update(node_id=node_id, role=role)
            if role == "model_server":
                nodes[node_id] = model_server(data, now)
                return {"ok": True, "config_version": s["config_version"]}
            strings(data["providers"])
            strings(data.get("labels", []))
            capacity = data.get("max_concurrency", 1)
            if type(capacity) != int or capacity < 1:
                raise ValueError()
            node = {
                k: data[k]
                for k in (
                    "hostname",
                    "labels",
                    "repo",
                    "version",
                    "providers",
                    "max_concurrency",
                    "provider_metrics",
                )
                if k in data
            }
            if nodes.get(node_id, {}).get("managed"):
                node.update(managed=True, kind="container")
            nodes[node_id] = dict(node, node_id=node_id, role=role, last_heartbeat=now)
            return {"ok": True, "config_version": s["config_version"]}
        if not worker:
            return None
        node = nodes[node_id]
        if node.get("role") == "model_server":
            if worker[2] == "claim":
                return {"task": None}
            if worker[2] != "heartbeat":
                raise Denied()
            node.update(model_state(data.get("models", node["models"]),
                                    data.get("active_requests", node["active_requests"])), last_heartbeat=now)
            return dict(ok=True, config_version=s["config_version"], paused=paused, revoked=False,
                        lease_ids=[], ttl=self.ttl)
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
            if not paused and len(own) < node.get("max_concurrency", 1):
                router = TaskRouter(QueueConfig.from_dict(s["config"]))
                load = model_load(s, now)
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
                    pool = [j["provider"]] if j["provider"] else router.preview(task_from(j))
                    model = j.get("requested_model")
                    if not any(
                        permits_model(router.config, p, model) and p in node["providers"]
                        and node.get("provider_metrics", {}).get(p, {}).get("cooldown_remaining_s", 0) <= 0
                        and (router.config.providers[p].type != "model_server"
                             or select_server(nodes, load, model or router.config.providers[p].model, now, self.ttl))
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
                    return dict(task=j, **{k: j[k] for k in ("lease_id", "node_id", "lease_expires_at")})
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
                    "model",
                )
                if k in data
            }
        )
        j["result_provider"] = data.get("provider")
        release(j)
        return {"ok": True}


def task_from(j):
    return Task(**{k: j[k] for k in Task.__dataclass_fields__ if k in j})


class NodeClient:
    def __init__(self, args):
        self.args = args
        url = urlsplit(args.control_plane)
        if url.scheme != "https" or not url.hostname or url.username is not None or url.fragment:
            raise ValueError("worker requires an HTTPS control plane")
        self.base = args.control_plane.split("?")[0].rstrip("/") + "/api/"
        self.query = "?" + url.query if url.query else ""
        self.name = args.node_id or socket.gethostname()
        _check_name("node", self.name)
        self.prefix = "nodes/" + self.name + "/"
        self.version = 0
        self.active = {}
        self.pool = None

    def api(self, path, data=None, *, timeout=15):
        return request_json(self.base + path + self.query, self.args.token, data, timeout=timeout)

    def run(self):
        try:
            while True:
                delay = self.args.poll_interval
                try:
                    delay = min(delay, self.tick() / 3, 1 if self.active else delay)
                except HTTPError as exc:
                    if exc.code in (401, 403):
                        raise ValueError("node token rejected") from None
                    if exc.code == 409:
                        if not self.version:
                            raise ValueError("node ID in use, choose a unique --node-id") from None
                    elif exc.code < 500:
                        raise ValueError(f"node request rejected ({exc.code})") from None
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


class ModelServer(NodeClient):
    def tick(self):
        args = self.args
        state = probe_backend(args.probe_url or args.endpoint_url, args.backend)
        if not self.version:
            registered = self.api("nodes/register", dict(
                node_id=self.name, role="model_server", endpoint_url=args.endpoint_url, backend=args.backend,
                max_concurrency=args.max_concurrency, labels=list(filter(None, args.labels.split(","))), **state,
            ))
            self.version = registered["config_version"]
        return self.api(self.prefix + "heartbeat", state)["ttl"]


class Worker(NodeClient):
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
        for provider in runner.providers.values():
            kind = provider.config.type
            if kind == "model_server" or (kind == "workers_ai" and doc.get("workers_ai_connected")):
                provider.api = self.api
        available = [n for n, p in runner.providers.items() if p.check_available()]
        if selected := os.getenv("FOREMAN_PROVIDERS"):
            available = [n for n in available if n in selected.split(",")]
        gate = runner.router._gate
        runner.router._gate = lambda p, t: p.name in available and (not gate or gate(p, t))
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
        from .ui import artifacts

        task = task_from(job)
        if job.get("repo"):
            origin = _git(runner.repo, "remote", "get-url", "origin").decode().strip().removesuffix(".git")
            if not origin.replace(":", "/").endswith("/" + job["repo"]):
                return {"status": "blocked", "error": "Checkout does not match selected repository"}
        if re.fullmatch(r"https://\S+", task.prompt.strip()):
            from .sources import read_text

            task.prompt = read_text(task.prompt.strip())
        task.prompt = with_additions(task.prompt, job.get("additions"))
        if job.get("human_answer"):
            task.prompt += (
                "\nQuestion: "
                + job["human_question"]["question"]
                + "\nAnswer: "
                + job["human_answer"]["answer"]
            )
        if model := job.get("requested_model"):
            name = job["provider"]
            if not permits_model(runner.config, name, model_id(model)):
                return {"status": "blocked", "error": "Requested model disallowed by worker configuration"}
            # Only this lease uses the override. Provider caps and cooldowns remain shared.
            provider = copy.copy(runner.providers[name])
            provider.config = replace(provider.config, model=model)
            runner.providers = {**runner.providers, name: provider}
        sha = runner.resolve_ref()
        record = runner.run_task(task, sha, cancel, provider=job.get("provider"))
        directory = runner.state.job_dir(task.id)
        result = dict(
            status=record.status,
            provider=record.provider,
            model=record.model,
            attempts=record.attempts,
            duration_s=record.duration_s,
            error=record.error,
            human_question=record.human_question,
            **artifacts(directory),
            events=events.recent(directory),
        )

        if (runner.config.coordinator.auto_pr and task.kind == "code" and record.status == "review"
                and result.get("patch", "").strip() and not cancel.is_set()):
            try:
                token = os.getenv("GH_TOKEN") or os.getenv("GITHUB_TOKEN") or self.api("nodes/github-token")["token"]
                patch = (directory / "change.patch").read_bytes()
                result.update(open_pr(runner, task, sha, patch, token, request_json))
            except HTTPError as exc:
                exc.close()
                result["pr_error"] = f"GitHub credential or PR request failed (HTTP {exc.code})"
            except PublishError as exc:
                result["pr_error"] = str(exc)
            except Exception:
                result["pr_error"] = "Could not open GitHub PR. Check credentials and repository settings."
        return result

    def tick(self):
        if not self.version:
            self.reload()
        metrics = merge_config(self.runner.router.metrics(), self.quota)
        streams = {lid: events.recent(directory) for lid, (_, directory, _) in self.active.items()}
        hb = self.api(
            self.prefix + "heartbeat",
            {"lease_ids": list(self.active), "streams": streams, "provider_metrics": metrics},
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
                self.api(self.prefix + "complete", dict(result, lease_id=lid, provider_metrics=metrics))
            else:
                continue
            del self.active[lid]
        if hb["config_version"] != self.version:
            if self.active:
                return hb["ttl"]
            self.reload()
        if not hb["paused"] and self.args.execute:
            while len(self.active) < self.runner.config.max_jobs:
                claim = self.api(self.prefix + "claim", {})
                job = claim["task"]
                if not job:
                    break
                lid = claim["lease_id"]
                runner = copy.copy(self.runner)
                runner.state = StateStore(runner.state.root / "leases" / lid)
                cancel = threading.Event()
                self.active[lid] = (
                    self.pool.submit(self.execute, job, runner, cancel),
                    runner.state.job_dir(job["id"]),
                    cancel,
                )
        return hb["ttl"]
