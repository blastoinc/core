"""Optional execution-worker sync. Network delays stay off provider threads."""

import json
import logging
import os
import re
import threading
import time
import urllib.request
from contextlib import contextmanager
from dataclasses import asdict
from socket import gethostname
from urllib.parse import parse_qs, parse_qsl, unquote, urlsplit

from . import USER_AGENT, environment, idp, tenants
from .auth import mfa_header, session_cookie
from .browser import Refused
from .connections import SecretStore, make_redactor, redact
from .events import event_sink
from .trust import CAPABILITIES as TRUST
from .fleet import collect_worker_telemetry, detect_worker_capabilities, select_worker
from .human import answer, append, now
from .i18n import t
from .remote_desktop import INFO
from .sources import digest
from .component_updates import Busy, READ, WRITE
from .system_context import BASE, ORG_ID, ContextError, SystemContextStore, failure, sync_scope
from .ui import artifacts, control, snapshot


def component_request(updates, fleet, method, path, body, headers, base):
    from .fleet import Conflict
    auth = headers.get("Authorization", "")
    fleet.authorize(auth, headers.get("Cookie", ""), headers.get("Cf-Access-Jwt-Assertion", ""),
                    method, path, mfa_header(headers))
    if method != "GET" and not auth.startswith("Bearer ") and headers.get("Origin") != base.rstrip("/"):
        return 403, {}
    endpoint = path.removeprefix("/api/")
    if endpoint not in (READ if method == "GET" else WRITE if method == "POST" else ()):
        return 404, {}
    try:
        result = updates.handle(method, endpoint, body)
        if endpoint in ("health", "status"):
            result["capabilities"] = INFO["capabilities"] + result["capabilities"] + ["trust_guardrails"]
            result["trust_guardrails"] = TRUST
        return 200, result
    except Busy as exc:
        raise Conflict() from exc


def system_context_route(root, method, path, query, data, *, caller, current, auth, role, audit, received, lang,
                         multi_user=False):
    action = unquote(path[len(BASE):].removeprefix("/"))

    def error(code, status):
        return status, failure(code, t("context_" + code, lang)), ""

    try:
        sync = method == "POST" and action == "sync"
        peer = None
        if not caller:
            if sync and auth.startswith("Bearer "):
                peer = SystemContextStore(root).peer(auth[7:])
            if not peer:
                return error("unauthorized", 401)
        actor = "peer:" + peer if peer else current
        service = caller is not None and caller.kind == "service"
        if sync and (peer or service):
            scope = sync_scope(data)
            if peer and scope != "user" and data.get("org_id") != ORG_ID:
                return error("forbidden", 403)
            if scope != "global":
                if "user_ref" in data:
                    try:
                        current = tenants.validate_user_id(data["user_ref"])
                    except ValueError:
                        return error("user_required", 400)
                elif peer or current != "owner":
                    return error("user_required", 400)
        store = SystemContextStore(root, current=current, core_role=role, actor=actor,
                                   audit=lambda verb, ids: audit(actor, verb, ids), received=received)
        result = store.request(method, action, data, dict(parse_qsl(query, keep_blank_values=True)),
                               lang=lang, defer=True, peer=bool(peer), service=service)
        if method == "GET" and not action:
            result["multi_user"] = multi_user
        return result
    except ContextError as exc:
        return error(exc.code, exc.status)
    except LookupError:
        return error("not_found", 404)
    except (TypeError, ValueError):
        return error("invalid_request", 400)
    except OSError:
        return error("storage_error", 500)


def fetch_node_secrets(api, job, *, with_providers=False):
    """Resolve credentials against the claim, never a worker-supplied project."""
    lease = {"task_id": job["id"], "lease_id": job["lease_id"]}
    response = api("nodes/secrets", lease)
    return response if with_providers else response["env"]


