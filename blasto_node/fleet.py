"""Outbound workers and the local fleet control plane."""

import contextlib
import copy
import functools
import hashlib
import hmac
import json
import logging
import os
import platform
import random
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timezone
from http.client import HTTPException
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, quote, urlsplit

from . import (USER_AGENT, __version__, access, auth as browser_auth, events, idp, qr_login, reviews, sso, tenants,
               turnstile, voice, worker_updates)
from .browser import BrowserSessions
from .connections import SecretStore, catalog, github_app_id, oauth_client, redact
from .auto import describe, detect_work, infer_provider, model_catalog, offered, tier_models
from .presets import MODEL_ALIASES, SPEED_MODES, canonical_pick, migrate_config
from .contract import DATABASE_OPTIONS, metadata
from .health import claimable, heartbeat, recover_leases, recover_offline_workers, worker_metrics
from .state_sync import earlier_scope, latest_checkpoint, save_checkpoint, scope_id
from .storage import Storage
from .storage_policy import check_worker_storage_policy
from .human import now as timestamp
from .file_servers import advertised_url, file_server, serve_objects
from .model_servers import BACKENDS, endpoint_url, model_id, model_state, probe_backend
from .storage import check_key, file_scope
from .providers.http import workers_ai_url
from .i18n import normalize_language, t
from .free_premium import (concurrent_jobs, free_premium_limit, machine_hash_ok, usage_window)
from . import ai_keys, ai_route, cleanup, context_limit, environment, host, intake, prompt_compression, remote_desktop, schedules, trust
from .redaction import scrub
from .models import (
    REQUIREMENTS, Project, QueueConfig, Task, _check_name, apply_dependencies, check_pick, check_repo, task_title,
    transition, with_additions,
)
from .toolchains import advertisement, discover_toolchains, matches, registry
from .providers import OpenAICompatibleProvider
from .pulls import PublishError, check_pr_url, github_repo, open_pr, pr_body, sync_clone
from .rbac import Refused, has_permission
from .router import TaskRouter
from .runner import GitError, QueueRunner, StateStore, _git
from .system_context import BASE, CAPABILITIES as CONTEXT, failure, record_job

def _read_uuid(command, pattern):
    try:
        text = subprocess.check_output(command, timeout=2, stderr=subprocess.DEVNULL, text=True)
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.search(pattern, text)
    return match[1].strip() if match else None


def machine_hash():
    """Hash the OS hardware UUID locally. The raw UUID never leaves this machine."""
    system = platform.system().lower()
    names = {"darwin": "macos", "windows": "windows", "linux": "linux"}
    os_name = names.get(system)
    if not os_name:
        return None
    uuid = None
    if os_name == "macos":
        uuid = _read_uuid(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
                          r'"IOPlatformUUID"\s*=\s*"([^"]+)"')
    elif os_name == "windows":
        uuid = _read_uuid(["reg", "query", r"HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid", "/reg:64"],
                          r"MachineGuid\s+REG_SZ\s+(\S+)")
    else:
        for path in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
            try:
                uuid = Path(path).read_text().strip()
            except OSError:
                uuid = None
            if uuid:
                break
    if not uuid or uuid.lower() in {"none", "unknown", "0" * 32}:
        return None
    return hashlib.sha256(f"blasto-machine-v1:{os_name}:{uuid.lower()}".encode()).hexdigest()


class FreeLimit(Exception):
    def __init__(self, reply):
        self.reply = reply


def register_payload(payload):
    digest = machine_hash()
    return dict(payload, machine_hash=digest) if digest else payload


def free_limit_reply(license, state, adding, lang, now, concurrent_only=False):
    tenant = os.getenv("LICENSE_TENANT_ID", "").strip() or "owner"
    usage = usage_window((state.get("free_premium_usage") or {}).get(tenant), now)
    verdict = free_premium_limit(license, daily=0 if concurrent_only else usage["daily"],
                                 burst=0 if concurrent_only else len(usage["burst"]),
                                 concurrent=concurrent_jobs(state.get("queues")), adding=adding)
    if verdict.get("allow"):
        return None
    return 402, {"ok": False, "code": "FREE_PREMIUM_LIMIT", "error": t("free_premium_limit", lang)}, ""


def record_free_usage(state, adding, now):
    tenant = os.getenv("LICENSE_TENANT_ID", "").strip() or "owner"
    usage = usage_window((state.get("free_premium_usage") or {}).get(tenant), now)
    usage["daily"] += adding
    usage["burst"].extend([now] * adding)
    state.setdefault("free_premium_usage", {})[tenant] = usage


DEFAULT = {
    "providers": {
        "codex": {"options": {"stream_json": True}},
        "claude": {"options": {"stream_json": True}},
        "grok": {},
    },
    "max_jobs": 4,
    "coordinator": {"auto_pr": True, "auto_merge": False},
}

HTTP_TYPES = ("openrouter", "openai_compatible", "ollama")  # need a model, unlike a CLI

