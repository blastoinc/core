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
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from . import USER_AGENT, __version__, auth as browser_auth, events, reviews
from .human import now as timestamp
from .models import Project, QueueConfig, Task, _check_name, apply_dependencies, check_repo, task_title, with_additions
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


def github(state, path, data, query, pid="default"):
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
    if path == "repos":
        if not token:
            raise ValueError()
        result = []
        for page in range(1, 101):
            batch = request_json(api + f"user/repos?per_page=100&page={page}", token)
            result.extend(batch)
            if len(batch) < 100:
                break
        return result
    return github_pulls(state["queues"][pid], state["projects"][pid]["repos"], token, path, data, query)


def github_pulls(jobs, repos, token, path, data, query):
    if path == "pulls/link":
        task = jobs[data["task_id"]]
        if task.get("kind", "code") != "code" or task["status"] not in ("review", "completed"):
            raise ValueError()
        if data["number"] is None:
            for key in ("pr", "pr_url", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"):
                task.pop(key, None)
            return {"ok": True}
    repo = data.get("repo") or parse_qs(query)["repo"][0]
    check_repo(repo)
    if not token or (repos and repo not in repos):
        raise ValueError()
    url = f"https://api.github.com/repos/{repo}/pulls"
    if path == "pulls":
        return request_json(url + "?per_page=100", token)
    number = data["number"]
    if type(number) is not int or not 0 < number < 2**53:
        raise ValueError()
    pr = f"https://github.com/{repo}/pull/{number}"
    url += f"/{number}"
    if path == "pulls/link":
        if task.get("repo") and task["repo"] != repo:
            raise ValueError()
        if task.get("pr") and task["pr"].lower() != pr.lower():
            raise Conflict()
        info = request_json(url, token)
        head = info["head"]
        if (info["number"] != number or info["state"] not in ("open", "closed")
                or type(info["merged"]) is not bool or not isinstance(head["sha"], str) or not head["sha"]):
            raise ValueError()
        task["pr"] = pr
        fields = dict(
            pr_head=head["sha"],
            pr_title=info["title"] if isinstance(info.get("title"), str) else None,
            branch=head["ref"] if isinstance(head.get("ref"), str) else None,
            merge_status="merged" if info["merged"] else info["state"],
            merge_commit=info.get("merge_commit_sha") if info["merged"] else None,
        )
        result = {"ok": True}
    elif path == "pulls/merge":
        if not isinstance(data["sha"], str) or not data["sha"]:
            raise ValueError()
        result = request_json(url + "/merge", token, {"sha": data["sha"]}, "PUT")
        if result.get("merged") is not True:
            return result
        fields = dict(pr_head=data["sha"], merge_status="merged", merge_commit=result.get("sha"))
    else:
        raise ValueError()
    # One pull request can cover several tasks. Keep their scheduling status intact.
    linked = [job for job in jobs.values() if (job.get("pr") or "").lower() == pr.lower()]
    if fields["merge_status"] != "merged" and any(j.get("merge_status") == "merged" for j in linked):
        raise Conflict()
    for job in linked:
        job.update(fields)
    return result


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
            return result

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
        if (
            github_token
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
            if github_token:
                node = nodes.get(entry.get("node_id"))
                if not node or node.get("revoked") or now - node["last_heartbeat"] >= self.ttl:
                    raise Denied()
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
            or path.startswith(("/api/nodes", "/api/github", "/api/config", "/api/tasks"))
        ):
            raise Denied()
        if "projects" not in s:
            s["projects"] = {"default": asdict(Project("default", "Default", []))}
            s["queues"] = {"default": s.pop("jobs")}
        projects, queues = s["projects"], s["queues"]
        configured = s["config"].get("providers", {})
        pid = parse_qs(query).get("project", [data.get("project", "default")])[0]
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
        for j in all_jobs:
            migrate_result_model(j)
            if not j.get("title"):
                j["title"] = task_title(j.get("prompt", ""), j["task_id"])
            if j.get("lease_expires_at", now + 1) <= now:
                release(j)
            # Automatically published PRs are stored as pr_url; treat them as the linked PR.
            if j.get("pr_url") and not j.get("pr") and not j.get("pr_unlinked"):
                j.update(pr=j["pr_url"], merge_status=j.get("merge_status") or "open")
        running = [j for j in all_jobs if j["status"] == "running"]
        paused = (self.root / "STOP").exists()
        if path == "/api/config" and method in ("GET", "PUT"):
            if method == "PUT":
                cfg = data.get("config", data)
                validate(cfg)
                s.update(config=cfg, config_version=s["config_version"] + 1)
            return {"config": s["config"], "config_version": s["config_version"]}
        if path.startswith("/api/github/"):
            action = path[12:]
            if method == ("GET" if action in ("status", "repos", "pulls") else "POST"):
                if action.startswith("pulls") and project["repos"] and not (
                    action == "pulls/link" and data.get("number", 0) is None
                ):
                    repo = data.get("repo") or parse_qs(query)["repo"][0]
                    if repo not in project["repos"]:
                        raise ValueError()
                return github(s, action, data, query, pid)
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
                    if node.get("revoked") or age >= self.ttl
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
                    "max_concurrency",
                    "provider_metrics",
                )
                if k in data
            }
            if nodes.get(node_id, {}).get("managed"):
                node.update(managed=True, kind="container")
            nodes[node_id] = dict(node, node_id=node_id, last_heartbeat=now)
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
            if not paused and len(own) < node.get("max_concurrency", 1):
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
                    if not any(
                        p in configured and router.config.permits(p, task) and p in node["providers"]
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
                )
                if k in data
            }
        )
        # What ran, kept apart from the job's own pick so that a retry still honors the pick.
        j.update(result_provider=data.get("provider"), result_model=data.get("model"))
        j["result_provider"] = data.get("provider")
        if j.get("pr_url") and not j.get("pr"):
            j.update(pr=j["pr_url"], merge_status=j.get("merge_status") or "open")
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
        # HTTP credentials are machine-specific, but a job can supply the model.
        requires_model = [
            n for n, p in runner.providers.items()
            if isinstance(p, OpenAICompatibleProvider) and not p.config.model and p.has_credentials()
        ]
        available = [n for n, p in runner.providers.items() if n in requires_model or p.check_available()]
        if selected := os.getenv("FOREMAN_PROVIDERS"):
            available = [n for n in available if n in selected.split(",")]
        gate = runner.router._gate
        runner.router._gate = lambda p, t: (
            p.name in available and (p.name not in requires_model or bool(p.model)) and (not gate or gate(p, t))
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
                "requires_model": [n for n in requires_model if n in available],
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
        sha = runner.resolve_ref()
        record = runner.run_task(task, sha, cancel)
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