def browser_api(fleet, sessions, method, url, data, auth, base, cookies="", assertion="", origin=None, mfa="", user_id="",
                app_session=""):
    """Serve /api/browser/sessions* without holding the fleet lock, because browsers can be slow.

    Return a status and a JSON object, or an iterator of frames for a server-sent event stream.
    """
    path, _, query = url.partition("?")
    params = dict(parse_qsl(query))
    match = re.fullmatch(r"/api/browser/sessions(?:/([\w-]+)(?:/(control|action|stream))?)?", path)
    key, verb = match.groups() if match else (None, None)
    token = params.get("view_token", "") if method == "GET" and verb == "stream" else ""
    viewer = sessions.viewer(key, token) if not (auth or session_cookie(cookies) or assertion or user_id) else None
    if viewer:
        sessions = viewer
    else:
        token = ""
        current = fleet.authorize(auth, cookies, assertion, method, path, mfa, user_id, app_session)
        sessions = sessions.for_user(current)
        machine = auth.startswith("Bearer ") or app_session and not cookies and idp.client_caller(
            fleet.peek(), method, path, auth, app_session)
        if method != "GET" and not machine and origin != base.rstrip("/"):
            return 403, {}
    if not match:
        return 404, {}

    def place(loads, home):
        state, online = fleet.online(sessions.owner_user_id)
        if wanted := data.get("worker_id"):
            online = {name: node for name, node in online.items() if name == wanted}
        home = home or state.get("workspaces", {}).get(data.get("workspace_id"))
        return select_worker(online.values(), {"needs_browser": True}, loads, home)

    clean = make_redactor(SecretStore(fleet.root).values(sessions.owner_user_id), keys=False)
    try:
        match method, key and (verb or "session"):
            case "GET", None:
                filters = {k: params[k] for k in ("bot_id", "worker_id", "status") if k in params}
                result = {"sessions": sessions.list(**filters)}
            case "POST", None:
                result = sessions.create(data, place)
            case "GET", "session":
                result = sessions.get(key)
            case "DELETE", "session":
                result = sessions.close(key)
            case "POST", "control":
                result = sessions.control(key, data)
            case "POST", "action":
                if sessions.get(key)["worker_id"] not in fleet.online(sessions.owner_user_id)[1]:
                    raise Refused(409, "worker_unavailable")
                result = sessions.act(key, data)
            case "GET", "stream":
                result = sessions.frame(key, token)
                if params.get("format") == "sse":
                    return 200, map(clean, sessions.watch(key, token))
            case _:
                return 404, {}
    except Refused as exc:
        return exc.status, exc.body
    return 200, clean(result)