# The contract with other services. Keep in sync with browser.ts.
API_VERSION = metadata()["api_version"]
CORE_CAPABILITIES = metadata()["capabilities"]
_ERRORS = {401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict"}


def versioned(body, code=200):
    """Add the contract fields to a response. Fields it already has win."""
    error = {"error": _ERRORS.get(code, "invalid_request")} if code >= 400 else {}
    return {"ok": code < 400, "api_version": API_VERSION} | error | body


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
                if k == "max_context_tokens" and type(v) is int:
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
    strings(cfg.get("default_fallback", []))
    if cfg.keys() - {
        "providers",
        "allow_paid_fallback",
        "routes",
        "default_fallback",
        "max_jobs",
        "timeout_s",
        "stream_concurrency",
        "coordinator",
        "planner_provider",
        "quota_cooldown_s",
        "rate_limit_cooldown_s",
        "router",
        "voice_models",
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
    deleted: dict | None = None


@dataclass
class FileDownload:
    body: bytes
    mime: str = "application/octet-stream"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request_json(url, token, data=None, method=None, *, timeout=15, speed_mode=None):
    req = urllib.request.Request(
        url,
        None if data is None else json.dumps(data).encode(),
        {"User-Agent": USER_AGENT, "Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method=method,
    )
    if speed_mode in ("fast", "speed"):
        req.add_header("X-Blasto-Speed-Mode", speed_mode)
    with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as response:
        return json.load(response)


# Stay under gateway inspection limits. Live 503s started around 300 KB of stream output.
WORKER_PAYLOAD_LIMIT = 240_000
COMPLETE_PAYLOAD_LIMIT = 480_000
HARD_COMPLETE_LIMIT = 2_000_000
EVENT_SUMMARY_LIMIT = 2_000
EVENT_DATA_LIMIT = 4_000
REPLY_LIMIT = 32_000  # the final reply of a coding turn, kept as its report
STREAM_EVENT_LIMIT = 40
# How much Core keeps of the message an agent is writing now. partialText in cloudflare/blasto/fleet.blasto is the same.
PARTIAL_TEXT_LIMIT = 20_000
CHECKPOINT_TEXT_LIMIT = 8_192
CHECKPOINT_DIFF_LIMIT = 64_000
API_RETRIES = 4
API_RETRY_BUDGET_S = 12.0
CHECKPOINT_RETRIES = 1
CHECKPOINT_RETRY_BUDGET_S = 1.5
CHECKPOINT_TIMEOUT_S = 5
RETRY_BASE_S = 0.4
RETRY_CAP_S = 8.0
# Core refused the same completion this often: send less of it, and give up only after as many more refusals.
COMPLETE_RETRIES = 8
# How long to offer a finished result after Core stopped listing its lease.
COMPLETE_RETRY_WINDOW_S = 900.0
# Core accepts a result after its lease expired for this long, unless the job moved on.
LATE_COMPLETION_S = 86400
# How long a deleted job still answers polls, and how many are kept.
TOMBSTONE_S = 600
TOMBSTONES = 500
TRUNCATED = "...[truncated]"


def retry_wait(attempt, *, base=RETRY_BASE_S, cap=RETRY_CAP_S):
    """Return a bounded exponential delay with jitter."""
    exponent = min(16, max(0, attempt - 1))
    delay = min(cap, base * (2 ** exponent))
    return delay + random.uniform(0, delay * 0.25)


def is_auth_rejected(code):
    return code in (401, 403)


def is_transient_http(code):
    return code in (408, 429) or code >= 500


def bound_text(value, limit):
    text = "" if value is None else value if isinstance(value, str) else str(value)
    if len(text) <= limit:
        return text
    keep = max(0, limit - len(TRUNCATED))
    return text[:keep] + TRUNCATED


def bound_event(event):
    """Keep event identity and a short tail of summary and data."""
    if not isinstance(event, dict):
        return {"summary": bound_text(event, EVENT_SUMMARY_LIMIT), "truncated": True}
    out = {key: event[key] for key in ("timestamp", "type", "task_id", "provider") if key in event}
    summary = event.get("summary", "")
    out["summary"] = bound_text(summary, EVENT_SUMMARY_LIMIT)
    if out["summary"] != (summary if isinstance(summary, str) else str(summary)):
        out["truncated"] = True
    data = event.get("data")
    encoded = json.dumps(data, default=str) if data not in (None, {}, []) else ""
    if len(encoded) > EVENT_DATA_LIMIT:
        out["data"] = {"truncated": True, "preview": encoded[:EVENT_DATA_LIMIT]}
        out["truncated"] = True
    elif data not in (None,):
        out["data"] = data
    return out


def bound_streams(streams):
    if not isinstance(streams, dict):
        return {}
    bounded = {}
    for lid, events in streams.items():
        rows = events if isinstance(events, list) else []
        bounded[lid] = [bound_event(event) for event in rows[-STREAM_EVENT_LIMIT:]]
    return bounded


def payload_size(payload):
    return len(json.dumps(payload, default=str).encode())


def bound_partials(partials):
    """Keep the end of each unfinished message. Together they may take a quarter of a heartbeat."""
    room = WORKER_PAYLOAD_LIMIT // 4 // max(1, len(partials))
    for lid, text in partials.items():
        while payload_size(text) > room:
            text = text[len(text) // 4 + 1:]
        partials[lid] = text
    return partials


def bound_worker_payload(payload, limit=WORKER_PAYLOAD_LIMIT):
    """Trim stream events so heartbeat and complete bodies stay within the gateway budget."""
    data = copy.deepcopy(payload) if payload else {}
    if "streams" in data:
        data["streams"] = bound_streams(data.get("streams") or {})
    if "events" in data:
        rows = data.get("events") if isinstance(data.get("events"), list) else []
        data["events"] = [bound_event(event) for event in rows[-STREAM_EVENT_LIMIT:]]
    while payload_size(data) > limit:
        if data.pop("partials", None):  # an unfinished message must never cost an event
            continue
        dropped = False
        streams = data.get("streams")
        if isinstance(streams, dict):
            for lid, events in list(streams.items()):
                if isinstance(events, list) and len(events) > 1:
                    streams[lid] = events[1:]
                    dropped = True
                    break
                if isinstance(events, list) and events:
                    event = dict(events[0]) if isinstance(events[0], dict) else {"summary": bound_text(events[0], 240)}
                    if event.get("truncated") and event.get("data") == {"truncated": True}:
                        streams[lid] = []
                    else:
                        event["data"] = {"truncated": True}
                        event["summary"] = bound_text(event.get("summary", ""), 240)
                        event["truncated"] = True
                        streams[lid] = [event]
                    dropped = True
                    break
        events = data.get("events")
        if not dropped and isinstance(events, list) and len(events) > 1:
            data["events"] = events[1:]
            dropped = True
        if not dropped:
            break
    return data


def bound_complete_payload(payload, limit=COMPLETE_PAYLOAD_LIMIT):
    """Keep status, the full patch, artifact metadata, and the heartbeat event window."""
    data = copy.deepcopy(payload) if payload else {}
    if "events" in data:
        data["events"] = bound_worker_payload({"events": data.get("events") or []}).get("events") or []
    for key, cap in (("report", REPLY_LIMIT), ("tasks", 32_000), ("error", 4_000)):
        if payload_size(data) <= limit:
            break
        if isinstance(data.get(key), str) and len(data[key]) > cap:
            data[key] = bound_text(data[key], cap)
            data[key + "_truncated"] = True
    if payload_size(data) > limit:
        data["events"] = []
    # Keep the review patch intact. A suffix is not a valid replacement artifact.
    if payload_size(data) > HARD_COMPLETE_LIMIT and isinstance(data.get("patch"), str) and data["patch"]:
        data["patch_bytes"] = len(data["patch"].encode())
        data["patch"] = ""
        data["error"] = bound_text(
            ((data.get("error") or "") + " Patch exceeded the worker transport limit.").strip(),
            4_000,
        )
        if data.get("status") == "review":
            data["status"] = "blocked"
    while payload_size(data) > HARD_COMPLETE_LIMIT:
        trimmed = False
        for key in ("report", "tasks", "error"):
            value = data.get(key)
            if isinstance(value, str) and len(value) > 240:
                data[key] = bound_text(value, max(240, len(value) // 2))
                trimmed = True
                break
        if not trimmed:
            break
    return data


def shrink_complete_payload(payload):
    """Drop bulky fields after Core rejects a completion payload."""
    data = bound_complete_payload(payload)
    data["events"] = []
    if isinstance(data.get("patch"), str) and data["patch"]:
        data["patch_bytes"] = len(data["patch"].encode())
        data["patch"] = ""
        data["patch_truncated"] = True
    if data.get("status") == "review":
        data["status"] = "blocked"
    data["error"] = bound_text(
        ((data.get("error") or "") + " Completion payload was rejected.").strip(),
        4_000,
    )
    return bound_complete_payload(data)


def current_user(caller, user_id):
    if caller and caller.kind == "service" and user_id != "":
        return tenants.validate_user_id(user_id)
    return tenants.validate_user_id(caller.user["id"]) if caller else "owner"


def user_config(state, uid):
    configs, key = (state, "config") if uid == "owner" else (state.setdefault("user_configs", {}), uid)
    if key not in configs:
        configs[key] = copy.deepcopy(DEFAULT)
    migrated = migrate_config(configs[key])
    if migrated != configs[key]:
        configs[key] = migrated
        state["config_version"] = state.get("config_version", 1) + 1
    return configs[key]


def worker_config(cfg, speed_modes):
    """Let a provider without a limit of its own fill every slot, or claimed jobs wait behind each other.

    Older workers reject unknown provider options, even when they are unused.
    """
    cfg = copy.deepcopy(cfg)
    for spec in cfg.get("providers", {}).values():
        spec.setdefault("max_concurrency", cfg.get("max_jobs", 4))
        if not speed_modes:
            spec.get("options", {}).pop("speed_mode", None)
    return cfg


def is_chat(job):
    """Tell whether a person waits for this job in a conversation. Keep in sync with cloudflare/blasto/fleet.blasto."""
    return job.get("work_type") in ("chat", "voice")


def takes_other_work(node, running):
    """Tell whether a worker may start work that is not a chat. The last of three or more slots stays free for chats."""
    slots = node.get("max_concurrency", 1)
    return slots < 3 or running < slots - 1


def user_language(state, uid):
    legacy = state.get("preferred_language") if uid == "owner" else None
    return state.get("user_preferences", {}).get(uid, {}).get("preferred_language", legacy)


def ai_credentials(store, owner_user_id="owner"):
    if owner_user_id != "owner":
        return store.user_workers_ai.get(owner_user_id, {"account_id": "", "token": ""})
    return store.workers_ai or {
        "account_id": os.getenv("CLOUDFLARE_ACCOUNT_ID", ""),
        "token": os.getenv("CLOUDFLARE_API_TOKEN", ""),
    }


def workers_ai_chat(credentials, payload, lang, observe=None):
    token = credentials["token"]
    if not token or not credentials["account_id"]:
        return 503, {"error": t("server_ai_missing", lang)}, ""
    return provider_chat(workers_ai_url(credentials["account_id"]), token, payload, lang, observe, workers_ai=True)


def provider_chat(url, token, payload, lang, observe, *, workers_ai=False, mode=None, timeout=120):
    """Make a fixed-destination request outside the fleet lock. Never relay upstream errors."""
    try:
        options = {"speed_mode": mode} if mode in ("fast", "speed") else {}
        # Only the provider's copy is shorter. Usage, audit and limits see the original messages.
        messages, aliases = prompt_compression.compress_messages(payload["messages"])
        reply = request_json(url, token, dict(payload, messages=messages), timeout=timeout, **options)
        message = prompt_compression.expand_message(reply["choices"][0]["message"], aliases)
        if isinstance(message["content"], str) and json.dumps(token)[1:-1] not in json.dumps(message):
            message = scrub(message)
            if observe:
                message = observe(reply.get("usage"), message)
            return {"choices": [{"message": message}]}
    except HTTPError as exc:
        exc.close()
        code = exc.code if 400 <= exc.code <= 599 else 502
        return code, {"error": t("server_ai_error", lang) if workers_ai else t("server_chat_error", lang, code=code)}, ""
    except (OSError, HTTPException, ValueError, KeyError, TypeError, IndexError):
        pass
    return 502, {"error": t("server_ai_invalid", lang) if workers_ai else t("server_chat_error", lang, code=502)}, ""


def held(node):
    return node.get("paused") is True


def node_paused(fleet_paused, node):
    return bool(fleet_paused or held(node))


def node_status(node, now, ttl):
    age = 0 if node.get("external") else now - node["last_heartbeat"]
    if node.get("revoked") or node.get("health") == "offline" or age >= ttl or node.get("retry_at", 0) > now:
        return "offline"
    if node.get("role") == "model_server" and not node["models"]:
        return "offline"
    if node.get("role") == "file_server" and not node.get("endpoint_url"):
        return "offline"
    return "stale" if age > ttl / 2 else "online"


def node_allowed(state, uid, name):
    user = state.get("users", {}).get(uid, {})
    grant = user.get("node_access", "all")
    return user.get("active", True) and (grant == "all" or isinstance(grant, list) and name in grant)


def permitted_nodes(state, uid):
    return {key: n for key, n in state["nodes"].items() if node_allowed(state, uid, key)}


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
    candidates = (name for name in load if name in nodes and name not in exclude and model in nodes[name]["models"]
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


def inference(state, store, node, path, data, now, ttl, uid="owner", observe=None):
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
    cfg = QueueConfig.from_dict(user_config(state, uid))
    kind = "workers_ai" if path == "/api/nodes/workers-ai" else "model_server"
    eligible = [p for name, p in cfg.providers.items()
                if p.type == kind and name in node["providers"] and cfg.permits(name)]
    if not eligible:
        raise Denied()
    if kind == "workers_ai":
        messages = data["messages"]
        if not isinstance(messages, list) or not messages:
            raise ValueError()
        # Do not hold the fleet lock during inference.
        credentials = ai_credentials(store, uid)
        return lambda: workers_ai_chat(credentials, {"model": model, "messages": messages}, user_language(state, uid), observe)
    for rid in list(reservations):
        if reservations[rid]["expires"] <= now:
            del reservations[rid]
    name = select_server(permitted_nodes(state, uid), model_load(state, now), model, now, ttl, strings(data.get("exclude", [])))
    if not name:
        return {"server": None}
    # Older clients omit the effective timeout. Cover every provider they may use.
    timeout = data.get("timeout")
    if timeout is None:
        timeout = max(float(p.options.get("timeout", 120)) for p in eligible)
    if type(timeout) not in (int, float) or not 0 < timeout < float("inf"):
        raise ValueError()
    rid = secrets.token_hex(16)
    state.setdefault("reservations", {})[rid] = dict(worker=owner, server=name, started=now, expires=now + max(180, timeout + 60))
    return {"reservation_id": rid, "server": {k: nodes[name][k] for k in ("node_id", "endpoint_url", "backend")}}


_GITHUB_REPO = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
_GITHUB_ORG = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")


def github_repo_name(name):
    return isinstance(name, str) and name not in (".", "..") and bool(_GITHUB_REPO.fullmatch(name))


def github_org_name(org):
    return org == "" or (isinstance(org, str) and bool(_GITHUB_ORG.fullmatch(org)))


def github_query_ok(q):
    return isinstance(q, str) and len(q) <= 256 and not any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in q)


def github_create_plan(data, lang=None):
    name = data.get("name")
    if not isinstance(name, str) or not github_repo_name(name.strip()):
        raise Refused(t("github_invalid_name", lang), 400)
    org = data.get("org", "")
    if org is None:
        org = ""
    if not isinstance(org, str) or not github_org_name(org.strip()):
        raise Refused(t("github_invalid_org", lang), 400)
    description = data.get("description", "")
    if description is None:
        description = ""
    if (not isinstance(description, str) or len(description) > 350
            or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in description)):
        raise Refused(t("github_invalid_description", lang), 400)
    private = True if "private" not in data or data["private"] is None else data["private"]
    auto_init = True if "auto_init" not in data or data["auto_init"] is None else data["auto_init"]
    if type(private) is not bool or type(auto_init) is not bool:
        raise Refused(t("invalid_request", lang), 400)
    return dict(name=name.strip(), org=org.strip(), description=description, private=private, auto_init=auto_init)


def github_repo_view(repo):
    owner = repo.get("owner")
    if isinstance(owner, dict):
        owner = owner.get("login") or ""
    elif not isinstance(owner, str):
        owner = ""
    return {
        "full_name": repo.get("full_name"),
        "name": repo.get("name"),
        "owner": owner,
        "private": repo.get("private"),
        "html_url": repo.get("html_url"),
        "default_branch": repo.get("default_branch"),
    }


def github_error_message(exc, lang=None):
    try:
        payload = json.loads(exc.read().decode() or "{}")
    except (OSError, ValueError, UnicodeDecodeError):
        payload = {}
    message = payload.get("message") if isinstance(payload, dict) else None
    return message if isinstance(message, str) and message else t("github_create_failed", lang)


def github(store, project, path, data, query, jobs, repos, owner_user_id="owner", method="GET", lang=None):
    params = parse_qs(query)
    account_id = data.get("account_id") or params.get("account_id", [None])[0]
    store.link(owner_user_id)
    account = store.github(project, account_id, owner_user_id)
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
    if path == "repos" and method == "GET":
        if not token:
            raise ValueError()
        q = params.get("q", [""])[0]
        if not github_query_ok(q):
            raise Refused(t("github_invalid_query", lang), 400)
        result = []
        needle = q.lower()
        for page in range(1, 101):
            batch = request_json(api + f"user/repos?per_page=100&page={page}", token)
            for repo in batch:
                name = str(repo.get("full_name") or "")
                if not needle or needle in name.lower():
                    result.append(repo)
            if len(batch) < 100:
                break
        return result
    if path == "repos" and method == "POST":
        if not token:
            raise Refused(t("github_not_connected", lang), 403)
        plan = github_create_plan(data, lang)
        body = {"name": plan["name"], "private": plan["private"], "auto_init": plan["auto_init"]}
        if plan["description"]:
            body["description"] = plan["description"]
        url = api + (f"orgs/{quote(plan['org'], safe='')}/repos" if plan["org"] else "user/repos")
        private_values = store.values(owner_user_id)
        try:
            created = request_json(url, token, body, "POST")
        except HTTPError as exc:
            status = exc.code if exc.code in (400, 401, 403, 422) else 400
            raise Refused(redact(github_error_message(exc, lang), private_values), status) from None
        repo = redact(github_repo_view(created), private_values, keys=False)
        return 201, {"repo": repo, "full_name": repo["full_name"], "private": repo["private"],
                     "html_url": repo["html_url"]}, ""
    if path == "files":
        return github_files(params, repos, token)
    return github_pulls(jobs, repos, token, path, data, query)


def github_file_ids(value):
    """The files one request may read. Keep in sync with githubFiles in cloudflare/blasto/vcs.blasto."""
    ids = value.split(",")
    if len(ids) > 40 or not all(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", item) for item in ids):
        raise ValueError()
    return ids


def github_files(params, repos, token):
    """List the files on the default branch of a project's repository, or read the text of some of them."""
    repo = params["repo"][0]
    check_repo(repo)
    if not token or repo not in repos:
        raise ValueError()
    api = "https://api.github.com/"
    if "sha" not in params:
        found = request_json(api + f"repos/{repo}/git/trees/HEAD?recursive=1", token)
        return {"files": [{key: row.get(key) for key in ("path", "sha", "size")}
                          for row in found["tree"] if row["type"] == "blob"],
                "truncated": found.get("truncated") is not False}
    ids = github_file_ids(params["sha"][0])
    owner, name = repo.split("/")
    # One GitHub request reads them all. A missing, binary or cut file has no text.
    query = ("query($owner:String!,$name:String!," + ",".join(f"$s{i}:GitObjectID!" for i in range(len(ids)))
             + "){repository(owner:$owner,name:$name){"
             + " ".join(f"f{i}:object(oid:$s{i}){{...on Blob{{text isTruncated}}}}" for i in range(len(ids))) + "}}")
    answer = request_json(api + "graphql", token, {"query": query, "variables": {
        "owner": owner, "name": name, **{f"s{i}": sha for i, sha in enumerate(ids)}}}, "POST")
    found = (answer.get("data") or {}).get("repository")
    if not found:
        raise ValueError()
    blobs = [found.get(f"f{i}") or {} for i in range(len(ids))]
    return {"files": [{"sha": sha, "text": blob.get("text") if blob.get("isTruncated") is False else None}
                      for sha, blob in zip(ids, blobs)]}


def github_pulls(jobs, repos, token, path, data, query):
    if path == "pulls/link":
        task = jobs[data["task_id"]]
        if task.get("kind", "code") != "code" or task["status"] not in ("review", "completed"):
            raise ValueError()
        if data["number"] is None:
            if task.get("pr_url"):
                task["pr_unlinked"] = True
            for key in ("pr", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"):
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
    if path == "pulls/merge" and isinstance(number, str):
        number = int(number)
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
        task.pop("pr_unlinked", None)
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
        if not isinstance(result, dict) or result.get("merged") is not True:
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
    for key in ("lease_id", "lease_expires_at", "node_id", "lost_lease"):
        job.pop(key, None)
    if job["status"] == "running":
        job["status"] = "waiting"


def expire(job, now):
    """Release a lease that ran out on its own. Remember it, so the worker can still deliver a finished result.
    Keep in sync with lostLease in cloudflare/blasto/fleet.blasto."""
    lost = {"lease_id": job["lease_id"], "node_id": job.get("node_id"), "at": min(now, job.get("lease_expires_at", now))} if (
        job["status"] == "running" and job.get("lease_id")) else None
    release(job)
    if lost:
        job["lost_lease"] = lost


def accepts_late(job, node_id, lease_id, now):
    """Keep in sync with lateCompletion in cloudflare/blasto/fleet.blasto."""
    lost = job.get("lost_lease")
    return bool(lost and lease_id and job["status"] == "waiting" and not job.get("lease_id")
                and (lost["lease_id"], lost["node_id"]) == (lease_id, node_id) and now - lost["at"] < LATE_COMPLETION_S)


def deleted_job(task_id, project, status, at):
    """Describe a deleted job for a client that still polls it, or None when that happened too long ago."""
    if time.time() >= at + TOMBSTONE_S:
        return None
    day = [datetime.fromtimestamp(v, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
           for v in (at, at + TOMBSTONE_S)]
    return dict(task_id=task_id, project=project, status="deleted", deleted=True,
                cancelled=status in ("waiting", "running", "paused", "needs_human"), previous_status=status,
                events=[], deleted_at=day[0], expires_at=day[1])


def deleted_local(record):
    """The local store already keeps a deleted job's record, without its earlier status."""
    gone = deleted_job(record.task_id, "default", None, datetime.fromisoformat(record.updated_at).timestamp())
    return gone and {k: v for k, v in gone.items() if k not in ("cancelled", "previous_status")}


def lease_providers(state, store, node, project, job, *, announce=False):
    """Resolve keys only for authorized routes under this claim's current owner."""
    uid = job.get("owner_user_id", "owner")
    config = queue_config(state, uid)
    if not config:
        return {}
    router, task = TaskRouter(config), task_from(job)
    if node.get("task_routing") is not True:
        task.auto_model_selection = None
    connections = store.resolve(project, owner_user_id=uid, refresh=False)
    providers = {}
    for name in router.preview(task):
        if name not in node["providers"]:
            continue
        spec = router.effective(name, task)
        target = ai_keys.target(spec)
        if not target or not spec.model:
            continue
        # Existing project connections already supply the worker's environment.
        # Preserve direct requests (including custom headers) unless a saved key wins.
        if (announce and not job.get("bot_id") and target not in store.user_ai_keys.get(uid, {})
                and ai_keys.PROVIDERS[target]["env"] in connections
                and (spec.type == "openrouter" or spec.options.get("api_key_env"))):
            continue
        models = {spec.model}
        if router.automatic(task) and not (task.provider == name and task.model):
            # A worker can load the prompt from a spec URL before classifying the task.
            models.update(tier_models(spec).values())
        paid = config.allow_paid_fallback and not spec.included_only
        if not paid:
            models = {m for m in models if target == "openrouter" and m.endswith(":free")}
            if not models:
                continue
        private, default = ai_keys.keys(store, target, uid, connections)
        if key := private or default:
            providers[name] = (spec, target, key, models)
    return providers


def lease_chat(state, store, node, project, job, data):
    if not data.get("lease_id"):
        raise Denied()
    providers = lease_providers(state, store, node, project, job)
    name = data.get("provider")
    if name not in providers:
        raise Denied()
    spec, target, key, models = providers[name]
    model = spec.canonical_model(model_id(data["model"]))
    if model not in models:
        raise Denied()
    messages = data["messages"]
    if not isinstance(messages, list) or not messages:
        raise ValueError()
    payload = {"model": model, "messages": messages}
    if target == "openai" and spec.options.get("speed_mode") in ("fast", "speed"):
        payload["service_tier"] = "priority"
    base = spec.options.get("base_url", ai_keys.PROVIDERS[target]["base_url"]).rstrip("/")
    return functools.partial(provider_chat, base + "/chat/completions", key, payload,
                             mode=spec.options.get("speed_mode"))


def node_secrets(state, store, node_id, data, now):
    """Derive the project from exactly one live claim, ignoring any supplied project."""
    node = state["nodes"].get(node_id)
    if not node or node.get("revoked") or data.get("node_id", node_id) != node_id:
        raise Denied()
    if not data.get("lease_id") and not data.get("task_id"):
        raise Denied()
    project, job = live_claim(state, node_id, data, now)
    result = {"env": {}}
    if providers := lease_providers(state, store, node, project, job, announce=True):
        result["ai_providers"] = list(providers)
    if language := normalize_language(user_language(state, job.get("owner_user_id", "owner"))):
        result["language"] = language
    if job.get("bot_id"):
        return result  # bot tasks use scoped connector operations, never the project vault
    requested = [strings(data[k]) for k in ("connection_ids", "secret_ids") if k in data]
    ids = [key for group in requested for key in group] if requested else None
    try:
        owner = job.get("owner_user_id", "owner")
        env = result["env"] = store.resolve(project, ids, owner)
        if job.get("repo") and ids is None and not (env.get("GITHUB_TOKEN") or env.get("GH_TOKEN")):
            store.link(owner)
            if account := store.github(project, owner_user_id=owner):
                env.update(account["env"])
        return result
    except PermissionError:
        raise Denied() from None


def live_claim(state, node_id, data, now):
    matches = [
        (pid, job) for pid, queue in state.get("queues", {}).items() for job in queue.values()
        if job.get("node_id") == node_id and job.get("status") == "running"
        and job.get("lease_id") and job.get("lease_expires_at", 0) > now
        and all(job[k] == data[k] for k in ("task_id", "lease_id") if k in data)
    ]
    if len(matches) != 1:
        raise Denied()
    return matches[0]


TOOLCHAINS = {
    "node": ("node", "--version"),
    "rust": ("rustc", "--version"),
    "flutter": ("flutter", "--version"),
    "docker": ("docker", "--version"),
}
BROWSERS = ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome", "msedge", "firefox",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
METRICS = ("disk_total_bytes", "disk_used_bytes", "disk_free_bytes", "disk_free_pct", "mem_total_bytes",
           "mem_free_bytes", "cpu_count", "uptime_seconds", "active_workspaces", "active_browser_sessions")
_DEFER_S = 30  # how long a job waits for a better worker to claim it
_SIGNED_OUT_S = 600  # how long a worker whose AI provider refused its sign-in yields to others
# Installed workers report a refused sign-in only with one of these messages, in the job owner's language.
_SIGNED_OUT = [t(key, lang) for key in ("cli_session_expired", "cli_not_signed_in") for lang in ("en", "es")]


@functools.cache
def installed_toolchains():
    """Return tool versions, empty if unreadable. Probed once, so restart a worker after installing tools."""
    tools = {"python": platform.python_version()}
    for name, command in TOOLCHAINS.items():
        if path := shutil.which(command[0]):
            tools[name] = ""
            with contextlib.suppress(OSError, subprocess.TimeoutExpired):
                result = subprocess.run([path, *command[1:]], stdin=subprocess.DEVNULL, capture_output=True,
                                        text=True, errors="replace", timeout=10)
                if found := re.search(r"\d+(\.\d+)+", result.stdout):
                    tools[name] = found[0]
    return tools


def detect_worker_capabilities(max_concurrency=1, active_jobs=0):
    tools = installed_toolchains()
    features = {
        "browser": any(map(shutil.which, BROWSERS)),
        "docker": "docker" in tools,
        "gpu": bool(shutil.which("nvidia-smi")),
    }
    return dict(
        os=platform.system().lower(), arch=platform.machine().lower(), toolchains=dict(tools),
        features=[name for name, found in features.items() if found],
        max_concurrency=max_concurrency, active_jobs=active_jobs,
    )


def _memory():
    """Return total and available bytes, or None for what the platform does not report."""
    with contextlib.suppress(OSError, ValueError, KeyError):
        lines = (line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines() if ":" in line)
        info = {key: value.split()[0] for key, value in lines}
        return int(info["MemTotal"]) * 1024, int(info["MemAvailable"]) * 1024

    def pages(name):
        with contextlib.suppress(AttributeError, OSError, ValueError):  # unknown on Windows or macOS
            if (count := os.sysconf(name)) >= 0:
                return count * os.sysconf("SC_PAGE_SIZE")

    return pages("SC_PHYS_PAGES"), pages("SC_AVPHYS_PAGES")


def _uptime():
    with contextlib.suppress(OSError, ValueError, IndexError):
        return int(float(Path("/proc/uptime").read_text().split()[0]))
    return int(time.monotonic())  # counts from boot on macOS and Windows


def collect_worker_telemetry(path=".", active_workspaces=0, active_browser_sessions=0):
    """Describe this machine using the standard library only. Unavailable readings are None."""
    total = used = free = load = None
    with contextlib.suppress(OSError):
        total, used, free = shutil.disk_usage(path)
    with contextlib.suppress(AttributeError, OSError):  # not available on Windows
        load = [round(x, 2) for x in os.getloadavg()]
    memory, available = _memory()
    return dict(
        disk_total_bytes=total, disk_used_bytes=used, disk_free_bytes=free,
        disk_free_pct=round(100 * free / total, 1) if total else None,
        mem_total_bytes=memory, mem_free_bytes=available,
        cpu_count=os.cpu_count(), load_avg=load, uptime_seconds=_uptime(),
        hostname=platform.node(), active_workspaces=active_workspaces,
        active_browser_sessions=active_browser_sessions, collected_at=timestamp(),
    )


def worker_report(data):
    """Return the capabilities and telemetry in a worker's request, keeping only valid known fields."""
    report = {}
    if (sent := data.get("capabilities")) is not None:
        tools = sent.get("toolchains", {})
        if isinstance(tools, list):
            tools = dict.fromkeys(strings(tools), "")
        strings([*tools, *tools.values()])
        system = {k: sent.get(k) or "" for k in ("os", "arch")}
        strings(list(system.values()))
        report["capabilities"] = system | {"toolchains": tools, "features": strings(sent.get("features", []))}
    if (sent := data.get("telemetry")) is not None:
        load = sent.get("load_avg")
        if load is not None and not isinstance(load, list):
            raise ValueError("invalid telemetry")
        for value in [*(sent.get(k) for k in METRICS), *(load or [])]:
            if value is not None and type(value) not in (int, float):
                raise ValueError("invalid telemetry")
        text = {k: sent.get(k) or "" for k in ("hostname", "collected_at")}
        strings(list(text.values()))
        report["telemetry"] = {k: sent.get(k) for k in METRICS} | {"load_avg": load} | text
    return report


def _version(text):
    return tuple(map(int, re.findall(r"\d+", text)))


def meets(node, needs):
    """Tell whether a worker has what a job requires. Keep in sync with cloudflare/src/routing.ts."""
    capabilities = node.get("capabilities", {})
    tools = {name: node.get("toolchain_versions", {}).get(name, "") for name in node.get("toolchains", [])}
    tools.update(capabilities.get("toolchains", {}))
    features = set(capabilities.get("features", []))
    known = {capabilities.get("os"), capabilities.get("arch"), *features, *tools, *node.get("labels", [])}
    required = needs.get("required_toolchains") or {}
    minimums = required if isinstance(required, dict) else dict.fromkeys(required, "")
    return (
        known.issuperset(needs.get("required_capabilities") or [])
        and features.issuperset(needs.get("required_features") or [])
        and (not needs.get("needs_browser") or "browser" in features)
        and all(name in tools and _version(tools[name]) >= _version(least) for name, least in minimums.items())
        and (node.get("telemetry", {}).get("disk_free_bytes") or 0) >= (needs.get("min_disk_free_bytes") or 0)
    )


def untouched(events):
    """Tell whether the events of a run prove that no tool ran. They start with the run, so none are missing, and the
    result shows that the agent reports each step."""
    if not isinstance(events, list) or not all(isinstance(e, dict) for e in events):
        return False
    kinds = [e.get("type") for e in events]
    return (kinds[:1] == ["status"] and events[0].get("summary") == "running" and "result" in kinds
            and set(kinds) <= {"status", "message", "thinking", "result", "error", "stderr"})


def signed_out(node, now):
    """Tell whether a worker still yields after its AI provider refused its sign-in."""
    return node.get("signed_out_until", 0) > now


def select_worker(nodes, needs, loads, home=None):
    """Pick a capable worker with a free slot: the preferred one, then home, then the least busy.

    loads maps node IDs to occupied slots, and home is the worker that already holds the workspace.
    """
    free = {n["node_id"]: n for n in nodes
            if meets(n, needs) and loads.get(n["node_id"], 0) < n.get("max_concurrency", 1)}
    for name in (needs.get("preferred_worker_id"), home):
        if name in free:
            return free[name]

    def rank(node):
        telemetry = node.get("telemetry", {})
        load = (telemetry.get("load_avg") or [0])[0] / (telemetry.get("cpu_count") or 1)
        return (loads.get(node["node_id"], 0) / node.get("max_concurrency", 1), load,
                -(telemetry.get("disk_free_bytes") or 0), node["node_id"])

    return min(free.values(), key=rank, default=None)


class Fleet:
    def __init__(self, root, ttl=120):
        if ttl <= 0:
            raise ValueError("invalid lease TTL")
        self.root = Path(root)
        self.frames = {}
        self.partials = {}  # messages in progress by node and lease, never saved
        self.ttl = ttl
        self._upload = None
        self._license = None

    def license_snapshot(self):
        if self._license is None:
            from .licensing import LicenseManager
            self._license = LicenseManager(self.root).status(periodic=True)
        return self._license

    def peek(self):
        path = self.root / "fleet.json"  # replaced atomically, so no lock is needed to read
        state = json.loads(path.read_text()) if path.exists() else {}
        if app := SecretStore(self.root).app or (state.get("owner") or {}).get("github"):
            state["gh_app"] = app
        return state

    def online(self, uid="owner"):
        """Return the fleet state and its workers with a recent heartbeat, by ID."""
        state, now = self.peek(), time.time()
        return state, {name: node for name, node in state.get("nodes", {}).items()
                       if node_allowed(state, uid, name) and node.get("role") not in ("model_server", "file_server")
                       and node_status(node, now, self.ttl) == "online"}

    def identify(self, state, auth, cookies, assertion, method="", path="", app_session=""):
        owner = state.get("owner")
        admin = environment.api_token()
        service = bool(admin and hmac.compare_digest(auth.encode(), ("Bearer " + admin).encode()))
        if owner and owner.get("token") and auth.startswith("Bearer "):
            service |= hmac.compare_digest(owner["token"], digest(auth[7:]))
        bearer = auth.startswith("Bearer ")
        item = None if bearer else browser_auth.cookie_session(state, cookies)
        session = not bearer and (item["user_id"] == "owner" if item else browser_auth.signed_in(owner, cookies, assertion))
        token = auth[7:] if bearer else browser_auth.session_cookie(cookies)
        app = idp.client_caller(state, method, path, auth, app_session)
        return (access.identify(state, auth, service, session) or access.session_caller(state, item)
                or sso.identify(state, token) or idp.app_caller(state, method, path, auth) or app and app[0])

    def authorize(self, auth, cookies, assertion="", method="GET", path="/api/update/check", mfa="", user_id="",
                  app_session=""):
        state = self.peek()
        caller = self.identify(state, auth, cookies, assertion, method, path, app_session)
        if not caller:
            raise Denied()
        access.authorize(state, caller, method, path, "default", access.session_token(mfa, cookies), time.time())
        return current_user(caller, user_id)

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
        with (self.root / "fleet.lock").open("a") as lock, host.exclusive(lock):
            _held.depth = 1
            try:
                yield
            finally:
                _held.depth = 0

    def setup_database(self, attempts=60, delay=2):
        """Apply BLASTO_DATABASE until the owner saves a storage configuration."""
        choice = os.getenv("BLASTO_DATABASE", "")
        if choice not in DATABASE_OPTIONS:
            logging.error("BLASTO_DATABASE must be one of %s", ", ".join(DATABASE_OPTIONS))
            return False
        self.root.mkdir(parents=True, exist_ok=True)
        # A new database container can take a minute to accept connections.
        for attempt in range(attempts):
            if self.peek().get("storage"):
                return False
            storage = Storage(self.root, DATABASE_OPTIONS[choice])
            try:
                storage.test()
                break
            except (OSError, LookupError, ValueError) as exc:
                error = exc
                if attempt + 1 < attempts:
                    time.sleep(delay)
        else:
            logging.error("Database setup failed for %s: %s", choice, type(error.__cause__ or error).__name__)
            return False
        with self._lock():
            path = self.root / "fleet.json"
            state = json.loads(path.read_text()) if path.exists() else dict(
                tokens={}, nodes={}, jobs={}, config=copy.deepcopy(DEFAULT), config_version=1)
            if state.get("storage"):
                return False
            state["storage"] = storage.config
            self._write_state(path, json.dumps(state, allow_nan=False))
        return True

    def route_ai(self, s, store, body, service, app, uid, source, now, lang):
        """Answer an app's AI request with the first provider that has a key and replies in the expected shape."""
        steps = ai_route.plan(body, service, app)
        if isinstance(steps, int):
            return ai_route.refusal(steps, lang)
        connections = store.resolve("default", owner_user_id=uid, refresh=False)
        targets = [(name, ai_keys.PROVIDERS[name]["base_url"] + "/chat/completions", key) for name in steps["providers"]
                   if (key := next(filter(None, ai_keys.keys(store, name, uid, connections)), None))]
        if not targets:
            return ai_route.failure(503, lang)
        prompt = "\n".join(message["content"] for message in ai_route.messages(body))
        for name, *_ in targets:
            context_limit.enforce(prompt, ai_route.model(name, steps["tier"]), name)

        def clean(value):
            return scrub(redact(value, store.values(uid)))

        first = [trust.Trust(s, uid, now, source, clean).reserve_run({}, "model.infer", {"task": body["task"]})]

        def reserve():
            return self.policy_transaction(uid, source, lambda p: p.reserve_run({}, "model.infer", {"task": body["task"]}))

        def call(url, key, payload, timeout):
            # Every attempt can be billed, so each one needs its own reservation.
            reserved, seen = first.pop() if first else reserve(), {}

            def observe(usage, message):
                output = clean(message)
                seen["usage"] = usage
                self.policy_transaction(uid, "worker", lambda p: p.model_result({}, reserved, usage, output))
                return output
            result = provider_chat(url, key, payload, lang, observe, timeout=timeout)
            if isinstance(result, tuple):
                return result[0], None
            return result["choices"][0]["message"]["content"], seen.get("usage")

        def answer():
            try:
                return ai_route.run(body, steps, targets, call, lang)
            except trust.Reject as error:
                return error.response(lang)
        # The provider answers after this request saved its state and released the lock.
        return answer

    def policy_transaction(self, user, origin, run):
        """Protect dispatchers outside handle, without reading the fleet credential store."""
        with self._lock():
            path = self.root / "fleet.json"
            state = json.loads(path.read_text()) if path.exists() else dict(
                tokens={}, nodes={}, jobs={}, config=copy.deepcopy(DEFAULT), config_version=1)
            policy = trust.Trust(state, user, time.time(), origin)
            try:
                result = run(policy)
            except trust.Reject:
                self._write_state(path, json.dumps(state, allow_nan=False))
                raise
            self._write_state(path, json.dumps(state, allow_nan=False))
            return result

    def partial(self, job):
        """Return the message the agent of a running job is writing now."""
        text = self.partials.get(job.get("node_id"), {}).get(job.get("lease_id"))
        return {"partial": text} if text else {}

    def _write_state(self, path, after):
        with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as tmp:
            tmp.write(after.encode())
            tmp.flush()
            os.fsync(tmp.fileno())
        host.replace(tmp.name, path)
        if not (self.root / ".gitignore").exists():
            (self.root / ".gitignore").write_text("*\n")

    def tick_schedules(self, licensed=None):
        """Check a cheap snapshot first, then recheck due times under the fleet lock."""
        try:
            from . import spec_review
            spec_review.maybe_daily(self.root)
        except Exception:
            pass
        path = self.root / "fleet.json"
        if not path.exists():
            return []
        self.expire_stale_leases()
        records = json.loads(path.read_text()).get("schedules", {})
        now = schedules.stamp(time.time())
        if not any(r["next_run_at"] and r["next_run_at"] <= now for r in records.values()):
            return []
        if licensed is None:
            from .licensing import LicenseManager
            valid = LicenseManager(self.root).status(periodic=True)["valid"]
        else:
            valid = licensed()
        return self.handle("POST", schedules.BASE, {}, "", "", _tick=valid)

    def expire_stale_leases(self):
        """Release running jobs whose worker lease expired or whose worker went offline."""
        path = self.root / "fleet.json"
        if not path.exists():
            return 0
        with self._lock():
            state = json.loads(path.read_text())
            before = json.dumps(state, allow_nan=False)
            now = time.time()
            queues = state.get("queues") or {"default": state.get("jobs", {})}
            jobs = [job for queue in queues.values() for job in queue.values()]
            recover_offline_workers(state, jobs, now, self.ttl, expire, release)
            released = 0
            for job in jobs:
                if job.get("status") == "running" and job.get("lease_expires_at", now + 1) <= now:
                    expire(job, now)
                    released += 1
            after = json.dumps(state, allow_nan=False)
            if before != after:
                self._write_state(path, after)
            return released

    def _submit_schedule(self, state, store, record, body):
        uid = record["owner_user_id"]
        users = access.users_of(state)
        user = users.get(uid)
        trust.require((user or {}).get("created_at") == record["owner_created_at"], "forbidden")
        # Delegated tenants may have no local login. Never retain a bearer or session.
        principal = access.Caller(user or users["owner"], "service")
        try:
            result = self.dispatch(state, store, "POST", "/api/tasks/submit", body, "", "", user_id=uid,
                          scheduled=principal)
            if isinstance(result, tuple) and result[0] == 402:
                raise FreeLimit(result)
        except (Refused, Denied, Conflict):
            raise trust.Reject("forbidden") from None

    def _clean_stored(self, path):
        if not path.exists():
            return
        with self._lock():
            state = json.loads(path.read_text())
            store = SecretStore(self.root)
            if cleanup.clean_state(state, store):
                self._write_state(path, json.dumps(state, allow_nan=False))
                if state.get("storage", {}).get("database", "durable_object") != "durable_object":
                    storage = Storage(self.root, state["storage"])
                    keys = ("projects", "queues", "checkpoints", "schedules", "schedule_runs", "intake")
                    storage.save("state", "fleet", {k: state.get(k) for k in keys})

    def handle(self, method, url, data, auth, base, cookies="", assertion="", origin=None, mfa="", user_id="",
               lang=None, surface="", *, _tick=None, ip="", license=None, poll_token="", app_session=""):
        path = self.root / "fleet.json"
        self._license = license
        self._upload = data if isinstance(data, (bytes, bytearray)) else None
        if self._upload is not None:
            data = {}
        # Help reads an atomic snapshot and never loads the fleet credential store.
        if url.partition("?")[0] in ("/api/help/docs", "/api/help/ask"):
            state = json.loads(path.read_text()) if path.exists() else {"tokens": {}, "nodes": {}}
            try:
                return self.dispatch(state, None, method, url, data, auth, base, cookies, assertion,
                                     origin, mfa, user_id, lang, surface, ip=ip, poll_token=poll_token,
                                     app_session=app_session)
            except trust.Reject as error:
                return error.response(lang)
        self._clean_stored(path)
        # Atomic replacement lets readers take a snapshot without creating a lock file.
        read_only = method == "GET" and not url.startswith(
            (sso.PREFIX, "/.well-known/", "/authorize", "/userinfo", "/logout",
             "/api/updates/status", "/api/auth/qr/status", "/auth/github/", "/api/connectors/",
             "/api/connections/oauth/", "/api/openrouter/oauth/"))
        with contextlib.nullcontext() if read_only else self._lock():
            state = (
                json.loads(path.read_text())
                if path.exists()
                else {"tokens": {}, "nodes": {}, "jobs": {}, "config": copy.deepcopy(DEFAULT), "config_version": 1}
            )
            before = None if read_only else json.dumps(state)
            store = SecretStore(self.root)
            if store.app or (state.get("owner") or {}).get("github"):
                state["gh_app"] = store.app or state["owner"]["github"]
            try:
                if _tick is not None:
                    def submit(record, body):
                        trust.require(_tick, "license_suspended")
                        self._submit_schedule(state, store, record, body)

                    now = time.time()
                    result = [run for record in state.get("schedules", {}).values()
                              if (run := schedules.fire(state, record, now, False, submit))]
                else:
                    result = self.dispatch(state, store, method, url, data, auth, base, cookies, assertion,
                                           origin, mfa, user_id, lang, surface, ip=ip, poll_token=poll_token,
                                     app_session=app_session)
            except FreeLimit as error:
                result = error.reply
            except trust.Reject as error:
                result = error.response(user_language(state, store.request_user_id) or lang)

            if read_only:
                if url.startswith(("/api/connections", "/api/secrets", "/api/ai/keys/")):
                    return result  # already projected to public metadata
                return redact(result, store.values(store.request_user_id), keys=False)
            # Keep application credentials out of fleet.json, including on upgrades.
            app = state.pop("gh_app", None)
            if app != store.app:
                store.set_app(app)
            # Never republish an old shared token to newly scoped workers.
            if store.changed:
                for key in ("github", "login", "github_mode", "openrouter", "or_flow"):
                    state.pop(key, None)
            messages, ended = state.pop("_mail", []), state.pop("_logout", [])
            after = json.dumps(state, allow_nan=False)
            if before != after:
                if state.get("storage", {}).get("database", "durable_object") != "durable_object":
                    storage = Storage(self.root, state["storage"])
                    keys = ("projects", "queues", "checkpoints", "schedules", "schedule_runs", "intake")
                    storage.save("state", "fleet", {k: state.get(k) for k in keys})
                    storage.save("health", "fleet", dict(nodes=state["nodes"], events=state.get("recoveries", [])))
                self._write_state(path, after)
        from .email_service import deliver
        deliver(messages, state)
        if ended:
            threading.Thread(target=idp.notify_logout, args=(state, base, ended), daemon=True).start()
        return result() if callable(result) else result

    def dispatch(self, s, store, method, url, data, auth, base, cookies="", assertion="", origin=None, mfa="",
                 user_id="", lang=None, surface="", *, scheduled=None, ip="", poll_token="",
                 app_session=""):
        path, _, query = url.partition("?")
        if path.startswith(intake.ALIAS):
            path = intake.BASE + path[len(intake.ALIAS):]
            url = path + (("?" + query) if query else "")
        access.backfill_owner_apps(s)
        nodes, tokens = s["nodes"], s["tokens"]
        now = time.time()
        admin = environment.api_token()
        bearer = bool(admin and hmac.compare_digest(auth.encode(), ("Bearer " + admin).encode()))
        owner = s.get("owner")
        if owner and owner.get("token") and auth.startswith("Bearer "):
            bearer |= hmac.compare_digest(owner["token"], digest(auth[7:]))
        api_client = auth.startswith("Bearer ") and path.startswith("/api/")
        login = None if api_client else browser_auth.cookie_session(s, cookies)
        signed = not api_client and (
            login["user_id"] == "owner" if login else browser_auth.signed_in(owner, cookies, assertion))
        local_token = auth[7:] if auth.startswith("Bearer ") else browser_auth.session_cookie(cookies)
        local = None
        if not signed and not bearer:
            local = access.session_caller(s, login if not auth.startswith("Bearer ") else None) or sso.identify(s, local_token) \
                or idp.app_caller(s, method, path, auth)
        if local and local.user["id"] == "owner" and not auth.startswith("Bearer "):
            signed = True
        if idp.handles(path):
            return idp.route(s, method, path, query, base, cookies, auth, origin, data, service=bearer, session=login,
                             caller=access.identify(s, auth, bearer, signed) or local,
                             mfa=access.session_token(mfa, cookies), lang=lang, ip=ip, scope=str(self.root))
        if path == "/" and local:
            return "dashboard"
        if path in ("/", "/security"):
            if signed:
                return "settings" if path == "/security" else "dashboard"
            if not owner:
                return "protected" if admin or browser_auth.legacy_github() else "setup"
            return "github" if owner["github"] else "login"
        if method == "POST" and not owner and path == "/api/auth/password":
            path = "/auth/setup"
        context = path == BASE or path.startswith(BASE + "/")
        if method != "GET" and (signed or (local and not auth.startswith("Bearer ")) or path.startswith("/auth/")) and origin != base.rstrip("/"):
            if path.startswith(("/api/trust/", schedules.BASE, intake.BASE, intake.ALIAS)):
                raise trust.Reject("forbidden")
            return 403, failure("forbidden", t("hub_origin", lang)) if context else {}, ""
        if method == "GET" and path == "/api/capabilities":
            return metadata()
        pid = parse_qs(query).get("project", [data.get("project", "default")])[0]
        oauth = re.fullmatch(r"/api/connections/oauth/([a-z0-9_]+)/(start|callback)", path)
        app = idp.client_caller(s, method, path, auth, app_session)
        caller = None if path.startswith("/auth/") else (
            scheduled or access.identify(s, auth, bearer, signed) or local or app and app[0])
        current = current_user(caller, user_id)
        if store is not None:
            store.request_user_id = current
            lang = user_language(s, current) or lang
        if method == "POST" and (path in turnstile.ACTIONS or path in turnstile.LIMITS):
            blocked = turnstile.guard(path, data, ip, turnstile.hostname_of(base), lang or "en", str(self.root))
            if blocked:
                return blocked
        def end_orphans():
            # Ending a broker session also ends the app sessions that came from it.
            browser_auth.end_sessions(s, lambda v: v.get("sso") and not browser_auth.live_session(s, v["sid"]))

        if path == "/auth/logout" and method == "POST":
            s.get("sso_sessions", {}).pop(sso.digest(browser_auth.session_cookie(cookies)), None)
            end_orphans()
        if path == sso.ADMIN or path.startswith(sso.PREFIX):
            if path in (sso.ADMIN, sso.PREFIX + "link/confirm"):
                if not caller:
                    raise Denied()
                access.authorize(s, caller, method, path, pid, access.session_token(mfa, cookies), now)
            result = sso.route(s, method, path, query, base, cookies, caller, data, local_token)
            if login and (method, path) == ("POST", sso.PREFIX + "logout"):
                browser_auth.end_sessions(s, lambda v: v["sid"] == login["sid"])
            end_orphans()
            return result
        scoped = not caller and path.startswith("/api/connectors/") and auth.startswith("Bearer bt_")
        if scoped:
            params = {k: v[0] for k, v in parse_qs(query).items()}
            command = trust.control(path, method, data, params)
            current = store.request_user_id = trust.connector_lease(s, auth[7:], command)
            lang = user_language(s, current) or lang
            source = trust.surface(surface, params.get("surface"), data.get("surface"))
            policy = trust.Trust(s, current, now, source, lambda v: scrub(redact(v, store.values(current))))
            policy.gate(command)
        # An OAuth callback is bound to the authorized request that started it.
        if caller and not (oauth and oauth[2] == "callback"):
            verified = access.session_token(mfa, cookies)
            access.authorize(s, caller, method, path, pid, verified, now)
            if path.startswith("/api/ai/keys/global/") and current != caller.user["id"]:
                raise Refused(t("trust_forbidden", lang))
            params = {k: v[0] for k, v in parse_qs(query).items()}
            bound = caller.user.get("token_surface") if caller.kind == "token" else None
            source = trust.surface(bound, surface, params.get("surface"), data.get("surface"))
            if bound and method != "GET" and not path.startswith("/api/trust/"):
                raise trust.Reject("carplay_forbidden")
            if source == "carplay" and method != "GET" and path.startswith("/api/ai/keys/"):
                raise trust.Reject("carplay_forbidden")
            if path.startswith("/api/trust/"):
                if method == "POST" and path == "/api/trust/leases" and caller.user["core_role"] != "owner":
                    raise trust.Reject("forbidden")
                policy = trust.Trust(s, current, now, source, lambda v: scrub(redact(v, store.values(current))))
                result = policy.route(method, path, params if method == "GET" else data)
                if isinstance(result, str):
                    return result
                if "drained" in result and current == "owner" and policy.paused({}):
                    local_jobs = StateStore(self.root)
                    for record in local_jobs.all():
                        if record.status in ("waiting", "running", "needs_human"):
                            try:
                                local_jobs.control(record.task_id, "stop")
                            except ValueError:
                                pass  # already finished
                return dict(ok=True, api_version="v1", **result)
            if command := trust.control(path, method, data, params):
                policy = trust.Trust(s, current, now, source, lambda v: scrub(redact(v, store.values(current))))
                policy.gate(command)
            if path == "/api/control" and data.get("action") == "resume" and trust.Trust(s, current, now).paused({}):
                raise trust.Reject("paused")
            if access.handles(path):
                result = access.handle(s, caller, method, path, data, base, verified, now)
                if method == "DELETE" and result == {"ok": True} and re.fullmatch(r"/api/users/[^/]+", path):
                    deleted = path.rsplit("/", 1)[1]
                    store.clear_ai_keys(deleted)
                    s.get("intake", {}).pop(deleted, None)
                return result
            if idp.manages(path):
                return idp.manage(s, caller, method, path, data, login)
        if (path.startswith(("/api/trust/", schedules.BASE)) or intake.handles(path)) and not caller:
            return 401, dict(ok=False, api_version="v1", code="unauthorized", error=t("rejected", lang)), ""
        if path in ("/api/help/docs", "/api/help/ask"):
            from . import help_docs

            if not caller:
                raise Denied()
            identity = "service:owner" if caller.kind == "service" else caller.user["id"]
            if caller.kind != "service" and caller.user.get("created_at"):
                identity += ":" + caller.user["created_at"]
            if data.get("expected_user", identity) != identity:
                raise Denied()
            requested = parse_qs(query).get("lang", [None])[0] if method == "GET" else data.get("language")
            saved = user_language(s, caller.user["id"])
            language = normalize_language(saved) or normalize_language(requested) or lang or "en"
            if method == "GET" and path == "/api/help/docs":
                return help_docs.docs(language, identity)
            if method == "POST" and path == "/api/help/ask":
                try:
                    if os.getenv("BLASTO_AI_" + identity.encode().hex()):
                        self.policy_transaction(caller.user["id"], source, lambda p: p.reserve_run(
                            {}, "model.infer", {"product": data.get("product", "core")}))
                    reply = help_docs.ask(data, language, identity)
                    reply["answer"] = scrub(reply["answer"])
                    return reply
                except ValueError:
                    return 400, {"ok": False, "error": t("invalid_request", language)}, ""
            return 405, {}, ""
        if path == ai_route.PATH:
            if not caller:
                raise Denied()
            if method != "POST":
                return 405, {}, ""
            return self.route_ai(s, store, data, caller.kind == "service", app and app[1], current, source, now,
                                 user_language(s, current) or lang or "en")
        privileged = bool(caller)
        if context:
            from .control_plane import system_context_route

            def audit(actor, verb, ids, state=s):
                trust.Trust(state, actor, now).audit("context.global." + verb, "completed", {}, inputs={"ids": ids})

            def received(actor, ids):
                # Peers answer after this request saved its state and released the lock.
                with self._lock():
                    path = self.root / "fleet.json"
                    state = json.loads(path.read_text())
                    audit(actor, "sync", ids, state)
                    self._write_state(path, json.dumps(state, allow_nan=False))

            users = access.users_of(s) if caller else {}
            role = (users.get(current) or {}).get("core_role", "member")
            multi_user = current != "owner" or any(k != "owner" and u.get("active", True) for k, u in users.items())
            route = functools.partial(system_context_route, self.root, method, path, query, data, caller=caller,
                                      current=current, auth=auth, role=role, audit=audit, received=received, lang=lang,
                                      multi_user=multi_user)
            # Parsing an archive doesn't mutate fleet state and can run after releasing the fleet lock.
            return route if method == "POST" and path == BASE + "/import/preview" else route()
        if (not caller and method == "GET" and path == "/api/tenants/me" and not owner
                and not admin and not browser_auth.legacy_github()):
            return tenants.route({}, method, path, data, "owner")
        if path.startswith(("/api/setup/", "/api/email/", "/api/notifications/email/", "/api/auth/verify-email/")) or path in (
                "/api/auth/forgot-password", "/api/auth/reset-password"):
            from .email_service import handle

            def connected():
                return any(not n.get("revoked") and now - n["last_heartbeat"] < self.ttl for n in nodes.values())

            return handle(s, method, path, data, privileged, connected, (self.root / "fleet.json").is_file(), current)
        if path == "/api/preferences" and method in ("GET", "POST"):
            if not privileged:
                raise Denied()
            cookie = ""
            if method == "POST":
                theme = data.get("theme_preference")
                if "theme_preference" in data and theme not in access.THEMES:
                    return 400, {"error": t("invalid_theme", lang)}, ""
                if "theme_preference" not in data or "preferred_language" in data or "locale" in data:
                    language = normalize_language(data.get("preferred_language", data.get("locale")))
                    if not language:
                        raise ValueError("invalid language")
                    access.save_preference(s, current, preferred_language=language)
                    if current == "owner":
                        s["preferred_language"] = language
                    lang = language
                if theme:
                    access.save_preference(s, current, theme_preference=theme)
                    cookie = access.theme_cookie(theme, base)
            result = {"preferred_language": lang or "en", "theme_preference": access.user_theme(s, current)}
            return (200, result, cookie) if cookie else result
        if path == access.THEME_PATH:
            if not privileged:
                raise Denied()
            if method == "GET":
                return {"theme_preference": access.user_theme(s, current)}
            if method not in ("PUT", "PATCH", "POST"):
                return 405, {}, ""
            theme = data.get("theme_preference")
            if theme not in access.THEMES:
                return 400, {"error": t("invalid_theme", lang)}, ""
            access.save_preference(s, current, theme_preference=theme)
            return 200, {"theme_preference": theme}, access.theme_cookie(theme, base)
        if path == access.CHAT_PATH:
            if not privileged:
                raise Denied()
            if method == "GET":
                return {"chat_send_mode": access.user_chat_send_mode(s, current)}
            if method != "PUT":
                return 405, {}, ""
            mode = data.get("chat_send_mode")
            if mode not in access.CHAT_SEND_MODES:
                return 400, {"error": t("invalid_chat_send_mode", lang)}, ""
            access.save_preference(s, current, chat_send_mode=mode)
            return {"chat_send_mode": mode}
        if qr_login.handles(method, path):
            user = caller.user if caller else None
            if not user and (method, path) in qr_login.SIGNED:
                # An app may also use the access token Core gave it.
                user, login = idp.app_session(s, base, auth) or (None, login)
            amr = (login or {}).get("amr") if login else None
            return qr_login.route(s, method, path, query, data, base, user, poll_token, now, amr,
                                  access.session_token(mfa, cookies), login)
        if path.startswith(("/auth/", "/api/openrouter/", "/api/auth/")):
            if path.startswith("/api/openrouter/") and current != "owner":
                s = s.setdefault("user_openrouter", {}).setdefault(current, {})
            return browser_auth.browser(s, method, path, query, base, cookies, privileged, signed, data, lang or "en", login)
        if oauth:
            return browser_auth.connection_oauth(
                s, store, oauth[1], oauth[2], method, data, query, cookies, privileged, current
            )
        if remote_desktop.accepts(path, method, data):
            if not caller:
                raise Denied()
            if caller.user["core_role"] == "owner":
                return remote_desktop.handle(self, s, method, path, query, data, store, current)
            if path != "/api/secrets" or method != "GET":
                return 403, {}, ""
        if path.startswith("/api/connectors/") or path == "/api/connections/providers":
            from .connectors import Hub, META

            if not privileged and not scoped:
                return 401, META | {"error": t("hub_auth", lang)}, ""
            params = {k: v[0] for k, v in parse_qs(query).items()}
            if path in ("/api/connectors/shares", "/api/connectors/shared"):
                if not caller or caller.kind == "service" and current != caller.user["id"] and path.endswith("/shares"):
                    raise Refused(t("trust_forbidden", lang))
                from .sharing import share
                return share(self.root, store, access.users_of(s), current, method, path.rsplit("/", 1)[1], params | data, lang)
            hub = Hub(self.root, store.app, owner_user_id=current)
            arguments = command["payload"]["body"] if command else params | data
            reply = hub.handle(method, path.split("/", 3)[3], arguments, lang)
            if command:
                if isinstance(reply, dict):
                    reply = policy.clean(reply)
                policy.audit(command["action"], "failed" if isinstance(reply, tuple) else "completed",
                             command, outputs=reply[1] if isinstance(reply, tuple) else reply,
                             risk=trust.tier(command["action"], command.get("risk_tier")))
            return reply
        if endpoint := re.fullmatch(r"/api/ai/keys/(global|user)/([\w-]+)", path):
            if not caller:
                raise Denied()
            _check_name("project", pid)
            return ai_keys.route(store, method, endpoint[1], endpoint[2], data, current, pid)
        if endpoint := re.fullmatch(r"/api/(connections|secrets)(?:/([\w.-]+))?", path):
            if not privileged:
                raise Denied()
            collection, key = endpoint.groups()
            if method == "GET":
                if path == "/api/connections/catalog":
                    return {"catalog": catalog(s.get("gh_app"))}
                if path == "/api/connections/context":
                    return store.context(pid, owner_user_id=current)
                if not key:
                    if collection == "connections":
                        store.link(current, refresh=False)
                    return {collection: store.list(current)}
            if key and method in ("DELETE", "PATCH", "PUT"):
                try:
                    return store.delete(key, current) if method == "DELETE" else store.update(key, data, current)
                except KeyError:
                    return 404, {}, ""
            if not key and method == "POST":
                if data.get("auth_mode", "api_key") != "api_key":
                    raise ValueError("Use the OAuth start endpoint")
                return store.create(data, current)
            return 404, {}, ""
        worker = re.fullmatch(r"/api/nodes/([\w.-]+)/(claim|heartbeat|complete)", path)
        infer = method == "POST" and path in ("/api/nodes/model-route", "/api/nodes/model-release",
                                               "/api/nodes/workers-ai", "/api/nodes/ai-chat")
        fetch_secrets = path == "/api/nodes/secrets" and method == "POST"
        latest = re.fullmatch(r"/api/state/checkpoints/([\w.:-]+)/latest", path)
        checkpoint = (latest and method == "GET") or (path == "/api/state/checkpoints" and method == "POST")
        if (infer or fetch_secrets or worker or (checkpoint and not privileged) or path == "/api/nodes/register"
                or (path == "/api/config" and method == "GET" and not privileged)):
            if not auth.startswith("Bearer "):
                raise Denied()
            token = auth.removeprefix("Bearer ")
            if token.startswith("local."):
                if (os.getenv("BLASTO_ENABLE_LOCAL_WORKER") != "true"
                        or not hmac.compare_digest(token.encode(), environment.node_token().encode())
                        or (path == "/api/nodes/register" and data.get("node_id") != "local")):
                    raise Denied()
                if "local" not in nodes and "local" not in tokens:
                    tokens["local"] = {"hash": digest(token), "role": "worker", "owner_user_id": "owner"}
            entry = tokens.get(token.partition(".")[0])
            if not entry or not hmac.compare_digest(entry["hash"], digest(token)):
                raise Denied()
            if (path == "/api/config" or checkpoint or fetch_secrets) and entry.get("role") in ("model_server", "file_server"):
                raise Denied()
            current = store.request_user_id = entry.get("owner_user_id", "owner")
            if infer:
                node = nodes.get(entry.get("node_id"))
                if not node or node.get("role") in ("model_server", "file_server") or node_status(node, now, self.ttl) == "offline":
                    raise Denied()
                uid, claim, proxy = current, {}, None
                if path != "/api/nodes/model-release" and (
                    path == "/api/nodes/ai-chat" or "lease_id" in data or "task_id" in data or any(
                        j.get("node_id") == node["node_id"] and j["status"] == "running"
                        for queue in s.get("queues", {}).values() for j in queue.values())
                ):
                    project_id, claim = live_claim(s, node["node_id"], data, now)
                    uid = claim.get("owner_user_id", "owner")
                    if path == "/api/nodes/ai-chat":
                        proxy = lease_chat(s, store, node, project_id, claim, data)
                observe = None
                if path != "/api/nodes/model-release":
                    def clean(value):
                        return scrub(redact(value, store.values(uid)))
                    policy = trust.Trust(s, uid, now, "worker", clean)
                    reserved = policy.reserve_run(claim, "model.infer", {"model": data.get("model"),
                                                                        "messages": data.get("messages")})

                    def observe(usage, message):
                        output = clean(message)
                        self.policy_transaction(uid, "worker", lambda p: p.model_result(
                            claim, reserved, usage, output))
                        return output
                if proxy:
                    return lambda: proxy(user_language(s, uid), observe)
                return inference(s, store, node, path, data, now, self.ttl, uid, observe)
            if fetch_secrets:
                return node_secrets(s, store, entry.get("node_id"), data, now)
            if checkpoint:
                node_id = entry.get("node_id")
                if not node_id or nodes[node_id].get("revoked"):
                    raise Denied()
            if worker or path == "/api/nodes/register":
                data = scrub(redact(data, [token, *store.redaction_values()]))
            node_id = entry.get("node_id") if checkpoint else worker[1] if worker else data.get("node_id")
            if path != "/api/config":
                _check_name("node", node_id)
                if entry.get("node_id") not in (None, node_id) or (worker and not entry.get("node_id")):
                    raise Denied()
        elif not privileged:
            raise Denied()
        if method == "POST" and path in ("/api/workers-ai/connect", "/api/workers-ai/disconnect"):
            if path.endswith("/connect"):
                account, token = data["account_id"].strip(), data["token"].strip()
                workers_ai_url(account)
                if not token or not token.isprintable():
                    raise ValueError()
                store.set_workers_ai(dict(account_id=account, token=token), current)
            else:
                store.set_workers_ai(None, current)
            s["config_version"] += 1
            return {"ok": True}
        if path in ("/api/workers-ai/status", "/api/config"):
            credentials = ai_credentials(store, current)
            connected = bool(credentials["token"] and credentials["account_id"])
            if method == "GET" and path == "/api/workers-ai/status":
                return dict(connected=connected, account_id=credentials["account_id"],
                            token_masked="****" if connected else None)
        if "projects" not in s:
            s["projects"] = {"default": asdict(Project("default", "Default", []))}
            s["queues"] = {"default": s.pop("jobs")}
        if caller:
            result = tenants.route(s, method, path, data, current)
            if result is not None:
                return result
        projects, queues = s["projects"], s["queues"]
        if intake.handles(path):
            if method != "GET" and source == "carplay":
                raise trust.Reject("carplay_forbidden")

            def submit(body):
                result = self.dispatch(s, store, "POST", "/api/tasks/submit", body, auth, base,
                                       cookies, assertion, origin, mfa, user_id, lang, surface)
                if isinstance(result, tuple) and result[0] == 402:
                    raise FreeLimit(result)
                if not isinstance(result, dict) or result.get("task_ids") != [body["id"]]:
                    raise ValueError()

            return intake.route(s, store, current, caller, api_client, method, path, data, params, now, lang, submit)
        if path == schedules.BASE or path.startswith(schedules.BASE + "/"):
            if source == "carplay" and method != "GET":
                raise trust.Reject("carplay_forbidden")
            return schedules.route(s, caller, current, method, path, params,
                                   scrub(redact(data, store.values(current))), now,
                                   functools.partial(self._submit_schedule, s, store))
        if path.startswith("/api/storage/"):
            from .control_plane import storage_request
            return storage_request(s, self.root, method, path, data)
        if path == "/api/files" or path.startswith("/api/files/"):
            return self._files(s, method, path, current)
        cfg = user_config(s, current)
        configured = cfg.get("providers", {})

        def catalog_for_user(config):
            if not config or not caller or not has_permission(caller.user, "settings:read"):
                return {}
            served = available_server_models(s, now, self.ttl, current)
            live = connected_providers(s, store, config, current, pid, now, self.ttl, served)
            return {p["provider"]: p for p in model_catalog(config, live, served)}

        def catalog_response():
            config = queue_config(s, current)
            return {
                "auto_model_selection": bool(config and config.router.auto_model_selection),
                "speed_modes": list(SPEED_MODES), "model_aliases": MODEL_ALIASES,
                "providers": list(catalog_for_user(config).values()),
            }

        migrated_project = functools.partial(tenants.migrated_pick, s, current)
        if path == "/api/projects" and method == "POST":
            project = Project(
                data["id"], data["name"], data["repos"], data.get("primary_repo"), data.get("tasks_url"),
                provider=data.get("provider"), model=migrated_project(data).get("model"),
                speed_mode=data.get("speed_mode"),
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
            if data.keys() - {"name", "repos", "primary_repo", "tasks_url", "max_active_tasks",
                              "provider", "model", "speed_mode"}:
                raise ValueError()
            if data.get("provider") and data["provider"] not in configured:
                raise ValueError()
            projects[key] = asdict(Project(**migrated_project(projects[key] | data)))
            return projects[key]
        project, jobs = projects[pid], queues[pid]

        def readable(key):
            return not caller or has_permission(caller.user, "project:read", key)

        if path == "/api/projects" and method == "GET":
            available = catalog_for_user(queue_config(s, current))
            choices = {n: {"type": p.get("type", n), "model": p.get("model"), **available.get(n, {})}
                       for n, p in configured.items()}
            return {"projects": [migrated_project(p) for key, p in projects.items() if readable(key)], "active_project": pid,
                    "providers": choices}
        if path == "/api/voice-models" and method in ("GET", "PUT"):
            settings = cfg.get("voice_models")
            if method == "PUT":
                settings = voice.update(settings, data)
                cfg["voice_models"] = settings
                s["config_version"] += 1
            return voice.resolve(settings)
        all_jobs = [job for queue in queues.values() for job in queue.values()]
        manual = re.fullmatch(r"/api/workers/([\w.-]+)/recover", path) if method == "POST" else None
        if manual and manual[1] not in nodes:
            return 404, {}, ""
        if worker and worker[2] == "heartbeat":
            # A late heartbeat cannot renew leases that expired while the worker was away.
            if now - nodes[node_id]["last_heartbeat"] >= self.ttl:
                recover_offline_workers(s, all_jobs, now, self.ttl, expire, release)
            heartbeat(nodes[node_id], data, now)
        if worker and worker[2] == "claim":
            nodes[node_id]["last_heartbeat"] = now
        health = recover_offline_workers(s, all_jobs, now, self.ttl, expire, release, manual[1] if manual else None)
        if manual or (method == "GET" and path == "/api/health/fleet"):
            return metadata() | health | {"providers": catalog_for_user(queue_config(s, current))}
        for j in all_jobs:
            migrate_result_model(j)
            if not j.get("title"):
                j["title"] = task_title(j.get("prompt", ""), j["task_id"])
            if j.get("lease_expires_at", now + 1) <= now:
                expire(j, now)
            if j.get("model") and j["status"] in ("waiting", "paused", "stopped", "needs_human"):
                uid = j.get("owner_user_id", "owner")
                owner_cfg = s["config"] if uid == "owner" else s.get("user_configs", {}).get(uid, {})
                j["model"] = canonical_pick(owner_cfg.get("providers", {}), j.get("provider"), j["model"])

        def visible(job):
            key = job.get("project", "default")
            return (job.get("owner_user_id", "owner") == current
                    or current in s.get("project_shares", {}).get(key, {})
                    or (caller and caller.user["id"] == current and key in caller.user.get("projects", {})))

        if caller:
            jobs = {key: job for key, job in jobs.items() if visible(job)}
        entries = s.get("reviews", {}).get(pid, {})
        for j in jobs.values():
            auto = j.get("pr_url") and not j.get("pr") and not j.get("pr_unlinked")
            if (auto or path.startswith("/api/github/pulls/")) and j["task_id"] in entries:
                # Upgrade full-job fingerprints before changing any linked PR fields.
                reviews.present(j, pid, entries)
            if auto:
                j.update(pr=j["pr_url"], merge_status=j.get("merge_status") or "open")
        running = [j for j in all_jobs if j["status"] == "running"]
        if path.startswith("/api/updates/"):
            if method == "GET" and path == "/api/updates/policy" and "worker_id" in parse_qs(query):
                data = {"worker_id": parse_qs(query)["worker_id"][0]}
            return worker_updates.api(s, running, now, method, path, data)
        if checkpoint:
            scope = latest[1] if latest else data["scope_id"]
            if privileged:
                linked = next((j for j in all_jobs if scope_id(j) == scope), None)
                if (linked and not visible(linked)) or (not linked and current != "owner"):
                    raise Denied()
            if not privileged and not any(
                j.get("node_id") == node_id and (
                    scope == earlier_scope(queues[j.get("project", "default")], j) or scope_id(j) == scope if latest
                    else scope_id(j) == scope and j["lease_id"] == data.get("lease_id")) for j in running
            ):
                raise Denied()
            if latest:
                return latest_checkpoint(s, self.root, scope)
            return save_checkpoint(s, self.root, redact(data, [auth[7:], *store.redaction_values()]), now)
        paused = (self.root / "STOP").exists()
        if path == "/api/ai/models" and method == "GET":
            query_fields = parse_qs(query, keep_blank_values=True)
            provider = query_fields.get("provider", [None])[0]
            if provider and provider not in configured:
                raise ValueError()
            result = catalog_response()
            if "model" in query_fields:
                model = query_fields["model"][0]
                check_pick(provider or "default", model)
                result["canonical_model"] = canonical_pick(configured, provider, model)
            return result
        if path == "/api/config" and method in ("GET", "PUT"):
            if method == "PUT":
                cfg = data.get("config", data)
                validate(cfg)
                cfg = migrate_config(cfg)
                if current == "owner":
                    s["config"] = cfg
                else:
                    s["user_configs"][current] = cfg
                s["config_version"] += 1
            if not privileged:
                unlimited = [name for name, spec in cfg["providers"].items() if spec.get("max_concurrency") is None]
                cfg = worker_config(cfg, parse_qs(query).get("speed_modes") == ["1"])
            if not privileged and not cfg.get("router", {}).get("auto_model_selection"):
                # Only automatic routing uses voice models, and older workers reject settings they do not know.
                cfg = {k: v for k, v in cfg.items() if k != "voice_models"}
            result = {"config": cfg, "config_version": s["config_version"], "workers_ai_connected": connected}
            if privileged:
                result["model_catalog"] = catalog_response()
            else:
                result["unlimited_providers"] = unlimited  # a worker with more slots than max_jobs raises only these
                if settings := user_config(s, current).get("voice_models"):
                    result["voice_models"] = settings  # for tasks that select a model automatically on their own
            return result

        if path.startswith("/api/vcs/"):
            from .control_plane import vcs_request
            params = {k: v[0] for k, v in parse_qs(query).items()}
            return vcs_request(s, store, project, method, path[9:], params | data, current)
        if path.startswith("/api/github/"):
            action = path[12:]
            if method == "GET" and action == "app":
                # Only the public ID leaves Core, never the app's secret.
                client_id = github_app_id(store.app)
                if not client_id:
                    raise ValueError()
                return {"client_id": client_id}
            if (method == "GET" and action in ("status", "repos", "pulls", "files")
                    or method == "POST" and action in ("pulls/merge", "pulls/link", "repos")):
                result = github(store, pid, action, data, query, jobs, project["repos"], current, method, lang)
                return redact(result, store.values(current), keys=False) if action in ("pulls/merge", "files") else result
        if method == "POST" and path == "/api/review":
            for item in data["items"]:
                key = item["task_id"]
                if key not in jobs and (key in queues[pid] or current != "owner"):
                    raise Denied()
            updated = reviews.update(data, pid, entries, jobs, StateStore(self.root))
            if updated is None:
                raise Conflict()
            s.setdefault("reviews", {})[pid] = entries
            return {"ok": True, "count": len(updated), "items": updated}
        if method == "GET" and path in ("/api/state", "/api/nodes", "/api/workers", "/api/toolchains"):
            listing = []
            metrics = {}
            load = model_load(s, now)
            sessions = BrowserSessions(self.root).for_user(current).loads()
            for name, node in nodes.items():
                if not node_allowed(s, current, name):
                    continue
                age = now - node["last_heartbeat"]
                leases = [
                    {k: j[k] for k in ("task_id", "lease_id", "lease_expires_at")}
                    | {"project": j.get("project", "default")}
                    | ({"title": j["title"]} if j.get("project", "default") == pid else {})
                    for j in running
                    if visible(j) and j["node_id"] == name and readable(j.get("project", "default"))
                ]
                listing.append(dict(
                    node, paused=held(node), role=node.get("role", "worker"),
                    status=node_status(node, now, self.ttl), active_leases=leases,
                    capabilities={"toolchains": {}, "features": []} | node.get("capabilities", {}) | {
                        "max_concurrency": node.get("max_concurrency", 1), "active_jobs": len(leases)},
                    telemetry=node.get("telemetry", {}) | {"active_browser_sessions": sessions[name]},
                ))
                if name in load:
                    listing[-1]["active_requests"] = load[name]
                for p, m in node.get("provider_metrics", {}).items():
                    metrics[name + "/" + p] = dict(
                        m, cooldown_remaining_s=max(0, m.get("cooldown_remaining_s", 0) - age)
                    )
            if path == "/api/toolchains":
                required = parse_qs(query).get("required", [""])[0].split(",")
                required = [v.strip() for v in required if v.strip()]
                capable = [n for n in listing if matches(n, required)]
                return dict(toolchains=list(registry.profiles.values()), workers=listing, matches=capable,
                            fallback_image=None if capable else registry.fallback_image(required))
            if path == "/api/nodes":
                return {"nodes": listing}
            if path == "/api/workers":
                return {"workers": [dict(node, worker_id=node["node_id"]) for node in listing]}
            config = queue_config(s, current)
            return {
                **remote_desktop.INFO,
                "capabilities": [*CONTEXT, *remote_desktop.INFO["capabilities"]],
                "project": pid,
                "preferred_language": lang or "en",
                "nodes": listing,
                "providers": catalog_for_user(config),
                "provider_metrics": metrics,
                "reviews": {k: v for k, v in entries.items()
                            if k in jobs or (current == "owner" and k not in queues[pid])},
                "jobs": [
                    {k: v for k, v in reviews.present(j, pid, entries).items()
                     if k not in ("events", "patch", "report", "tasks", "attachments", "lost_lease")}
                    | {"resolved": resolved_route(config, j)}
                    for j in jobs.values()
                ],
            }
        match = re.fullmatch(r"/api/jobs/([\w.-]+)(?:/(answer|append|pause|resume|stop|delete))?", path)
        if match and match[1] in jobs:
            j = jobs[match[1]]
            if method == "GET":
                shown = {k: v for k, v in j.items() if k != "lost_lease"}
                return (reviews.present(shown, pid, entries) | self.partial(j)
                        | {"resolved": resolved_route(queue_config(s, current), j)})
            if method != "POST" or not match[2]:
                raise ValueError()
            if match[2] in ("answer", "resume") and trust.Trust(s, j.get("owner_user_id", "owner"), now).paused(j):
                raise trust.Reject("paused")
            if match[2] == "append":
                text = data["text"].strip()
                if not text:
                    raise ValueError()
                if j["status"] != "waiting":
                    raise Conflict()
                j.pop("lost_lease", None)  # an older result would miss these instructions
                j.setdefault("additions", []).append({"text": text, "added_at": timestamp()})
                return {"ok": True}
            if match[2] != "answer":
                # Added before the task waits, so no worker can start it without this text.
                adds = match[2] == "resume" and data.get("text") is not None
                note = data["text"].strip() if adds else ""
                if adds and not note:
                    raise ValueError()
                status = transition(match[2], j["status"])
                if status == "deleted":
                    entries.pop(match[1], None)
                    s.get("checkpoints", {}).pop(scope_id(j), None)
                    del queues[pid][match[1]]  # a worker that runs it sees its lease is gone and stops
                    key = pid + "/" + match[1]
                    kept = [(k, v) for k, v in s.get("tombstones", {}).items()
                            if k != key and now < v["deleted"] + TOMBSTONE_S]
                    kept.append((key, dict(owner_user_id=j.get("owner_user_id", "owner"), previous_status=j["status"],
                                           deleted=now)))
                    s["tombstones"] = dict(kept[-TOMBSTONES:])
                    return {"ok": True}
                if j["status"] == "needs_human":  # any earlier answer was to another question
                    j.pop("human_answer", None)
                if status == "waiting":
                    blocked = free_limit_reply(self.license_snapshot(), s, 1, lang, now, True)
                    if blocked:
                        return blocked
                release(j)  # the worker sees its lease is gone and kills the agent
                j.update(status=status, error=None)
                if not adds:
                    return {"ok": True}
                j.setdefault("additions", []).append({"text": note, "added_at": timestamp()})
                return {"ok": True, "appended": True}
            if j["status"] != "needs_human" or not data["answer"].strip():
                raise ValueError()
            blocked = free_limit_reply(self.license_snapshot(), s, 1, lang, now, True)
            if blocked:
                return blocked
            j.update(human_answer={"answer": data["answer"]}, status="waiting")
            return {"ok": True}
        gone = match and match[1] not in queues[pid] and s.get("tombstones", {}).get(pid + "/" + match[1])
        gone = gone and visible(dict(gone, project=pid)) and deleted_job(
            match[1], pid, gone["previous_status"], gone["deleted"]) or None
        local = pid == "default" and current == "owner"
        if gone and method == "POST" and match[2] == "delete":
            record = StateStore(self.root).load(match[1]) if local else None
            if not record or record.status == "deleted":
                return {"ok": True}
        if gone and method == "GET" and not match[2] and not local:
            return gone
        if match and (pid != "default" or current != "owner" or match[1] in queues[pid]):
            return 404, {}, ""
        if match and method == "GET" and not match[2]:
            return LocalJob(match[1], entries, gone)
        drop = ((method == "DELETE" and re.fullmatch(r"/api/nodes/([\w.-]+)", path))
                or (method == "POST" and re.fullmatch(r"/api/nodes/([\w.-]+)/delete", path)))
        if drop:
            name = drop[1]
            if name not in nodes:
                return 404, {}, ""
            if not nodes[name].get("revoked"):
                return 409, {"error": t("revoke_machine_first", lang or "en")}, ""
            del nodes[name]
            updates = s.get("worker_updates", {})
            updates.get("workers", {}).pop(name, None)
            updates.get("overrides", {}).pop(name, None)
            for rid, reservation in list(s.get("reservations", {}).items()):
                if name in (reservation["worker"], reservation["server"]):
                    del s["reservations"][rid]
            for tid in list(tokens):
                if tokens[tid].get("node_id") == name:
                    del tokens[tid]
            s.get("file_secrets", {}).pop(name, None)
            recover_leases("manual", name, all_jobs, now, expire, release)
            return {"ok": True}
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
                kind = configured.get(provider, {}).get("type", provider)
                if kind not in ("openrouter", "openai_compatible", "workers_ai", "model_server"):
                    raise ValueError()
            nodes[name] = dict(node_id=name, role="worker", managed=True, kind="container", last_heartbeat=0,
                               labels=strings(data.get("labels", [])), providers=providers,
                               repo=project["primary_repo"], max_concurrency=capacity, paused=False)
            return {"node": nodes[name], "status": "setup_required",
                    "hint": t("container_hint", lang)}
        if path == "/api/nodes/tokens":
            if data.get("role", "worker") not in ("worker", "model_server", "file_server"):
                raise ValueError()
            tid = secrets.token_hex(12)
            token = tid + "." + secrets.token_urlsafe(32)
            tokens[tid] = {"hash": digest(token), "role": data.get("role"), "owner_user_id": current}
            result = {"token_id": tid, "token": token, "control_plane": base}
            if data.get("role") not in ("model_server", "file_server"):
                result["join_command"] = f"blasto-node worker --control-plane {shlex.quote(base)} --token {token} --execute"
            return result
        if path == "/api/tasks/submit":
            strings(data.get("labels", []))
            if data.get("provider") and data["provider"] not in configured:
                raise ValueError()
            continue_from = data.get("continue_from")
            if continue_from is not None:
                _check_name("task", continue_from)
            config = queue_config(s, current)
            for item in (data, *(data.get("tasks") or [])):
                context_limit.bound_attachments(item)
            tasks = []
            attachments = {}
            for raw in data.get(
                "tasks",
                [
                    {
                        **({"id": data["id"]} if "id" in data else {}),
                        "prompt": data.get("spec") or data.get("spec_url") or data.get("prompt"),
                        "title": data.get("title"),
                        "kind": data.get("kind", "code"),
                        **{k: data[k] for k in ("difficulty", "work_type") if k in data},
                    }
                ],
            ):
                shared = {k: data[k] for k in REQUIREMENTS if k in data}
                fields = {"id": secrets.token_hex(8)} | shared | raw
                files = context_limit.job_attachments(raw, data)
                for key in files:
                    fields.pop(key, None)
                if fields.get("repo") is None:  # a repo beside "tasks" is a default for the batch, not a choice
                    fields["repo"] = None if "tasks" in data else data.get("repo") or None
                if data.get("difficulty") is not None:
                    fields.setdefault("difficulty", data["difficulty"])
                fields.pop("smart_routing", None)
                fields["auto_model_selection"] = smart_routing(raw, data, surface)
                fields["speed_mode"] = next((level["speed_mode"] for level in (raw, data, project)
                                             if level.get("speed_mode") is not None), None)
                provider, model = resolve_pick(raw, data, project)
                if model and not provider and config:
                    provider = infer_provider(config, model)
                fields["provider"], fields["model"] = provider, canonical_pick(configured, provider, model)
                task = Task(**fields)
                if task.repo is None and wants_repo(data, task):
                    task = replace(task, repo=data.get("repo") or project["primary_repo"])
                if task.provider and task.provider not in configured:
                    raise ValueError()
                if task.model and config and config.providers[task.provider].type in ("workers_ai", "openrouter", "model_server"):
                    if not config.permits(task.provider, task):
                        raise ValueError()
                if task.repo and project["repos"] and task.repo not in project["repos"]:
                    raise ValueError()
                route = resolved_route(config, asdict(task)) or {}
                spec = config.providers.get(route.get("provider") or task.provider) if config else None
                context_limit.enforce(task.prompt, route.get("model") or task.model,
                                      spec.type if spec else "", spec.options if spec else None)
                attachments[task.id] = files
                tasks.append(task)
            if not tasks:
                raise ValueError()
            license = self.license_snapshot()
            blocked = free_limit_reply(license, s, len(tasks), lang, now)
            if blocked:
                return blocked
            apply_dependencies(tasks, data)
            for task in tasks:
                if task.id in queues[pid]:
                    raise Conflict()
                queued = asdict(task)
                if queued.get("bot_id") is None:
                    queued.pop("bot_id", None)
                queues[pid][task.id] = dict(
                    queued,
                    **{k: data[k] for k in ("bot_id", "store_id", "org_id") if k in data},
                    **attachments[task.id],
                    owner_user_id=current,
                    task_id=task.id,
                    status="waiting",
                    events=[],
                    labels=data.get("labels", []),
                    project=pid,
                )
                if task.speed_mode is None:
                    del queues[pid][task.id]["speed_mode"]
                if continue_from and "tasks" not in data:
                    queues[pid][task.id]["continue_from"] = continue_from
            policy.queued(pid, [queues[pid][task.id] for task in tasks], data)
            from .free_premium import free_premium
            if free_premium(license):
                record_free_usage(s, len(tasks), now)
            return {
                "task_ids": [task.id for task in tasks],
                "routes": [{"task_id": task.id, **(resolved_route(config, queues[pid][task.id]) or {})} for task in tasks],
            }
        if match := re.fullmatch(r"/api/nodes/([\w.-]+)/(pause|resume)", path):
            name = match[1]
            if name not in nodes:
                return 404, {}, ""
            nodes[name]["paused"] = match[2] == "pause"
            return {"ok": True}
        if match := re.fullmatch(r"/api/nodes/([\w.-]+)/revoke", path):
            name = match[1]
            nodes[name]["revoked"] = True
            from .email_service import queue
            queue(s, "notification", f"Worker access revoked for {name}. Check active jobs.", "worker_health")
            for rid, reservation in list(s.get("reservations", {}).items()):
                if name in (reservation["worker"], reservation["server"]):
                    del s["reservations"][rid]
            for tid in list(tokens):
                if tokens[tid].get("node_id") == name:
                    del tokens[tid]
            s.get("file_secrets", {}).pop(name, None)
            recover_leases("manual", name, all_jobs, now, expire, release)
            return {"ok": True}
        if worker or path == "/api/nodes/register":
            for name, metric in data.get("provider_metrics", {}).items():
                _check_name("provider", name)
                if not isinstance(metric.get("cooldown_remaining_s", 0), (float, int)):
                    raise TypeError()
            report = worker_report(data)
        if path == "/api/nodes/register":
            if node_id in nodes and not entry.get("node_id") and not nodes[node_id].get("revoked"):
                raise Conflict()
            role = data.get("role", "worker")
            if role not in ("worker", "model_server", "file_server"):
                raise ValueError()
            if entry.get("role") not in (None, role) or (
                entry.get("node_id") and nodes[node_id].get("role", "worker") != role
            ):
                raise Denied()
            entry.update(node_id=node_id, role=role)
            keep_paused = node_id in nodes and not nodes[node_id].get("revoked") and held(nodes[node_id])
            machine = data.get("machine_hash")
            if machine is not None and not machine_hash_ok(machine):
                raise ValueError()
            if role == "model_server":
                nodes[node_id] = dict(model_server(data, now), paused=keep_paused)
                if machine:
                    nodes[node_id]["machine_hash"] = machine
                return {"ok": True, "config_version": s["config_version"]}
            if role == "file_server":
                strings(data.get("labels", []))
                nodes[node_id] = dict(file_server(data, now), paused=keep_paused)
                if machine:
                    nodes[node_id]["machine_hash"] = machine
                s.setdefault("file_secrets", {})[node_id] = token
                return {"ok": True, "config_version": s["config_version"]}
            strings(data["providers"])
            if token.startswith("local.") and cfg == DEFAULT:
                from .presets import PRESETS, provider_config
                # Seed only known provider metadata on the first local registration.
                for preset in PRESETS:
                    name = preset["id"]
                    if (preset["category"] == "cloud_api" and name in data["providers"]
                            and not preset["command"] and name not in configured):
                        configured[name] = provider_config(preset)
            strings(data.get("requires_model", []))
            for name, variable in data.get("requires_env", {}).items():
                _check_name("provider", name)
                if not re.fullmatch("[A-Za-z_][A-Za-z_0-9]*", variable):
                    raise ValueError("invalid variable name")
            strings(data.get("labels", []))
            capacity = data.get("max_concurrency", (data.get("capabilities") or {}).get("max_concurrency", 1))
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
                    "requires_model",
                    "requires_env",
                    "ai_proxy",
                    "provider_metrics",
                    "task_routing",
                )
                if k in data
            } | report | {"max_concurrency": capacity}
            if data.get("speed_modes") is True:
                node["speed_modes"] = True
            node.update(advertisement(data))
            if nodes.get(node_id, {}).get("managed"):
                node.update(managed=True, kind="container")
            node["paused"] = bool(nodes.get(node_id) and not nodes[node_id].get("revoked") and held(nodes[node_id]))
            if nodes.get(node_id, {}).get("revoked"):
                updates = s.get("worker_updates", {})
                updates.get("workers", {}).pop(node_id, None)
                updates.get("overrides", {}).pop(node_id, None)
            for key in ("installed_versions", "worker_classes", "healthy", "update_result"):
                if key in nodes.get(node_id, {}) and not nodes[node_id].get("revoked"):
                    node[key] = nodes[node_id][key]
            heartbeat(node, data, now)
            if machine:
                node["machine_hash"] = machine
            elif nodes.get(node_id, {}).get("machine_hash") and not nodes[node_id].get("revoked"):
                node["machine_hash"] = nodes[node_id]["machine_hash"]
            nodes[node_id] = dict(node, node_id=node_id, role=role)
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
            return dict(ok=True, config_version=s["config_version"], paused=node_paused(paused, node), revoked=False,
                        lease_ids=[], ttl=self.ttl)
        if node.get("role") == "file_server":
            if worker[2] == "claim":
                return {"task": None}
            if worker[2] != "heartbeat":
                raise Denied()
            missed = now - node.get("last_heartbeat", 0) >= self.ttl
            node["last_heartbeat"] = now
            if missed or data.get("catch_up"):
                Storage(self.root, s.get("storage", {}), nodes, s.get("file_secrets", {}), self.ttl).catch_up(node_id)
            return dict(ok=True, config_version=s["config_version"], paused=node_paused(paused, node), revoked=False,
                        lease_ids=[], ttl=self.ttl)
        node["last_heartbeat"] = now
        node.update(report)
        if "provider_metrics" in data:
            node["provider_metrics"] = data["provider_metrics"]
        own = [j for j in running if j["node_id"] == node_id]
        if worker[2] == "heartbeat":
            node.update(advertisement(data))
            sent = data["partials"] if isinstance(data.get("partials"), dict) else {}
            partials = self.partials[node_id] = {}
            for j in own:
                if j["lease_id"] in data.get("lease_ids", [data.get("lease_id")]):
                    j["lease_expires_at"] = now + self.ttl
                    events = data.get("streams", {}).get(j["lease_id"], j["events"])[-100:]
                    policy = trust.Trust(s, j.get("owner_user_id", "owner"), now, "worker")
                    if policy.report_tools(j, events, j["events"]):
                        j.update(status="stopped", error="cap_exceeded")
                        release(j)
                        policy.finish_run(j, j)
                    j["events"] = events
                    text = sent.get(j.get("lease_id"))
                    if text and isinstance(text, str):
                        partials[j["lease_id"]] = text[-PARTIAL_TEXT_LIMIT:]
            return {
                "ok": True,
                "config_version": s["config_version"],
                "paused": node_paused(paused, node),
                "revoked": False,
                "partials": True,  # this Core takes the text an agent is writing
                "lease_ids": [j["lease_id"] for j in own if "lease_id" in j],
                "ttl": self.ttl,
                **worker_updates.run(s, running, now, "heartbeat", data, node_id),
            }
        if worker[2] == "claim":
            if worker_updates.blocked(s, node_id):
                return {"task": None}
            if claimable(node) and not paused and len(own) < node.get("max_concurrency", 1):
                @functools.lru_cache(maxsize=None)
                def job_router(uid):
                    return TaskRouter(QueueConfig.from_dict(user_config(s, uid)))

                load = model_load(s, now)
                active = Counter(j.get("project", "default") for j in running)
                full = {
                    key for key, p in projects.items()
                    if p.get("max_active_tasks") and active[key] >= p["max_active_tasks"]
                }
                loads = Counter(j["node_id"] for j in running)
                others = Counter(j["node_id"] for j in running if not is_chat(j))
                homes = s.setdefault("workspaces", {})  # workspace -> the worker that last ran it
                issuers = {t["node_id"]: t.get("owner_user_id", "owner") for t in tokens.values() if t.get("node_id")}

                def has_model(router, worker_node, p, task):
                    needed, own = p in worker_node.get("requires_model", []), task.auto_model_selection
                    if own is None:
                        return not needed or (task.provider == p and task.model)
                    # requires_model reflects the saved settings, which this task overrides.
                    spec = router.effective(p, task)
                    return bool(spec.model) or (not needed and (own or spec.type not in HTTP_TYPES))

                def can_run(worker_node, j):
                    if not is_chat(j) and not takes_other_work(worker_node, others[worker_node["node_id"]]):
                        return False
                    if not set(j["labels"]) <= set(worker_node.get("labels", [])) or not meets(worker_node, j):
                        return False
                    if j.get("required_toolchains"):
                        slots = worker_node.get("workspace_slots", worker_node.get("max_concurrency", 1))
                        if max(loads[worker_node["node_id"]], worker_node.get("active_workspaces", 0)) >= slots:
                            return False
                    # A worker without a repo is not bound to one checkout and clones what a job selects.
                    if j["repo"] and worker_node.get("repo") and j["repo"] != worker_node["repo"]:
                        return False
                    uid = j.get("owner_user_id", "owner")
                    if not node_allowed(s, uid, worker_node["node_id"]):
                        return False
                    if worker_node.get("node_id") == "local" and "local" in tokens and uid != "owner":
                        return False
                    router = job_router(uid)
                    task = task_from(j)
                    if worker_node.get("task_routing") is not True:
                        task.auto_model_selection = None  # older workers only follow the saved settings
                    pool = router.preview(task)
                    env = store.resolve(j.get("project", "default"), owner_user_id=uid, refresh=False)
                    return any(
                        p in router.config.providers and router.permits(p, task) and p in worker_node["providers"]
                        and (router.config.providers[p].type != "model_server" or select_server(
                            permitted_nodes(s, uid), load, router.effective(p, task).model, now, self.ttl))
                        and ai_keys.available(
                            store, router.config.providers[p], uid, env, worker_node, bot=bool(j.get("bot_id")))
                        and has_model(router, worker_node, p, task)
                        and worker_node.get("provider_metrics", {}).get(p, {}).get("cooldown_remaining_s", 0) <= 0
                        for p in pool
                    )

                for j in sorted(all_jobs, key=is_chat, reverse=True):
                    project_id = j.get("project", "default")
                    if current != "owner" and j.get("owner_user_id", "owner") != current:
                        continue
                    if project_id in full or j["status"] != "waiting":
                        continue
                    queue = queues[project_id]
                    if any(queue.get(dep, {}).get("status") not in ("review", "completed")
                           for dep in j.get("depends_on", [])):
                        continue
                    if not can_run(node, j):
                        continue
                    workspace = j.get("workspace_affinity")
                    routed = any(j.get(k) for k in REQUIREMENTS)

                    def tier(n):
                        """Healthy workers that are signed in first, then those already in a checkout of the job's repo."""
                        return n["health"] != "healthy" or signed_out(n, now), bool(j["repo"]) and n.get("repo") != j["repo"]

                    if routed or any(tier(node)):
                        # Leave the job to a better worker, but not for long in case it is not claiming.
                        ready = [n for n in nodes.values() if n is node or (
                            claimable(n) and not worker_updates.blocked(s, n["node_id"])
                            and node_status(n, now, self.ttl) == "online"
                            and issuers.get(n["node_id"], "owner") in ("owner", j.get("owner_user_id", "owner"))
                            and can_run(n, j))]
                        picks = (select_worker([n for n in ready if tier(n) == level], j, loads, homes.get(workspace))
                                 for level in sorted(set(map(tier, ready))))
                        best = next(filter(None, picks), node)
                        if not routed and tier(best) == tier(node):
                            best = node  # only a routed job is particular about workers of the same tier
                        if best is not node and now - j.setdefault("deferred_at", now) < _DEFER_S:
                            continue
                    policy = trust.Trust(s, j.get("owner_user_id", "owner"), now, "worker",
                                         lambda v: scrub(redact(v, store.redaction_values())))
                    try:
                        policy.reserve_run(j, "jobs.run", {"prompt": j.get("prompt")})
                    except trust.Reject:
                        continue
                    j.pop("submission_id", None)
                    j.pop("lost_lease", None)
                    j.pop("deferred_at", None)
                    if workspace:
                        homes[workspace] = node_id
                    j.update(
                        status="running",
                        node_id=node_id,
                        lease_id=secrets.token_hex(16),
                        lease_expires_at=now + self.ttl,
                        events=[],
                    )
                    uid = j.get("owner_user_id", "owner")
                    snippet = "" if j.get("bot_id") else store.context(
                        project_id, selected=True, owner_user_id=uid)["prompt_snippet"]
                    claimed = j | {"prompt_snippet": snippet} if snippet else j
                    if uid != "owner":
                        claimed = claimed | {"job_config": worker_config(user_config(s, uid), node.get("speed_modes") is True)}
                    for scope in (scope_id(j), earlier_scope(queues[project_id], j)):
                        if scope in s.get("checkpoints", {}):
                            claimed = claimed | {"checkpoint_scope": scope}
                            break
                    return dict(task=claimed, **{k: j[k] for k in ("lease_id", "node_id", "lease_expires_at")})
            return {"task": None}
        j = (next((j for j in own if j["lease_id"] == data["lease_id"]), None)
             or next((j for j in all_jobs if accepts_late(j, node_id, data["lease_id"], now)), None))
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
        uid = j.get("owner_user_id", "owner")
        # Only the owner's jobs use the sign-in of the worker. Keep in sync with cloudflare/blasto/fleet.blasto.
        if data["status"] == "blocked" and data.get("error") in _SIGNED_OUT and uid == "owner":
            others = any(n is not node and claimable(n) and data.get("provider") in n["providers"]
                         and node_status(n, now, self.ttl) == "online" and not worker_updates.blocked(s, n["node_id"])
                         and not signed_out(n, now) for n in nodes.values())
            # Start again only when nothing can happen twice. Otherwise a person hears about it.
            if others and untouched(data.get("events")) and not signed_out(node, now):
                data.update(status="waiting", error=None)
            node["signed_out_until"] = now + _SIGNED_OUT_S
        policy = trust.Trust(s, uid, now, "worker")
        policy.report_tools(j, data.get("events"), j["events"])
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
        if j.get("pr_url") and not j.get("pr") and not j.get("pr_unlinked"):
            j.update(pr=j["pr_url"], merge_status=j.get("merge_status") or "open")
        ran = data.get("resolved")
        j["resolved"] = {k: str(ran[k])[:200] for k in RESOLVED if k in ran} if isinstance(ran, dict) else None
        policy.finish_run(j, data)
        record_job(self.root, j, uid)
        release(j)
        from .email_service import task_update
        task_update(s, j["task_id"], j["status"], uid)
        return {"ok": True}

    def _files(self, state, method, path, current):
        key = path[len("/api/files"):].lstrip("/")
        storage = Storage(self.root, state.get("storage", {}), state.get("nodes"), state.get("file_secrets", {}), self.ttl)
        scope = file_scope(current)
        prefix = scope + "/"
        if method == "GET" and not key:
            keys = [item[len(prefix):] for item in storage.list_objects(scope) if item.startswith(prefix)]
            return {"keys": keys}
        if not key:
            raise ValueError()
        check_key(key)
        scoped = prefix + key
        if method in ("PUT", "POST"):
            body = self._upload if getattr(self, "_upload", None) is not None else b""
            storage.object(scoped, bytes(body))
            return {"ok": True, "key": key}
        if method == "GET":
            if not storage.object(scoped, method="HEAD"):
                return 404, {}, ""
            return FileDownload(storage.object(scoped))
        if method == "DELETE":
            storage.object(scoped, method="DELETE")
            return {"ok": True}
        raise ValueError()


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


def smart_routing(raw, data, surface=""):
    """Return a task's own automatic selection setting, or None to follow the saved router settings.

    Blasto Bots turns without an explicit pick turn it on. The surface only affects routing, never access.
    """
    for level in (raw, data):
        for key in ("auto_model_selection", "smart_routing"):
            if level.get(key) is not None:
                return level[key]  # Task rejects anything but a boolean
    levels = (raw, data)
    bots = "bots" in (str(v or "").strip().lower() for v in (surface, data.get("surface")))
    rated_bot = data.get("bot_id") and any(level.get("difficulty") is not None for level in levels)
    picked = any(level.get(k) for level in levels for k in ("provider", "model"))
    return True if (bots or rated_bot) and not picked else None


def available_server_models(s, now, ttl, uid="owner"):
    """Use the same capacity and heartbeat checks as a model reservation."""
    served = set()
    for name, count in model_load(s, now).items():
        node = s["nodes"][name]
        if node_allowed(s, uid, name) and count < node["max_concurrency"] and node_status(node, now, ttl) == "online":
            served.update(node["models"])
    return served


def connected_providers(s, store, config, uid, project, now, ttl, served=None):
    """Return the providers that a live worker can run for this user right now."""
    issuers = {t["node_id"]: t.get("owner_user_id", "owner") for t in s["tokens"].values() if t.get("node_id")}
    if served is None:
        served = available_server_models(s, now, ttl, uid)
    credentials = ai_credentials(store, uid)
    env = store.resolve(project, owner_user_id=uid, refresh=False)

    def serves(node, name):
        spec = config.providers[name]
        if name not in node.get("providers", []) or not ai_keys.available(store, spec, uid, env, node):
            return False
        if node.get("provider_metrics", {}).get(name, {}).get("cooldown_remaining_s", 0) > 0:
            return False
        if spec.type == "workers_ai":
            return bool(credentials["token"] and credentials["account_id"])
        return spec.type != "model_server" or not served.isdisjoint(offered(spec))

    live = [n for key, n in s["nodes"].items()
            if n.get("role") not in ("model_server", "file_server") and node_status(n, now, ttl) != "offline"
            and node_allowed(s, uid, key) and issuers.get(key, "owner") in ("owner", uid)
            and not (key == "local" and "local" in s["tokens"] and uid != "owner")]
    return {name for name in config.providers if any(serves(n, name) for n in live)}


RESOLVED = ("provider", "model", "family", "speed", "speed_mode", "work_type")


def queue_config(s, current="owner"):
    """Return the routing settings, or None if this version cannot read them."""
    try:
        return QueueConfig.from_dict(user_config(s, current))
    except (ValueError, TypeError, AttributeError):
        return None


def resolved_route(config, job):
    """Return the model, family and speed that ran, or that the first choice would run with."""
    if job.get("resolved"):
        return job["resolved"]
    if not config:
        return None
    try:
        task, router = task_from(job), TaskRouter(config)
        if name := job.get("result_provider"):
            # Do not upgrade the actual model reported by an older worker.
            ran = copy.copy(config.providers[name])
            ran.model = job.get("result_model")
            return describe(ran, task)
        names = router.preview(task)
        return router.resolve(names[0], task) if names else None
    except (ValueError, KeyError, TypeError):  # e.g. a provider removed since
        return None


def migrate_result_model(job):
    # Before model picks, completion wrote the attempted model into model.
    if job.get("model") and "result_model" not in job and ("result_provider" in job or not job.get("provider")):
        job["result_model"], job["model"] = job["model"], None


def task_from(j):
    migrate_result_model(j)
    fields = {k: j[k] for k in Task.__dataclass_fields__ if k in j}
    return Task(**fields)


def wants_repo(job, task):
    """Tell whether a job submitted without a repo gets the default one. Only stated facts count.

    A detected work type is a guess for routing: "Why does this crash? Fix it" looks like chat, but needs the code.
    """
    return not job.get("bot_id") and task.kind == "code" and task.work_type not in ("chat", "voice")


def needs_git(job, task, auto_pr):
    """Only code that must become a patch or pull request needs a git checkout."""
    if job.get("repo"):
        return True
    if job.get("bot_id") or task.kind != "code":
        return False
    if auto_pr and task.work_type == "auto":
        return True
    return detect_work(task) not in ("chat", "voice", "review_analysis")


class UpdateAdapter:
    """Local executable protocol. Inventory returns heartbeat JSON. Apply is idempotent by directive ID."""

    def __init__(self, path):
        self.path = str(Path(path).resolve())

    def inventory(self):
        output = subprocess.check_output([self.path, "inventory"], timeout=5)
        data = json.loads(output)
        worker_updates.versions(data["installed_versions"])
        if "worker_classes" in data:
            worker_updates.classes(data["worker_classes"])
        return {k: data[k] for k in ("installed_versions", "worker_classes", "healthy") if k in data}

    def apply(self, directive):
        subprocess.run([self.path, "apply"], input=json.dumps(directive).encode(), check=True)


class NodeClient:
    def __init__(self, args, updater=None):
        # Local adapters provide inventory() heartbeat fields and apply(directive).
        # Never run installation commands supplied by a remote manifest.
        path = getattr(args, "update_adapter", None)
        self.updater = updater or (UpdateAdapter(path) if path else None)
        self.update_result = None
        self.check_in = None
        self.args = args
        url = urlsplit(args.control_plane)
        local = (os.getenv("BLASTO_LOCAL_MODE") == "true" and url.scheme == "http"
                 and url.hostname in ("localhost", "127.0.0.1"))
        if (url.scheme != "https" and not local) or not url.hostname or url.username is not None or url.fragment:
            raise ValueError("worker requires an HTTPS control plane")
        self.base = args.control_plane.split("?")[0].rstrip("/") + "/api/"
        self.query = "?" + url.query if url.query else ""
        self.name = args.node_id or socket.gethostname()
        _check_name("node", self.name)
        self.prefix = "nodes/" + self.name + "/"
        self.version = 0
        self.active = {}
        self.sessions = {}
        self.pending_completes = {}
        self.clone_locks = defaultdict(threading.Lock)
        self.failures = 0
        self.live_text = False
        self.transport_failures = 0
        self.pool = None
        self.stopping = threading.Event()

    def follow_stdin(self, grace=15):
        """Stop with the app that started this worker. Its end of stdin closes even when the app crashes."""
        source = host.take_stdin()

        def watch():
            with contextlib.suppress(OSError):
                while os.read(source, 4096):
                    pass
            self.stopping.set()
            for _, _, cancel in list(self.active.values()):
                cancel.set()
            time.sleep(grace)
            os._exit(1)

        threading.Thread(target=watch, daemon=True).start()

    def pause(self, delay):
        if getattr(self.args, "supervised", False):
            self.stopping.wait(delay)
        else:
            time.sleep(delay)

    def api(self, path, data=None, *, timeout=15):
        query = self.query.replace("?", "&", 1) if "?" in path else self.query
        checkpoint = path.startswith("state/checkpoints")
        complete = path.rstrip("/").endswith("complete")
        retries = 0 if complete else (CHECKPOINT_RETRIES if checkpoint else API_RETRIES)
        budget = 0 if complete else (CHECKPOINT_RETRY_BUDGET_S if checkpoint else API_RETRY_BUDGET_S)
        if checkpoint:
            timeout = min(timeout, CHECKPOINT_TIMEOUT_S)
        deadline = time.monotonic() + budget
        attempt = 0
        url = self.base + path + query
        while True:
            try:
                return request_json(url, self.args.token, data, timeout=timeout)
            except HTTPError as exc:
                attempt += 1
                remaining = deadline - time.monotonic()
                if not is_transient_http(exc.code) or attempt > retries or remaining <= 0:
                    raise
                time.sleep(min(retry_wait(attempt), remaining))
            except OSError:
                attempt += 1
                remaining = deadline - time.monotonic()
                if attempt > retries or remaining <= 0:
                    raise
                time.sleep(min(retry_wait(attempt), remaining))

    def next_delay(self, ttl):
        """Honor the control plane's check-in hint while idle, within a third of the lease TTL."""
        busy = self.active or self.pending_completes
        delay = min(self.args.poll_interval, ttl / 3, 1 if busy else self.args.poll_interval)
        hint = self.check_in
        if busy or self.update_result or not isinstance(hint, dict):
            return delay
        interval, jitter = hint.get("interval_seconds"), hint.get("jitter_seconds", 0)
        if type(interval) not in (int, float) or type(jitter) not in (int, float) or not (interval > 0 and jitter >= 0):
            return delay
        # Keep the full spread below the ceiling, so capped workers still check in at different times.
        latest = min(max(1, interval) + jitter, ttl / 3)
        return random.uniform(min(latest, max(1, min(interval, latest - jitter))), latest)

    def run(self):
        try:
            while not self.stopping.is_set():
                delay = self.args.poll_interval
                try:
                    delay = self.next_delay(self.tick())
                    self.transport_failures = 0
                except HTTPError as exc:
                    if is_auth_rejected(exc.code):
                        raise ValueError(t("server_node_rejected")) from None
                    if is_transient_http(exc.code):
                        self.transport_failures += 1
                        delay = max(delay, retry_wait(
                            self.transport_failures, base=self.args.poll_interval,
                            cap=max(self.args.poll_interval, 30)))
                    elif exc.code == 402:
                        for _, _, cancel in self.active.values():
                            cancel.set()
                    elif exc.code == 409:
                        if not self.version:
                            raise ValueError("node ID in use, choose a unique --node-id") from None
                    elif exc.code < 500:
                        raise ValueError(t("server_request_rejected", code=exc.code)) from None
                except (FileNotFoundError, PermissionError):
                    raise ValueError("cannot read worker configuration or state directory") from None
                except OSError:
                    self.transport_failures += 1
                    delay = max(delay, retry_wait(
                        self.transport_failures, base=self.args.poll_interval,
                        cap=max(self.args.poll_interval, 30)))
                self.pause(delay)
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
            registered = self.api("nodes/register", register_payload(dict(
                node_id=self.name, role="model_server", endpoint_url=args.endpoint_url, backend=args.backend,
                max_concurrency=args.max_concurrency, labels=list(filter(None, args.labels.split(","))), **state,
            )))
            self.version = registered["config_version"]
        return self.api(self.prefix + "heartbeat", state)["ttl"]


class FileServer(NodeClient):
    def __init__(self, args, updater=None):
        super().__init__(args, updater)
        directory = args.directory or str(Path.cwd() / ".blasto-file-server")
        Path(directory).mkdir(parents=True, exist_ok=True)
        self.httpd = serve_objects(directory, args.token, args.host, args.port)
        self.endpoint_url = advertised_url(args.host, self.httpd.server_port, args.endpoint_url or "")

    def tick(self):
        args = self.args
        if not self.version:
            registered = self.api("nodes/register", register_payload(dict(
                node_id=self.name, role="file_server", endpoint_url=self.endpoint_url,
                labels=list(filter(None, args.labels.split(","))),
            )))
            self.version = registered["config_version"]
        return self.api(self.prefix + "heartbeat", {"catch_up": True})["ttl"]

    def run(self):
        try:
            return super().run()
        finally:
            self.httpd.shutdown()
            self.httpd.server_close()


class Worker(NodeClient):
    def report(self, runner):
        jobs = len(self.active)
        return {
            "capabilities": detect_worker_capabilities(runner.config.max_jobs, jobs),
            "telemetry": collect_worker_telemetry(runner.repo, active_workspaces=jobs),
        }

    def reload(self):
        doc = self.api("config?speed_modes=1")
        local = json.loads(Path(self.args.local_config).read_text()) if self.args.local_config else {}
        if self.args.token.startswith("local."):
            from .presets import PRESETS, provider_config
            providers = local.setdefault("providers", {})
            for preset in PRESETS:
                name = preset["id"]
                if (preset["category"] == "cloud_api" and os.getenv(preset["api_key_env"] or "")
                        and name not in doc["config"]["providers"] and not preset["command"]):
                    providers.setdefault(name, provider_config(preset))
        self.quota = local.pop("provider_metrics", {})
        if doc.get("voice_models"):
            doc["config"].setdefault("voice_models", doc["voice_models"])
        validate(doc["config"])
        merged = merge_config(doc["config"], local)
        for name, spec in merged["providers"].items():
            # Core sent its own number of slots for these. This worker may have more.
            if name in doc.get("unlimited_providers", []) and "max_concurrency" not in local.get("providers", {}).get(name, {}):
                spec.pop("max_concurrency", None)
            spec.setdefault("max_concurrency", merged.get("max_jobs", 4))
        cfg = QueueConfig.from_dict(merged)
        if self.args.auto_pr:
            cfg.coordinator.auto_pr = True
        runner = QueueRunner(cfg)
        # The authenticated Core lease and heartbeat enforce payment for remote jobs.
        runner.licensed = self.lease_licensed
        if self.pool is None or not hasattr(self, "runner") or self.runner.config.max_jobs != cfg.max_jobs:
            if self.pool:
                self.pool.shutdown()
            self.pool = ThreadPoolExecutor(max_workers=cfg.max_jobs)
        for provider in runner.providers.values():
            kind = provider.config.type
            if kind == "model_server" or (kind == "workers_ai" and doc.get("workers_ai_connected")):
                provider.api = self.api
        # HTTP credentials can come from a lease, and a job or automatic routing can supply the model.
        http = {n: p for n, p in runner.providers.items() if isinstance(p, OpenAICompatibleProvider)}
        # Tenant leases supply their own Workers AI configuration and proxy credentials.
        available = [n for n, p in runner.providers.items()
                     if n in http or p.config.type == "workers_ai" or p.check_available()]
        if "workers_ai" not in runner.providers:
            available.append("workers_ai")
        if selected := os.getenv("CORE_PROVIDERS") or os.getenv("FOREMAN_PROVIDERS"):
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
        self.capabilities = discover_toolchains(cfg.max_jobs, len(self.active))
        self.api(
            "nodes/register",
            register_payload({
                **self.capabilities,
                "node_id": self.name,
                "hostname": socket.gethostname(),
                "repo": repo,
                "labels": list(filter(None, self.args.labels.split(","))),
                "version": __version__,
                "providers": available,
                "requires_model": requires_model,
                "requires_env": requires_env,
                "ai_proxy": True,
                "task_routing": True,  # honors auto_model_selection on a task
                "speed_modes": True,
                "max_concurrency": cfg.max_jobs,
                "provider_metrics": self.quota,
                **self.report(runner),
            }),
        )
        if hasattr(self, "runner"):
            for name, old in self.runner.router.states.items():
                if name in runner.router.states:
                    runner.router.states[name] = old
        self.runner = runner
        self.version = doc["config_version"]

    def lease_licensed(self):
        return time.monotonic() < getattr(self, "licensed_until", 0)

    def job_runner(self, job):
        runner = copy.copy(self.runner)
        if "job_config" in job:
            cfg = job["job_config"]
            validate(cfg)
            runner.config = QueueConfig.from_dict(cfg)
            runner.router = TaskRouter(runner.config, self.runner.router._gate)
            runner.router.quota = self.runner.router.quota
            runner.providers = {n: runner._create(p) for n, p in runner.config.providers.items()}
            for provider in runner.providers.values():
                if provider.config.type in ("workers_ai", "model_server"):
                    provider.api = self.api
        return runner

    def execute(self, job, runner, cancel):
        try:
            return self._execute(job, runner, cancel)
        except GitError as exc:
            return {"status": "blocked", "error": scrub(str(exc))}
        except Exception as exc:
            # Exception text can hold paths or credentials. The type and status say enough.
            reason = f"HTTP {exc.code}" if isinstance(exc, HTTPError) else type(exc).__name__
            logging.warning("Task %s failed on this worker: %s", job.get("id"), reason)
            return {"status": "blocked", "error": t("worker_run_failed", reason=reason)}
        finally:
            host.remove_tree(runner.state.root / "repos")  # the lease's own clone, see clone()

    def patient(self, call, cancel):
        """Read from Core while it is busy. The lease stays valid, so wait instead of failing the task."""
        attempt = 0
        while True:
            try:
                return call()
            except (HTTPError, OSError) as exc:
                if isinstance(exc, HTTPError) and not is_transient_http(exc.code):
                    raise
                attempt += 1
                if cancel.wait(retry_wait(attempt, base=self.args.poll_interval, cap=30)):
                    raise

    def clone(self, job, runner, token):
        """Return an up to date clone of the job's repo.

        Task output ends up in a clone's object database. So every bot or intake job gets its own clone in its
        lease directory, deleted when the job ends. Other jobs of the same user reuse one that the worker keeps.
        """
        repo = job["repo"]
        if job.get("bot_id") or job.get("intake_id"):
            path, lock = runner.state.root / "repos" / repo, contextlib.nullcontext()
        else:
            path = self.runner.state.root / "repos" / digest(job.get("owner_user_id", "owner"))[:16] / repo
            lock = self.clone_locks[path]
        with lock:
            try:
                sync_clone(path, repo, token)
            except GitError as exc:
                raise GitError(t("worker_clone_failed", repo=repo, error=exc)) from None
        return path

    def _execute(self, job, runner, cancel):
        from .control_plane import fetch_node_secrets
        from .ui import artifacts

        task = task_from(job)
        has_git = runner.has_git()
        no_git = {"status": "blocked", "error": t("worker_git_required", path=runner.repo)}
        clone = False
        if job.get("repo"):
            origin = ""
            with contextlib.suppress(GitError):
                origin = _git(runner.repo, "remote", "get-url", "origin").decode().strip().removesuffix(".git")
            clone = not has_git or not origin.replace(":", "/").endswith("/" + job["repo"])
            if clone and origin and github_repo(runner.repo):  # bound to another repository
                return {"status": "blocked", "error": "Checkout does not match selected repository"}
        lease = self.patient(lambda: fetch_node_secrets(self.api, job, with_providers=True), cancel)
        env = lease["env"]
        github_token = env.get("GITHUB_TOKEN") or env.get("GH_TOKEN")
        isolated = bool(job.get("bot_id") or job.get("intake_id")) or job.get("owner_user_id", "owner") != "owner"
        if clone:
            # Only the owner's own jobs may use the credentials of this machine.
            host_token = None if isolated else os.getenv("GH_TOKEN") or os.getenv("GITHUB_TOKEN")
            runner.repo = self.clone(job, runner, github_token or host_token)
            has_git = True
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
        if not has_git and needs_git(job, task, runner.config.coordinator.auto_pr):
            return no_git
        sha = runner.resolve_ref() if has_git else None
        credentials = runner.task_secrets(env, job.get("prompt_snippet"), [self.args.token])
        credentials.lease_id = job.get("lease_id")
        credentials.live_text = self.live_text
        runner.lease_secrets = credentials
        credentials.ai_providers = tuple(lease.get("ai_providers", ()))
        credentials.ai_api = self.api
        credentials.language = lease.get("language")
        credentials.isolated = isolated
        credentials.owner_user_id = job.get("owner_user_id", "owner")
        credentials.host_cli_login = credentials.owner_user_id == "owner"
        if scope := job.get("checkpoint_scope"):
            try:
                previous = self.patient(lambda: self.api("state/checkpoints/" + scope + "/latest"), cancel)
            except HTTPError as exc:  # the task can still run without the earlier context
                logging.warning("No earlier context for task %s: HTTP %s", job["id"], exc.code)
                previous = {}
            if previous.get("context_summary"):
                task.prompt += "\nPrevious run context:\n" + str(previous["context_summary"])
            if previous.get("diff"):
                task.prompt += ("\nUnfinished changes from the previous run. They are not in this workspace yet. "
                                "Apply the ones you still need:\n" + previous["diff"])
        job["git_ref"] = sha
        record = runner.run_task(task, sha, cancel, secrets=credentials)
        directory = runner.state.job_dir(task.id)
        result = dict(
            status=record.status,
            provider=record.provider,
            model=record.model,
            attempts=record.attempts,
            routing_reason=record.routing_reason,
            resolved=record.resolved,
            duration_s=record.duration_s,
            error=record.error,
            human_question=record.human_question,
            **artifacts(directory),
            events=events.recent(directory),
        )

        if sha and record.status == "review":
            result.setdefault("patch", "")  # replaces the unfinished changes of an earlier run

        if (not job.get("bot_id") and (job.get("pr_only") or runner.config.coordinator.auto_pr)
                and task.kind == "code" and record.status == "review"
                and result.get("patch", "").strip() and not cancel.is_set()
                # Chat without a repo runs in whatever checkout the worker has, so never publish there.
                and (job.get("repo") or wants_repo(job, task))):
            try:
                token = github_token or os.getenv("GH_TOKEN") or os.getenv("GITHUB_TOKEN")
                if not token:
                    raise PublishError("No GitHub credential available for this project")
                path = directory / "change.patch"
                numstat = _git(runner.repo, "apply", "--numstat", "-z", str(path))
                body = pr_body(job, record, result["events"], numstat, credentials)
                result.update(open_pr(runner, task, sha, path.read_bytes(), token, request_json, body))
            except HTTPError as exc:
                exc.close()
                result["pr_error"] = f"GitHub credential or PR request failed (HTTP {exc.code})"
            except PublishError as exc:
                result["pr_error"] = str(exc)
            except Exception:
                result["pr_error"] = "Could not open GitHub PR. Check credentials and repository settings."
        return credentials.clean(result)

    def deliver(self, metrics):
        """Report finished tasks first. A slow or failing heartbeat must not hold their results back."""
        for lid, (future, directory, _) in list(self.active.items()):
            if not future.done():
                continue
            stream = events.recent(directory)
            result = (
                {"status": "blocked", "error": t("worker_run_failed", reason=type(future.exception()).__name__)}
                if future.exception()
                else future.result()
            )
            self.checkpoint(lid, stream, result)
            self.failures = self.failures + 1 if result["status"] == "blocked" else 0
            self.pending_completes[lid] = dict(
                payload=bound_complete_payload(dict(result, lease_id=lid, provider_metrics=metrics)),
                attempts=0, refused=0, next_at=0, lost_at=None, events=stream, shrunk=False,
            )
            del self.active[lid]
        for lid, pending in list(self.pending_completes.items()):
            self.retry_complete(lid, pending)

    def tick(self):
        if not self.version:
            self.reload()
        metrics = merge_config(self.runner.router.metrics(), self.quota)
        self.deliver(metrics)
        streams, partials = {}, {}
        for lid, (_, directory, _) in self.active.items():
            secrets = getattr(self.sessions[lid][1], "lease_secrets", None)
            with secrets.draft.lock if secrets else contextlib.nullcontext():
                streams[lid], text = events.recent(directory), secrets.draft.text if secrets else ""
            if self.live_text and text and (text := secrets.progress(text, PARTIAL_TEXT_LIMIT)):
                partials[lid] = text
        for lid, pending in self.pending_completes.items():
            streams.setdefault(lid, pending.get("events") or [])
        held = [*self.active, *self.pending_completes]
        root = self.runner.state.root
        health = dict(worker_metrics(root), failure_streak=self.failures)
        policy = check_worker_storage_policy("git_checkout", disk_free_pct=health["disk_free_pct"])
        leases = root / "leases"
        if leases.is_dir():
            for path in leases.iterdir():
                if path.name in self.active or path.name in self.pending_completes or path.is_symlink() or not path.is_dir():
                    continue
                age = max(0, time.time() - path.stat().st_mtime)
                if check_worker_storage_policy("scratch_tmp", age_seconds=age)["evict"]:
                    host.remove_tree(path)
        if not self.active:
            for path in (root / "repos").glob("*/*/*"):
                age = max(0, time.time() - path.stat().st_mtime)
                if check_worker_storage_policy("git_checkout", age_seconds=age)["evict"]:
                    host.remove_tree(path)
        payload = {
            **self.capabilities, **self.report(self.runner), "active_workspaces": len(self.active),
            "health": health, "lease_ids": held, "streams": streams, "provider_metrics": metrics,
        }
        if partials:
            payload["partials"] = bound_partials(partials)
        if self.updater:
            try:
                payload.update(self.updater.inventory())
            except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError):
                payload["healthy"] = False
        if self.update_result:
            payload["update_result"] = self.update_result
        hb = self.api(self.prefix + "heartbeat", bound_worker_payload(payload))
        self.licensed_until = time.monotonic() + hb["ttl"]
        self.update_result = None
        self.live_text = hb.get("partials") is True
        self.check_in = None if hb.get("draining") else hb.get("check_in")
        for lid, pending in self.pending_completes.items():
            # Core accepts a finished result after its lease expired, and answers 409 when the job moved on.
            if lid in hb["lease_ids"]:
                pending["lost_at"] = None
            elif pending["lost_at"] is None:
                pending["lost_at"] = time.monotonic()
        for lid, (future, _, cancel) in list(self.active.items()):
            if future.done():
                continue  # deliver() reports it next, even when its lease is gone
            if lid in hb["lease_ids"]:
                self.checkpoint(lid, streams[lid])
                continue
            cancel.set()
            self.sessions.pop(lid, None)
            del self.active[lid]
        if hb.get("draining"):
            directive = hb.get("pending_update")
            if directive and not self.active and not self.pending_completes and self.updater:
                try:
                    self.updater.apply(directive)
                    self.update_result = dict(id=directive["id"], status="applied")
                except Exception:
                    self.update_result = dict(id=directive["id"], status="failed", error="Installation failed")
            return hb["ttl"]
        if hb["config_version"] != self.version:
            if self.active or self.pending_completes:
                return hb["ttl"]
            self.reload()
        if self.failures and self.failures == health["failure_streak"] and not self.active and not self.pending_completes:
            self.failures -= 1
        if not self.failures and policy["allowed"] and not hb["paused"] and self.args.execute:
            while len(self.active) < self.runner.config.max_jobs:
                claim = self.api(self.prefix + "claim", {})
                job = claim["task"]
                if not job:
                    break
                lid = claim["lease_id"]
                runner = self.job_runner(job)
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

    def post_complete(self, payload):
        """Send one completion attempt so a failure cannot stall the poll loop."""
        query = self.query.replace("?", "&", 1)
        return self.api(self.prefix + "complete", payload)

    def drop_pending_complete(self, lid):
        self.pending_completes.pop(lid, None)
        self.sessions.pop(lid, None)

    def retry_complete(self, lid, pending):
        """Post one completion without blocking the poll loop. Retry later on failure."""
        if time.monotonic() < pending.get("next_at", 0):
            return
        pending["attempts"] += 1
        try:
            self.post_complete(pending["payload"])
        except HTTPError as exc:
            if is_auth_rejected(exc.code):
                raise
            if exc.code == 409:
                self.drop_pending_complete(lid)
                return
            if exc.code != 402 and (exc.code < 500 and exc.code not in (408, 429)):
                self.refuse_complete(lid, pending)
                return
            self.defer_complete(lid, pending)  # Core is busy, or the license needs attention
            return
        except OSError:
            self.defer_complete(lid, pending)
            return
        self.drop_pending_complete(lid)

    def refuse_complete(self, lid, pending):
        """Core refused this payload. Send less of it, and give up only when that fails too."""
        pending["refused"] += 1
        if not pending["shrunk"]:
            pending.update(payload=shrink_complete_payload(pending["payload"]), shrunk=True, refused=0, next_at=0)
        elif pending["refused"] >= COMPLETE_RETRIES:
            logging.warning("Dropping refused completion for lease %s after %s attempts", lid, pending["attempts"])
            self.drop_pending_complete(lid)
        else:
            self.defer_complete(lid, pending)

    def defer_complete(self, lid, pending):
        """Keep the result while Core lists the lease. Dropping it would run the whole task again."""
        if pending["lost_at"] is not None and time.monotonic() - pending["lost_at"] >= COMPLETE_RETRY_WINDOW_S:
            logging.warning("Dropping undelivered completion for lease %s after %s attempts", lid, pending["attempts"])
            self.drop_pending_complete(lid)
            return
        pending["next_at"] = time.monotonic() + retry_wait(pending["attempts"], base=self.args.poll_interval, cap=RETRY_CAP_S)

    def checkpoint(self, lid, stream, result=None):
        job, runner = self.sessions[lid]
        if not result and time.monotonic() < job.get("next_sync", 0):
            return
        try:
            sha = job.get("git_ref") or (runner.resolve_ref() if runner.has_git() else None)
            diff = (result or {}).get("patch", "")
            tree = getattr(runner, "active_tree", None)
            if tree and tree.exists():
                diff = _git(tree, "diff", "--no-ext-diff", "--no-textconv", sha).decode(errors="replace")
            summary = bound_text(job["prompt"][:2048] + "\n" + "\n".join(
                str(e.get("summary", "")) for e in stream[-8:])[-4096:], CHECKPOINT_TEXT_LIMIT)
            self.api("state/checkpoints", dict(scope_id=scope_id(job), lease_id=lid,
                     task_state=(result or {}).get("status", "running"), context_summary=summary,
                     workspace={"git_ref": sha} if sha else {}, session={"worker": self.name, "task_id": job["id"]},
                     diff=bound_text(diff, CHECKPOINT_DIFF_LIMIT)))
            job["next_sync"] = time.monotonic() + 30
        except (OSError, ValueError, GitError):
            logging.warning("Checkpoint sync failed for %s", job["id"])