class ControlPlane:
    def __init__(self, runner):
        self.runner = runner
        config = runner.config.control_plane
        self.url = config["url"].rstrip("/") + "/api/sync/heartbeat"
        parts = urlsplit(self.url)
        if parts.scheme != "https" and not (
            parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError("control plane requires HTTPS")
        self.project = config["project"]
        self.token_env = config.get("token_env", "BLASTO_NODE_TOKEN")
        self.worker = config.get("worker") or digest(f"{gethostname()}:{runner.state.root}")[:16]
        self.offsets = {}
        self.ack = []
        self.retry_at = self.failures = 0

    def batch(self):
        events, offsets = [], {}
        state = snapshot(self.runner)
        for job in state["jobs"]:
            directory = self.runner.state.job_dir(job["task_id"])
            job.update(artifacts(directory, limit=32000))
            for key in ("patch_path", "report_path"):
                job.pop(key, None)
            path = directory / "events.jsonl"
            if path.exists():
                with path.open("rb") as log:
                    key = (job["task_id"], os.fstat(log.fileno()).st_ino)
                    log.seek(self.offsets.get(key, 0))
                    while len(events) < 100 and (line := log.readline()).endswith(b"\n"):
                        events.append(json.loads(line))
                        offsets[key] = log.tell()
        secrets = self.runner.local_secrets()
        running = state["counts"]["running"]
        return dict(project=self.project, worker=self.worker, heartbeat=now(),
                    # Kept out of state, which the control plane stores whenever it changes.
                    capabilities=detect_worker_capabilities(state["max_jobs"], running),
                    telemetry=collect_worker_telemetry(self.runner.repo, active_workspaces=running),
                    state=secrets.clean(state), events=redact(events, secrets.values), ack=self.ack), offsets

    def sync(self):
        if time.monotonic() < self.retry_at:
            return False
        try:
            payload, offsets = self.batch()
            req = urllib.request.Request(self.url, json.dumps(payload).encode(),
                                         {"Content-Type": "application/json", "User-Agent": USER_AGENT})
            if token := environment.sync_token(self.token_env):
                req.add_unredirected_header("Authorization", f"Bearer {token}")
            with urllib.request.urlopen(req, timeout=5) as response:
                result = json.load(response)
            self.ack = []
            for item in result.get("answers", []):
                job = self.runner.state.load(item["task_id"])
                if job and job.status == "needs_human" and (
                    not item.get("asked_at") or item["asked_at"] == job.human_question["asked_at"]
                ):
                    answer(self.runner.state, item["task_id"], item["answer"])
                if "id" in item:
                    self.ack.append(item["id"])
            for item in result.get("appends", []):
                task_id = item["task_id"]
                try:
                    append(self.runner.state, task_id, item["text"], item["id"])
                except ValueError as exc:  # it started before the text arrived; show that
                    directory = self.runner.state.job_dir(task_id)
                    if directory.is_dir():
                        event_sink(directory, task_id, None, self.runner.local_secrets().values)(
                            "error", f"Instructions not added, {exc}: {item['text']}"
                        )
                self.ack.append(item["id"])
            for command in result.get("commands", []):
                control(self.runner, command["action"], command.get("max_jobs"))
                if "id" in command:
                    self.ack.append(command["id"])
            for item in result.get("tasks", []):
                try:
                    self.runner.state.control(item["task_id"], item["action"])
                except ValueError as exc:  # e.g. it finished first, or this is a redelivery
                    logging.warning("Ignored task command: %s", exc)
                if "id" in item:
                    self.ack.append(item["id"])
            self.offsets.update(offsets)
            self.failures = 0
            return True
        except Exception:  # malformed responses and transport errors must never stop workers
            logging.warning("Control plane sync failed, backing off")
            self.failures += 1
            self.retry_at = time.monotonic() + min(300, 2 ** min(self.failures, 9))
            return False


@contextmanager
def syncing(runner):
    if not runner.config.control_plane:
        yield
        return
    client = ControlPlane(runner)
    stop = threading.Event()

    def loop():
        while not stop.wait(1):
            client.sync()

    client.sync()
    thread = threading.Thread(target=loop, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=6)
        if not thread.is_alive():
            client.sync()


def storage_request(state, root, method, path, data):
    from .storage import Storage
    from .contract import metadata
    from .storage_policy import WORKER_STORAGE_RULES

    if method == "GET" and path == "/api/storage/policy":
        return dict(metadata(), policy=WORKER_STORAGE_RULES)

    config = state.get("storage", {})
    nodes, secrets = state.get("nodes"), state.get("file_secrets", {})
    if method == "GET" and path == "/api/storage/config":
        return Storage(root, config, nodes, secrets).status()
    if (method, path) in (("PUT", "/api/storage/config"), ("POST", "/api/storage/test")):
        storage = Storage(root, data.get("config", data or config), nodes, secrets)
        storage.test()
        if method == "PUT":
            state["storage"] = storage.config
        return storage.status()
    return 404, {}, ""


def vcs_request(state, store, project, method, path, data, owner_user_id="owner"):
    """Resolve project-owned product bindings before selecting a credential."""
    from . import vcs

    bindings = state.setdefault("vcs_bindings", {}).setdefault(project["id"], {})
    if path == "providers" and method == "GET":
        return dict(
            providers=vcs.PROVIDERS, products=vcs.PRODUCTS, api_version="2026-12",
            capabilities=dict(
                vcs_providers=vcs.PROVIDERS, actions=True, pulls=True, reviews=True,
                merge_management=True, cross_product_bindings=True,
            ),
        )
    product = data.get("product")
    if product is not None and product not in vcs.PRODUCTS:
        raise ValueError("Invalid product")
    if path == "bindings":
        if method == "GET":
            return bindings
        if not product or method not in ("POST", "DELETE"):
            raise ValueError("Invalid binding")
        if method == "DELETE":
            bindings.pop(product, None)
            return bindings
    target = (vcs.repository(data["repo"], data.get("provider"))
              if "repo" in data else bindings[product])
    if project["repos"] and target["repo"] not in project["repos"]:
        raise ValueError("Outside project")
    if path == "bindings":
        bindings[product] = target
        return bindings
    provider = target["provider"]
    account = store.vcs(project["id"], provider, data.get("account_id"), owner_user_id)
    if not account:
        raise ValueError("Missing connection")
    token = account["env"][provider.upper() + "_TOKEN"]
    result = vcs.execute(provider, target["repo"], token, method, path, data)
    return redact(result, store.values(owner_user_id), keys=False)


def workspace_request(manager, method, url, data, owner_user_id="owner"):
    parts = urlsplit(url)
    path = parts.path.split("/")[3:]
    manager.sweep()
    data = {**data, "owner_user_id": owner_user_id}
    if not path:
        if method == "GET":
            query = parse_qs(parts.query)
            filters = {k: query[k][0] for k in ("worker_id", "project_id", "status") if k in query}
            return 200, {"workspaces": [asdict(w) for w in manager.list(owner_user_id=owner_user_id, **filters)]}
        if method == "POST":
            return 200, asdict(manager.create(**data))
    try:
        match method, path:
            case "GET", [key]:
                return 200, asdict(manager.get(key, owner_user_id))
            case "DELETE", [key]:
                manager.destroy(key, owner_user_id)
                return 200, {"ok": True}
            case "POST", [key, "exec"]:
                return 200, manager.exec(key, **data)
            case "POST", [key, "reset"]:
                operation = manager.snapshot if data.get("snapshot") else manager.reset
                return 200, asdict(operation(key, owner_user_id=owner_user_id))
    except KeyError:
        pass
    return 404, {}


def remote_worker():
    """Explicit, foreground control of a single operator-selected session."""
    import argparse
    from urllib.parse import urlencode
    from .fleet import request_json
    from .i18n import t
    from .remote_worker import Display
    from .secrets_vault import unseal

    parser = argparse.ArgumentParser(description="Blasto remote display")
    parser.add_argument("url")
    parser.add_argument("session")
    parser.add_argument("--worker", default="default")
    parser.add_argument("--workspace", default="default")
    parser.add_argument("--desktop", action="store_true", help="Allow control of the local desktop")
    args = parser.parse_args()
    parts = urlsplit(args.url)
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1")):
        parser.error("HTTPS required")
    if not args.session.replace("-", "").isalnum():
        parser.error("Invalid session")
    base = args.url.rstrip("/") + "/api/remote-sessions/" + args.session
    token = environment.api_token()
    if not token:
        parser.error(t("display_token_required"))

    def call(route="", body=None):
        url = base + route + "?" + urlencode({"workspace": args.workspace})
        return request_json(url, token, body, "GET" if body is None else "POST")

    display = Display(args.desktop)
    try:
        while True:
            start = time.monotonic()
            session = call()["session"]
            if session["worker"] != args.worker:
                parser.error("Session assigned to a different worker")
            display.select(session)
            if session.get("display_pending"):
                for command in call("/pending", {"worker": args.worker, "display_only": True})["commands"]:
                    if command["type"] == "fill":
                        if command["expires_at"] > time.time() * 1000:
                            values = unseal(os.environ["BLASTO_WORKER_KEY"], command["sealed"], args.session)
                            display.fill(command, values)
                    elif command["type"] != "webauthn":
                        display.input(command)
            if windows := display.changed_windows():
                call("/windows", windows)
            call("/frame", display.frame(session))
            time.sleep(max(0, 1 / session["fps"] - (time.monotonic() - start)))
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        if getattr(exc, "code", None) != 404:
            raise SystemExit("Remote display stopped. Check permissions, session and worker configuration.") from None
    finally:
        display.close()


if __name__ == "__main__":
    remote_worker()
