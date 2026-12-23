"""Local dashboard. Only expose it to trusted clients."""

import json
import logging
import threading
import os
import re
import time
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, auth, core_safety, human, presets, reviews, safety_bundles, signup, trust
from .redaction import scrub
from .i18n import format_date, format_time, normalize_language, render, resolve_language, t
from .browser import BrowserSessions
from .connections import OAUTH_REASON, SecretStore, redact
from .daemon import license_routes
from .events import recent
from .component_updates import API, ComponentUpdates
from .contract import metadata
from .fleet import Conflict, Denied, Fleet, LocalJob, current_user, user_language, versioned
from .rbac import Refused
from .system_context import BASE, failure
from .updater import SelfUpdater
from .workspaces import WorkspaceManager


def format_quota_reset(iso_str, now=None, lang="en"):
    try:
        reset = datetime.fromisoformat(iso_str)
    except (TypeError, ValueError):
        return iso_str or ""
    reset = reset.replace(tzinfo=reset.tzinfo or timezone.utc)
    now = now or datetime.now(timezone.utc)
    seconds = (reset - now.replace(tzinfo=now.tzinfo or timezone.utc)).total_seconds()
    if seconds <= 0:
        return t("reset_due", lang)
    minutes = int(seconds // 60)
    hours = minutes // 60
    left = f"{hours // 24}d {hours % 24}h" if hours >= 24 else f"{hours}h {minutes % 60}m"
    when = f"{format_date(reset, lang, 'month_day')}, {format_time(reset, lang)}"
    return t("reset", lang, left=left, when=when)


def control(runner, action, max_jobs=None):
    root = runner.state.root
    stop, paused = root / "STOP", root / "PAUSED"
    if action == "pause":
        root.mkdir(parents=True, exist_ok=True)
        paused.touch()
        stop.touch()
    elif action == "resume":
        stop.unlink(missing_ok=True)
        paused.unlink(missing_ok=True)
    elif action == "max_jobs" and type(max_jobs) is int and max_jobs > 0:
        runner.config.max_jobs = max_jobs
    else:
        raise ValueError("invalid action")


def snapshot(runner, exclude=()):
    jobs = runner.state.all()
    visible = [j for j in jobs if j.task_id not in exclude]
    counts = Counter(j.status for j in visible)
    active = Counter(j.provider for j in jobs if j.status == "running")
    providers = {}
    for name, provider in runner.config.providers.items():
        until = runner.router.states[name].unavailable_until
        path = runner.state.root / "cooldowns" / f"{name}.json"
        cooldown = max(0, until - time.monotonic())
        if path.exists():
            cooldown = max(cooldown, json.loads(path.read_text())["until"] - time.time())
        providers[name] = {
            "active": active[name],
            "max_concurrency": provider.max_concurrency,
            "cooldown_s": round(cooldown, 1),
        }
    metrics = runner.router.metrics()
    for n, m in metrics.items():
        attempts = [(i, a) for j in jobs for i, a in enumerate(j.attempts) if a["provider"] == n]
        if len(attempts) > m["completed"] + m["failed"]:
            ok = sum(a["outcome"] == "ok" for _, a in attempts)
            m.update(
                completed=ok,
                failed=len(attempts) - ok,
                fallbacks=sum(i > 0 for i, _ in attempts),
                rate_limits=sum(a["outcome"] in ("rate_limited", "quota_exceeded") for _, a in attempts),
                avg_duration_s=sum(a["duration_s"] for _, a in attempts) / len(attempts),
            )
        m.update(active_jobs=active[n], cooldown_remaining_s=providers[n]["cooldown_s"])
    return {
        "capabilities": ["system_context"],
        "provider_metrics": metrics,
        "version": __version__,
        "providers": providers,
        "max_jobs": runner.config.max_jobs,
        "paused": (runner.state.root / "STOP").exists(),
        "jobs": [asdict(j) for j in visible],
        "counts": {key: counts[key] for key in (
            "waiting", "running", "review", "needs_human", "blocked", "paused", "stopped")},
    }


def artifacts(directory, limit=-1):
    result = {}
    for key, file in (("patch", "change.patch"), ("report", "report.md"), ("tasks", "tasks.json")):
        path = directory / file
        if path.is_file():
            with path.open(encoding="utf-8", errors="replace") as source:
                result[key] = source.read(limit)
    return result


def server(runner, host="127.0.0.1", port=8765, lease_ttl=120, browser_driver=None, workspace_dispatch=None):
    from .control_plane import browser_api, component_request, workspace_request  # imports this module

    license_request = license_routes(runner.state.root, runner.license)
    fleet = Fleet(runner.state.root, lease_ttl)
    bundles = safety_bundles.Bundles(runner.state.root)
    sessions = BrowserSessions(runner.state.root, browser_driver)
    workspaces = WorkspaceManager(runner.state.root / "workspaces", workspace_dispatch)

    def stop_for_restart():
        httpd.restarting = True
        httpd.shutdown()

    components = ComponentUpdates(runner.state.root)
    updates = SelfUpdater(runner.state.root / "updated", stop_for_restart)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # the live inspector polls frequently

        def parse_request(self):
            if not super().parse_request():
                return False
            self.verified_body = None
            key = core_safety.required_key()
            if key is None:
                return True
            tokens = self.headers.get_all("X-Core-Safety-Attestation", [])
            lengths = self.headers.get_all("Content-Length", ["0"])
            if (key and len(tokens) == 1 and "Transfer-Encoding" not in self.headers
                    and len(lengths) == 1 and re.fullmatch(r"[0-9]{1,8}", lengths[0])):
                size = int(lengths[0])
                if size <= 16000000:
                    body = self.rfile.read(size)
                    if len(body) == size and core_safety.verify(key, tokens[0], self.command, self.path, body):
                        self.verified_body = body
                        return True
            self.close_connection = True
            self.send(dict(ok=False, api_version="v1", code="safety_attestation_required",
                           error=t("safety_attestation_required", self.language(unauthenticated=True))), code=403)
            return False

        def read_body(self, size):
            return self.verified_body if self.verified_body is not None else self.rfile.read(size)

        def language(self, *, public=False, unauthenticated=False):
            cookie = re.search(r"(?:^|;\s*)blasto_language=([^;]+)", self.headers.get("Cookie", ""))
            browser = normalize_language(cookie[1] if cookie else None)
            if unauthenticated:
                return resolve_language(browser, self.headers.get("Accept-Language"))
            workspace = normalize_language(user_language(fleet.peek(), getattr(self, "current", "owner")))
            preferred = (browser or workspace) if public else (workspace or browser)
            return resolve_language(preferred, self.headers.get("Accept-Language"))

        def local(self):
            return (os.getenv("BLASTO_LOCAL_MODE") == "true" and
                    re.fullmatch(r"(?:127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)(?::[0-9]+)?",
                                 self.headers.get("Host", "").lower()))

        def local_origin(self):
            origin = self.headers.get("Origin", "")
            if self.local() and re.fullmatch(
                    r"https?://(?:127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)(?::[0-9]+)?", origin):
                return origin

        def send(self, body, mime="application/json", code=200, cookie=""):
            if (code >= 400 and code != 402
                    and self.path.startswith(("/api/storage/", "/api/health/", "/api/state/checkpoints", "/api/workers/"))
                    and body.get("code") != "safety_attestation_required"):
                body = dict(metadata(), ok=False, error=body.get("error") or t("rejected", self.language()))
            if re.match(r"/api/(workers|capabilities|browser/[^?]*)(\?|$)", self.path):
                body = versioned(body, code)
            data = (body if isinstance(body, str) else json.dumps(body)).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if self.path.partition("?")[0] in signup.WAITLIST:
                self.waitlist_headers()
            elif origin := self.local_origin():
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Credentials", "true")
                self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Blasto-User-Id, X-Blasto-MFA, X-Foreman-MFA")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE")
            if cookie:
                if self.local() and not (os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL", "")).lower().startswith("https:"):
                    cookie = cookie.replace("; Secure", "")
                self.send_header("Set-Cookie", cookie)
                if cookie.startswith(auth.SESSION_COOKIE + "=;"):
                    self.send_header("Set-Cookie", cookie.replace(auth.SESSION_COOKIE + "=", "foreman=", 1))
            if code == 302:
                self.send_header("Location", body)
                self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(data)

        def stream(self, messages):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                for message in messages:
                    self.wfile.write(f"data: {message}\n\n".encode())
                    self.wfile.flush()
            except OSError:
                pass  # the client left

        def update(self, path, cookies):
            """Handled outside the fleet lock because GitHub may be slow to answer."""
            fleet.authorize(self.headers.get("Authorization", ""), cookies,
                            self.headers.get("Cf-Access-Jwt-Assertion", ""),
                            self.command, path, auth.mfa_header(self.headers))
            match self.command, path:
                case "GET", "/api/update/check":
                    self.send(updates.check("refresh" in self.path.partition("?")[2], self.language()))
                case "GET", "/api/update/status":
                    self.send(updates.status(self.language()) | API)
                case "POST", "/api/update":
                    if not updates.start():
                        raise Conflict()
                    self.send(updates.status(self.language()))
                case _:
                    self.send({}, code=404)

        def route(self, data=None):
            path = self.path.split("?")[0]
            worker_action = re.fullmatch(r"/api/nodes/(?:register|[\w.-]+/(?:claim|heartbeat|complete))", path)
            if (self.command != "GET" or worker_action) and path not in (
                    "/auth/setup", "/auth/login", "/auth/logout", "/api/license/activate", "/api/license/redeem",
                    "/api/auth/sso/backchannel-logout"):
                state = license_request("CHECK", path, {})
                if not state["valid"]:
                    self.send(state, code=402)
                    return True
            cookies = self.headers.get("Cookie", "")
            if self.command != "GET" and cookies and not self.local_origin() and self.headers.get("Sec-Fetch-Site") == "cross-site":
                if path.startswith(("/api/trust/", "/api/v1/schedules", safety_bundles.BASE)):
                    self.send(dict(ok=False, api_version="v1", error=t("trust_forbidden", self.language()),
                                   code="forbidden"), code=403)
                else:
                    self.send(failure("forbidden", "Invalid origin") if path.startswith(BASE) else {}, code=403)
                return True
            base = os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL")
            if base:
                # Browsers serialize origins with a lowercase host and no default port.
                base = base.rstrip("/").lower()
                base = base.removesuffix(":443" if base.startswith("https://") else ":80")
            else:
                base = "http://" + self.headers.get("Host", "")
            try:
                origin = base if self.local_origin() else self.headers.get("Origin")
                uid = self.headers.get("X-Blasto-User-Id", "")
                if "X-Blasto-User-Id" in self.headers and not uid:
                    uid = None  # distinguish an invalid empty header from an omitted argument
                self.current = "owner"
                authorization = self.headers.get("Authorization", "")
                assertion = self.headers.get("Cf-Access-Jwt-Assertion", "")
                if not path.startswith("/api/help/") and (
                        authorization.startswith("Bearer ") or auth.session_cookie(cookies).startswith("sso.")):
                    caller = fleet.identify(fleet.peek(), authorization, cookies, assertion)
                    self.current = current_user(caller, uid)
                # These dispatchers live outside Fleet.handle. Apply identical RBAC, origin and policy gates.
                from urllib.parse import parse_qsl
                params = dict(parse_qsl(self.path.partition("?")[2]))
                command = trust.control(path, self.command, data or {}, params)
                if command and (path.startswith(("/api/workspaces/", "/api/browser/", "/api/recovery/"))
                                or path in ("/api/update", "/api/updates/rollback")
                                or path == "/api/updates/rollout" and not any(
                                    k in data for k in ("scope", "worker_ids", "force", "dry_run"))):
                    caller = fleet.identify(fleet.peek(), authorization, cookies, assertion)
                    current = fleet.authorize(authorization, cookies, assertion, self.command, path,
                                              auth.mfa_header(self.headers), uid)
                    origin = self.headers.get("Origin")
                    if not authorization.startswith("Bearer ") and (origin != base if path != "/api/update" else (origin is not None and origin != base)):
                        raise trust.Reject("forbidden")
                    bound = caller.user.get("token_surface") if caller.kind == "token" else None
                    if bound:
                        raise trust.Reject("carplay_forbidden")
                    source = trust.surface(bound, self.headers.get("X-Blasto-Surface"),
                                           params.get("surface"), data.get("surface"))
                    bot = None
                    if command["action"] == "browser.action":
                        from .browser import Refused as BrowserRefused
                        try:
                            bot = sessions.for_user(current).get(path.split("/")[4]).get("bot_id")
                        except BrowserRefused as exc:
                            self.send(exc.body, code=exc.status)
                            return True
                    fleet.policy_transaction(current, source, lambda p: p.gate(command, session_bot=bot))
                    if path.endswith("/exec"):
                        data = {k: v for k, v in data.items() if k in command["payload"]["body"]}
                worker_rollout = path == "/api/updates/rollout" and any(
                    key in (data or {}) for key in ("scope", "worker_ids", "force", "dry_run"))
                if (path in ("/api/health", "/api/status", "/api/updates/components", "/api/updates/rollback")
                        or path.startswith("/api/recovery/") or path == "/api/updates/rollout" and not worker_rollout):
                    code, result = component_request(components, fleet, self.command, path, data, self.headers, base)
                    self.send(result, code=code)
                    return True
                if path.startswith("/api/license/"):
                    fleet.authorize(authorization, cookies, assertion, self.command, path, auth.mfa_header(self.headers))
                    if self.command != "GET" and not authorization.startswith("Bearer ") and origin != base:
                        self.send({}, code=403)
                        return True
                    state = license_request(self.command, path, data)
                    self.send(state or {}, code=200 if state else 404)
                    return True
                if path == "/api/update" or path.startswith("/api/update/"):
                    self.update(path, cookies)
                    return True
                if path.startswith("/api/browser/"):
                    code, body = browser_api(
                        fleet, sessions, self.command, self.path, data or {}, authorization,
                        base, cookies, assertion, origin,
                        auth.mfa_header(self.headers), uid,
                    )
                    if isinstance(body, dict):
                        self.send(body, code=code)
                    else:
                        self.stream(json.dumps(versioned(frame)) for frame in body)
                    return True
                if path.startswith(safety_bundles.BASE):
                    fleet.authorize(authorization, cookies, assertion, self.command, path, auth.mfa_header(self.headers), uid)
                    if self.command != "GET":
                        if not authorization.startswith("Bearer ") and origin != base:
                            raise trust.Reject("forbidden")
                        caller = fleet.identify(fleet.peek(), authorization, cookies, assertion)
                        if (caller.kind == "token" and caller.user.get("token_surface")
                                or trust.surface(self.headers.get("X-Blasto-Surface"), params.get("surface"),
                                                 (data or {}).get("surface")) == "carplay"):
                            raise trust.Reject("carplay_forbidden")
                    action = path.removeprefix(safety_bundles.BASE)
                    if self.command == "POST" and action == "import":
                        try:
                            bundles.install(data)
                        except ValueError:
                            self.send(dict(ok=False, api_version="v1", code="invalid_bundle",
                                           error=t("safety_invalid_bundle", self.language())), code=400)
                            return True
                    elif self.command == "POST" and action == "sync":
                        bundles.sync()
                    elif self.command != "GET" or action != "status":
                        raise trust.Reject("not_found")
                    self.send(bundles.status())
                    return True
                if path == "/api/workspaces" or path.startswith("/api/workspaces/"):
                    current = fleet.authorize(
                        authorization, cookies, assertion, self.command, path, auth.mfa_header(self.headers), uid,
                    )
                    if self.command != "GET" and not authorization.startswith("Bearer ") and origin != base:
                        self.send({}, code=403)
                        return True
                    code, body = workspace_request(workspaces, self.command, self.path, data or {}, current)
                    if command and path.endswith("/exec"):
                        body = scrub(body)
                        fleet.policy_transaction(current, source, lambda p: p.audit(
                            "workspace.exec", "completed" if code == 200 else "failed", command,
                            outputs=body, risk="high_risk"))
                    self.send(body, code=code)
                    return True
                lang = self.language(public=True) if path in ("/auth/setup", "/api/auth/password") else None
                if path.startswith("/api/help/"):
                    lang = resolve_language(header=self.headers.get("Accept-Language"))
                elif path.startswith(("/api/connectors/", "/api/trust/", "/api/v1/schedules")) or path == "/api/connections/providers":
                    lang = self.language()
                result = fleet.handle(
                    self.command,
                    self.path,
                    data or {},
                    authorization,
                    base, cookies, assertion, origin,
                    auth.mfa_header(self.headers),
                    uid,
                    lang=lang, surface=self.headers.get("X-Blasto-Surface", ""),
                )
                if path in ("/", "/security"):
                    page = DASHBOARD_TEMPLATE if result == "dashboard" else LOGIN_TEMPLATE.replace("__MODE__", result)
                    lang = self.language(public=result not in ("dashboard", "settings"))
                    self.send(render(page, lang), "text/html")
                    return True
                if isinstance(result, tuple):
                    code, body, cookie = result
                    if isinstance(body, dict) and body.get("code") == "sso_error":
                        body["error"] = t("sso_error", self.language())
                    if code == 400 and path.startswith("/api/connections/oauth/") and isinstance(body, dict) and "error" in body:
                        key = "oauth_reason" if body["error"] == OAUTH_REASON else "connect_failed"
                        body = dict(body, error=t(key, self.language()))
                    self.send(body, code=code, cookie=cookie)
                    return True
                if isinstance(result, LocalJob):
                    record = runner.state.load(result.task_id)
                    if not record or record.status == "deleted":
                        return False
                    directory = runner.state.job_dir(record.task_id)
                    job = reviews.present(asdict(record), "default", result.reviews, runner.state)
                    detail = dict(job, **artifacts(directory), events=recent(directory))
                    result = redact(detail, SecretStore(runner.state.root).values(self.current), keys=False)
                if path == "/api/preferences" and self.command == "GET":
                    result = {"preferred_language": self.language()}
                if path == "/api/state" and result:
                    # Like the detail endpoint, prefer fleet results for duplicate IDs.
                    pid = result["project"]
                    exclude = {j["task_id"] for j in result["jobs"]} if pid == "default" else ()
                    local = snapshot(runner, exclude)
                    local["project"] = pid
                    local["preferred_language"] = self.language()
                    if pid == "default" and self.current == "owner":
                        local["jobs"] = [
                            reviews.present(j, pid, result["reviews"], runner.state) for j in local["jobs"]
                        ]
                    else:
                        local["jobs"] = []
                        local["counts"] = dict.fromkeys(local["counts"], 0)
                    if self.current != "owner":
                        local.update(providers={}, provider_metrics={})
                    local["jobs"].extend(result["jobs"])
                    local["provider_metrics"].update(result["provider_metrics"])
                    for j in result["jobs"]:
                        local["counts"][j["status"]] = local["counts"].get(j["status"], 0) + 1
                    result = redact(dict(local, nodes=result["nodes"], api_version=result["api_version"],
                                         capabilities=[*result["capabilities"], *API["capabilities"]]), SecretStore(runner.state.root).values(self.current), keys=False)
                if result is None:
                    return False
                self.send(result, "text/csv" if path == "/api/trust/audit/export" and isinstance(result, str)
                          else "application/json")
            except trust.Reject as exc:
                code, body, _ = exc.response(self.language())
                self.send(body, code=code)
            except Denied:
                if path.startswith(safety_bundles.BASE):
                    self.send(dict(ok=False, api_version="v1", code="unauthorized", error=t("rejected", self.language())), code=401)
                else:
                    self.send({}, code=401)
            except Refused as exc:
                if path.startswith(("/api/trust/", "/api/v1/schedules", safety_bundles.BASE)):
                    exc.body.update(ok=False, api_version="v1", code="forbidden", error=t("trust_forbidden", self.language()))
                self.send(exc.body, code=exc.code)
            except Conflict:
                self.send({}, code=409)
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                if path.startswith(("/api/trust/", "/api/v1/schedules", safety_bundles.BASE)):
                    self.send(dict(ok=False, api_version="v1", error=t("trust_invalid_request", self.language()),
                                   code="invalid_request"), code=400)
                    return True
                key = "invalid_language" if path == "/api/preferences" else (
                    "storage_unavailable" if path.startswith("/api/storage/") else "invalid_request")
                self.send({"error": t(key, self.language())}, code=400)
            return True

        def do_GET(self):
            if self.route():
                return
            path = self.path.split("?")[0]
            if path == "/api/events":
                def ticks():
                    while True:
                        yield "update"
                        time.sleep(1)

                return self.stream(ticks())
            self.send_error(404)

        def waitlist_headers(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def do_OPTIONS(self):
            if self.path.partition("?")[0] not in signup.WAITLIST:
                if self.local_origin():
                    return self.send({})
                return self.send_error(404)
            self.send_response(204)
            self.waitlist_headers()
            self.end_headers()

        def do_POST(self):
            path = self.path.partition("?")[0]
            public = self.command == "POST" and path in signup.WAITLIST
            try:
                size = int(self.headers.get("Content-Length", 0))
                if (path in ("/auth/setup", "/api/auth/password") and 0 < size <= 65536
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    from urllib.parse import parse_qsl
                    return self.route(dict(parse_qsl(self.read_body(size).decode(), keep_blank_values=True)))
                if (self.path == "/api/auth/sso/backchannel-logout" and 0 < size <= 16384
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    from urllib.parse import parse_qs
                    form = parse_qs(self.read_body(size).decode())
                    return self.route({"logout_token": form["logout_token"][0] if form.get("logout_token") else ""})
                if not 0 <= size <= 16000000 or (
                    size and self.headers.get_content_type() != "application/json"
                ):
                    raise ValueError("expected JSON")
                data = json.loads(self.read_body(size) or b"{}")
                if not isinstance(data, dict):
                    raise TypeError("expected an object")
                if public:
                    status, body = signup.waitlist(data, resolve_language(header=self.headers.get("Accept-Language")))
                    return self.send(body, code=status)
                if self.route(data):
                    return
                if self.command != "POST":
                    return self.send_error(404)
                path = self.path.partition("?")[0]
                if path == "/api/control" and data.get("action") in ("pause", "resume"):
                    control(runner, data["action"])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/answer", path):
                    human.answer(runner.state, match[1], data.get("answer"), lang=self.language())
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/(pause|resume|stop|delete)", path):
                    runner.state.control(match[1], match[2])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/append", path):
                    human.append(runner.state, match[1], data.get("text"), lang=self.language())
                else:
                    return self.send_error(404)
                self.send({"ok": True})
            except human.NotQueued as exc:
                self.send({"error": str(exc)}, code=409)
            except (TypeError, ValueError) as exc:
                if self.path.startswith(("/api/trust/", "/api/v1/schedules", safety_bundles.BASE)):
                    return self.send(dict(ok=False, api_version="v1", error=t("trust_invalid_request", self.language()),
                                          code="invalid_request"), code=400)
                if public:
                    status, body = signup.waitlist({}, resolve_language(header=self.headers.get("Accept-Language")))
                    return self.send(body, code=status)

                if self.path.startswith("/api/updates/"):
                    return self.send({"ok": False, "api_version": "1", "error": {
                        "code": "invalid_request", "message": t("invalid_body", self.language())}}, code=400)
                lang = self.language()
                detail = str(exc) if lang == "en" or self.path.endswith(("/answer", "/append")) else t("invalid_request", lang)
                self.send(failure("invalid_request", t("expected_object", lang)) if self.path.startswith(BASE) else {"error": detail}, code=400)

        do_PUT = do_PATCH = do_DELETE = do_POST

    httpd = ThreadingHTTPServer((host, port), Handler)
    serve_requests = httpd.serve_forever

    def serve_forever(poll_interval=0.5):
        stopped = threading.Event()

        def scheduler():
            while not stopped.is_set():
                try:
                    fleet.tick_schedules(lambda: license_request("CHECK", "/api/tasks/submit", {})["valid"])
                except Exception:
                    logging.exception("Core scheduler tick failed")
                stopped.wait(5)

        def sync_bundles():
            # Keep network waits off the task scheduler and fleet lock.
            while not stopped.is_set():
                try:
                    bundles.sync(scheduled=True)
                except Exception:
                    logging.warning("Core safety bundle storage unavailable")
                stopped.wait(5)

        if bundles.feeds:
            threading.Thread(target=sync_bundles, daemon=True).start()
        thread = threading.Thread(target=scheduler, daemon=True)
        thread.start()
        try:
            serve_requests(poll_interval)
        finally:
            stopped.set()
            thread.join()

    httpd.serve_forever = serve_forever
    httpd.restarting = False
    if os.getenv("BLASTO_DATABASE"):
        threading.Thread(target=fleet.setup_database, daemon=True).start()
    return httpd


LOGIN_TEMPLATE = r"""<!doctype html><html lang="__LANG__" dir="ltr" data-mode="__MODE__"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>[[blasto_core]]</title>
<style>
:root{color-scheme:light dark}body{max-width:460px;margin:6vh auto;padding:0 20px;font:16px/1.5 system-ui}
h1{margin:.25em 0}small,code{opacity:.8}code,output{overflow-wrap:anywhere}
label,output,code{display:block;margin:.8em 0}input:not([type=checkbox]),button{display:block;box-sizing:border-box;width:100%;padding:.7em;border:1px solid #8888;border-radius:8px;font:inherit}
button{background:#315ac6;color:white;cursor:pointer;margin:1em 0;font-weight:600}button:disabled{opacity:.5}
section{margin:1.5em 0;border-top:1px solid #8886}a{color:LinkText}#message{position:sticky;top:0;background:Canvas}
[hidden]{display:none!important}
</style><body>
<strong>[[blasto_core]]</strong>
<select id="language" aria-label="[[language]]"><option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select><h1 id="title"></h1><p role="status" id="message"></p>
<a hidden href="/#settings" id="back">[[dashboard_settings]]</a>
<a hidden id="ssoSign">[[sso_sign]]</a>
<button hidden id="emergency">[[sso_emergency]]</button>
<form id="account" method="post">
<label hidden id="emergencyKey">[[sso_recovery]]<input id="recoveryKey" type="password" autocomplete="off"></label>
<label>[[username]]<input id="username" autocomplete="username" required pattern=".*\S.*"></label>
<label hidden id="signupAddress">[[recovery_email_optional]]<input type="email" autocomplete="email" id="ownerEmail"></label>
<label hidden id="inviteField">[[signup_code]]<input id="inviteCode" autocomplete="off"></label>
<label hidden id="old">[[current_password]]<input type="password" id="current" autocomplete="current-password"></label>
<label><span id="passwordLabel">[[password]]</span><input id="password" type="password" required autocomplete="new-password"></label>
<label hidden id="upgrade">[[existing_api_token]]<input type="password" id="setupToken" autocomplete="off"></label>
<div id="options" hidden>
<section><label><input type="checkbox" id="gh"> [[enable_github_sign_in]]</label>
<div id="github" hidden>[[github_oauth_app_callback_url]]<code id="callback"></code>
<label>[[client_id]]<input id="client"></label>
<label>[[client_secret]] <small id="masked"></small><input id="secret" type="password" autocomplete="off"></label>
<label>[[allowed_github_username]]<input id="user"></label></div></section>
<section><label><input type="checkbox" id="cf"> [[enable_cloudflare_access]]</label>
<div id="access" hidden><label>[[team_domain]]<input id="domain" placeholder="[[team_cloudflareaccess_com]]"></label>
<label>[[aud_tag]]<input id="aud"></label><label>[[allowed_email]]<input type="email" id="email"></label></div></section>
</div>
<button id="submit"></button></form>
<details hidden id="waitlist"><summary>[[signup_toggle]]</summary>
<form id="waitForm">
<label>[[signup_name]]<input name="name" autocomplete="name" required></label>
<label>[[email]]<input name="email" type="email" autocomplete="email" required></label>
<label>[[signup_company]]<input name="company" autocomplete="organization"></label>
<label>[[signup_use]]<input name="use_case"></label>
<button>[[signup_send]]</button></form>
<p role="status" id="waitStatus"></p>
<a href="https://blasto.dev/#waitlist">[[signup_link]]</a></details>
<details hidden id="recovery"><summary>[[forgot_password_or_verify_email]]</summary>
<label>[[email]]<input id="recoveryEmail" type="email" autocomplete="email"></label>
<button id="forgot">[[send_reset_code]]</button> <button id="verifyRequest">[[send_verification_code]]</button>
<label>[[one_time_code]]<input id="code" autocomplete="one-time-code"></label>
<button id="confirmEmail">[[verify_email]]</button>
<label>[[new_password_for_reset]]<input id="replacement" type="password" autocomplete="new-password"></label>
<button id="resetPassword">[[reset_password]]</button></details>
<a hidden id="signin" href="/auth/github/login">[[sign_in_with_github]]</a>
<div id="security" hidden>
<section><h2>[[sso_title]]</h2>
<button hidden id="linkSso">[[sso_link]]</button> <button hidden id="logoutSso">[[sso_logout]]</button>
<form id="ssoConfig" hidden>
<label><input type="checkbox" id="sso_broker_enabled"> [[sso_enabled]]</label>
<label>[[client_id]]<input id="client_id"></label>
<label>[[client_secret]]<input type="password" autocomplete="off" id="client_secret"></label>
<label>[[sso_org]]<input id="org_id"></label>
<label>[[sso_instance]]<input id="instance_id"></label>
<fieldset id="ssoProviders"><legend>[[sso_providers]]</legend></fieldset>
<label>[[sso_custom]]<input id="customProviders"></label>
<label>[[sso_domains]]<input id="domains"></label>
<label>[[sso_matching]] <select id="matching"><option value="strict_link_only">[[sso_strict]]</option><option value="verified_email">[[sso_auto]]</option></select></label>
<label>[[sso_provision]] <select id="provisioning"><option value="invited_only">[[sso_invited]]</option><option value="jit">[[sso_jit]]</option></select></label>
<label>[[sso_role]] <select id="default_role"><option value="viewer">[[sso_viewer]]</option><option value="member">[[sso_member]]</option><option value="admin">[[sso_admin]]</option></select></label>
<label><input type="checkbox" id="require_mfa"> [[sso_require]]</label>
<label><input type="checkbox" id="sso_only"> [[sso_only]]</label>
<label>[[sso_recovery]]<input type="password" autocomplete="off" id="break_glass"></label>
<label>[[sso_policy]]<textarea rows="8" id="advancedPolicy"></textarea></label>
<label>[[sso_apps]]<textarea rows="5" autocomplete="off" id="ssoApps"></textarea></label>
<button>[[sso_save]]</button></form></section><form id="providers" method="post"><button>[[save_sign_in_options]]</button></form>
<section><h2>[[programmatic_api_token]]</h2>[[for_cli_clients_and_automation]]
<button id="rotate">[[generate_token]]</button><button hidden id="revoke">[[revoke_token]]</button><output id="issued"></output></section></div>
<script>
const messages=__MESSAGES__, locale='__LOCALE__'
function t(key,vars={}){
  return (messages[key]??key).replace(/\{\{(\w+)\}\}/g,(_,name)=>vars[name])
}
const language=document.getElementById('language')
language.value=document.documentElement.lang
language.onchange=async()=>{
  const preferred_language=language.value
  language.disabled=true
  try{
    if(!document.documentElement.dataset.mode||document.documentElement.dataset.mode==='settings'){
      const response=await fetch('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preferred_language})})
      if(!response.ok)throw Error(t('invalid_request'))
    }
    document.cookie='blasto_language='+preferred_language+'; Path=/; Max-Age=31536000; SameSite=Lax'
    location.reload()
  }catch{
    language.disabled=false
    language.value=document.documentElement.lang
    document.getElementById('error')?.replaceChildren(t('invalid_request'))
    document.getElementById('message')?.replaceChildren(t('invalid_request'))
  }
}
const $=id=>document.getElementById(id), mode=document.documentElement.dataset.mode
const settings=mode==='settings', setup=mode==='setup'||mode==='protected'
$('title').textContent=settings?t('auth_security'):setup?t('set_up_blasto'):t('sign_in')
$('submit').textContent=settings?t('update_username_and_password'):setup?t('create_owner'):t('sign_in')
$('signin').hidden=mode!=='github'
$('upgrade').hidden=!($('setupToken').required=mode==='protected')
$('old').hidden=!($('current').required=settings)
if(settings)$('passwordLabel').textContent=t('new_password')
if(!settings&&!setup)$('password').autocomplete='current-password'
$('callback').textContent=location.origin+'/auth/github/callback'
$('options').hidden=!settings&&!setup
function toggle(){
  for(const [id,flag] of [['github','gh'],['access','cf']]){
    const off=!$(flag).checked
    $(id).hidden=off
    for(const input of $(id).querySelectorAll('input')){
      input.disabled=off
      input.required=!off&&(input.id!=='secret'||!$('masked').textContent)
    }
  }
}
$('gh').onchange=$('cf').onchange=toggle
toggle()
function options(){
  return {github:$('gh').checked?{id:$('client').value,secret:$('secret').value,user:$('user').value}:null,
    access:$('cf').checked?{domain:$('domain').value,aud:$('aud').value,email:$('email').value}:null}
}
async function request(path,data){
  $('message').textContent=''
  const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  if(!res.ok&&(path==='/auth/setup'||path==='/api/v1/waitlist')){
    const result=await res.clone().json().catch(()=>({}))
    if(path==='/api/v1/waitlist')throw Error(t(res.status===400?'signup_fields':'signup_unavailable'))
    if(result.error==='INVITE_REQUIRED')throw Error(t('signup_required'))
    if(result.error?.startsWith('INVITE_'))throw Error(t('signup_invalid'))
    if(res.status>=500)throw Error(t('signup_unavailable'))
  }
  if(res.status===403&&(await res.json().catch(()=>({}))).mfa)throw Error(t('verify_with_two_factor_authentication_on'))
  if(!res.ok)throw Error(({401:t('check_your_credentials_or_sign'),403:t('check_the_current_password_and'),409:t('settings_changed_reload_the_page')})[res.status]||t('check_the_fields_and_try'))
  return res.json()
}
function action(element,fn){
  element[element.tagName==='FORM'?'onsubmit':'onclick']=async e=>{
    e.preventDefault()
    const button=e.submitter||element
    button.disabled=true
    try{await fn()}catch(err){$('message').textContent=err.message}
    finally{button.disabled=false}
  }
}
const ssoPath='/api/auth/sso/', configPath='/api/admin/sso/config'
const langParam='ui_locales='+document.documentElement.lang
const ssoStatus=new URLSearchParams(location.search).get('sso')
if(ssoStatus==='error')$('message').textContent=t('sso_error')
if(!settings&&!setup)request(ssoPath+'providers').then(c=>{
  if(!c.sso_broker_enabled)return
  $('ssoSign').hidden=false
  $('ssoSign').href=ssoPath+'start?'+langParam
  if(ssoStatus==='silent')location.replace($('ssoSign').href+'&prompt=none')
  if(c.sso_only){
    $('account').hidden=true
    $('emergency').hidden=false
    $('emergency').onclick=()=>{$('account').hidden=$('emergencyKey').hidden=false}
  }
}).catch(()=>{})
if(settings){
  const fields=['client_id','instance_id','org_id','matching','provisioning','default_role']
  const flags=['sso_broker_enabled','require_mfa','sso_only']
  const names=Object.keys(messages).filter(k=>k.startsWith('sso_provider_')).map(k=>k.slice('sso_provider_'.length))
  const split=id=>$(id).value.split(',').map(v=>v.trim().toLowerCase()).filter(Boolean)
  const buttons=enabled=>{$('linkSso').hidden=$('logoutSso').hidden=!enabled}
  request(configPath).then(c=>{
    buttons(c.sso_broker_enabled)
    for(const key of fields)$(key).value=c[key]
    for(const key of flags)$(key).checked=c[key]
    for(const name of names){
      const label=document.createElement('label'),box=document.createElement('input')
      box.type='checkbox'
      box.value=name
      box.checked=c.providers.includes(box.value)
      label.append(box,' '+t('sso_provider_'+name))
      $('ssoProviders').append(label)
    }
    $('customProviders').value=c.providers.filter(v=>!names.includes(v)).join(', ')
    $('domains').value=c.domains.join(', ')
    const {provider_domains,members,group_role_mapping,native_redirects}=c
    $('advancedPolicy').value=JSON.stringify({provider_domains,members,group_role_mapping,native_redirects},null,2)
    $('ssoConfig').hidden=false
  }).catch(()=>{$('message').textContent=t('sso_error')})
  action($('ssoConfig'),async()=>{
    try{
      const data=JSON.parse($('advancedPolicy').value)
      for(const key of [...fields,'client_secret','break_glass'])data[key]=$(key).value
      for(const key of flags)data[key]=$(key).checked
      data.domains=split('domains')
      data.providers=[...$('ssoProviders').querySelectorAll('input:checked')].map(v=>v.value).concat(split('customProviders'))
      if($('ssoApps').value.trim())data.connections=JSON.parse($('ssoApps').value)
      const res=await fetch(configPath,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      if(!res.ok)throw Error()
      buttons(data.sso_broker_enabled)
      $('client_secret').value=$('break_glass').value=$('ssoApps').value=''
      $('message').textContent=t('sso_saved')
    }catch{throw Error(t('sso_error'))}
  })
  action($('linkSso'),async()=>location.assign((await request(ssoPath+'link/confirm?'+langParam,{})).url))
  action($('logoutSso'),async()=>location.assign((await request(ssoPath+'logout',{})).logout_url))
}
$('signupAddress').hidden=!setup
$('inviteField').hidden=$('waitlist').hidden=!setup
$('inviteCode').required=setup
action($('waitForm'),async()=>{
  const form=$('waitForm'), status=$('waitStatus')
  status.textContent=''
  try{
    await request('/api/v1/waitlist',{...Object.fromEntries(new FormData(form)),language:document.documentElement.lang,source:'core'})
    form.reset()
    status.textContent=t('signup_sent')
  }catch(err){status.textContent=err instanceof TypeError?t('signup_unavailable'):err.message}
})
if(settings)request('/api/email/status').then(s=>{$('signupAddress').hidden=!!s.email})
$('recovery').hidden=setup
for(const [id,path] of [['forgot','forgot-password'],['verifyRequest','verify-email/request']]){
  action($(id),async()=>{
    await request('/api/auth/'+path,{email:$('recoveryEmail').value})
    $('message').textContent=t('if_eligible_check_your_email_for')
  })
}
action($('confirmEmail'),async()=>{
  await request('/api/auth/verify-email/confirm',{token:$('code').value.trim()})
  $('message').textContent=t('email_verified')
  $('code').value=''
})
action($('resetPassword'),async()=>{
  await request('/api/auth/reset-password',{token:$('code').value.trim(),password:$('replacement').value})
  location.replace('/')
})
action($('account'),async()=>{
  const data={username:$('username').value,password:$('password').value}
  if($('recoveryKey').value)data.break_glass=$('recoveryKey').value
  if(settings)Object.assign(data,{current:$('current').value,email:$('ownerEmail').value})
  if(setup)Object.assign(data,options(),{invite_code:$('inviteCode').value,setup_token:$('setupToken').value,email:$('ownerEmail').value})
  await request(settings?'/api/auth/password':setup?'/auth/setup':'/auth/login',data)
  location.replace(settings?'/#settings':'/'+location.search+location.hash)
})
function tokenStatus(active){
  $('rotate').textContent=active?t('rotate_token'):t('generate_token')
  $('revoke').hidden=!active
}
if(settings){
  $('back').hidden=false
  $('providers').prepend($('options'))
  request('/api/auth/settings').then(({username,github,access,token})=>{
    $('username').value=username
    $('gh').checked=!!github
    if(github){
      $('client').value=github.id
      $('user').value=github.user
      $('masked').textContent=t('saved_leave_blank_to_keep')
    }
    $('cf').checked=!!access
    if(access)for(const key of ['domain','aud','email'])$(key).value=access[key]
    toggle()
    tokenStatus(token)
    $('security').hidden=false
  }).catch(err=>$('message').textContent=err.message)
  action($('providers'),async()=>{await request('/api/auth/providers',options());location.reload()})
  for(const id of ['rotate','revoke'])action($(id),async()=>{
    const {token}=await request('/api/auth/token',{revoke:id==='revoke'})
    tokenStatus(!!token)
    $('issued').textContent=token?t('copy_now_shown_only_once')+token:t('revoked')
  })
}
</script></body></html>
"""

DASHBOARD_TEMPLATE = r"""<!doctype html>
<html lang="__LANG__" dir="ltr"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>[[blasto_core]]</title>
<style>
:root{color-scheme:light;--bg:#f7f6f2;--card:#fffefa;--ink:#302d29;--muted:#716e68;--line:#dedbd4;--accent:#ad4828;--blue:#315d99;--good:#10734f;--bad:#bc3438}
:root.dark{color-scheme:dark;--bg:#1f1e1d;--card:#282725;--ink:#eeeae3;--muted:#b2aba1;--line:#45413d;--accent:#f29a75;--blue:#a0cafa;--good:#70dbab;--bad:#ff9393}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--bg);font:15px/1.55 system-ui;overflow-wrap:anywhere}
header,nav,article,aside,dialog{background:var(--card);color:inherit;border:1px solid var(--line);padding:18px;border-radius:14px;min-width:0}
header,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header{border-radius:0;padding:12px 3vw}strong{font-size:19px;margin-right:auto}
button,input,select,textarea{background:var(--card);color:inherit;border:1px solid var(--line);padding:9px 13px;border-radius:9px;font:inherit;max-width:100%}
button,summary{cursor:pointer}button:hover,.selected{color:var(--accent);border-color:var(--accent)}.primary{background:#ac4628;color:white;border-color:transparent}.primary:hover{color:white;filter:brightness(1.13)}
#send{min-width:132px}#send:disabled{cursor:default;filter:none;background:var(--line);color:var(--muted)}
#send[aria-busy=true]{cursor:progress;background:#ac4628;color:white}
#send[aria-busy=true]::before{content:"";display:inline-block;width:.8em;height:.8em;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;margin-right:7px;vertical-align:-.12em}
@media(prefers-reduced-motion:no-preference){#send[aria-busy=true]::before{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(1turn)}}}
#queueStatus{font-weight:600}
textarea{width:100%;min-height:115px;resize:vertical}small,summary{color:var(--muted)}h2{font-size:19px;margin:0 0 12px}h3{font-size:16px}
.layout{display:grid;grid-template-columns:210px minmax(0,1fr);gap:22px;max-width:1520px;margin:24px auto;padding:0 3vw}
nav{align-self:start;padding:10px;position:sticky;top:12px}nav button,aside button{display:block;width:100%;text-align:left;margin-bottom:4px;border-color:transparent}
#jobs button{font-weight:600}#jobs small,#title small{display:block;font-size:13px;font-weight:400}
main{display:grid;grid-template-columns:minmax(190px,29%) minmax(0,1fr);gap:14px}article,aside{margin-bottom:14px}
pre,code{background:var(--bg);white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border-radius:9px;font:13px/1.6 monospace}
pre{max-height:52vh;overflow:auto}details{padding:7px 0;border-bottom:1px solid var(--line)}.plus,[data-status=review]{color:var(--good)}.minus,#error,[data-status=blocked]{color:var(--bad)}
.hunk,[data-status=needs_human],#thinking{color:var(--accent)}.badge{font-size:12px;border-radius:20px;padding:3px 9px;background:var(--bg)}
#thinking{animation:pulse 1.5s infinite alternate}@keyframes pulse{to{opacity:.4}}
dialog{width:min(540px,94vw)}dialog::backdrop{background:#14110d88}.track{height:7px;border-radius:12px;background:var(--line);overflow:hidden;margin:6px 0 12px}
.fill{height:100%;border-radius:inherit;transition:width .35s}.quota{display:block;font-size:22px;margin-top:14px}
#metrics,#nodes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
#metrics article,#nodes article{margin:0}.badge{font-weight:600;border:1px solid var(--line)}
#metrics p{margin:14px 0 6px}button,select,input:not([type=checkbox]){min-height:44px}
#helpPanel{width:min(760px,95vw);background:var(--bg);max-height:90vh}
#helpPanel .row{margin-bottom:14px}#helpSearch{flex:1;min-width:160px}
#helpList,#helpLog{max-height:36vh;overflow:auto;margin:12px 0}
#helpList button{display:block;width:100%;text-align:left;margin-bottom:6px;font-weight:600}
#helpList small{display:block;font-weight:400}
#helpPanel p{white-space:pre-wrap;margin:8px 0}
#helpLog article{padding:10px 14px;margin:6px 0 6px 0}
#helpLog .question{margin-left:12%;border-left:3px solid var(--accent)}
#helpLog button{border-radius:24px;font-size:13px;margin:3px;color:var(--accent)}
dialog form,dialog label{display:grid;gap:10px}dialog input{width:100%}
#browserDialog{width:min(1000px,94vw)}#browserFrame{display:block;width:100%;border:1px solid var(--line)}
.caution{border-left:4px solid var(--accent);background:var(--bg);padding:14px;border-radius:8px}
#vault h2{margin:0 auto 0 0}#vaultFilters{margin:16px 0}#connectionSearch{flex:3 1 260px}#category{flex:1 1 180px}
#accounts>div{padding:14px 0;border-top:1px solid var(--line)}
#accounts .identity{flex:1 1 320px;min-width:0}#accounts small{display:block;margin:4px 0 8px}
#accounts button{min-height:36px;padding:6px 10px}#accounts code{font-size:12px}
#connectionForm h2,#connectionForm h3,#connectionForm p{margin:0}
#connectionForm label{gap:4px}#connectionForm .row{display:flex}
#connectionForm input[type=checkbox]{width:auto}#connectionForm .row:last-child{justify-content:flex-end}
#credentials{display:grid;gap:10px}#credentials textarea{min-height:60px;-webkit-text-security:disc}
#repoSettings{margin-bottom:14px}#repoSettings label{min-width:0}
.head h2{margin:0 auto 0 0}.rows{margin:12px 0}.rows>div{padding:14px 0;border-top:1px solid var(--line)}
.rows .identity{flex:1 1 320px;min-width:0}.rows small{display:block;margin:4px 0}.rows button{min-height:36px;padding:6px 10px}
.fields h2,.fields h3,.fields p{margin:0}.fields label{gap:4px}.fields .row{display:flex}.fields input[type=checkbox]{width:auto}
.fields .row:last-child{justify-content:flex-end}#mfaPolicy{display:grid;gap:12px}

.preset{padding:8px 0;border-bottom:1px solid var(--line)}.preset span{flex:1;min-width:0}.preset small{display:block}.preset pre{width:100%}
#projects{max-width:220px}#settings code{padding:4px}a{color:var(--accent)}button:disabled{opacity:.5;cursor:default}
#pullRequest:not(:empty){border-left:3px solid var(--line);padding-left:12px;margin:12px 0}
#pullRequest p{margin:5px 0}#pullRequest input{flex:1;min-width:150px}
#pullRequest .row:not(:first-child){margin-top:8px}[data-status=open]{color:var(--good)}[data-status=closed]{color:var(--muted)}
[data-status=merged]{color:#7742ac}.dark [data-status=merged]{color:#cba4ff}
#submit .row+.row{margin-top:10px}
@media(max-width:760px){#metrics,#nodes{grid-template-columns:minmax(0,1fr)}}
#menu,[hidden]{display:none!important}#error{padding:0 3vw}#quick{border-left:4px solid var(--accent)}#quick button{float:right}
@media(max-width:850px){.layout{display:block}#menu{display:block!important}nav{display:none;position:fixed;top:68px;left:10px;z-index:2;box-shadow:0 20px 60px #0003}nav.open{display:block}}
@media(max-width:620px){main{display:block}aside{max-height:240px;overflow:auto}header{gap:5px}strong{font-size:16px}button{padding:8px}#version{display:none}}
.icon{width:17px;height:17px;flex:none;vertical-align:-3px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#inbox{padding:0 18px 14px}#inbox button,#reviewActions button{display:inline-flex;align-items:center;justify-content:center;gap:7px;font-weight:550}
#reviewTabs{gap:2px;flex-wrap:nowrap}#reviewTabs button{border:0;border-bottom:3px solid transparent;border-radius:0;padding:16px 13px;color:var(--muted)}
#reviewTabs [aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
#reviewTabs [aria-pressed=true] .badge{background:var(--accent);border-color:var(--accent);color:var(--card)}
#approveAll{margin:6px 0 6px auto;color:var(--accent)}#reviewFilters{border-top:1px solid var(--line);padding-top:14px}
#reviewFilters select{flex:1 1 140px;min-width:0}#reviewFilters label{flex:3 1 200px;position:relative}
#reviewFilters .icon{position:absolute;left:13px;top:14px;color:var(--muted)}#search{padding-left:38px;width:100%}
#batch{padding-top:14px}#batch strong{font-size:15px}#reviewActions{gap:7px}#reviewActions button{padding:7px 11px}
#reviewActions .approve{background:var(--good);color:var(--card);border-color:transparent}
button:disabled{opacity:.55;cursor:default}
#reviewNotice{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);width:max-content;max-width:94vw;z-index:1;
  margin:0;background:var(--ink);color:var(--card);box-shadow:0 4px 18px #0002;border-radius:12px;padding:12px 18px}
#undo{margin-left:12px;background:transparent;color:inherit;padding:0;min-height:30px;border:0;text-decoration:underline}
.reviewing{grid-template-columns:minmax(276px,35%) minmax(0,1fr);align-items:start}
.reviewing aside{padding:0;overflow:hidden;max-height:none}.reviewing #jobs{max-height:72vh;overflow:auto}
#selection,.reviewRow{display:flex;align-items:center;gap:10px;padding:12px 15px}
#selection{justify-content:space-between;font-size:14px}#selection label{display:flex;align-items:center;gap:10px;cursor:pointer}
.reviewing input[type=checkbox]{margin:0;accent-color:var(--accent);width:17px;height:17px;flex:none;cursor:pointer}
.reviewRow{border-top:1px solid var(--line);align-items:start;padding-block:0}
.reviewRow input[type=checkbox]{margin-top:16px}.reviewRow button{padding:12px 0;margin:0;min-width:0;border:0;background:none}
.reviewRow:has([aria-current=true]){box-shadow:inset 3px 0 var(--accent);background:color-mix(in srgb,var(--accent) 7%,var(--card))}
.reviewRow b{font-size:14px}.reviewRow [aria-current=true] b{color:var(--accent)}
.reviewRow small{margin-left:auto}.snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:14px;margin:3px 0}
.tags{display:flex;flex-wrap:wrap;gap:5px 8px;align-items:center;font-size:12px;color:var(--muted);margin-top:8px}
.tags .icon{width:14px;height:14px}.tag{border-radius:5px;padding:1px 7px;color:var(--tag);background:color-mix(in srgb,var(--tag) 10%,var(--card));font-weight:600}
.reviewing #title{margin:0 auto 0 0}.reviewing #promptText{background:none;padding:0;font:inherit;max-height:22vh}
#shortcuts{display:block;padding:9px 15px;border-top:1px solid var(--line)}
#single{margin-bottom:16px}#reviewStatus[data-status=cleared]{color:var(--good)}
.reviewing #artifact{border-top:1px solid var(--line)}.reviewing #artifact:empty{display:none}
#emptyReview{text-align:center;padding:48px 16px}#emptyReview p{margin:0;color:var(--muted)}
#reviewDialog h2,#reviewDialog p{margin:0}#reviewDialog form{gap:16px}#reviewDialog .row{justify-content:flex-end}
#choices{max-height:35vh;overflow:auto}#choices .row{padding:6px 0;border-top:1px solid var(--line)}
#choices span{margin-right:auto;flex:1}#choices button{min-height:36px;padding:5px 10px}
@media(max-width:720px){
  .reviewing{display:block}.reviewing #jobs{max-height:35vh}#inbox{padding:0 12px 12px}
  #reviewTabs{width:100%;justify-content:space-between}#reviewTabs button{padding:13px 5px;font-size:14px}
  #reviewTabs .icon,#shortcuts{display:none}#approveAll{width:100%;margin:0}#reviewFilters label{flex-basis:100%}
  #reviewFilters select{flex-basis:110px}#reviewActions button{padding:7px;font-size:14px}
}
</style>
<header><button id="menu" aria-label="[[menu]]">☰</button><strong>[[blasto_core]]</strong>
<select id="language" aria-label="[[language]]"><option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select>
<select id="projects" aria-label="[[project_switcher]]"><option disabled>[[project_switcher]]</option></select><span hidden id="github" class="row"></span>
<button id="create">[[new_project]]</button><small id="version"></small><a hidden id="updateHint" class="badge" href="#settings"></a><button id="helpOpen">[[help_name]]</button><button id="theme">[[light_dark]]</button><button id="emergency">[[trust_pause]]</button><button id="resumeTrust" hidden>[[trust_resume]]</button><button class="primary" id="toggle">[[start]]</button></header>
<dialog id="helpPanel" aria-labelledby="helpHeading">
<div class="row"><strong id="helpHeading">[[help_name]]</strong><small id="helpVersion"></small><button id="helpClose">[[close]]</button></div>
<div class="row"><button id="helpBrowse">[[help_docs]]</button><button id="helpChat">[[help_chat]]</button></div>
<div id="helpReader">
<div class="row"><input type="search" id="helpSearch" placeholder="[[help_search]]" aria-label="[[help_search]]">
<select id="helpFilter" aria-label="[[help_all]]"></select></div>
<div id="helpList"></div><article hidden id="helpArticle" tabindex="-1"></article>
</div>
<div hidden id="helpConversation">
<small>[[help_notice]]</small><div id="helpLog" role="log"></div>
<form id="helpForm"><textarea id="helpQuestion" required maxlength="4000" placeholder="[[help_ask]]" aria-label="[[help_ask]]"></textarea>
<button class="primary" id="helpSend">[[help_send]]</button></form>
</div>
<div id="helpStatus" role="status"></div>
</dialog>

<div id="error" role="alert"></div>
<div class="layout"><nav id="nav">
<button class="selected">[[workers]]</button><button>[[needs_your_input]] <span class="badge" id="badge">0</span></button>
<button>[[ready_for_review]] <span class="badge" id="reviewBadge">0</span></button><button>[[ai_usage_load]]</button><button>[[machines]]</button><button>[[settings]]</button><button>[[schedules]]</button></nav>
<div>
<article hidden id="guide"><h2>[[setup_walkthrough]]</h2>
<p>[[check_each_step_as_you_review]]</p>
<ol id="guideSteps"></ol>
<p>[[database_recommendation]]</p>
<p><button class="primary" data-database="hyperdrive_mysql">[[hyperdrive_mysql_recommended]]</button> <button data-database="d1">[[d1]]</button></p>
<p>[[optional_remote_control_requires_a_trusted]]</p>
<a href="https://github.com/blastoinc/core/blob/main/docs/SETUP.md" target="_blank" rel="noopener">[[deployment_and_pairing_guide]]</a> ·
<a href="/security">[[verify_email_manage_sign_in]]</a>
<p>[[sso_guide]]</p>
<p>[[trust_walkthrough]]</p>
<p>[[schedule_guide]]</p>
<button id="guideMachines">[[add_a_machine]]</button> <button id="guideSettings">[[settings]]</button>
<button id="guideTest">[[send_test_email]]</button> <button id="guideRefresh">[[refresh]]</button>
<button id="guideDismiss">[[dismiss]]</button><p role="status" id="guideResult"></p></article>
<article id="quick"><button id="dismiss">[[dismiss]]</button><h2>[[quick_start]]</h2>
<ol><li>[[connect_github_in_settings_or]]</li>
<li>[[click_add_machine_in_machines]]</li>
<li>[[click_start_if_paused_and]]</li></ol></article>
<section id="submit"><article><h2>[[new_work]]</h2>
<textarea id="spec" placeholder="[[paste_markdown_a_spec_url]]"></textarea>
<div class="row"><label>[[depends_on]] <input id="dependsOn" list="taskIds" placeholder="[[task_ids_comma_separated]]" size="26"></label>
<datalist id="taskIds"></datalist>
<label><input type="checkbox" id="serial"> [[run_json_tasks_in_order]]</label></div>
<div class="row"><select aria-label="[[type_of_work]]" id="kind"><option value="code">[[code_change]]</option><option value="research">[[research_memo]]</option><option value="plan">[[plan]]</option></select>
<select aria-label="[[work_type_for_routing]]" id="workType"><option value="auto">[[detect_work_type]]</option><option value="ui_ux">[[ui_ux]]</option><option value="backend_code">[[backend_code]]</option><option value="quick_edit">[[quick_edit]]</option><option value="review_analysis">[[review_analysis]]</option><option value="chat">[[chat]]</option><option value="voice">[[voice]]</option></select>
<span class="row" id="workPick"><select id="taskProvider" aria-label="[[provider]]"></select>
<input id="taskModel" aria-label="[[model]]" list="taskModels" disabled><datalist id="taskModels"></datalist></span><small id="target">[[current_checkout]]</small><button id="send" class="primary" disabled>[[queue_work]]</button>
<span id="queueStatus" role="status"></span></div></article></section>
<section id="schedules" hidden>
<article><div class="row"><h2>[[schedules]]</h2><button class="primary" id="scheduleNew">[[schedule_new]]</button></div>
<form id="scheduleForm" hidden>
<div class="row"><label>[[name]] <input id="scheduleName" required></label><small id="scheduleProject"></small></div>
<label>[[schedule_prompt]]<textarea id="schedulePrompt" required></textarea></label>
<div class="row"><label>[[schedule_trigger]] <select id="scheduleKind">
<option value="interval">[[schedule_interval]]</option><option value="daily">[[schedule_daily]]</option>
<option value="event">[[schedule_event]]</option></select></label>
<label id="scheduleInterval">[[schedule_seconds]] <input type="number" min="60" step="any" id="scheduleSeconds" required></label>
<span class="row" id="scheduleDaily"><label>[[schedule_time]] <input type="time" id="scheduleTime" required></label>
<label>[[schedule_zone]] <input id="scheduleZone" required></label></span>
<label id="scheduleEvent">[[schedule_event_type]] <input id="scheduleType" required></label></div>
<p class="row"><button class="primary" id="scheduleSave">[[save_changes]]</button>
<button type="button" id="scheduleCancel">[[cancel]]</button><span role="alert" id="scheduleError"></span></p>
</form></article><div id="scheduleList" aria-live="polite"></div></section>
<article id="inbox" hidden>
<div class="row"><div class="row" id="reviewTabs" role="group" aria-label="[[review_status]]">
<button data-view="ready" data-icon="inbox" aria-pressed="true">[[ready]] <span class="badge" id="readyCount"></span></button>
<button data-view="cleared" data-icon="cleared" aria-pressed="false">[[cleared]] <span class="badge" id="clearedCount"></span></button>
<button data-view="trash" data-icon="trash" aria-pressed="false">[[trash]] <span class="badge" id="trashCount"></span></button>
</div><button id="approveAll" data-icon="checks" hidden><span></span></button></div>
<div class="row" id="reviewFilters">
<label data-icon="search"><input id="search" type="search" aria-label="[[search_work]]" placeholder="[[search_work_ids_or_repos]]"></label>
<select id="folderFilter" aria-label="[[filter_by_folder]]"></select><select id="labelFilter" aria-label="[[filter_by_label]]"></select>
<button id="resetFilters" hidden>[[reset_filters]]</button></div>
<div class="row" id="batch" hidden><strong id="batchCount"></strong><button id="deselect">[[deselect]]</button></div>
<p id="reviewNotice" role="status" hidden><span></span><button id="undo">[[undo]]</button></p></article>
<article id="emptyReview" hidden><h2></h2><p></p></article>
<section id="work"><main id="panes"><aside><h2 id="listTitle">[[workers]]</h2>
<div id="selection" hidden><label><input type="checkbox" id="selectAll"> [[select_all]]</label><small id="resultCount"></small></div>
<div id="jobs"></div><small id="shortcuts" hidden>[[j_k_to_navigate_x]]</small></aside>
<article><div class="row"><h2 id="title">[[select_a_job]]</h2><span class="badge" id="reviewStatus" hidden></span></div>
<small id="reviewMeta" hidden></small>
<small id="routing"></small>
<div class="row" id="actions"></div>
<div id="thinking" hidden>[[thinking]]</div><div id="pullRequest"></div><pre id="promptText"></pre>
<div id="single" hidden><div class="row" id="reviewActions">
<button data-action="approve" data-icon="check" class="approve" title="[[mark_as_cleared_in_this]]">[[approve]]</button>
<button data-action="reopen" data-icon="restore">[[reopen]]</button>
<button data-action="restore" data-icon="restore">[[restore]]</button>
<button data-action="move" data-icon="folder">[[move]]</button>
<button data-action="labels" data-icon="label">[[labels]]</button>
<button data-action="trash" data-icon="trash" class="minus">[[trash]]</button>
</div></div>
<form id="answerForm" hidden><p id="question"></p><div id="options"></div><input required placeholder="[[your_answer]]"><button>[[answer]]</button></form>
<form hidden id="appendForm"><textarea id="appendText" required aria-label="[[additional_instructions]]" placeholder="[[add_instructions_before_this_task]]"></textarea><button>[[append_to_task]]</button></form>
<h3 id="activityTitle">[[live_activity]]</h3><div id="activity"></div><div id="artifact"></div></article></main></section>
<section hidden id="review"><article><button id="pulls">[[inspect_pull_requests]]</button><div id="prs"></div></article></section>
<section hidden id="usage"><h2>[[ai_usage_load]]</h2><div id="metrics"></div></section>
<section hidden id="machines"><article class="row"><strong>[[worker_fleet]]</strong><button class="primary" id="join">[[add_machine]]</button>
<button id="addServer">[[server_add]]</button>
<button id="container">[[add_cloudflare_container_worker]]</button></article>
<article><div class="row"><h2>[[worker_auto_updates]]</h2>
<button id="workerCheck">[[check_updates]]</button><button id="workerRollout" class="primary">[[roll_out_now]]</button></div>
<form class="row" id="workerPolicy">
<label>[[mode]] <select id="workerMode"><option value="manual">[[manual]]</option><option value="auto">[[auto]]</option><option value="pinned">[[pinned]]</option></select></label>
<label>[[channel]] <select id="workerChannel"><option value="stable">[[stable]]</option><option value="beta">[[beta]]</option><option value="pinned">[[pinned]]</option></select></label>
<label>[[batch_size]] <input id="workerBatch" type="number" min="1" required></label>
<label><input id="workerRollback" type="checkbox"> [[auto_rollback]]</label>
<button>[[save_policy]]</button></form><div id="workerVersions"></div></article>
<p id="hint" role="status"></p><div id="nodes"></div><h2>[[browser_sessions]]</h2><div id="browsers"></div>
<h3>[[workspaces]]</h3><div id="workspaces"></div>
<article><h2>[[storage_recovery]]</h2><p id="storageStatus" role="status"></p>
<details id="storageOptions"><summary>[[configure_storage]]</summary>
<div class="row"><label>[[database]] <select id="database"><option value="hyperdrive_mysql">[[hyperdrive_mysql_recommended]]</option><option value="d1">[[d1]]</option>
<optgroup label="[[other_databases]]"><option value="durable_object">[[durable_object_standalone]]</option><option value="hyperdrive">[[hyperdrive]]</option></optgroup></select></label>
<label>[[objects]] <select id="objects"><option value="local">[[local]]</option><option value="r2">[[r2]]</option><option value="s3">[[s3]]</option><option value="azure_blob">[[azure_blob]]</option><option value="gcs">[[gcs]]</option></select></label></div>
<p>[[for_s3_or_standalone_r2_configure]]</p>
<div class="row"><label>[[endpoint]] <input id="endpoint"></label><label>[[bucket]] <input id="bucket"></label>
<label>[[region]] <input id="region"></label><label>[[prefix]] <input id="prefix"></label>
</div><div class="row"><label>[[azure_account]] <input id="azureAccount"></label><label>[[container]] <input id="containerName"></label>
<label>[[gcs_project]] <input id="project_id"></label></div>
<details><summary>[[azure_gcs_credential_variable_names_never]]</summary><div class="row">
<label>[[sas_token_env]] <input id="sas_token_env"></label>
<label>[[shared_key_env]] <input id="shared_key_env"></label>
<label>[[credential_env]] <input id="credential_env"></label>
<label>[[hmac_access_key_env]] <input id="hmac_access_key_env"></label>
<label>[[hmac_secret_env]] <input id="hmac_secret_env"></label>
<label>[[service_account_env]] <input id="service_account_env"></label>
</div></details><div class="row"><button id="testStorage">[[test]]</button><button id="saveStorage">[[save_storage]]</button></div></details>
<div id="storageRules"></div><h3>[[recent_recoveries]]</h3><div id="recoveries"></div></article></section>
<section hidden id="settings">
<article><h2>[[server_ai]]</h2>
<form class="row" id="workersAi">
<input required id="accountId" pattern="[A-Za-z0-9_\-]{1,128}" aria-label="[[server_account]]" placeholder="[[server_account]]">
<input required id="aiToken" type="password" autocomplete="off" aria-label="[[server_ai_token]]" placeholder="[[server_api_token]]">
<button>[[server_connect]]</button><span role="status" id="aiStatus"></span><button type="button" hidden id="aiDisconnect">[[server_disconnect]]</button></form>
<small>[[server_ai_help]]</small></article>
<article id="blastoHub">
<div class="row"><h2>[[hub_title]]</h2>
<button id="hubNew">[[hub_new]]</button></div>
<small>[[hub_brand]]</small>
<div id="hubAccounts"></div><p id="hubStatus" role="status"></p>
<input id="hubFilter" type="search" aria-label="[[hub_search]]" placeholder="[[hub_search]]">
<div id="hubProviders"></div>
<dialog id="hubDialog"><form id="hubForm" autocomplete="off">
<h3 id="hubTitle"></h3>
<p><input required id="hubName" aria-label="[[hub_label]]" placeholder="[[hub_label]]"></p>
<p><select id="hubType" aria-label="[[hub_type]]"><option value="mcp">[[hub_mcp]]</option><option value="rest">[[hub_rest]]</option><option value="mail_dav">[[hub_mail_dav]]</option><option value="webhook">[[hub_webhook]]</option></select></p>
<p><input id="hubUrl" placeholder="[[hub_url]]" aria-label="[[endpoint]]"></p>
<p><input id="hubEmail" type="email" placeholder="[[email]]" aria-label="[[email]]"></p>
<p><select id="hubPreset" aria-label="[[hub_preset]]"></select></p>
<p><input id="hubPassword" type="password" autocomplete="new-password" placeholder="[[hub_password]]" aria-label="[[hub_password]]"></p>
<p><button class="primary" id="hubSave">[[hub_connect]]</button> <button type="button" id="hubCancel">[[cancel]]</button></p>
</form></dialog>
</article>
<article>
<h2>[[blasto_remote]]</h2>
<p>[[start_a_session_then_connect_the]]</p>
<form class="row" id="remoteStart"><input name="worker" placeholder="[[worker]]" value="default" required>
<select name="mode"><option value="desktop">[[desktop]]</option><option value="browser">[[browser]]</option><option value="app">[[app]]</option></select>
<input name="url" type="url" placeholder="[[browser_url]]"><input name="app_name" placeholder="[[application]]">
<button class="primary">[[start_session]]</button></form>
<select id="remoteList" aria-label="[[remote_session]]"></select>
<div hidden id="remoteTools">
<p>[[session_id]] <code id="remoteCode"></code></p>
<div class="row">
<button data-handoff="takeover">[[take_control]]</button>
<button data-handoff="release_to_ai">[[return_to_ai]]</button>
<button data-handoff="pause_ai">[[pause]]</button>
<button id="remoteClose">[[close_session]]</button>
<small id="remoteOwner" role="status"></small>
<select id="remoteWindow" aria-label="[[focus_window]]"></select>
<label>[[stream]] <select id="remoteSpeed"><option value="15">[[balanced]]</option><option value="6">[[low_bandwidth]]</option><option value="30">[[smooth]]</option></select></label>
<button id="remoteRefresh">[[refresh_windows]]</button></div>
<img draggable="false" referrerpolicy="no-referrer" id="remoteView" alt="[[waiting_for_a_frame_from_the]]" tabindex="0" style="display:block;width:100%;height:auto;touch-action:none;margin:12px 0;border-radius:10px;background:#191919;color:white">
<form id="remoteType"><input name="text" required placeholder="[[type_on_remote_computer]]"><button>[[send_text]]</button></form>
<select id="remoteLogin" aria-label="[[saved_login]]"></select><button id="remoteFill">[[fill_login]]</button><button id="remoteOtp">[[fill_code]]</button>
</div></article>
<article>
<h2>[[blasto_core_secrets]]</h2>
<form class="row" id="coreVault" autocomplete="off">
<select id="coreKind" name="kind"><option value="login">[[login]]</option><option value="api_key">[[api_key]]</option><option value="note">[[private_note]]</option></select>
<input required name="label" placeholder="[[label]]">
<span class="row" id="coreLogin"><input name="domain" placeholder="[[domain]]"><input name="username" placeholder="[[username]]">
<input type="password" name="password" autocomplete="new-password" placeholder="[[password]]">
<input type="password" name="totp_secret" placeholder="[[optional_totp_seed]]"></span>
<input hidden type="password" name="value" placeholder="[[key_or_note]]">
<button class="primary">[[save_secret]]</button></form>
<div id="coreEntries"></div></article>
<article><h2>[[1password_connector]]</h2>
<p id="opStatus"></p>
<form class="row" id="opSetup" autocomplete="off">
<select name="mode"><option value="connect">[[connect_server]]</option><option value="service_account">[[service_account]]</option></select>
<input name="connect_url" type="url" placeholder="[[connect_or_adapter_url]]">
<input required name="token" type="password" autocomplete="new-password" placeholder="[[token]]">
<button class="primary">[[connect_to_blasto]]</button></form>
<button id="opRemove">[[disconnect]]</button></article>

<article><h2>[[cloudflare_email_sending]]</h2>
<button id="guideOpen">[[reopen_setup_walkthrough]]</button>
<p id="mailStatus"></p><input type="email" id="testTo" placeholder="[[test_recipient]]" aria-label="[[test_recipient]]">
<button id="mailTest">[[send_test_email]]</button><p role="status" id="mailResult"></p>
<h3>[[email_notification_preferences]]</h3><div id="mailPrefs"></div>
<p>[[security_alerts_and_account_recovery_emails]]</p></article>
<article class="row"><a href="/security">[[auth_security]]</a><button id="logout">[[sign_out]]</button></article>
<article id="systemContext">
<div class="row"><h2>[[system_context]]</h2><label><input type="checkbox" id="ctxAuto"> [[learn_from_successful_jobs]]</label></div>
<p>[[shared_across_all_projects_pinned_entries]]</p>
<div class="row"><input type="search" id="ctxSearch" placeholder="[[search_learned_context]]" aria-label="[[search_context]]">
<select id="ctxFilter" aria-label="[[filter_by_category]]"><option value="">[[all_categories]]</option></select></div>
<div id="ctxList"></div>
<form class="row" id="ctxForm"><select id="ctxCategory" aria-label="[[new_entry_category]]"></select>
<input id="ctxContent" required placeholder="[[what_should_we_remember]]" aria-label="[[new_context]]"><button>[[add_entry]]</button></form>
<details><summary>[[sync_with_other_services]]</summary>
<p>[[enter_service_base_urls_sync_shares]]</p>
<div class="row"><label>[[core_url]] <input type="url" id="ctx_core_url"></label>
<label>[[vibe_url]] <input type="url" id="ctx_vibe_url"></label>
<label>[[bots_url]] <input type="url" id="ctx_bots_url"></label></div>
<div class="row"><button id="ctxSave">[[save_urls]]</button><button id="ctxSync">[[sync_now]]</button></div></details>
<small role="status" id="ctxStatus"></small></article>
<article id="license">
<h2>[[license_trial]]</h2>
<p id="licenseStatus" aria-live="polite"></p>
<div class="row">
<form id="activateLicense"><input type="password" aria-label="[[license_key]]" placeholder="[[blasto_core_license_key]]" autocomplete="off" required>
<button>[[activate_license_key]]</button></form>
<form id="redeemLicense"><input type="password" aria-label="[[blasto_admin_code]]" placeholder="[[invite_trial_or_comp_code]]" autocomplete="off" required>
<button>[[redeem_code]]</button></form>
</div><small id="licenseNote" role="status"></small>
</article>
<article id="vault">
<div class="row"><h2>[[connections_secrets]]</h2>
<button id="newSecret" disabled>[[custom_secret]]</button><button class="primary" id="newConnection" disabled>[[add_connection]]</button></div>
<small>[[workers_use_the_default_account]]</small>
<div class="row" id="vaultFilters">
<select id="category" aria-label="[[filter_by_category]]"><option value="">[[all_categories]]</option></select>
<input id="connectionSearch" type="search" aria-label="[[search_connections_and_secrets]]" placeholder="[[search_connections_and_secrets]]"></div>
<div id="accounts"></div><small id="vaultStatus" role="status"></small>
</article>
<article><h2>[[source_control]]</h2>
<div class="row">
<label>[[product]] <select id="vProduct"><option value="core">[[core]]</option><option value="vibe">[[vibe]]</option><option value="bots">[[bots]]</option><option value="blasto">[[blasto]]</option></select></label>
<label>[[provider]] <select id="vProvider"><option value="">[[auto_label]]</option><option value="github">[[github]]</option><option value="bitbucket">[[bitbucket]]</option><option value="origin">[[origin_cursor_grok]]</option></select></label>
<label>[[repository]] <input id="vRepo" placeholder="[[url_or_blastoinc_core]]"></label>
<button id="vBind">[[save_binding]]</button><button id="vClear">[[unbind]]</button></div>
<small id="vBound">[[leave_repository_blank_to_use_the]]</small>
<div class="row"><button id="vPrs">[[pull_requests]]</button><button id="vCreate">[[open_pr]]</button>
<button id="vRuns">[[actions_pipelines]]</button><button id="vTrigger">[[trigger_run]]</button></div>
<div id="vResults"></div><pre id="vDetail" role="status"></pre></article>
<article><h2>[[project]]</h2>
<div class="row" id="repoSettings"><label>[[github_account]] <select id="githubAccount"></select></label>
<label>[[repository]] <select id="repo"><option value="">[[current_checkout]]</option></select></label>
<small id="repoStatus" role="status"></small></div>
<div class="row"><label>[[max_active_tasks]] <input id="projectCap" type="number" min="1" step="1" placeholder="[[no_limit]]"></label>
<span class="row" id="projectPick"></span>
<button id="saveProject">[[save_project_model_and_limit]]</button> <small id="projectSaved" role="status"></small></div>
<p>[[limits_how_many_of_this]]</p>
<p>[[the_project_model_applies_to]]</p></article>
<article><h2>[[global_ai_config]]</h2><div class="row">
<label>[[routing]] <select id="policy"><option value="round_robin">[[take_turns]]</option><option value="least_busy">[[least_busy]]</option><option value="weighted">[[weighted]]</option></select></label>
<label>[[parallel_jobs]] <input type="number" id="cap" min="1" max="1024"></label>
<label>[[prefer]] <select id="preferred"></select></label>
<label><input type="checkbox" id="included"> [[subscription_cli_only]]</label>
<label><input type="checkbox" id="paid"> [[allow_paid_fallback]]</label>
<label><input type="checkbox" id="autoPick"> [[auto_pick_model_family_by]]</label>
<label><input type="checkbox" id="autoPr"> [[auto_open_github_prs_auto]]</label></div>
<p><small>[[auto_pick_ranks_the_providers]]</small></p>
<details id="catalog"><summary>[[popular_provider_presets]]</summary><div class="row">
<select id="presetGroup" aria-label="[[preset_category]]"><option value="">[[all]]</option><option value="subscription_cli">[[subscription_cli]]</option><option value="cloud_api">[[cloud_api]]</option><option value="self_hosted">[[self_hosted]]</option></select>
<input id="presetSearch" type="search" aria-label="[[search_presets]]" placeholder="[[search_presets]]"></div><div id="presets"></div></details>
<div class="row"><label>[[provider]] <select id="modelProvider"></select></label>
<label>[[default_model]] <input id="providerModel" list="providerModels"></label><datalist id="providerModels"></datalist>
<button id="addPool">[[server_pool]]</button></div><small>[[server_model_hint]]</small>
<details id="advanced"><summary>[[advanced_json]]</summary><textarea id="json" rows="16"></textarea></details>
<p><button class="primary" id="save">[[save_settings]]</button> <small id="saved"></small></p></article>
<article><div class="row head"><h2>[[voice_ai_models]]</h2><button class="primary" id="newVoice">[[add_voice_model]]</button></div>
<small>[[connected_apps_read_these_settings_they]]</small>
<div id="voiceModels" class="rows"></div>
<div class="row"><label><input type="checkbox" id="voiceEnabled"> [[start_in_conversation_mode]]</label>
<label><input type="checkbox" id="voiceRealtime"> [[realtime_speech]]</label>
<label><input type="checkbox" id="voiceBargeIn"> [[let_people_interrupt]]</label>
<label>[[fallback_voice]] <input id="voiceDefault" maxlength="100" placeholder="[[none]]"></label></div>
<small id="voiceStatus" role="status"></small></article>
<article><div class="row head"><h2>[[users_access_rbac]]</h2><button class="primary" id="newUser">[[add_user]]</button></div>
<small>[[only_the_owner_signs_in_here]]</small>
<div id="users" class="rows"></div><p id="userStatus" role="status"></p>
<h3>[[two_factor_authentication_2fa]]</h3>
<form id="mfaPolicy"><label>[[policy]] <select id="mfaMode"><option value="optional">[[optional_label]]</option><option value="required">[[required_for_everyone]]</option><option value="required_for_roles">[[required_for_some_roles]]</option></select></label>
<div id="mfaRolesRow">[[roles_that_need_2fa]]<div class="row" id="mfaRoles"></div></div>
<div>[[allowed_methods]]<div class="row" id="mfaAllowed"></div></div>
<div>[[accept_only_these_when_2fa_is]]<div class="row" id="mfaRequired"></div></div>
<div class="row"><button>[[save_policy]]</button><small id="policySaved" role="status"></small></div></form></article>
<article><h2>[[recovery_title]]</h2>
<p id="watchdog"></p><div id="componentList"></div>
<details><summary>[[recovery_history]]</summary><div id="migrationList"></div></details>
<h3>[[recovery_snapshots]]</h3><div class="row">
<select id="restoreScope" aria-label="[[recovery_component]]"></select>
<select id="snapshotList" aria-label="[[recovery_snapshot]]"></select>
<button id="makeSnapshot">[[recovery_create]]</button>
<button class="primary" id="safeRollout">[[recovery_start]]</button>
<button id="recover">[[recovery_rollback]]</button></div>
<p role="status" id="recoveryResult"></p></article>
<article><h2>[[control_plane]] <span hidden class="badge" id="updateBadge">[[update_available]]</span></h2><p id="updateInfo">[[checking_for_updates]]</p>
<div class="row"><button id="updateCheck">[[check_for_updates]]</button><button class="primary" id="updateStart" disabled>[[update_control_plane]]</button>
<a hidden id="releaseLink" target="_blank" rel="noopener noreferrer">[[release_notes]]</a></div><p id="updateStatus" role="status"></p></article></section>
</div></div>
<dialog id="connectionDialog" aria-labelledby="connectionTitle"><form id="connectionForm" autocomplete="off">
<h2 id="connectionTitle">[[add_connection]]</h2>
<label>[[service]]<select id="service"></select></label>
<label id="secretNameLabel">[[environment_variable]]<input id="secretName" placeholder="[[my_api_key]]" pattern="[A-Za-z_][A-Za-z0-9_]*" spellcheck="false"></label>
<label><span id="labelCaption">[[account_label]]</span><input id="accountLabel" maxlength="100"></label>
<label>[[project_scope]]<input id="connectionProjects" required list="projectIds" spellcheck="false">
<small>[[enter_comma_separated_project_ids]]</small></label>
<datalist id="projectIds"></datalist>
<label class="row" id="defaultLabel"><input id="defaultAccount" type="checkbox">[[use_as_default_for_this]]</label>
<button type="button" id="connectionOAuth" hidden></button>
<h3 id="authMode">[[api_key_token]]</h3>
<small id="oauthReason"></small><small id="serviceHint"></small>
<div id="credentials"></div>
<p class="minus" role="alert" id="connectionError"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button>
<button class="primary" id="saveConnection">[[save_connection]]</button></div>
</form></dialog>
<dialog id="modal"><h2>[[add_machine]]</h2>[[install_blasto_open_your_repository]] <pre>codex login</pre>[[or]]<pre>claude auth login</pre>
[[run_this_once_only_secret]]<pre id="command"></pre><button id="copy">[[copy_command]]</button> <button id="close">[[done]]</button></dialog>
<dialog id="serverDialog"><h2>[[server_add]]</h2>
<form id="serverForm">
<label>[[server_setup]]<select id="serverMode"><option>[[server_cli]]</option><option>[[server_docker]]</option><option value="external">[[server_external]]</option></select></label>
<small id="serverNote"></small>
<label>[[server_node]]<input required id="serverId" placeholder="gpu-1" pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"></label>
<label>[[server_backend]]<select id="backend"><option value="ollama">[[server_ollama]]</option><option value="vllm">[[server_vllm]]</option>
<option value="llamacpp">[[server_llamacpp]]</option><option value="openai_compatible">[[server_compat]]</option></select></label>
<label>[[server_url]]<input required type="url" id="serverEndpoint" placeholder="http://gpu.example.org:11434"></label>
<label id="externalModels">[[server_models]]<input id="models" required placeholder="qwen2.5-coder:7b, llama3"></label>
<label>[[server_capacity]]<input required id="serverCapacity" min="1" type="number" value="1"></label>
<label>[[server_labels]]<input id="serverLabels" placeholder="gpu, local"></label>
<div class="row"><button class="primary" id="serverAction"></button><button type="button" onclick="this.closest('dialog').close()">[[server_cancel]]</button></div></form>
<div hidden id="serverPreset"><p>[[server_run]]</p>
<pre id="serverCommand"></pre>
<div class="row"><button id="copyPreset">[[server_copy]]</button><button id="copyToken">[[server_token]]</button>
<button onclick="this.closest('dialog').close()">[[server_done]]</button></div></div></dialog>
<dialog id="newProject"><h2>[[new_project_alt]]</h2><form id="projectForm">
<label>[[name]]<input id="projectName" required></label><label>[[project_id]]<input id="pid" required pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"></label>
<label>[[repositories_primary_first]]<input id="repos" required placeholder="owner/api, owner/web"></label>
<label>[[tasks_url_optional]]<input id="tasksUrl" type="url"></label>
<div>[[default_model]]<span class="row" id="createPick"></span></div>
<label>[[max_active_tasks_optional]]<input id="newProjectCap" type="number" min="1" step="1" placeholder="[[no_limit]]"></label>
<div class="row"><button class="primary">[[create_project]]</button><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button></div></form></dialog>
<dialog id="cloud"><h2>[[add_cloudflare_container_worker]]</h2>
<p class="caution">[[cloudflare_containers_are_ephemeral_and]]</p>
<form id="cloudForm"><label>[[worker_name]]<input id="nodeName" required placeholder="cloud-1"></label>
<label>[[parallel_jobs]]<input id="capacity" type="number" min="1" required value="1"></label>
<label>[[api_providers_from_settings]]<input id="cloudProviders" list="apiProviders" required placeholder="openrouter_free, openai_compatible"></label>
<datalist id="apiProviders"></datalist>
<small>[[save_provider_presets_and_add]]</small>
<label>[[labels]]<input id="nodeLabels" placeholder="linux, cloud"></label>
<div class="row"><button class="primary">[[add_worker]]</button><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button></div></form></dialog>
<dialog id="browserDialog" aria-labelledby="browserTitle"><h2 id="browserTitle"></h2><p id="browserStatus" role="status"></p>
<img id="browserFrame" alt="[[live_browser_view]]">
<div id="browserInput"><form id="browserForm"><label>[[type_into_the_page]]<input id="browserText" required autocomplete="off"></label>
<div class="row"><button>[[send_text]]</button><button type="button" id="browserEnter">[[press_enter]]</button></div></form></div>
<div class="row"><button class="primary" id="takeover"></button><button type="button" onclick="this.closest('dialog').close()">[[close]]</button></div></dialog>
<dialog id="reviewDialog" aria-labelledby="actionTitle"><form id="reviewForm">
<h2 id="actionTitle"></h2><p id="actionSummary"></p>
<div id="choices"></div><label id="nameLabel"><span></span><input id="reviewName" required autocomplete="off"></label>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button><button class="primary" id="applyAction"></button></div>
</form></dialog>
<dialog id="voiceDialog" aria-labelledby="voiceTitle"><form id="voiceForm" class="fields" autocomplete="off">
<h2 id="voiceTitle"></h2>
<label>[[id]]<input id="voiceId" required pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" placeholder="[[my_voice_model]]"></label>
<label>[[name]]<input id="voiceLabel" maxlength="100" placeholder="[[same_as_the_id]]"></label>
<label>[[provider]]<input id="voiceProvider" required list="voiceProviders" pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"></label>
<datalist id="voiceProviders"><option value="openai"></option><option value="gemini_api"></option><option value="xai"></option></datalist>
<label>[[model]]<input id="voiceModel" required maxlength="200" pattern="[^\s\-]\S*"></label>
<label>[[family]]<input id="voiceFamily" maxlength="100" placeholder="[[detect_from_the_model]]"></label>
<label>[[speed]]<select id="voiceSpeed"><option value="">[[detect_from_the_model]]</option><option value="fast">[[fast]]</option><option value="standard">[[standard]]</option><option value="deep">[[deep]]</option></select></label>
<label>[[voice]]<input id="voiceName" maxlength="100" placeholder="[[use_the_fallback_voice]]"></label>
<label class="row"><input type="checkbox" id="voiceModelRealtime"> [[supports_realtime_speech]]</label>
<p class="minus" role="alert"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button><button class="primary">[[save_voice_model]]</button></div>
</form></dialog>
<dialog id="userDialog" aria-labelledby="userTitle"><form id="userForm" class="fields" autocomplete="off">
<h2 id="userTitle"></h2>
<label>[[email]]<input id="userEmail" type="email" maxlength="254"></label>
<label>[[username]]<input id="userName" maxlength="100"></label>
<label>[[display_name]]<input id="userDisplay" maxlength="100"></label>
<label>[[core_role]]<select id="userCore"></select></label>
<label>[[vibe_role]]<select id="userVibe"></select></label>
<div><h3>[[project_roles]]</h3><small>[[core_owners_and_admins_can_open]]</small><div id="userProjects"></div></div>
<label class="row"><input type="checkbox" id="userActive"> [[active_label]]</label>
<p class="minus" role="alert"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">[[cancel]]</button><button class="primary">[[save_user]]</button></div>
</form></dialog>
<dialog id="methods" aria-labelledby="methodsTitle"><h2 id="methodsTitle"></h2><small id="methodsHint"></small>
<div id="methodList" class="rows"></div><p class="minus" role="alert"></p>
<div class="row"><button id="addMethod" class="primary">[[add_method]]</button><button id="verifyMethod">[[verify_this_session]]</button>
<button onclick="this.closest('dialog').close()">[[done]]</button></div></dialog>
<dialog id="mfaDialog" aria-labelledby="mfaTitle"><form id="mfaForm" class="fields" autocomplete="off">
<h2 id="mfaTitle"></h2><p id="mfaHint"></p>
<div id="mfaNew"><label>[[method]]<select id="mfaType"></select></label>
<label>[[name]]<input id="mfaName" maxlength="100" placeholder="[[my_phone]]"></label></div>
<div id="mfaSetup">[[add_this_key_to_your_authenticator]]<code id="mfaSecret"></code>
<a id="mfaUri">[[open_in_an_authenticator_app_on]]</a></div>
<label id="mfaCodeLabel">[[6_digit_code]]<input id="mfaCode" required inputmode="numeric" autocomplete="one-time-code" pattern="\s*(\d\s*){6}"></label>
<p class="minus" role="alert" id="mfaError"></p>
<div class="row"><button type="button" id="mfaCancel"></button><button type="button" id="mfaKey">[[use_security_key_or_passkey]]</button>
<button class="primary" id="mfaSubmit"></button></div></form></dialog>
<script>
const messages=__MESSAGES__, locale='__LOCALE__'
function t(key,vars={}){
  return (messages[key]??key).replace(/\{\{(\w+)\}\}/g,(_,name)=>vars[name])
}
const language=document.getElementById('language')
language.value=document.documentElement.lang
language.onchange=async()=>{
  const preferred_language=language.value
  language.disabled=true
  try{
    if(!document.documentElement.dataset.mode||document.documentElement.dataset.mode==='settings'){
      const response=await fetch('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preferred_language})})
      if(!response.ok)throw Error(t('invalid_request'))
    }
    document.cookie='blasto_language='+preferred_language+'; Path=/; Max-Age=31536000; SameSite=Lax'
    location.reload()
  }catch{
    language.disabled=false
    language.value=document.documentElement.lang
    document.getElementById('error')?.replaceChildren(t('invalid_request'))
    document.getElementById('message')?.replaceChildren(t('invalid_request'))
  }
}
const $=id=>document.getElementById(id), form=$('answerForm'), input=form.querySelector('input')
const project=new URLSearchParams(location.search).get('project')||'default'
const repoKey=project==='default'?'repo':'repo:'+project
let current, providers={}, lastRefresh=0, lastJob='', refreshId=0, inspectId=0
let selected='', page=0, paused=false, asked='', cfg, repo=localStorage[repoKey]||''
const nodeLabels={online:t('online'),offline:t('offline'),stale:t('stale')}
const metricLabels={completed:t('completed'),failed:t('failed'),fallbacks:t('fallbacks'),rate_limits:t('rate_limits')}
const labels={running:t('working'),waiting:t('queued'),needs_human:t('waiting_for_you'),review:t('ready_for_review'),completed:t('ready_for_review'),blocked:t('blocked'),paused:t('paused'),stopped:t('stopped'),
  validated:t('pr_validated'),pr:t('pr_active'),merged:t('pr_merged'),closed:t('pr_closed'),pushed:t('pr_pushed')}
const taskActions={waiting:['pause','stop'],running:['pause','stop'],paused:['resume','stop'],stopped:['resume'],needs_human:['stop']}
const prLabels={open:t('pr_open'),merged:t('pr_merged'),closed:t('pr_closed')}
const linkedPull=j=>j.pr||(j.pr_unlinked?null:j.pr_url)
const prState=j=>j.merge_status||({pr:'open',merged:'merged',closed:'closed'})[j.status]||(j.pr_url&&!j.pr_unlinked?'open':null)
const parsePull=value=>/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
const workTypes={ui_ux:t('ui_ux'),backend_code:t('backend_code'),quick_edit:t('quick_edit'),review_analysis:t('review_analysis'),chat:t('chat'),voice:t('voice')}
const routeText=r=>r?.model?[r.model,r.family,r.speed,workTypes[r.work_type]].filter(Boolean).join(' · '):''
const detailSeparator=document.documentElement.lang==='es'?' · ':' - '
function showJobTitle(el,j,...details){
  const title=j.title||j.task_id
  el.textContent=title
  add(el,'small',[title!==j.task_id&&j.task_id,...details].filter(Boolean).join(' · '))
}
function theme(dark){document.documentElement.classList.toggle('dark',dark);$('theme').textContent=dark?t('light'):t('dark')}
theme(localStorage.theme?localStorage.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches)
$('theme').onclick=()=>{theme(!document.documentElement.classList.contains('dark'));localStorage.theme=document.documentElement.className||'light'}
$('quick').hidden=!!localStorage.dismiss
$('dismiss').onclick=()=>{localStorage.dismiss='1';$('quick').hidden=true}
$('menu').onclick=()=>$('nav').classList.toggle('open')
async function api(path,data,method=data?'POST':'GET'){
  const url=new URL('/api/'+path,location.origin)
  if(!path.startsWith('v1/schedules'))url.searchParams.set('project',project)
  const headers={'Content-Type':'application/json'}
  const r=await fetch(url,{headers,method,body:JSON.stringify(data)})
  if(r.status===401){
    location.replace(project==='default'?'/':'/?project='+encodeURIComponent(project))
    await new Promise(()=>{})
  }
  if(r.status===403||r.status===409&&/^(users|mfa|trust)/.test(path)||r.status===429){
    const {error,mfa}=await r.json().catch(()=>({}))
    if(mfa&&!/\/mfa\b/.test(path)){
      await unlock(mfa)
      return api(path,data,method)
    }
    if(error)throw Object.assign(Error(error),{status:r.status})
  }
  if(r.status===409&&path==='update')throw Object.assign(Error(t('already_up_to_date_or')),{status:r.status})
  if(r.status===409 && path==='review')throw Object.assign(Error(t('work_changed_nothing_was_updated')),{status:r.status})
  if(r.status===409&&path.startsWith('browser/'))throw Object.assign(Error(t('the_session_is_closed_its_worker')),{status:r.status})
  if(r.status===409)throw Object.assign(Error(t('not_saved_the_task_already')),{status:r.status})
  if(!r.ok)throw Object.assign(Error(t('request_failed',{status:r.status})),{status:r.status})
  $('error').textContent=''
  return path==='events'?r.body:r.json()
}
{
  const panel=$('helpPanel'), list=$('helpList'), reader=$('helpArticle'), log=$('helpLog')
  const search=$('helpSearch'), filter=$('helpFilter'), question=$('helpQuestion'), status=$('helpStatus')
  const prefix='blasto.help.', fold=value=>value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
  let bundle, key, history=[]
  function mode(chat){
    $('helpReader').hidden=chat
    $('helpConversation').hidden=!chat
    for(const [id,active] of [['helpChat',chat],['helpBrowse',!chat]]){
      $(id).classList.toggle('selected',active)
      $(id).setAttribute('aria-pressed',String(active))
    }
    if(chat){log.scrollTop=log.scrollHeight;question.focus()}
  }
  function read(id){
    const article=bundle.articles.find(a=>a.id===id)
    if(!article)return
    mode(false)
    reader.replaceChildren()
    add(reader,'h2',article.title)
    add(reader,'p',article.body)
    reader.hidden=false
    reader.focus()
  }
  function browse(){
    reader.hidden=true
    list.replaceChildren()
    const terms=fold(search.value.trim()).split(/\s+/)
    for(const a of bundle.articles){
      const text=fold([a.title,a.summary,a.body].join(' '))
      if((filter.value&&filter.value!==a.category)||!terms.every(w=>text.includes(w)))continue
      const button=add(list,'button',a.title)
      add(button,'small',a.summary)
      button.onclick=()=>read(a.id)
    }
    if(!list.children.length)list.textContent=t('help_empty')
  }
  function renderChat(){
    log.replaceChildren()
    for(const message of history){
      const box=add(log,'article','')
      if(message.role==='user')box.className='question'
      add(box,'p',message.content)
      for(const citation of message.citations||[]){
        add(box,'button',citation.title).onclick=()=>{
          search.value=filter.value=''
          browse()
          read(citation.id)
        }
      }
    }
    log.scrollTop=log.scrollHeight
  }
  $('helpOpen').onclick=async()=>{
    try{
      bundle=await api('help/docs?lang='+document.documentElement.lang)
      const next=prefix+bundle.user_id+'.'+bundle.language+'.'+bundle.app_version
      if(key!==next)question.value=''
      key=next
      history=[]
      try{
        for(const name of Object.keys(sessionStorage))if(name.startsWith(prefix)&&name!==key)sessionStorage.removeItem(name)
        const saved=JSON.parse(sessionStorage.getItem(key)||'[]')
        if(Array.isArray(saved))history=saved.slice(-24)
      }catch{}
      $('helpVersion').textContent='v'+bundle.app_version
      filter.replaceChildren(new Option(t('help_all'),''))
      for(const category of bundle.categories)filter.append(new Option(category,category))
      search.value=status.textContent=''
      browse()
      renderChat()
      mode(false)
      panel.showModal()
    }catch{$('error').textContent=t('help_error')}
  }
  $('helpClose').onclick=()=>panel.close()
  $('helpBrowse').onclick=()=>mode(false)
  $('helpChat').onclick=()=>mode(true)
  search.oninput=filter.onchange=browse
  $('helpForm').onsubmit=async event=>{
    event.preventDefault()
    const content=question.value.trim(), send=$('helpSend')
    if(!content||content.length>4000||send.disabled)return
    send.disabled=question.disabled=$('helpOpen').disabled=true
    status.textContent=t('help_wait')
    history.push({role:'user',content})
    renderChat()
    try{
      const messages=history.slice(-24).map(({role,content})=>({role,content:[...content].slice(0,4000).join('')}))
      const reply=await api('help/ask',{messages,language:bundle.language,platform:'web',expected_user:bundle.user_id})
      history.push({role:'assistant',content:reply.answer,citations:reply.citations})
      history=history.slice(-24)
      try{sessionStorage.setItem(key,JSON.stringify(history))}catch{}
      question.value=status.textContent=''
    }catch{
      history.pop()
      status.textContent=t('help_error')
    }finally{
      renderChat()
      send.disabled=question.disabled=$('helpOpen').disabled=false
      question.focus()
    }
  }
}
Array.from($('nav').children).forEach((b,i)=>b.onclick=async()=>{
  page=i;selected='';lastJob='';$('nav').classList.remove('open')
  checked.clear();lastList='';shown=[];inspected=null
  $('quick').hidden=i===2||i>=5||!!localStorage.dismiss
  $('panes').classList.toggle('reviewing',i===2)
  $('listTitle').hidden=i===2
  $('selection').hidden=$('shortcuts').hidden=$('inbox').hidden=i!==2
  $('emptyReview').hidden=$('single').hidden=$('reviewMeta').hidden=$('reviewStatus').hidden=$('batch').hidden=true
  if(i===2){view='ready';clearFilters();$('approveAll').hidden=$('reviewNotice').hidden=true}
  for(const x of $('nav').children)x.classList.toggle('selected',x===b)
  for(const [key,on] of Object.entries({submit:i===0,work:i<2,review:i===2,usage:i===3,machines:i===4,settings:i===5,schedules:i===6}))$(key).hidden=!on
  $('listTitle').textContent=[t('workers'),t('needs_your_input'),t('ready_for_review')][i]||''
  if(i===5)await settings()
  await refresh()
})
const schedulesPath='v1/schedules'
let editingSchedule, scheduleRequest=0, lastSchedules=''
function scheduleFields(){
  const kind=$('scheduleKind').value
  $('scheduleInterval').hidden=$('scheduleSeconds').disabled=kind!=='interval'
  $('scheduleDaily').hidden=$('scheduleTime').disabled=$('scheduleZone').disabled=kind!=='daily'
  $('scheduleEvent').hidden=$('scheduleType').disabled=kind!=='event'
}
function scheduleEditor(record){
  editingSchedule=record
  const trigger=record?.trigger
  $('scheduleName').value=record?.name||''
  $('scheduleProject').textContent=t('project')+' · '+(record?.project||project)
  $('schedulePrompt').value=record?.task.prompt||''
  $('scheduleKind').value=trigger?.kind||'interval'
  $('scheduleSeconds').value=trigger?.every_seconds||3600
  $('scheduleTime').value=trigger?.time||''
  $('scheduleZone').value=trigger?.timezone||Intl.DateTimeFormat(locale).resolvedOptions().timeZone||'UTC'
  $('scheduleType').value=trigger?.event_type||''
  $('scheduleError').textContent=''
  scheduleFields()
  $('scheduleForm').hidden=false
  $('scheduleName').focus()
}
$('scheduleKind').onchange=scheduleFields
$('scheduleNew').onclick=()=>scheduleEditor()
$('scheduleCancel').onclick=()=>{$('scheduleForm').hidden=true}
$('scheduleForm').onsubmit=async event=>{
  event.preventDefault()
  const record=editingSchedule, kind=$('scheduleKind').value
  const trigger=kind==='daily'?{kind,time:$('scheduleTime').value,timezone:$('scheduleZone').value}:
    kind==='event'?{kind,event_type:$('scheduleType').value,filter:record?.trigger.filter}:
    {kind,every_seconds:Number($('scheduleSeconds').value)}
  const task={...record?.task,prompt:$('schedulePrompt').value}
  if(!record&&repo)task.repo=repo
  const body={name:$('scheduleName').value,task,project:record?.project||project}
  if(!record||JSON.stringify(trigger)!==JSON.stringify(record.trigger))body.trigger=trigger
  $('scheduleSave').disabled=true
  try{
    await api(schedulesPath+(record?'/'+record.id:''),body,record?'PATCH':'POST')
    $('scheduleForm').hidden=true
    await loadSchedules()
  }catch(error){$('scheduleError').textContent=error.status===400?t('schedule_invalid'):error.message}
  finally{$('scheduleSave').disabled=false}
}
function triggerSummary(trigger){
  if(trigger.kind==='interval')return t('schedule_every',{count:trigger.every_seconds.toLocaleString(locale)})
  if(trigger.kind==='event')return t('schedule_event')+' · '+trigger.event_type
  const clock=new Intl.DateTimeFormat(locale,{timeStyle:'short',timeZone:'UTC'})
  return [t('schedule_daily'),clock.format(new Date('2000-01-01T'+trigger.time+'Z')),trigger.timezone].join(' · ')
}
async function loadSchedules(){
  const request=++scheduleRequest, {schedules}=await api(schedulesPath)
  const snapshot=JSON.stringify(schedules)
  if(request!==scheduleRequest||snapshot===lastSchedules)return
  lastSchedules=snapshot
  const list=$('scheduleList'), when=new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeStyle:'short'})
  list.replaceChildren()
  if(!schedules.length)add(list,'p',t('schedule_none'))
  const sources={core:t('blasto_core'),bots:t('schedule_bots'),vibe:t('schedule_vibe')}
  for(const s of schedules){
    const card=add(list,'article',''), active=s.status==='active', path=schedulesPath+'/'+s.id
    add(card,'h3',s.name+' · '+(active?t('schedule_active'):t('paused')))
    const source=Object.hasOwn(sources,s.source.kind)?sources[s.source.kind]:s.source.kind
    add(card,'small',[s.project,triggerSummary(s.trigger),t('schedule_source',{source}),s.source.bot_id].filter(Boolean).join(' · '))
    const status=!s.last_run?t('schedule_never'):s.last_run.status==='submitted'?t('schedule_submitted'):t('failed')
    add(card,'p',t('schedule_next',{time:s.next_run_at?when.format(new Date(s.next_run_at)):'–'})+' · '+t('schedule_last',{status}))
    const row=add(card,'div','')
    row.className='row'
    pullAction(row,t('edit'),()=>scheduleEditor(s))
    const action=async name=>{await api(path+'/'+name,{});await loadSchedules()}
    pullAction(row,active?t('pause'):t('resume'),()=>action(active?'pause':'resume'))
    pullAction(row,t('schedule_run'),()=>action('run'))
    pullAction(row,t('delete_alt'),async()=>{
      if(!confirm(t('schedule_delete',{name:s.name})))return
      await api(path,{},'DELETE')
      if(editingSchedule?.id===s.id)$('scheduleForm').hidden=true
      await loadSchedules()
    })
  }
}
function pullAction(row,label,action){
  const button=add(row,'button',label)
  button.onclick=async()=>{
    button.disabled=true
    row.querySelector('[role=alert]')?.remove()
    try{await action()}
    catch(error){
      const message=add(row,'span',error.message)
      message.className='minus';message.setAttribute('role','alert')
    }finally{button.disabled=false}
  }
  return button
}
function mergeButton(row,target,number,sha,account=githubSelection()){
  pullAction(row,t('merge')+number,async()=>{
    if(!confirm(t('pr_confirm_merge',{repo:target,number,sha:sha.slice(0,8)})))return
    const result=await api('github/pulls/merge',{repo:target,number,sha,...account})
    if(result.merged!==true)throw Error(t('pr_unconfirmed'))
    $('pull-'+target+'#'+number)?.remove()
    await refresh()
  })
}
function showPull(j){
  const box=$('pullRequest'), task_id=j.task_id
  box.replaceChildren()
  const editable=j.id && (j.kind||'code')==='code' && ['review','completed'].includes(j.status)
  async function link(repo,number){
    await api('github/pulls/link',{task_id,repo,number,...githubSelection()})
    await refresh()
  }
  const url=linkedPull(j)
  if(!url){
    if(!editable)return
    const target=j.repo||repo
    const row=add(box,'div','');row.className='row'
    const field=add(row,'input','')
    field.placeholder=target?t('pr_number_or_url',{repo:target}):t('pr_url_hint')
    field.setAttribute('aria-label',field.placeholder)
    const button=pullAction(row,t('pr_link'),async()=>{
      const value=field.value.trim(), match=parsePull(value)
      const number=Number(match?.[2]||/^#?([1-9]\d*)$/.exec(value)?.[1])
      if(!Number.isSafeInteger(number)||(!target&&!match))throw Error(t('pr_invalid'))
      if(match && j.repo && match[1].toLowerCase()!==j.repo.toLowerCase())throw Error(t('pr_wrong_repo',{repo:j.repo}))
      await link(j.repo||match?.[1]||target,number)
    })
    field.onkeydown=e=>{if(e.key==='Enter')button.click()}
    return
  }
  const pr=parsePull(url), state=prState(j)
  const row=add(box,'div','');row.className='row'
  const badge=add(row,'span',prLabels[state]||t('pr_unknown'));badge.className='badge';badge.dataset.status=state
  if(pr){
    const a=add(row,'a',pr[1]+'#'+pr[2]+' ↗')
    a.href=pr[0];a.target='_blank';a.rel='noopener noreferrer'
  }else add(row,'span',url)
  if(j.pr_title)add(box,'p',j.pr_title)
  const headLabel=editable?t('pr_head'):t('pr_tested_head')
  const refs=[j.branch,j.pr_head && headLabel+' '+j.pr_head.slice(0,8),j.merge_commit && t('pr_commit')+' '+j.merge_commit.slice(0,8)]
  if(refs.some(Boolean))add(box,'small',refs.filter(Boolean).join(' · '))
  if(!editable||!pr)return
  const actions=add(box,'div','');actions.className='row'
  const target=pr[1], number=Number(pr[2])
  if(state==='open' && j.pr_head)mergeButton(actions,target,number,j.pr_head)
  if(state!=='merged')pullAction(actions,t('pr_refresh'),()=>link(target,number))
  pullAction(actions,t('pr_unlink'),async()=>{
    if(confirm(t('pr_confirm_unlink',{repo:target,number,task:task_id})))await link(target,null)
  })
}
async function control(id,action,status){
  const warning=action==='delete'?t('confirm_delete',{id}):
    status==='running'?t('confirm_interrupt',{id}):''
  if(warning&&!confirm(warning))return
  await api('jobs/'+id+'/'+action,{})
  if(action==='delete'&&selected===id)selected=''
  await refresh()
}
async function inspect(id){
  const request=++inspectId
  if(id!==selected||!id){
    inspected=null
    $('single').hidden=$('reviewMeta').hidden=$('reviewStatus').hidden=true
    lastJob=''
    for(const key of ['pullRequest','actions','activity','artifact','promptText'])$(key).replaceChildren()
    $('title').textContent=id||t('no_jobs_here_yet')
    form.hidden=$('appendForm').hidden=$('thinking').hidden=$('activityTitle').hidden=true
  }
  selected=id
  if(!id)return
  const j=await api('jobs/'+id)
  if(request!==inspectId||selected!==id)return
  if(page===2 && (!j.review||reviewView(j)!==view))return
  const serialized=JSON.stringify(j)
  if(serialized===lastJob)return
  lastJob=serialized
  const ran=j.result_provider?[j.result_provider,j.result_model]:[j.provider,j.model]
  const reviewing=page===2
  showJobTitle($('title'),j,j.repo,!reviewing&&ran.filter(Boolean).join(" / "),!reviewing&&statusText(j))
  if(reviewing){
    inspected=j
    $('reviewStatus').hidden=false
    $('reviewStatus').dataset.status=view
    $('reviewStatus').textContent=view==='trash'?t('from')+(j.review.cleared?t('cleared'):t('ready')):statusText(j)
    $('reviewMeta').textContent=[j.node_id||j.stream,...ran].filter(Boolean).join(' · ')
    $('reviewMeta').hidden=!$('reviewMeta').textContent
    selectionChanged()
  }
  showPull(j)
  const route=routeText(j.resolved)
  $('routing').textContent=[route&&t('model_alt')+route,j.routing_reason].filter(Boolean).join(detailSeparator)
  $('actions').replaceChildren()
  for(const action of [...taskActions[j.status]||[],'delete'])
    add($('actions'),'button',({pause:t('pause_task'),resume:t('resume_task'),stop:t('stop_task'),delete:t('delete_task')})[action]).onclick=()=>control(id,action,j.status)
  $('thinking').hidden=j.status!=='running'
  $('promptText').textContent=(j.depends_on?.length?t('depends_on_alt')+j.depends_on.join(', ')+'\n\n':'')+j.prompt+(j.additions||[]).map(a=>t('added_note')+a.text).join('')
  $('appendForm').hidden=j.status!=='waiting'
  if($('appendForm').dataset.job!==id){$('appendForm').dataset.job=id;$('appendText').value=''}
  const log=$('activity'), open=Array.from(log.children,x=>x.open)
  log.replaceChildren()
  for(const [i,e] of (j.events||[]).entries()){
    if(['thinking','command','tool_call','file_edit'].includes(e.type)){
      const row=add(log,'details',''), thought=e.type==='thinking'
      add(row,'summary',thought?t('thinking_alt'):t('tool_command')+String(e.data?.input?.file_path||e.data?.input?.command||e.summary).slice(0,110))
      add(row,'pre',thought?e.summary:JSON.stringify(e.data,null,2))
      row.open=open[i]||false
    }else add(log,'p',e.summary)
  }
  if(j.error)add(log,'pre',j.error).className='minus'
  $('activityTitle').hidden=reviewing&&!log.childElementCount
  $('activityTitle').textContent=reviewing?t('activity'):t('live_activity')
  const out=$('artifact');out.replaceChildren()
  if(reviewing)$('activityTitle').before(out)
  else log.after(out)
  if(j.pr_error)add(out,'pre',t('pr_error')).className='minus'
  if(j.patch){
    if(reviewing)add(out,'h3',t('patch'))
    const diff=add(out,'pre','')
    for(const line of j.patch.split('\n'))add(diff,'span',line+'\n').className=({'+':'plus','-':'minus','@':'hunk'})[line[0]]||''
  }
  if(j.report)for(const l of j.report.split('\n'))add(out,/^#/.test(l)?'h3':/^[-*] /.test(l)?'li':'p',l.replace(/^(#+|[-*]) /,''))
  if(j.tasks){
    if(reviewing)add(out,'h3',t('plan'))
    add(out,'pre',j.tasks)
  }
  if(reviewing&&!out.childElementCount)add(out,'p',t('no_patch_memo_or_plan'))
  form.hidden=j.status!=='needs_human'
  const q=j.human_question||{}
  if(!form.hidden && asked!==id+q.asked_at){
    asked=id+q.asked_at;input.value=''
    $('question').textContent=(q.question||'')+' '+(q.context||'')
    $('options').replaceChildren()
    for(const o of q.options||[]){const b=add($('options'),'button',o);b.type='button';b.onclick=()=>input.value=o}
  }
}
// Review decisions are independent of the worker's execution status.
let view='ready', reviewJobs=[], shown=[], inspected=null, lastList='', saving=false, noticeTimer
const checked=new Map()
const reviewView=j=>j.review.trashed?'trash':j.review.cleared?'cleared':'ready'
const statusText=j=>j.review?.cleared?t('cleared'):labels[j.status]||j.status
const itemCount=n=>n+(n===1?t('item'):t('items'))
const icons={
  inbox:'M3 13l4-9h10l4 9v7H3z M3 13h5l2 3h4l2-3h5',
  check:'M4 12l5 5L20 6',checks:'M1 12l5 5L17 6 M11 16l2 2L23 8',
  cleared:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M7 12l3 3 7-7',
  restore:'M3 10a9 9 0 1 1 2 8 M3 4v6h6',
  folder:'M2 5h8l2 3h10v12H2z',
  label:'M3 3h9l10 10-9 9L3 12z M8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
  trash:'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6'
}
function icon(el,name){
  const ns='http://www.w3.org/2000/svg'
  const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path')
  svg.setAttribute('class','icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true')
  path.setAttribute('d',icons[name]);svg.append(path);el.prepend(svg)
}
for(const el of document.querySelectorAll('[data-icon]'))icon(el,el.dataset.icon)
function reviewNotice(text,undo){
  clearTimeout(noticeTimer)
  const el=$('reviewNotice')
  el.querySelector('span').textContent=text
  $('undo').hidden=!undo
  $('undo').onclick=undo||null
  el.hidden=false
  noticeTimer=setTimeout(()=>el.hidden=true,8000)
}
function clearFilters(){
  for(const key of ['search','folderFilter','labelFilter'])$(key).value=''
}
function refilter(){
  checked.clear()
  shown=[]
  $('jobs').scrollTop=0
  renderInbox()
}
for(const tab of $('reviewTabs').children)tab.onclick=()=>{
  view=tab.dataset.view
  $('reviewNotice').hidden=true
  refilter()
}
$('search').oninput=$('folderFilter').onchange=$('labelFilter').onchange=refilter
$('resetFilters').onclick=()=>{clearFilters();refilter()}
function filterOptions(select,all,none,values){
  // Keep an active filter even when the last matching item moves out of it.
  const current=select.value
  if(current)values.push(current)
  const names=[...new Set(values.filter(v=>v.trim()))].sort()
  const key=JSON.stringify(names)
  if(select.dataset.options===key)return
  select.dataset.options=key
  select.replaceChildren(new Option(all,''),new Option(none,' '),
    ...names.map(n=>new Option(n===none||n===all?'“'+n+'”':n,n)))
  select.value=current
}
function renderInbox(){
  for(const tab of $('reviewTabs').children){
    const key=tab.dataset.view
    tab.setAttribute('aria-pressed',key===view)
    $(key+'Count').textContent=reviewJobs.filter(j=>reviewView(j)===key).length
  }
  filterOptions($('folderFilter'),t('all_folders'),t('unfiled'),reviewJobs.map(j=>j.review.folder))
  filterOptions($('labelFilter'),t('all_labels'),t('unlabeled'),reviewJobs.flatMap(j=>j.review.labels))
  const query=$('search').value.trim().toLowerCase(),folder=$('folderFilter').value,label=$('labelFilter').value
  const filtered=!!(query||folder||label)
  $('resetFilters').hidden=!filtered
  const previous=shown.findIndex(j=>j.task_id===selected)
  shown=reviewJobs.filter(j=>{
    const r=j.review
    if(reviewView(j)!==view||folder&&r.folder!==folder.trim())return false
    if(label===' '?r.labels.length:label&&!r.labels.includes(label))return false
    return !query||[j.task_id,j.prompt,j.repo,j.provider,j.result_provider,j.stream,r.folder,...r.labels]
      .some(v=>v?.toLowerCase().includes(query))
  })
  const count=shown.length
  $('work').hidden=!count
  $('emptyReview').hidden=!!count
  if(!count){
    const [title,description]=filtered?[t('no_matching_work'),t('try_a_different_search_or')]:{
      ready:[t('all_caught_up'),t('new_patches_memos_and_plans')],
      cleared:[t('no_cleared_work_yet'),t('approve_work_in_ready_to')],
      trash:[t('trash_is_empty'),t('work_you_move_to_trash')]
    }[view]
    $('emptyReview').querySelector('h2').textContent=title
    $('emptyReview').querySelector('p').textContent=description
  }
  $('resultCount').textContent=itemCount(count)
  $('approveAll').querySelector('span').textContent=(filtered?t('approve_matches'):t('approve_all'))+' ('+count+')'
  // A live refresh must never expand a selection or select a replacement result.
  const versions=new Map(shown.map(j=>[j.task_id,j.review.version]))
  for(const [id,version] of checked)if(versions.get(id)!==version)checked.delete(id)
  const key=JSON.stringify([...versions])
  if(lastList!==key){
    lastList=key
    $('jobs').replaceChildren()
    for(const j of shown)reviewRow(j)
  }
  const next=versions.has(selected)?selected:shown[Math.min(Math.max(0,previous),count-1)]?.task_id
  return openReview(next||'')
}
function reviewRow(j){
  const row=add($('jobs'),'div',''),check=add(row,'input',''),button=add(row,'button','')
  row.className='reviewRow'
  check.type='checkbox';check.setAttribute('aria-label',t('select')+j.task_id)
  check.onchange=()=>{
    if(check.checked)checked.set(j.task_id,j.review.version)
    else checked.delete(j.task_id)
    selectionChanged()
  }
  button.onclick=()=>openReview(j.task_id)
  const heading=add(button,'div','')
  heading.className='row';add(heading,'b',j.task_id)
  add(heading,'small',({research:t('memo'),plan:t('plan'),code:t('code')})[j.kind]||j.kind||'')
  add(button,'span',j.prompt).className='snippet'
  const {folder,labels}=j.review
  if(!folder&&!labels.length)return
  const tags=add(button,'div','');tags.className='tags'
  if(folder)icon(add(tags,'span',' '+folder),'folder')
  for(const name of labels){
    const tag=add(tags,'span',name);tag.className='tag'
    tag.style.setProperty('--tag',['var(--good)','var(--accent)','var(--blue)'][name.charCodeAt(0)%3])
  }
}
function openReview(id){
  const changed=selected!==id
  const pending=inspect(id)
  selectionChanged()
  if(changed){
    const list=$('jobs'),row=list.querySelector('[aria-current=true]')?.parentElement
    if(row){
      const bounds=list.getBoundingClientRect(),rect=row.getBoundingClientRect()
      if(rect.top<bounds.top)list.scrollTop+=rect.top-bounds.top
      if(rect.bottom>bounds.bottom)list.scrollTop+=rect.bottom-bounds.bottom
    }
  }
  return pending
}
function selectionChanged(){
  const count=checked.size
  for(const [i,row] of Array.from($('jobs').children).entries()){
    const id=shown[i].task_id
    row.firstElementChild.checked=checked.has(id)
    row.lastElementChild.setAttribute('aria-current',id===selected)
  }
  $('selectAll').checked=!!count&&count===shown.length
  $('selectAll').indeterminate=count>0&&count<shown.length
  $('approveAll').hidden=view!=='ready'||!shown.length||!!count
  $('approveAll').disabled=saving
  $('batch').hidden=!count
  $('batchCount').textContent=count===1?t('1_selected')+checked.keys().next().value:count+t('selected')
  $('single').hidden=!!count||!inspected||!shown.some(j=>j.task_id===selected&&j.review.version===inspected.review.version)
  const actions=$('reviewActions'),target=count?$('batch'):$('single')
  if(actions.parentElement!==target)target.append(actions)
  const allowed=view==='trash'?['restore']:[view==='ready'?'approve':'reopen','move','labels','trash']
  for(const button of actions.children){
    button.hidden=!allowed.includes(button.dataset.action)
    button.disabled=saving
  }
}
$('selectAll').onchange=()=>{
  checked.clear()
  if($('selectAll').checked)for(const j of shown)checked.set(j.task_id,j.review.version)
  selectionChanged()
}
$('deselect').onclick=()=>{checked.clear();selectionChanged()}
document.addEventListener('keydown',e=>{
  if(page!==2||e.ctrlKey||e.metaKey||e.altKey||e.target.matches('input,select,textarea')||document.querySelector('dialog[open]'))return
  const i=shown.findIndex(j=>j.task_id===selected)
  if(i<0)return
  if(e.key==='x')$('jobs').children[i].firstElementChild.click()
  const next=e.key==='j'?shown[i+1]:e.key==='k'?shown[i-1]:null
  if(next)openReview(next.task_id)
})
// Capture the exact items and versions when an action opens, even during live updates.
$('approveAll').onclick=()=>reviewAction('approve',shown,true)
for(const button of $('reviewActions').children)button.onclick=()=>{
  const targets=checked.size?shown.filter(j=>checked.has(j.task_id)):[inspected]
  reviewAction(button.dataset.action,targets)
}
function reviewAction(action,targets,all=false){
  if(saving||!targets.length)return
  const items=targets.map(j=>({task_id:j.task_id,version:j.review.version}))
  const count=itemCount(items.length)
  const move=action==='move',labels=action==='labels',naming=move||labels
  if(!naming&&!all&&items.length===1&&items[0].task_id===selected)return saveReview(action,items)

  const titles={approve:t('approve'),reopen:t('reopen'),restore:t('restore'),trash:t('move_to_trash'),move:t('move_to_folder'),labels:t('manage_labels')}
  const hints={
    approve:t('approval_moves_work_to_cleared'),
    reopen:t('these_items_will_return_to'),
    restore:t('these_items_will_return_to_alt'),
    trash:t('you_can_restore_these_items')
  }
  const preview=items.slice(0,5).map(i=>i.task_id).join(', ')+(items.length>5?t('more_count',{count:items.length-5}):'')
  $('actionTitle').textContent=titles[action]+' · '+count
  $('actionSummary').textContent=(hints[action]||'')+' '+preview
  $('applyAction').textContent=move?t('create_and_move'):labels?t('add_label'):titles[action]
  const input=$('reviewName'),choices=$('choices')
  input.value='';input.disabled=!naming;input.setCustomValidity('')
  input.oninput=()=>input.setCustomValidity('')
  $('nameLabel').hidden=!naming
  $('nameLabel').querySelector('span').textContent=move?t('new_folder'):t('new_label')
  choices.replaceChildren()
  if(naming){
    const names=new Set(reviewJobs.flatMap(j=>move?[j.review.folder]:j.review.labels))
    if(move)names.add('')
    for(const name of [...names].sort()){
      const row=add(choices,'div','')
      row.className='row'
      const used=targets.filter(j=>move?j.review.folder===name:j.review.labels.includes(name)).length
      const caption=move&&name===t('unfiled')?'“'+name+'”':name||t('unfiled')
      add(row,'span',caption+(used?' · '+used+t('of')+items.length:''))
      function choice(text,command){
        const b=add(row,'button',text)
        b.type='button';b.onclick=()=>saveReview(command,items,name)
      }
      if(used<items.length)choice(move?t('move_here'):t('add'),move?'move':'add_label')
      if(labels&&used)choice(t('remove'),'remove_label')
    }
  }
  choices.hidden=!choices.childElementCount
  $('reviewForm').onsubmit=e=>{
    e.preventDefault()
    const value=input.value.trim()
    if(naming&&(!value||[...value].length>48||/\p{Cc}/u.test(value))){
      input.setCustomValidity(t('enter_a_name_of_1'));input.reportValidity();return
    }
    saveReview(labels?'add_label':action,items,naming?value:undefined)
  }
  $('reviewDialog').showModal()
  if(naming)input.focus()
}
async function saveReview(action,items,value,undoing=false){
  if(saving)return
  saving=true
  $('reviewNotice').hidden=true
  $('reviewDialog').close()
  selectionChanged()
  try{
    const {items:updated}=await api('review',{action,items,value})
    // Keep visible checkboxes for a follow-up move or label. Never adopt
    // a concurrent edit's version for the selection or the Undo button.
    for(const {task_id,version} of updated)if(checked.has(task_id))checked.set(task_id,version)
    const inverse={approve:'reopen',reopen:'approve',trash:'restore',restore:'trash'}[action]
    const result={approve:t('moved_to_cleared'),reopen:t('reopened'),trash:t('moved_to_trash'),restore:t('restored'),
      move:value?t('moved_to')+value:t('unfiled_result'),add_label:t('labeled')+value,remove_label:t('updated_removed')+value}
    reviewNotice(itemCount(items.length)+' '+result[action],
      inverse&&!undoing?()=>saveReview(inverse,updated,undefined,true):null)
  }catch(e){reviewNotice(e.message)}
  finally{
    saving=false
    await refresh()
  }
}
function formatQuotaReset(value, now=Date.now()){
  if(!value)return ''
  if(!/^\d{4}-\d\d-\d\d(?:T| |$)/.test(value))return value
  const date=new Date(value.length===10?value+'T12:00:00Z':value)
  if(isNaN(date))return value
  if(date<=now)return t('reset_due')
  const minutes=Math.floor((date-now)/60000), hours=Math.floor(minutes/60)
  const left=hours>=24?Math.floor(hours/24)+'d '+hours%24+'h':hours+'h '+minutes%60+'m'
  const when=new Intl.DateTimeFormat(locale,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',...(value.length===10?{timeZone:'UTC'}:{})}).format(date)
  return t('reset',{left,when})
}
function meter(parent,pct,color){
  const track=add(parent,'div',''), fill=add(track,'div','')
  track.className='track'
  fill.className='fill'
  fill.style.width=Math.min(100,Math.max(0,pct))+'%'
  fill.style.background=color
}
const list=value=>value.split(',').map(x=>x.trim()).filter(Boolean)
function optionalNumber(el){
  if(!el.reportValidity())throw Error(t('enter_a_whole_number_of'))
  return el.value?Number(el.value):null
}
function switchProject(id){
  location.assign('/?project='+encodeURIComponent(id))
}
$('projects').onchange=e=>switchProject(e.target.value)
$('create').onclick=()=>$('newProject').showModal()
$('projectForm').onsubmit=async e=>{
  e.preventDefault()
  const repos=list($('repos').value)
  const p=await api('projects',{id:$('pid').value,name:$('projectName').value,repos,primary_repo:repos[0],tasks_url:$('tasksUrl').value||null,
    ...picked('createPick'),max_active_tasks:optionalNumber($('newProjectCap'))})
  switchProject(p.id)
}
$('container').onclick=async()=>{
  const {config}=await api('config')
  const names=Object.keys(config.providers).filter(n=>['openrouter','openai_compatible','workers_ai','model_server'].includes(config.providers[n].type||n))
  $('apiProviders').replaceChildren(...names.map(n=>new Option(n,n)))
  $('cloudProviders').value=names[0]||'openrouter'
  $('cloud').showModal()
}
$('cloudForm').onsubmit=async e=>{
  e.preventDefault()
  const result=await api('nodes/container',{name:$('nodeName').value,labels:list($('nodeLabels').value),
    max_concurrency:Number($('capacity').value),providers:list($('cloudProviders').value)})
  $('cloud').close()
  $('hint').textContent=result.hint?t('container_hint'):t('starting')+result.node.node_id
  refresh()
}
$('logout').onclick=async()=>{
  await fetch('/auth/logout',{method:'POST'})
  sessionStorage.removeItem('blasto_core')
  sessionStorage.removeItem('foreman')
  for(const name of Object.keys(sessionStorage))if(name.startsWith('blasto.help.'))sessionStorage.removeItem(name)
  location.reload()
}
let serverModels=[], aiConnected=false
function modelOptions(options,name,p={}){
  const preset=presets.find(item=>item.id===name)||presets.find(item=>item.id===p.type)
  const extra=(p.type||name)==='model_server'?serverModels:p.type==='claude'?['opus','sonnet','haiku']:[]
  const models=[p.model,...extra,...Object.values(p.options?.tier_models||{}),...Object.values(preset?.models||{})]
  options.replaceChildren(...[...new Set(models.filter(Boolean))].map(m=>new Option(m,m)))
}
function picker(id,blank,pick={}){
  const box=$(id)
  if(id!=='workPick')box.replaceChildren()
  const [provider,model,options]=id==='workPick'?[$('taskProvider'),$('taskModel'),$('taskModels')]:
    [add(box,'select',''),add(box,'input',''),add(box,'datalist','')]
  provider.replaceChildren()
  provider.setAttribute('aria-label',t('provider'));model.setAttribute('aria-label',t('model'))
  if(!options.id)options.id=id+'Models'
  model.setAttribute('list',options.id)
  const names=Object.keys(providers)
  if(pick.provider&&!names.includes(pick.provider))names.push(pick.provider)
  provider.append(new Option(blank,''),...names.map(n=>new Option(n,n)))
  const update=()=>{
    const p=providers[provider.value]||{}
    model.disabled=!provider.value
    model.placeholder=provider.value?t('model_alt')+(p.model||t('provider_default')):t('model')
    modelOptions(options,provider.value,p)
  }
  provider.value=pick.provider||'';model.value=pick.model||''
  provider.onchange=()=>{model.value='';update()}
  model.onfocus=()=>modelOptions(options,provider.value,providers[provider.value])
  update()
}
function picked(id){
  const [provider,model]=$(id).children||[];if(!provider)return {}
  return {provider:provider.value||null,model:model.value.trim()||null}
}
async function loadPicks(){
  const result=await api('projects')
  providers=result.providers
  current=result.projects.find(p=>p.id===result.active_project)
  const own=[current.provider,current.model].filter(Boolean).join(' / ')
  picker('workPick',own?t('project_default')+own:t('automatic'))
  picker('projectPick',t('automatic'),current)
  picker('createPick',t('automatic'))
  return result
}
function showRepo(){
  $('target').textContent=repo||t('current_checkout')
  const repos=current?.repos.length?current.repos:repo?[repo]:[]
  $('github').hidden=!repos.length
  $('github').replaceChildren()
  for(const r of repos){
    const a=add($('github'),'a',(repos.length>1?r:'GitHub')+' ↗')
    a.href='https://github.com/'+r
    a.target='_blank'
    a.rel='noopener noreferrer'
    a.title=t('open_github',{repo:r})
  }
}
async function start(){
  const {projects,active_project}=await loadPicks()
  for(const p of projects)$('projects').add(new Option(p.name,p.id))
  $('projects').value=active_project
  if(current.repos.length&&!current.repos.includes(repo))repo=current.primary_repo
  showRepo()
  if(!draft.value)draft.value=current.tasks_url||''
  updateQueueButton()
  if(location.hash==='#settings')$('nav').lastElementChild.click()
  else checkUpdate().catch(()=>{})
}
let release, updating=false
async function checkUpdate(refresh){
  release=await api('update/check'+(refresh?'?refresh=1':''))
  const r=release, found=r.update_available
  $('updateInfo').textContent=t('running')+r.current_version+' · '+(r.error||r.message||(found?r.latest_version+t('is_available'):t('latest_release_is')+r.latest_version))+
    (found&&!r.method?t('configure_updates'):'')
  $('updateHint').textContent=t('update')+r.latest_version
  $('updateHint').hidden=$('updateBadge').hidden=!found
  $('releaseLink').hidden=!r.release_url
  if(r.release_url)$('releaseLink').href=r.release_url
  $('updateStart').disabled=updating||!found||!r.method
}
function showUpdate(s){
  const box=$('updateStatus')
  box.textContent=s.message+' '
  if(s.run_url){const a=add(box,'a',t('view_deployment'));a.href=s.run_url;a.target='_blank';a.rel='noopener noreferrer'}
  return ['running','restarting'].includes(s.state)
}
async function watchUpdate(){
  if(updating)return
  updating=$('updateStart').disabled=true
  while(true){
    let s
    try{s=await api('update/status')}
    catch{$('updateStatus').textContent=t('waiting_for_the_control_plane')}
    if(s&&!showUpdate(s)){
      if(s.state==='succeeded')add($('updateStatus'),'button',t('reload_dashboard')).onclick=()=>location.reload()
      break
    }
    await new Promise(done=>setTimeout(done,3000))
  }
  updating=false
  await checkUpdate(true)
}
async function updatePanel(){
  await checkUpdate()
  if(!updating&&showUpdate(await api('update/status')))await watchUpdate()
}
$('updateHint').onclick=e=>{e.preventDefault();$('nav').lastElementChild.click()}
$('updateCheck').onclick=()=>checkUpdate(true)
$('updateStart').onclick=async()=>{
  if(!confirm(t('confirm_update',{version:release.latest_version})))return
  showUpdate(await api('update',{}))
  await watchUpdate()
}
setInterval(()=>checkUpdate().catch(()=>{}),3600000)
let editingPolicy=false
$('workerPolicy').oninput=()=>{editingPolicy=true}
$('workerPolicy').onsubmit=async e=>{
  e.preventDefault()
  await api('updates/policy',{mode:$('workerMode').value,channel:$('workerChannel').value,
    max_concurrent_updates:Number($('workerBatch').value),rollback_on_failure:$('workerRollback').checked},'PUT')
  editingPolicy=false
  await refresh()
}
async function workerAction(path,data={}){
  await api('updates/'+path,data)
  await refresh()
}
$('workerCheck').onclick=()=>workerAction('check')
$('workerRollout').onclick=()=>workerAction('rollout',{scope:'all'})
function showWorkerUpdates({policy,workers}){
  if(!editingPolicy){
    $('workerMode').value=policy.mode
    $('workerChannel').value=policy.channel
    $('workerBatch').value=policy.max_concurrent_updates
    $('workerRollback').checked=policy.rollback_on_failure
  }
  $('workerVersions').replaceChildren()
  for(const w of workers){
    const row=add($('workerVersions'),'div','')
    row.className='row'
    add(row,'strong',w.worker_id)
    add(row,'span',w.worker_classes.join(' + ')).className='badge'
    add(row,'span',w.state+(w.deferred?t('deferred'):w.queued?t('queued_label'):'')).className='badge'
    const names=Object.keys({...w.installed_versions,...w.target_versions})
    add(row,'small',names.map(k=>k+' '+(w.installed_versions[k]??'-')+' → '+(w.target_versions[k]??'-')).join(' · ')||t('no_inventory'))
    if(w.failure)add(row,'small',w.failure.message)
    const button=add(row,'button',t('rollback'))
    button.disabled=!w.can_rollback||['draining','updating','verifying','rolling_back'].includes(w.state)
    button.onclick=()=>workerAction('workers/'+encodeURIComponent(w.worker_id)+'/rollback')
  }
}
const databaseOption=c=>c.database==='hyperdrive'&&c.dialect==='mysql'?'hyperdrive_mysql':c.database
const databaseConfig=id=>id==='hyperdrive_mysql'?{database:'hyperdrive',dialect:'mysql'}:id==='hyperdrive'?{database:id,dialect:'postgres'}:{database:id}
const databaseLabel=id=>t(id==='durable_object'?'durable_object_standalone':id)
const storageFields=['objects','endpoint','bucket','region','prefix','account','container','project_id','sas_token_env','shared_key_env','credential_env','hmac_access_key_env','hmac_secret_env','service_account_env']
const storageField=k=>$(k==='container'?'containerName':k==='account'?'azureAccount':k)
function storageVisibility(){
  const type=$('objects').value
  const azure=type==='azure_blob', google=type==='gcs', s3=type==='s3'||type==='r2'
  const show={endpoint:type!=='local',prefix:type!=='local',
    bucket:s3||google,region:s3,account:azure,container:azure,project_id:google,sas_token_env:azure,
    shared_key_env:azure,credential_env:azure||google,hmac_access_key_env:google,hmac_secret_env:google,service_account_env:google}
  for(const [k,visible] of Object.entries(show)){
    const field=storageField(k)
    field.disabled=!visible
    field.parentElement.hidden=!visible
  }
  storageField('credential_env').closest('details').hidden=!(azure||google)
}
$('objects').onchange=()=>{
  $('endpoint').value=''
  $('credential_env').value=''
  storageVisibility()
}
async function storagePanel(action){
  try{
    const input=action&&{...databaseConfig($('database').value),...Object.fromEntries(storageFields.filter(k=>!storageField(k).disabled).map(k=>[k,storageField(k).value.trim()]).filter(([,v])=>v))}
    const {config,policy:p}=await api(action==='test'?'storage/test':'storage/config',input,action==='save'?'PUT':undefined)
    $('storageStatus').textContent=(action==='test'?t('test_passed'):t('configured_label'))+databaseLabel(databaseOption(config))+' · '+config.objects
    if(!action){
      $('database').value=databaseOption(config)
      for(const k of storageFields)storageField(k).value=config[k]||''
    }
    storageVisibility()
    const rules=$('storageRules')
    rules.replaceChildren()
    add(rules,'p',t('ephemeral')+p.ephemeral.join(', ')+' · '+p.ttl_seconds/3600+t('h_ttl'))
    add(rules,'p',t('durable')+p.durable.join(', ')+t('and_payloads_over')+p.max_bytes+t('bytes'))
    add(rules,'p',t('warn_below')+p.warn_pct+t('free_disk_block_allocations_and_clean')+p.block_pct+'%.')
  }catch(e){$('storageStatus').textContent=e.message}
}
$('testStorage').onclick=()=>storagePanel('test')
$('saveStorage').onclick=()=>storagePanel('save')
for(const button of document.querySelectorAll('[data-database]'))button.onclick=async()=>{
  // Load the saved settings first so they cannot replace the choice.
  await storagePanel()
  $('nav').children[4].click()
  $('storageOptions').open=true
  $('database').value=button.dataset.database
  $('storageOptions').scrollIntoView()
}
const gib=bytes=>(bytes/2**30).toFixed(1)+' GiB'
function showTelemetry(a,{capabilities:c={},telemetry={}}){
  if(telemetry.disk_total_bytes){
    const low=telemetry.disk_free_pct<10
    add(a,'p',(low?t('low_disk'):t('disk'))+gib(telemetry.disk_free_bytes)+t('free_of')+gib(telemetry.disk_total_bytes)).className=low?'minus':''
    meter(a,100-telemetry.disk_free_pct,low?'var(--bad)':'var(--good)')
  }
  const free=telemetry.mem_free_bytes==null?'':gib(telemetry.mem_free_bytes)+t('free_of')
  add(a,'p',[telemetry.mem_total_bytes&&t('ram')+free+gib(telemetry.mem_total_bytes),telemetry.cpu_count&&telemetry.cpu_count+t('cpus'),
    telemetry.load_avg&&t('load')+telemetry.load_avg.join(' ')].filter(Boolean).join(' · '))
  if(!c.features)return
  const tools=Object.entries(c.toolchains||{}).map(([name,version])=>(name+' '+version).trim())
  add(a,'small',[c.os,c.arch,...tools,c.features.includes('browser')?t('browser_ready'):t('no_browser'),
    ...c.features.filter(f=>f!=='browser'&&f!=='docker')].filter(Boolean).join(' · '))
}
let watched, frames
const browserPost=(verb,data)=>api('browser/sessions/'+watched.session_id+'/'+verb,{...data,actor:'human'})
function watchBrowser(id){
  frames=new EventSource('/api/browser/sessions/'+id+'/stream?format=sse')
  frames.onmessage=e=>{
    watched=JSON.parse(e.data)
    const human=watched.controller==='human'
    $('browserTitle').textContent=watched.title||t('browser_label')
    $('browserStatus').textContent=watched.url+' · '+(human?t('you_have_control_click_the_page'):t('ai_has_control'))
    if(watched.frame)$('browserFrame').src=watched.frame
    $('browserInput').hidden=!human
    $('takeover').textContent=human?t('hand_back_to_ai'):t('take_control')
    if(!$('browserDialog').open)$('browserDialog').showModal()
    if(watched.status!=='active')$('browserDialog').close()
  }
}
$('browserDialog').onclose=()=>{frames.close();$('browserText').value='';$('browserFrame').src=''}
$('takeover').onclick=()=>browserPost('control',{controller:watched.controller==='human'?'ai':'human'})
$('browserFrame').onclick=async e=>{
  if(watched.controller!=='human')return
  const {width,height}=watched.viewport, box=e.target
  await browserPost('action',{action:'click',x:Math.round(e.offsetX*width/box.clientWidth),y:Math.round(e.offsetY*height/box.clientHeight)})
}
$('browserForm').onsubmit=async e=>{
  e.preventDefault()
  await browserPost('action',{action:'type',text:$('browserText').value})
  $('browserText').value=''
}
$('browserEnter').onclick=()=>browserPost('action',{action:'key',key:'Enter'})
async function refresh(){
  const request=++refreshId, s=await api('state')
  if(request!==refreshId||(page===2&&saving))return
  lastRefresh=Date.now()
  serverModels=(s.nodes||[]).filter(n=>n.role==='model_server'&&n.status==='online').flatMap(n=>n.models)
  paused=s.paused
  $('version').textContent=t('job_counts',s.counts)
  $('badge').textContent=s.counts.needs_human
  reviewJobs=s.jobs.filter(j=>j.review)
  $('reviewBadge').textContent=reviewJobs.filter(j=>reviewView(j)==='ready').length
  $('toggle').textContent=paused?t('start'):t('pause')
  if(page===6)return loadSchedules()
  if(page===4){
    const updates=await api('updates/status')
    if(request!==refreshId)return
    showWorkerUpdates(updates)
    if(!$('storageStatus').textContent)storagePanel()
    api('health/fleet').then(({events})=>{
      const log=$('recoveries')
      log.replaceChildren()
      if(!events.length)add(log,'p',t('no_recoveries_recorded'))
      for(const e of events.slice(-5).reverse())add(log,'p',new Date(e.at*1000).toLocaleString(locale)+' · '+e.node_id+' · '+e.reason+' · '+e.scopes.length+t('released'))
    }).catch(()=>{$('recoveries').textContent=t('recovery_history_unavailable')})
    const {sessions}=await api('browser/sessions?status=active')
    if(request!==refreshId)return
    $('browsers').replaceChildren()
    if(!sessions.length)add($('browsers'),'p',t('no_active_browser_sessions'))
    for(const b of sessions){
      const a=add($('browsers'),'article','')
      add(a,'strong',b.title||b.url)
      add(a,'p',[b.url,b.worker_id,b.bot_id,b.controller==='human'?t('human_in_control'):t('ai_in_control')].filter(Boolean).join(' · '))
      add(a,'button',t('watch')).onclick=()=>watchBrowser(b.id)
    }
    const {workspaces}=await api('workspaces?project_id='+encodeURIComponent(project))
    if(request!==refreshId)return
    $('workspaces').replaceChildren()
    if(!workspaces.length)add($('workspaces'),'p',t('no_workspaces_for_this_project'))
    for(const w of workspaces){
      const row=add($('workspaces'),'article','')
      add(row,'strong',[w.workspace_id,w.worker_id,w.status].join(' · '))
      add(row,'button',t('clean_up')).onclick=async()=>{
        if(confirm(t('delete_this_workspace_and_its_snapshot'))){
          await api('workspaces/'+w.workspace_id,{},'DELETE')
          refresh()
        }
      }
    }
    $('nodes').replaceChildren()
    for(const n of s.nodes){
      const a=add($('nodes'),'article','')
      add(a,'strong',[n.node_id,nodeLabels[n.status]||n.status,n.health!==n.status&&(nodeLabels[n.health]||n.health)].filter(Boolean).join(' · '))
      if(n.role==='model_server'){
        add(a,'p',[t('server_pool'),n.backend,n.endpoint_url,...n.labels,...n.models].join(' · '))
        add(a,'p',t('server_requests',{count:n.active_requests.toLocaleString(locale),max:n.max_concurrency.toLocaleString(locale)}))
        if(!n.revoked)add(a,'button',t('revoke')).onclick=async()=>{if(confirm(t('release_jobs_and_revoke_this'))){await api('nodes/'+n.node_id+'/revoke',{});refresh()}}
        continue
      }
      if(n.disk_free_pct!=null)add(a,'p',Math.round(n.disk_free_pct)+t('disk_free')+Math.round(n.ram_pressure_pct)+t('ram_used')+n.failure_streak+t('failures'))
      if(!n.revoked)add(a,'button',t('recover')).onclick=async()=>{
        if(confirm(t('release_active_tasks_for_reassignment'))){await api('workers/'+n.node_id+'/recover',{});refresh()}
      }
      add(a,'p',[n.managed?'Cloudflare Container':n.hostname,n.version,n.repo,...n.labels||[],...n.providers||[]].filter(Boolean).join(' · '))
      if(n.toolchains?.length)add(a,'p',t('toolchains')+n.toolchains.join(', '))
      const leases=n.active_leases.map(l=>{
        const path=(l.project||'default')+'/'+l.task_id
        return l.title&&l.title!==l.task_id?l.title+' ('+path+')':path
      })
      add(a,'p',[leases.length+'/'+n.max_concurrency+t('active'),...leases].join(' · '))
      showTelemetry(a,n)
      if(!n.revoked)add(a,'button',t('revoke')).onclick=async()=>{if(confirm(t('release_jobs_and_revoke_this'))){await api('nodes/'+n.node_id+'/revoke',{});refresh()}}
    }
  }
  if(page===3){
    $('metrics').replaceChildren()
    for(const [name,m] of Object.entries(s.provider_metrics)){
      const a=add($('metrics'),'article','')
      const cost={included:t('included'),free:t('free'),paid:t('paid')}[m.cost]||t('included')
      const head=add(a,'div','');head.className='row'
      add(head,'strong',name);add(head,'span',cost).className='badge'
      const pct=m.quota_remaining_pct
      if(pct!=null){
        const color=pct>=40?'var(--good)':pct>=15?'#ca8916':'var(--bad)'
        const q=add(a,'b',pct+t('quota_remaining'));q.className='quota';q.style.color=color
        meter(a,pct,color)
      }else add(a,'p',t('quota_unavailable'))
      add(a,'small',formatQuotaReset(m.quota_reset_at))
      const active=m.active_jobs||0, max=m.max_concurrency||1
      add(a,'p',active+' / '+max+t('active'))
      meter(a,100*active/max,'var(--muted)')
      add(a,'p',['completed','failed','fallbacks','rate_limits'].map(k=>metricLabels[k]+' '+(m[k]||0)).join(' · '))
      add(a,'small',(m.policy||'')+t('weight')+(m.weight||1)+t('avg')+(m.avg_duration_s||0)+t('s_cooldown')+Math.ceil(m.cooldown_remaining_s||0)+'s')
    }
  }
  if(page>2)return
  const fleet=new Map(s.jobs.filter(j=>j.id).map(j=>[j.id,j]))
  if(!page)$('taskIds').replaceChildren(...Array.from(fleet,([id,j])=>new Option(j.prompt.slice(0,60),id)))
  if(page===2)return renderInbox()
  const jobs=s.jobs.filter(j=>!j.review?.trashed&&(!page||j.status==='needs_human'))
  $('jobs').replaceChildren()
  if(!jobs.some(j=>j.task_id===selected))selected=jobs[0]?.task_id||''
  for(const j of jobs){
    const b=add($('jobs'),'button','')
    showJobTitle(b,j,j.node_id||j.provider||j.stream,routeText(j.resolved))
    if(j.task_id===selected)b.className='selected'
    const badge=add(b,'span',statusText(j));badge.className='badge';badge.dataset.status=j.status
    if(j.id&&j.status==='waiting'){
      const unmet=j.depends_on?.filter(id=>!['review','completed'].includes(fleet.get(id)?.status))
      if(unmet?.length)add(b,'div',t('waiting_for')+unmet.join(', '))
    }
    b.onclick=()=>inspect(j.task_id)
  }
  await inspect(selected)
}
$('emergency').onclick=async()=>{
  try{
    await api('trust/kill-switch/pause',{scope:'tenant',surface:'admin'})
    $('resumeTrust').hidden=false
    alert(t('trust_stopped'))
    refresh()
  }catch(error){alert(error.message)}
}
$('resumeTrust').onclick=async()=>{
  const reason=prompt(t('trust_reason'))
  if(!reason?.trim())return
  try{
    await api('trust/kill-switch/resume',{scope:'tenant',surface:'admin',reason})
    $('resumeTrust').hidden=true
    refresh()
  }catch(error){alert(error.message)}
}
api('trust/kill-switch').then(result=>{$('resumeTrust').hidden=!result.stops.some(s=>s.scope==='tenant')}).catch(()=>{})
$('toggle').onclick=async()=>{await api('control',{action:paused?'resume':'pause'});refresh()}
form.onsubmit=async e=>{e.preventDefault();await api('jobs/'+selected+'/answer',{answer:input.value});asked='';refresh()}
$('appendForm').onsubmit=async e=>{
  e.preventDefault()
  const id=$('appendForm').dataset.job, box=$('appendText'), text=box.value
  box.value=''
  try{await api('jobs/'+id+'/append',{text})}
  catch(error){if($('appendForm').dataset.job===id)box.value=text;throw error}
  refresh()
}
const draft=$('spec'), send=$('send'), queueStatus=$('queueStatus')
function updateQueueButton(){
  send.disabled=draft.readOnly||!draft.value.trim()
  send.setAttribute('aria-busy',draft.readOnly)
  send.textContent=draft.readOnly?t('queueing'):t('queue_work')
}
draft.oninput=()=>{queueStatus.textContent='';updateQueueButton()}
send.onclick=async()=>{
  const spec=draft.value.trim()
  if(draft.readOnly||send.disabled||!spec)return
  const pick=picked('workPick')
  let body={spec,kind:$('kind').value,work_type:$('workType').value,repo,...pick}
  if(spec.startsWith('[')||spec.startsWith('{')){
    try{
      const v=JSON.parse(spec)
      body=v.tasks
        ? {tasks:v.tasks,serial:v.serial,depends_on:v.depends_on,repo,...pick}
        : {tasks:Array.isArray(v)?v:[v],repo,...pick}
    }catch{}
  }
  const ids=list($('dependsOn').value)
  if(ids.length){
    if(body.depends_on!==undefined&&!Array.isArray(body.depends_on))throw Error(t('expected_an_array_of_task'))
    body.depends_on=[...new Set([...(body.depends_on||[]),...ids])]
  }
  if($('serial').checked){
    if(!body.tasks)throw Error(t('paste_a_json_task_array'))
    body.serial=true
  }
  draft.readOnly=$('kind').disabled=true
  updateQueueButton()
  queueStatus.textContent=''
  try{
    const {task_ids,routes}=await api('tasks/submit',body)
    queueStatus.className='plus'
    queueStatus.textContent=['✓ '+task_ids.length+(task_ids.length===1?t('task_queued'):t('tasks_queued')),
      routes?.length===1&&routeText(routes[0])].filter(Boolean).join(' · ')
    draft.value=$('dependsOn').value=''
    $('serial').checked=false
  }catch(error){
    queueStatus.className='minus'
    const messages={
      400:t('could_not_queue_work_check'),
      401:t('could_not_queue_work_check_alt'),
      409:t('duplicate_task_id_check_workers')
    }
    queueStatus.textContent=messages[error.status]||t('could_not_confirm_submission_check')
    return
  }finally{
    draft.readOnly=$('kind').disabled=false
    updateQueueButton()
  }
  refresh()
}
function copyButton(id,text){
  const button=$(id), label=button.textContent
  button.onclick=async()=>{
    await navigator.clipboard.writeText(text)
    button.textContent=t('server_copied')
    setTimeout(()=>button.textContent=label,1500)
  }
}
$('addServer').onclick=()=>{
  $('serverForm').reset()
  $('serverMode').onchange()
  $('serverDialog').showModal()
}
$('serverMode').onchange=()=>{
  const mode=$('serverMode').value, external=mode==='external'
  $('externalModels').hidden=$('models').disabled=!external
  $('serverAction').textContent=external?t('server_register'):t('server_create',{mode})
  $('serverNote').textContent=external?t('server_external_note'):
    t('server_agent_note')
}
const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'"
$('serverForm').onsubmit=async e=>{
  e.preventDefault()
  $('serverDialog').querySelector('.minus')?.remove()
  const mode=$('serverMode').value
  let endpoint
  try{endpoint=new URL($('serverEndpoint').value)}catch{}
  if(!endpoint||!['http:','https:'].includes(endpoint.protocol)||/[@?#]/.test(endpoint.href)||endpoint.port==='0')
    throw Error(t('server_invalid'))
  const node={node_id:$('serverId').value,backend:$('backend').value,endpoint_url:endpoint.href,
    max_concurrency:Number($('serverCapacity').value),labels:list($('serverLabels').value)}
  if(mode==='external'){
    await api('nodes/model-server',{...node,models:list($('models').value)})
    $('serverDialog').close()
    return refresh()
  }
  const {control_plane,token}=await api('nodes/tokens',{role:'model_server'})
  if(!$('serverDialog').open)return
  const command=mode==='CLI'?'blasto model-server':
    'docker run --rm -e BLASTO_NODE_TOKEN python:3.12-slim sh -c '+
    quote('pip install -q https://github.com/blastoinc/core/archive/refs/heads/main.zip && exec blasto model-server "$@"')+' sh'
  $('serverCommand').textContent="(read -rsp " + quote(t('server_prompt')) + " BLASTO_NODE_TOKEN && export BLASTO_NODE_TOKEN && "+
    command+' --control-plane '+quote(control_plane)+' --node-id '+quote(node.node_id)+' --backend '+node.backend+
    ' --endpoint-url '+quote(node.endpoint_url)+' --max-concurrency '+node.max_concurrency+' --labels='+quote(node.labels.join(','))+')'
  copyButton('copyPreset',$('serverCommand').textContent)
  copyButton('copyToken',token)
  $('serverForm').hidden=true
  $('serverPreset').hidden=false
}
$('serverDialog').onclose=()=>{
  $('serverForm').hidden=false
  $('serverPreset').hidden=true
  $('copyToken').onclick=null
  $('serverDialog').querySelector('.minus')?.remove()
}
async function aiStatus(){
  const status=await api('workers-ai/status')
  aiConnected=status.connected
  $('accountId').value=status.account_id||''
  $('aiStatus').textContent=status.connected?t('server_connected')+' · ****':t('server_disconnected')
  $('aiDisconnect').hidden=!status.connected
}
$('workersAi').onsubmit=async e=>{
  e.preventDefault()
  const token=$('aiToken').value
  $('aiToken').value=''
  await api('workers-ai/connect',{account_id:$('accountId').value.trim(),token})
  await aiStatus()
}
$('aiDisconnect').onclick=async()=>{await api('workers-ai/disconnect',{});await aiStatus()}
$('join').onclick=async()=>{$('command').textContent=(await api('nodes/tokens',{})).join_command.replace(/^\S+ /,'blasto ');$('modal').showModal()}
$('copy').onclick=()=>navigator.clipboard.writeText($('command').textContent)
$('close').onclick=()=>$('modal').close()
$('modal').onclose=()=>$('command').textContent=''
const presets=__PRESETS__
const presetGroups={subscription_cli:t('subscription_cli'),cloud_api:t('cloud_api'),self_hosted:t('self_hosted')}
function showPresets(){
  const group=$('presetGroup').value, query=$('presetSearch').value.trim().toLowerCase()
  $('presets').replaceChildren()
  for(const p of presets){
    const models=[...new Set(Object.values(p.models))].join(' → ')
    const details=[presetGroups[p.category],t(p.cost),p.env,models].filter(Boolean).join(' · ')
    if(group&&p.category!==group||!(p.label+' '+details).toLowerCase().includes(query))continue
    const row=add($('presets'),'div','');row.className='row preset'
    const text=add(row,'span',p.label);add(text,'small',details)
    const button=add(row,'button',p.local?t('local_config'):cfg?.providers[p.id]?t('added'):t('add'))
    button.setAttribute('aria-label',button.textContent+' '+p.label)
    button.disabled=!p.local&&!!cfg?.providers[p.id]
    button.onclick=()=>p.local?showLocalPreset(row,p):addPreset(p)
  }
  if(!$('presets').childElementCount)add($('presets'),'p',t('no_matching_presets'))
}
function showLocalPreset(row,p){
  const shown=row.querySelector('pre')
  if(shown)return shown.remove()
  add(row,'pre',t('runs_a_command_so_it')+JSON.stringify({providers:{[p.id]:p.config}},null,2))
}
function modelSettings(name){
  const select=$('modelProvider')
  select.replaceChildren(...Object.keys(cfg.providers).map(n=>new Option(n,n)))
  if(name)select.value=name
  $('addPool').disabled=!!cfg.providers.model_server
  select.onchange()
}
$('modelProvider').onchange=()=>{
  const name=$('modelProvider').value, p=cfg.providers[name]
  $('providerModel').value=p?.model||''
  modelOptions($('providerModels'),name,p)
}
$('providerModel').oninput=()=>{
  const p=cfg.providers[$('modelProvider').value], value=$('providerModel').value.trim()
  if(value)p.model=value
  else delete p.model
  $('json').value=JSON.stringify(cfg,null,2)
}
$('addPool').onclick=()=>addPreset({id:'model_server',config:{model:serverModels[0]||''}})
function addPreset(p){
  if(p.id==='workers_ai'&&aiConnected){
    const {model,cost,options}=p.config
    p={...p,env:null,config:{model,cost,options:{tier_models:options.tier_models}}}
  }
  if($('advanced').open)cfg=JSON.parse($('json').value)
  if(!cfg.providers[p.id]){
    cfg.providers[p.id]=structuredClone(p.config)
    $('preferred').add(new Option(p.id,p.id))
    if(cfg.default_providers?.length)(cfg.default_fallback??=[]).push(p.id)
  }
  $('json').value=JSON.stringify(cfg,null,2)
  modelSettings(p.id)
  const notes=[p.id+t('configured')]
  if(/YOUR|your-/.test(JSON.stringify(p.config)))notes.push(t('replace_the_placeholders_in_advanced'))
  if(p.env)notes.push(t('set_variable',{name:p.env}))
  if(p.cost==='paid'&&!cfg.allow_paid_fallback)notes.push(t('needs_allow_paid_fallback'))
  $('saved').textContent=[...notes,t('save_settings_to_apply')].join(' · ')
  showPresets()
}
$('presetGroup').onchange=$('presetSearch').oninput=showPresets
function cliProviders(){
  return Object.entries(cfg.providers).filter(([n,p])=>['codex','claude','gemini_cli','grok'].includes(p.type||n)).map(([,p])=>p)
}
$('paid').onchange=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  cfg.allow_paid_fallback=$('paid').checked
  $('json').value=JSON.stringify(cfg,null,2)
}
$('autoPick').onchange=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  cfg.router={...cfg.router,auto_model_selection:$('autoPick').checked}
  $('json').value=JSON.stringify(cfg,null,2)
}
$('saveProject').onclick=async()=>{
  await api('projects/'+project,{...picked('projectPick'),max_active_tasks:optionalNumber($('projectCap'))},'PUT')
  await loadPicks()
  $('projectSaved').textContent=t('saved')
}
let connections=[], catalog=[], editing=null
const serviceFor=id=>catalog.find(c=>c.provider===id)
function renderConnections(){
  const rows=$('accounts'), query=$('connectionSearch').value.trim().toLowerCase(), category=$('category').value
  rows.replaceChildren()
  for(const c of connections){
    const service=serviceFor(c.provider)
    if(category&&category!==service.category)continue
    if(![service.display_name,c.provider,c.account_label,...c.env_vars,...c.projects].join(' ').toLowerCase().includes(query))continue
    const row=add(rows,'div',''), info=add(row,'div',''), name=add(info,'div','')
    row.className=name.className='row';info.className='identity'
    add(name,'b',c.account_label)
    if(c.is_default)add(name,'span',t('default')).className='badge plus'
    const scope=c.projects.includes('*')?t('all_projects'):t('projects')+c.projects.join(', ')
    const mode=c.provider==='custom'?'':c.auth_mode==='oauth'?'OAuth':t('api_key_token')
    add(info,'small',[service.display_name,mode,scope,c.status==='connected'?t('connected'):c.status].filter(Boolean).join(' · '))
    const fields=add(info,'div','');fields.className='row'
    for(const key of c.env_vars)add(fields,'code',key+' '+c.masked_preview[key])
    if(!c.is_default)
      add(row,'button',t('set_default')).onclick=()=>changeConnection(c,{is_default:true})
    add(row,'button',t('edit')).onclick=()=>openConnection(c.provider,c)
    add(row,'button',t('delete_alt')).onclick=()=>{
      if(confirm(t('confirm_credentials',{account:c.account_label})))return changeConnection(c)
    }
  }
  if(!rows.childElementCount)add(rows,'p',connections.length?t('no_matches_try_another_search'):
    t('add_a_service_account_or'))
}
$('category').onchange=$('connectionSearch').oninput=renderConnections
async function reloadConnections(message='',provider='github'){
  connections=(await api('connections')).connections
  renderConnections()
  $('vaultStatus').textContent=message
  $('newConnection').disabled=$('newSecret').disabled=false
  if(provider!=='github')return
  const accounts=connections.filter(c=>c.provider==='github'&&(c.projects.includes('*')||c.projects.includes(project)))
  const selected=accounts.find(a=>a.id===localStorage[accountKey])
  const automatic=accounts.find(a=>a.is_default)||accounts[0]
  if(!selected)localStorage.removeItem(accountKey)
  $('githubAccount').replaceChildren(new Option(automatic?t('automatic_alt')+automatic.account_label:t('no_github_account'),''),
    ...accounts.map(a=>new Option(a.account_label,a.id)))
  $('githubAccount').value=selected?.id||''
  $('githubAccount').disabled=!accounts.length
  loadRepos()
}
async function changeConnection(c,update){
  await api('connections/'+c.id,update,update?'PATCH':'DELETE')
  await reloadConnections(update?t('default_account_updated'):t('deleted')+c.account_label+'.',c.provider)
}
function openConnection(provider,c=null){
  editing=c
  $('connectionForm').reset()
  $('service').value=provider
  $('service').disabled=!!c
  $('connectionProjects').value=c?c.projects.join(', '):project
  $('secretName').value=c?.provider==='custom'?c.env_vars[0]:''
  $('accountLabel').value=c?.account_label===$('secretName').value?'':c?.account_label||''
  renderCredentials()
  $('connectionDialog').showModal()
}
function renderCredentials(){
  const s=serviceFor($('service').value), custom=s.provider==='custom'
  const oauth=editing?.auth_mode==='oauth'
  $('connectionTitle').textContent=(editing?t('edit_alt'):t('add_alt'))+(custom?t('custom_secret'):t('connection'))
  $('labelCaption').textContent=custom?t('label_optional'):t('account_label')
  $('accountLabel').required=!custom
  $('accountLabel').placeholder=custom?t('short_description'):t('my')+s.display_name
  $('defaultLabel').hidden=custom
  $('secretNameLabel').hidden=$('secretName').disabled=!custom
  $('secretName').required=custom
  const first=!connections.some(c=>c.provider===s.provider)
  $('defaultAccount').checked=$('defaultAccount').disabled=first||!!editing?.is_default
  $('connectionOAuth').hidden=!!editing||!s.oauth_available
  $('connectionOAuth').textContent=t('connect_oauth',{service:s.display_name})
  $('authMode').hidden=custom
  $('authMode').textContent=oauth?'OAuth':t('api_key_token')
  $('oauthReason').hidden=!!editing||s.oauth_available||!s.auth_modes.includes('oauth')
  $('oauthReason').textContent=s.oauth_reason?t('oauth_reason'):''
  $('serviceHint').textContent=!editing?s.hint:oauth?t('edit_the_label_or_scope'):t('leave_a_value_blank_to')
  $('saveConnection').textContent=editing?t('save_changes'):custom?t('save_secret'):t('save_connection')
  $('connectionError').textContent=''
  const fields=$('credentials');fields.replaceChildren()
  if(oauth)return
  for(const key of custom?['value']:s.env_vars){
    if(s.provider==='github'&&key==='GH_TOKEN')continue // alias for GITHUB_TOKEN
    const optional=s.optional.includes(key)
    const label=add(fields,'label',custom?t('value'):key+(optional?t('optional'):''))
    // Password inputs strip line breaks from pasted keys and JSON.
    const multiline=custom||key==='GOOGLE_APPLICATION_CREDENTIALS_JSON'
    const field=add(label,multiline?'textarea':'input','')
    if(!multiline)field.type='password'
    field.spellcheck=false;field.autocomplete='off';field.dataset.key=key
    field.required=!editing&&!optional
    const preview=editing?.masked_preview[custom?editing.env_vars[0]:key]
    field.placeholder=preview||''
    if(optional&&preview){
      const clear=add(fields,'label',''), box=add(clear,'input','')
      clear.className='row';box.type='checkbox'
      clear.append(t('remove_alt')+key)
      box.onchange=()=>field.disabled=box.checked
    }
  }
}
$('newConnection').onclick=()=>openConnection(catalog.find(c=>c.provider!=='custom').provider)
$('newSecret').onclick=()=>openConnection('custom')
$('service').onchange=renderCredentials
$('connectionDialog').onclose=()=>{
  $('credentials').replaceChildren()
  $('connectionForm').reset()
  editing=null
}
async function saveConnection(oauth){
  if(!$('accountLabel').reportValidity()||!$('connectionProjects').reportValidity())return
  const provider=$('service').value, projects=list($('connectionProjects').value)
  if(!projects.length||projects.includes('*')&&projects.length>1){
    $('connectionError').textContent=t('enter_project_ids_or_a')
    return
  }
  const data={provider,projects,account_label:$('accountLabel').value.trim()}
  if(provider!=='custom')data.is_default=$('defaultAccount').checked
  $('saveConnection').disabled=$('connectionOAuth').disabled=true
  try{
    if(oauth){
      const {url}=await api('connections/oauth/'+provider+'/start',data)
      $('credentials').replaceChildren()
      return location.assign(url)
    }
    const env={}
    for(const field of $('credentials').querySelectorAll('[data-key]')){
      if(field.disabled)env[field.dataset.key]=null
      else if(field.value)env[field.dataset.key]=field.value
    }
    if(provider==='custom')Object.assign(data,{name:$('secretName').value,...env})
    else if(Object.keys(env).length)data.env=env
    await api(editing?'connections/'+editing.id:'connections',data,editing?'PATCH':'POST')
    $('connectionDialog').close()
  }catch(error){
    $('connectionError').textContent=error.message
    return
  }finally{
    $('saveConnection').disabled=$('connectionOAuth').disabled=false
  }
  $('connectionSearch').value=$('category').value=''
  await reloadConnections(provider==='custom'?t('secret_saved'):t('connection_saved'),provider)
}
$('connectionOAuth').onclick=()=>saveConnection(true)
$('connectionForm').onsubmit=e=>{e.preventDefault();return saveConnection(false)}
const categoryNames={
  'Email & Productivity':t('hub_productivity'),
  'Project & Docs':t('hub_docs'),
  'Dev & Ops':t('hub_ops'),
  'CRM/Support/Finance':t('hub_crm'),
  'Communication':t('hub_communication'),
  'Files & Scheduling':t('hub_files'),
  'Custom Connections':t('hub_custom_group'),
  'Cloud & Infra':t('category_cloud'),
  'Development & CI':t('category_development'),
  'Observability':t('category_observability'),
  'Payments & Messaging':t('category_payments'),
  'AI & Voice':t('category_ai'),
  'Custom':t('category_custom')
}
async function loadHub(){
 const status=$('hubStatus')
 const run=fn=>async e=>{e.preventDefault();try{await fn()}catch(err){status.textContent=err.message}}
 const button=(parent,text,fn)=>{const b=add(parent,'button',text);b.onclick=run(fn);return b}
 const request=(path,...args)=>api('connectors/'+path,...args)
 const {providers,categories}=await request('providers')
 const manual=p=>{
  const mail=p&&['apple','imap_smtp'].includes(p.provider)
  const dialog=$('hubDialog'),form=$('hubForm')
  form.reset()
  $('hubTitle').textContent=p?p.display_name:$('hubNew').textContent
  $('hubName').value=p?p.display_name:''
  $('hubType').hidden=!!p
  $('hubEmail').hidden=!!p&&!mail
  $('hubPassword').required=!!p
  $('hubPreset').hidden=!p?.presets
  $('hubPreset').replaceChildren(...Object.keys(p?.presets||{}).map(k=>new Option(t('hub_'+k),k)))
  const change=()=>{$('hubUrl').hidden=!!p&&$('hubPreset').value!=='custom';$('hubUrl').required=!$('hubUrl').hidden}
  $('hubPreset').onchange=change;change()
  $('hubCancel').onclick=()=>dialog.close()
  dialog.onclose=()=>form.reset()
  form.onsubmit=run(async()=>{
   const type=$('hubType').value,url=$('hubUrl').value,secret=$('hubPassword').value
   const d={account_label:$('hubName').value,email:$('hubEmail').value}
   if(p){
    d.provider=p.provider
    if(p.presets){d.preset=$('hubPreset').value;if(d.preset==='custom')d.imap=url}
   }else{d.type=type;if(type==='mail_dav')d.imap=url;else d.url=url}
   if(secret)d.credentials=mail||(!p&&type==='mail_dav')?{app_password:secret}:!p&&type==='webhook'?{hmac_secret:secret}:{token:secret}
   dialog.close()
   await request(p?'accounts':'custom',d);await accounts()
  })
  dialog.showModal()
 }
 $('hubNew').onclick=()=>manual()
 async function accounts(){
  const parent=$('hubAccounts'); parent.replaceChildren()
  for(const kind of ['accounts','custom']){
   for(const a of (await request(kind))[kind]){
    const row=add(parent,'div','');row.className='row'
    const provider=a.type?t('hub_'+a.type):providers.find(p=>p.provider===a.provider)?.display_name||a.provider
    add(row,'b',a.account_label);add(row,'small',provider+' · '+t('hub_'+a.health))
    const path=kind+'/'+a.id
    button(row,t('hub_test'),async()=>{await request(path+'/test',{});status.textContent=t('hub_success');await accounts()})
    button(row,t('disconnect'),async()=>{await request(path,undefined,'DELETE');await accounts()})
   }
  }
 }
 function render(){
  const parent=$('hubProviders'),term=$('hubFilter').value.toLocaleLowerCase(locale)
  parent.replaceChildren()
  for(const group of categories){
   const label=categoryNames[group]||group
   const matches=providers.filter(p=>p.category===group&&p.provider!=='custom'&&(p.display_name+' '+p.provider+' '+label).toLocaleLowerCase(locale).includes(term))
   if(!matches.length)continue
   const section=add(parent,'details','');section.open=!!term||group==='Email & Productivity'
   add(section,'summary',label+' · '+matches.length.toLocaleString(locale))
   for(const p of matches){
    const row=add(section,'div','');row.className='row';row.style.marginBlock='10px'
    add(row,'b',p.display_name).style.marginRight='auto'
    if(p.auth_modes.includes('oauth')){
     add(row,'small',t('hub_'+p.oauth_mode))
     const b=button(row,t('hub_oauth'),async()=>{location.assign((await request('oauth/'+p.provider+'/start',{})).authorize_url)})
     b.className='primary';b.disabled=!p.oauth_available
    }
    button(row,t('hub_manual'),()=>manual(p))
   }
  }
 }
 $('hubFilter').oninput=render;render();await accounts()
}
async function recoveryPanel(action){
  const describe=value=>t('recovery_'+value.replaceAll(' ','_'))
  const buttons=[$('makeSnapshot'),$('safeRollout'),$('recover')]
  const result=$('recoveryResult')
  buttons.forEach(b=>b.disabled=true)
  try{
    if(action){
      result.textContent=t('working')+'…'
      const r=await api(action,action==='updates/rollback'?{snapshot_id:$('snapshotList').value,component:$('restoreScope').value||undefined}:{})
      result.textContent=!r.ok?describe(r.incident.reason)+' · '+t('recovery_check'):
        r.steps?t('recovery_summary',{updated:r.steps.filter(x=>x.status==='updated').length,skipped:r.steps.filter(x=>x.status==='skipped').length}):t('done')
    }
    const {components,migrations,snapshots,watchdog,active,incidents}=await api('recovery/status')
    const labels={core:'Blasto Core',admin:'Blasto Admin',bots:'Blasto Bots',vibe:'Blasto Vibe',pulse:'Blasto Pulse',
      worker_regular:t('recovery_regular'),worker_ai:t('recovery_ai')}
    const line=text=>Object.assign(document.createElement('p'),{textContent:text})
    $('watchdog').textContent=t('recovery_watchdog',{count:watchdog.threshold,minutes:watchdog.window_seconds/60})+
      (active?' · '+t('recovery_active'):incidents.length?' · '+t('recovery_last')+' · '+describe(incidents.at(-1).reason):'')
    $('componentList').replaceChildren(...components.map(c=>line(labels[c.component]+' · '+c.current_version+
      ' → '+c.target_version+' · '+t('recovery_schema')+' '+c.schema_version+' · '+describe(c.health_status)+' · '+t('recovery_crashes')+' '+c.crash_count+
      (c.safe_mode?' · '+t('recovery_safe'):'')+(c.update_adapter_configured?'':' · '+t('recovery_adapter')))))
    $('migrationList').replaceChildren(...(migrations.length?migrations.slice().reverse().map(m=>
      line(labels[m.component]+' · '+t('recovery_schema')+' '+m.version+' · '+m.checksum.slice(0,12))):[line(t('recovery_empty'))]))
    $('snapshotList').replaceChildren(...snapshots.reverse().map(s=>new Option(new Date(s.created_at*1000).toLocaleString(locale)+' · '+s.id.slice(0,8),s.id)))
    $('snapshotList').onchange=()=>{
      const scope=snapshots.find(s=>s.id===$('snapshotList').value)?.component
      $('restoreScope').replaceChildren(...(scope?[new Option(labels[scope],scope)]:[new Option(t('recovery_all'),''),
        ...components.filter(c=>c.update_adapter_configured).map(c=>new Option(labels[c.component],c.component))]))
    }
    $('snapshotList').onchange()
    buttons.forEach(b=>b.disabled=!!active)
    $('recover').disabled=!!active||!snapshots.length
    if(active)setTimeout(()=>recoveryPanel(),3000)
  }catch(e){result.textContent=e.status===409?t('recovery_busy'):e.message;buttons.forEach(b=>b.disabled=false)}
}
$('makeSnapshot').onclick=()=>recoveryPanel('recovery/snapshots')
$('safeRollout').onclick=()=>recoveryPanel('updates/rollout')
$('recover').onclick=()=>recoveryPanel('updates/rollback')
const opPath='connectors/1password', remotePath='remote-sessions'
let remoteId='', remoteTimer, remoteFps=15, remotePoint, remoteGeneration=0
const remoteView=$('remoteView')
let remoteUpdates=Promise.resolve()
function remoteCall(action,data,method){
  if(!remoteId)throw Error(t('select_a_session_first'))
  const path=remotePath+'/'+remoteId+action
  if(!data&&!method)return api(path)
  const run=()=>api(path,data,method)
  remoteUpdates=remoteUpdates.then(run,run)
  return remoteUpdates
}
function remoteError(e){$('error').textContent=e.message}
async function refreshRemote(selected=''){
  const {sessions}=await api(remotePath)
  $('remoteList').replaceChildren(new Option(t('choose_session'),''),...sessions.map(s=>new Option(s.worker+' · '+(s.title||s.app_name||s.mode)+' · '+s.controller,s.id)))
  $('remoteList').value=selected
  await selectRemote()
}
async function selectRemote(){
  const generation=++remoteGeneration
  clearTimeout(remoteTimer)
  remoteId=$('remoteList').value
  const id=remoteId
  $('remoteCode').textContent=''
  $('remoteTools').hidden=!id
  remoteView.removeAttribute('src')
  $('remoteLogin').replaceChildren()
  if(!id)return
  const {session}=await remoteCall('')
  if(remoteId!==id)return
  $('remoteCode').textContent=id
  remoteFps=session.fps
  $('remoteOwner').textContent=t('control')+session.controller
  $('remoteWindow').replaceChildren(new Option(t('focus_window'),''),...session.windows.map(w=>new Option(w.title||w.app_name,w.id||w.window_id)))
  let seq=-1
  async function draw(){
    if(generation!==remoteGeneration||id!==remoteId||$('settings').hidden)return
    if(document.hidden){remoteTimer=setTimeout(draw,500);return}
    try{
      const {frame}=await remoteCall('/frame?compact=1')
      if(generation!==remoteGeneration||id!==remoteId)return
      const src=frame.frame_data_url||frame.frame_url
      if(src&&seq!==frame.seq&&/^(data:image\/(png|jpeg|webp);base64,|https:\/\/|\/[^/])/i.test(src)){
        remoteView.src=src;seq=frame.seq
      }
      remoteTimer=setTimeout(draw,1000/remoteFps)
    }catch(e){remoteError(e)}
  }
  draw()
  const query='?url='+encodeURIComponent(session.url)+'&app='+encodeURIComponent(session.app_name)
  if(!session.url&&!session.app_name)return
  const {secrets}=await api('secrets/match'+query)
  const logins=secrets.map(i=>new Option(i.label,JSON.stringify({provider:i.provider,item_id:i.id})))
  if(session.url&&(await api(opPath+'/status')).healthy){
    for(const i of (await api(opPath+'/items'+query)).items)logins.push(new Option(i.title,JSON.stringify({provider:i.provider,item_id:i.item_id,vault_id:i.vault_id})))
  }
  if(id===remoteId)$('remoteLogin').replaceChildren(...logins)
}
$('remoteRefresh').onclick=selectRemote
$('remoteList').onchange=selectRemote
$('remoteStart').onsubmit=async e=>{
  e.preventDefault()
  const data=Object.fromEntries(new FormData(e.target))
  if(data.mode==='browser'&&!data.url){$('error').textContent=t('enter_a_browser_url');return}
  const {session}=await api(remotePath,data)
  await refreshRemote(session.id)
}
$('remoteClose').onclick=async()=>{await remoteCall('',undefined,'DELETE');await refreshRemote()}
for(const btn of document.querySelectorAll('[data-handoff]'))btn.onclick=async()=>{
  const {session}=await remoteCall('/control',{action:btn.dataset.handoff})
  $('remoteOwner').textContent=t('control')+session.controller
}
$('remoteWindow').onchange=e=>remoteCall('/focus',{mode:'app',window_id:e.target.value})
$('remoteSpeed').onchange=async e=>{
  const fps=Number(e.target.value)
  await remoteCall('',{fps,scale:fps===6?.5:1,quality:fps===6?45:80},'PATCH')
  remoteFps=fps
}
function sendRemote(type,data){return remoteCall('/input',{source:'human',type,...data}).catch(()=>{$('error').textContent=t('take_control_before_sending_input')})}
function remoteCoords(e){
  const r=remoteView.getBoundingClientRect(),clamp=x=>Math.max(0,Math.min(1,x))
  return {nx:clamp((e.clientX-r.left)/r.width),ny:clamp((e.clientY-r.top)/r.height)}
}
remoteView.oncontextmenu=e=>e.preventDefault()
remoteView.onpointercancel=()=>{remotePoint=null}
remoteView.onpointerdown=e=>{remoteView.setPointerCapture(e.pointerId);remotePoint=remoteCoords(e)}
remoteView.onpointerup=e=>{
  if(!remotePoint)return
  const {nx,ny}=remoteCoords(e)
  if(Math.hypot(nx-remotePoint.nx,ny-remotePoint.ny)>.01)sendRemote('drag',{...remotePoint,to_nx:nx,to_ny:ny})
  else sendRemote(e.button===2?'right_click':'click',{nx,ny})
  remotePoint=null
}
remoteView.onwheel=e=>{e.preventDefault();sendRemote('scroll',{dx:e.deltaX,dy:e.deltaY})}
remoteView.onkeydown=remoteView.onkeyup=e=>{
  if(e.key==='Escape')return
  e.preventDefault();sendRemote(e.type==='keydown'?'key_down':'key_up',{key:e.key})
}
$('remoteType').onsubmit=e=>{e.preventDefault();sendRemote('type_text',{text:e.target.elements.text.value});e.target.reset()}
function fillRemote(fields){
  if($('remoteLogin').value)return remoteCall('/fill-credential',{...JSON.parse($('remoteLogin').value),fields})
}
$('remoteFill').onclick=()=>fillRemote(['username','password'])
$('remoteOtp').onclick=()=>fillRemote(['totp'])
async function coreEntries(){
  const {secrets}=await api('secrets?provider=core_secrets')
  $('coreEntries').replaceChildren(...secrets.map(i=>{
    const row=document.createElement('p'),remove=document.createElement('button')
    row.textContent=[i.label,i.kind,i.username,...i.domains].filter(Boolean).join(' · ')+' '
    remove.textContent=t('delete_alt')
    remove.onclick=async()=>{await api('secrets/'+i.id,undefined,'DELETE');await coreEntries()}
    row.append(remove);return row
  }))
}
const coreForm=$('coreVault')
$('coreKind').onchange=()=>{
  const login=$('coreKind').value==='login'
  $('coreLogin').hidden=!login;coreForm.elements.value.hidden=login
}
coreForm.onsubmit=async e=>{
  e.preventDefault()
  const {kind,label,domain,username,password,totp_secret,value}=Object.fromEntries(new FormData(coreForm))
  await api('secrets',kind==='login'?{kind,label,domains:domain?[domain]:[],username,password,totp_secret}:{kind,label,value})
  coreForm.reset();$('coreKind').onchange();await coreEntries()
}
async function opStatus(){
  const s=await api(opPath+'/status')
  $('opStatus').textContent=s.healthy?t('connected_label')+s.vault_count+t('vaults'):s.configured?t('connection_unavailable'):t('disconnected')
  $('opRemove').hidden=!s.configured
}
$('opSetup').onsubmit=async e=>{
  e.preventDefault()
  const {mode,connect_url,token}=Object.fromEntries(new FormData(e.target))
  await api(opPath+'/configure',{mode,connect_url,[mode==='connect'?'connect_token':'service_account_token']:token})
  e.target.reset();await opStatus()
}
$('opRemove').onclick=async()=>{await api(opPath,undefined,'DELETE');await opStatus()}

const ctxPath='context/system',ctxKeys=['core_url','vibe_url','bots_url']
let contextState
for(const category of ['preference','convention','background','interest','project_learning','goal']){
  for(const id of ['ctxFilter','ctxCategory'])add($(id),'option',category.replace('_',' ')).value=category
}
function drawContext(){
  const list=$('ctxList'),q=$('ctxSearch').value.trim().toLowerCase(),cat=$('ctxFilter').value
  list.replaceChildren()
  const entries=(contextState?.entries||[]).filter(e=>(!cat||e.category===cat)&&e.content.toLowerCase().includes(q))
  for(const e of entries.sort((a,b)=>b.pinned-a.pinned)){
    const row=add(list,'p',''),path=ctxPath+'/'+encodeURIComponent(e.id)
    add(row,'small',e.category.replace('_',' ')+' · '+e.source_service+(e.pinned?t('pinned_label'):''))
    add(row,'div',e.content)
    const actions=add(row,'div','');actions.className='row'
    add(actions,'button',t('edit')).onclick=()=>{
      const content=prompt(t('edit_context'),e.content)?.trim()
      if(content)contextAction(()=>api(path,{content},'PATCH'))
    }
    add(actions,'button',e.pinned?t('unpin'):t('pin')).onclick=()=>contextAction(()=>api(path,{pinned:!e.pinned},'PATCH'))
    add(actions,'button',t('forget')).onclick=()=>{
      if(confirm(t('forget_this_entry_across_services_on')))contextAction(()=>api(path,{},'DELETE'))
    }
  }
  if(!entries.length)add(list,'p',q||cat?t('no_matching_entries'):t('no_learned_entries_yet'))
}
$('ctxSearch').oninput=$('ctxFilter').onchange=drawContext
async function contextAction(action,loadPeers=false){
  const status=$('ctxStatus')
  status.textContent=t('working_label')
  try{
    const result=await action?.()
    contextState=await api(ctxPath)
    $('ctxAuto').checked=contextState.auto_learn
    if(loadPeers)for(const key of ctxKeys)$('ctx_'+key).value=contextState.peers[key]
    drawContext()
    status.textContent=typeof result==='string'?result:action?t('saved_label'):''
  }catch(err){
    if(contextState)$('ctxAuto').checked=contextState.auto_learn
    status.textContent=err.message
  }
}
$('ctxAuto').onchange=()=>contextAction(()=>api(ctxPath+'/settings',{auto_learn:$('ctxAuto').checked},'PUT'))
$('ctxForm').onsubmit=event=>{
  event.preventDefault()
  contextAction(async()=>{
    await api(ctxPath+'/learn',{explicit:true,entry:{category:$('ctxCategory').value,content:$('ctxContent').value}})
    $('ctxContent').value=''
  })
}
function savePeers(){
  const peers=Object.fromEntries(ctxKeys.map(k=>[k,$('ctx_'+k).value.trim()]))
  return api(ctxPath+'/settings',{peers},'PUT')
}
$('ctxSave').onclick=()=>contextAction(savePeers,true)
$('ctxSync').onclick=()=>contextAction(async()=>{
  const {peers}=await savePeers()
  const targets=[...new Set(Object.values(peers).filter(Boolean))]
  if(!targets.length)return t('enter_a_peer_url_first')
  if(!confirm(t('share_all_context_including_forgotten_entries')+targets.join(', ')+'?'))return t('sync_canceled')
  const messages=[]
  for(const target of targets){
    try{
      const {entries}=await api(ctxPath+'?include_forgotten=true')
      const response=await fetch(target+'/api/context/system/sync',{method:'POST',credentials:'include',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({source_service:'core',entries})})
      const remote=await response.json()
      if(!response.ok||!remote.ok||!Array.isArray(remote.entries))throw Error()
      await api(ctxPath+'/sync',{source_service:remote.service,entries:remote.entries})
      messages.push(target+t('synced'))
    }catch{messages.push(target+t('failed_check_the_url_sign_in'))}
  }
  return messages.join(' ')
},true)
async function showGuide(change){
  const walkthrough=await api('setup/walkthrough'+(change?'/progress':''),change)
  const {progress,steps,backend,database}=walkthrough
  $('guide').hidden=progress.dismissed
  $('guideSteps').replaceChildren(...steps.map(step=>{
    const li=document.createElement('li'),label=document.createElement('label'),box=document.createElement('input')
    box.type='checkbox'
    box.checked=progress.completed.includes(step.id)
    box.title=t('mark_reviewed')
    box.onchange=()=>showGuide({completed:box.checked?[...progress.completed,step.id]:progress.completed.filter(k=>k!==step.id)})
    const title=step.id==='email'?t('cloudflare_email_sending'):messages['guide_'+step.id]||step.title
    label.append(box,' '+title+(step.id==='storage'?' ('+(database==='durable_object'?backend:databaseLabel(database))+')':'')+detailSeparator+(messages['guide_'+step.status]||step.status))
    li.append(label)
    return li
  }))
}
$('guideMachines').onclick=()=>$('nav').children[4].click()
$('guideSettings').onclick=()=>$('nav').children[5].click()
$('guideDismiss').onclick=()=>showGuide({dismissed:true})
$('guideOpen').onclick=async()=>{await showGuide({dismissed:false});$('guide').scrollIntoView()}
$('guideRefresh').onclick=()=>showGuide()
async function mailSettings(){
  const status=await api('email/status')
  $('mailStatus').textContent=status.mode+' · '+(status.email||t('no_recovery_email'))+(status.verified?t('email_verified_badge'):'')+
    (status.tested?t('last_test_accepted'):'')
  $('testTo').value=status.email||''
  const prefs=await api('notifications/email/preferences')
  $('mailPrefs').replaceChildren(...Object.entries(prefs).map(([key,value])=>{
    const label=document.createElement('label'),box=document.createElement('input')
    box.type='checkbox';box.checked=value
    box.onchange=async()=>{
      try{await api('notifications/email/preferences',{[key]:box.checked},'PUT')}
      catch(e){box.checked=!box.checked;$('mailResult').textContent=e.message}
    }
    label.append(box,' '+(messages['mail_'+key]||key.replaceAll('_',' ')));return label
  }))
}
for(const [id,result] of [['mailTest','mailResult'],['guideTest','guideResult']]){
  $(id).onclick=async()=>{
    try{
      const r=await api('email/test',{to:id==='mailTest'?$('testTo').value:undefined})
      $(result).textContent=!r.ok?t('delivery_failed_check_sender_configuration'):r.mode==='outbox'?t('saved_to_the_development_outbox'):t('accepted_by_cloudflare')
      await showGuide()
      if(id==='mailTest')await mailSettings()
    }catch(e){$(result).textContent=t('check_the_test_recipient_in_settings')}
  }
}
showGuide().catch(e=>$('error').textContent=e.message)
async function licensePanel(action='status',data){
  const note=$('licenseNote')
  const buttons=$('license').querySelectorAll('button')
  buttons.forEach(b=>b.disabled=true)
  note.textContent=t('checking_license')
  try{
    const s=await api('license/'+action,data)
    if(s.code==='LICENSE_SUSPENDED'){
      $('licenseStatus').textContent=t('license_suspended')
      note.textContent=''
      return
    }
    if(action!=='status'&&!s.valid){
      note.textContent='Blasto Admin · '+s.status.replaceAll('_',' ')
      return
    }
    $('licenseStatus').textContent=t('blasto_core_mode')+s.mode+t('plan_label')+(s.plan||'-')+t('status')+s.status+
      t('trial_days_remaining')+(s.trial_days_remaining??'-')
    note.textContent=action==='status'?'':t('license_activated')
  }catch(e){note.textContent=e.message}
  finally{buttons.forEach(b=>b.disabled=false)}
}
for(const [id,action,field] of [['activateLicense','activate','license_key'],['redeemLicense','redeem','code']]){
  $(id).onsubmit=e=>{
    e.preventDefault()
    const input=$(id).querySelector('input')
    licensePanel(action,{[field]:input.value.trim()})
    input.value=''
  }
}
let voice, voiceId=null
function showVoice(settings){
  voice=settings
  const mode=voice.conversation_mode
  $('voiceEnabled').checked=mode.enabled;$('voiceRealtime').checked=mode.realtime
  $('voiceBargeIn').checked=mode.barge_in;$('voiceDefault').value=mode.default_voice||''
  $('voiceModels').replaceChildren()
  for(const m of voice.models){
    const row=add($('voiceModels'),'div',''), info=add(row,'div',''), name=add(info,'div','')
    row.className=name.className='row';info.className='identity'
    add(name,'b',m.label)
    if(m.id===voice.default_model)add(name,'span',t('default')).className='badge plus'
    else add(row,'button',t('set_default')).onclick=()=>saveVoice({default_model:m.id})
    add(info,'small',[m.provider,m.model,m.family,m.speed,m.voice&&t('voice_label')+m.voice,m.realtime&&t('realtime')].filter(Boolean).join(' · '))
    add(row,'button',t('edit')).onclick=()=>openVoice(m)
    const remove=add(row,'button',t('remove'))
    remove.disabled=voice.models.length===1
    remove.onclick=()=>{
      if(!confirm(t('remove_alt')+m.label+'?'))return
      const models=voice.models.filter(x=>x!==m)
      return saveVoice({models,default_model:m.id===voice.default_model?models[0].id:voice.default_model})
    }
  }
}
async function saveVoice(update){
  showVoice(await api('voice-models',update,'PUT'))
  // Save settings sends the whole config, so its copy must include this change.
  if($('advanced').open)cfg=JSON.parse($('json').value)
  const {resolved,...saved}=voice
  cfg.voice_models=saved
  $('json').value=JSON.stringify(cfg,null,2)
  $('voiceStatus').textContent=t('voice_settings_saved')
}
function openVoice(m){
  voiceId=m?.id??null
  $('voiceTitle').textContent=m?t('edit_voice_model'):t('add_voice_model')
  $('voiceId').value=m?.id||'';$('voiceId').disabled=!!m
  for(const [id,key] of [['voiceLabel','label'],['voiceProvider','provider'],['voiceModel','model'],['voiceFamily','family'],['voiceSpeed','speed'],['voiceName','voice']])
    $(id).value=m?.[key]||''
  $('voiceModelRealtime').checked=m?.realtime??true
  $('voiceForm').querySelector('.minus').textContent=''
  $('voiceDialog').showModal()
}
$('newVoice').onclick=()=>openVoice()
$('voiceForm').onsubmit=async e=>{
  e.preventDefault()
  const entry={id:$('voiceId').value,label:$('voiceLabel').value.trim()||$('voiceId').value,provider:$('voiceProvider').value,
    model:$('voiceModel').value,family:$('voiceFamily').value.trim()||null,speed:$('voiceSpeed').value||null,
    voice:$('voiceName').value.trim()||null,realtime:$('voiceModelRealtime').checked}
  if(!voiceId&&voice.models.some(m=>m.id===entry.id))throw Error(t('that_id_is_taken'))
  await saveVoice({models:voiceId?voice.models.map(m=>m.id===voiceId?entry:m):[...voice.models,entry]})
  $('voiceDialog').close()
}
$('voiceEnabled').onchange=$('voiceRealtime').onchange=$('voiceBargeIn').onchange=$('voiceDefault').onchange=()=>
  saveVoice({conversation_mode:{enabled:$('voiceEnabled').checked,realtime:$('voiceRealtime').checked,
    barge_in:$('voiceBargeIn').checked,default_voice:$('voiceDefault').value.trim()||null}})
const mfaNames={totp:t('authenticator_app'),security_key:t('security_key'),passkey:t('passkey')}
let projectList=[], users=[], roles, mfaPolicy, me='', editingUser=null
const userTitle=u=>u.display_name||u.username||u.email
function checkboxes(id,names,chosen){
  $(id).replaceChildren()
  for(const [value,text] of Object.entries(names)){
    const label=add($(id),'label',''), box=add(label,'input','')
    box.type='checkbox';box.value=value;box.checked=chosen.includes(value)
    label.append(' '+text)
  }
}
const chosen=id=>Array.from($(id).querySelectorAll(':checked'),box=>box.value)
async function loadAccess(message=''){
  roles??=await api('rbac/roles')
  const {policy,status}=await api('mfa/policy')
  mfaPolicy=policy;me=status.user_id
  users=(await api('users')).users
  $('mfaMode').value=policy.mode
  $('mfaRolesRow').hidden=policy.mode!=='required_for_roles'
  checkboxes('mfaRoles',Object.fromEntries(Object.keys(roles.core).map(r=>[r,r])),policy.required_roles)
  checkboxes('mfaAllowed',mfaNames,policy.allowed_methods)
  checkboxes('mfaRequired',mfaNames,policy.required_methods)
  $('policySaved').textContent=''
  $('userStatus').textContent=message
  $('users').replaceChildren()
  for(const u of users)userRow(u)
}
function userRow(u){
  const row=add($('users'),'div',''), info=add(row,'div',''), name=add(info,'div','')
  row.className=name.className='row';info.className='identity'
  add(name,'b',userTitle(u))
  add(name,'span',u.core_role).className='badge'
  if(!u.active)add(name,'span',t('inactive')).className='badge minus'
  const scope=['owner','admin'].includes(u.core_role)?t('all_projects'):
    Object.entries(u.projects).map(([id,role])=>id+' ('+role+')').join(', ')||t('no_projects')
  add(info,'small',[u.email,'Vibe · '+u.vibe_role,scope].filter(Boolean).join(' · '))
  const required=mfaPolicy.mode==='required'||mfaPolicy.mode==='required_for_roles'&&mfaPolicy.required_roles.includes(u.core_role)
  add(info,'small',['2FA · '+(u.mfa_methods.map(m=>m.label).join(', ')||t('no_methods')),required&&t('required')].filter(Boolean).join(' · '))
  add(row,'button',t('edit')).onclick=()=>openUser(u)
  add(row,'button','2FA').onclick=()=>openMethods(u.id)
  if(u.id==='owner')return
  const path='users/'+u.id
  add(row,'button',u.has_token?t('rotate_token'):t('issue_token')).onclick=async()=>{
    if(u.has_token&&!confirm(t('rotate_the_api_token_the_current')))return
    const {token}=await api(path+'/token',{})
    await loadAccess(t('copy_now_shown_only_once')+token)
  }
  if(u.has_token)add(row,'button',t('revoke_token')).onclick=async()=>{
    if(confirm(t('revoke_the_api_token_of')+userTitle(u)+'?')){await api(path+'/token',{revoke:true});await loadAccess(t('token_revoked'))}
  }
  add(row,'button',t('remove')).onclick=async()=>{
    if(confirm(t('remove_alt')+userTitle(u)+'?')){await api(path,undefined,'DELETE');await loadAccess(t('user_removed'))}
  }
}
function openUser(u=null){
  editingUser=u
  $('userTitle').textContent=u?t('edit_user'):t('add_user')
  $('userEmail').value=u?.email||'';$('userName').value=u?.username||'';$('userDisplay').value=u?.display_name||''
  $('userCore').replaceChildren(...Object.keys(roles.core).map(r=>new Option(r,r)))
  $('userVibe').replaceChildren(...Object.keys(roles.vibe).map(r=>new Option(r,r)))
  $('userCore').value=u?.core_role||'member';$('userVibe').value=u?.vibe_role||'none'
  $('userActive').checked=u?.active??true
  // The sign-in owner always keeps full access. Its username is set under Auth & Security.
  $('userName').disabled=$('userCore').disabled=$('userVibe').disabled=$('userActive').disabled=u?.id==='owner'
  $('userProjects').replaceChildren()
  for(const p of projectList){
    const select=add(add($('userProjects'),'label',p.name),'select','')
    select.dataset.project=p.id
    select.append(new Option(t('no_access'),''),...Object.keys(roles.project).map(r=>new Option(r,r)))
    select.value=u?.projects[p.id]||''
  }
  $('userForm').querySelector('.minus').textContent=''
  $('userDialog').showModal()
}
$('newUser').onclick=()=>openUser()
$('userForm').onsubmit=async e=>{
  e.preventDefault()
  const projects=Object.fromEntries(Array.from($('userProjects').querySelectorAll('select'),s=>[s.dataset.project,s.value]).filter(([,role])=>role))
  const data={email:$('userEmail').value.trim()||null,display_name:$('userDisplay').value.trim()||null,projects}
  if(editingUser?.id!=='owner')Object.assign(data,{username:$('userName').value.trim()||null,
    core_role:$('userCore').value,vibe_role:$('userVibe').value,active:$('userActive').checked})
  if(data.username===null&&!data.email)throw Error(t('enter_an_email_or_a_username'))
  await api(editingUser?'users/'+editingUser.id:'users',data,editingUser?'PUT':'POST')
  $('userDialog').close()
  await loadAccess(t('user_saved'))
}
$('mfaMode').onchange=()=>$('mfaRolesRow').hidden=$('mfaMode').value!=='required_for_roles'
$('mfaPolicy').onsubmit=async e=>{
  e.preventDefault()
  await api('mfa/policy',{mode:$('mfaMode').value,required_roles:chosen('mfaRoles'),
    allowed_methods:chosen('mfaAllowed'),required_methods:chosen('mfaRequired')},'PUT')
  await loadAccess()
  $('policySaved').textContent=t('saved')
}
async function openMethods(id){
  const path='users/'+id+'/mfa', {methods,status}=await api(path)
  const reload=async()=>{await loadAccess();await openMethods(id)}
  $('methodsTitle').textContent=t('2fa_methods')+userTitle(users.find(u=>u.id===id))
  $('methodsHint').textContent=[status.required?t('required_by_the_policy'):t('optional_label'),status.verified&&t('this_session_is_verified')].filter(Boolean).join(' · ')
  $('methods').querySelector('.minus').textContent=''
  $('methodList').replaceChildren()
  for(const m of methods){
    const row=add($('methodList'),'div',''), info=add(row,'div','')
    row.className='row';info.className='identity'
    add(info,'b',m.label)
    add(info,'small',mfaNames[m.type]+' · '+(m.last_used_at?t('last_used')+new Date(m.last_used_at).toLocaleString(locale):t('not_used_yet')))
    add(row,'button',t('rename')).onclick=async()=>{
      const label=prompt(t('name'),m.label)?.trim()
      if(label){await api(path+'/'+m.id,{label},'PATCH');await reload()}
    }
    add(row,'button',t('remove')).onclick=async()=>{
      if(!confirm(t('remove_alt')+m.label+'?'))return
      try{await api(path+'/'+m.id,undefined,'DELETE')}
      catch(error){
        if(error.status!==409)throw error
        if(!confirm(error.message+t('remove_it_anyway')))return
        await api(path+'/'+m.id,{override:true},'DELETE')
      }
      await reload()
    }
  }
  if(!methods.length)add($('methodList'),'p',t('no_methods_yet'))
  $('addMethod').onclick=async()=>{await openMfa({user:id,methods,enroll:mfaPolicy.allowed_methods});await reload()}
  $('verifyMethod').hidden=id!==me||!methods.length||status.verified
  $('verifyMethod').onclick=async()=>{await openMfa({user:id,methods});await reload()}
  if(!$('methods').open)$('methods').showModal()
}
// The MFA dialog adds a method when task.enroll lists the types to offer, and otherwise verifies one.
let mfaTask=null, unlocking=null
function openMfa(task){
  mfaTask=task
  $('mfaForm').reset()
  $('mfaError').textContent=''
  $('mfaTitle').textContent=task.enroll?t('add_a_2fa_method'):t('verify_it_is_you')
  $('mfaHint').textContent=task.locked?t('two_factor_authentication_is_required_to'):''
  $('mfaNew').hidden=!task.enroll
  $('mfaType').replaceChildren(...(task.enroll||[]).map(type=>new Option(mfaNames[type],type)))
  $('mfaKey').hidden=!!task.enroll||task.methods.every(m=>m.type==='totp')
  $('mfaCancel').textContent=task.locked?t('sign_out'):t('cancel')
  $('mfaDialog').showModal()
  showSetup(null)
  return new Promise(done=>task.done=done)
}
function showSetup(setup){
  mfaTask.setup=setup
  const code=!!setup||!mfaTask.enroll&&mfaTask.methods.some(m=>m.type==='totp')
  $('mfaSetup').hidden=!setup
  $('mfaSecret').textContent=setup?.secret||''
  $('mfaUri').href=setup?.otpauth_uri||''
  $('mfaCode').value=''
  $('mfaCodeLabel').hidden=$('mfaCode').disabled=!code
  $('mfaSubmit').hidden=!code&&!mfaTask.enroll
  $('mfaSubmit').textContent=code?t('verify'):t('continue')
  if(code)$('mfaCode').focus()
}
$('mfaType').onchange=()=>showSetup(null)
const fromBase64=text=>Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))
const toBase64=data=>btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
async function useKey(options,create){
  if(!navigator.credentials)throw Error(t('security_keys_and_passkeys_need_https'))
  const known=create?'excludeCredentials':'allowCredentials'
  const publicKey={...options,challenge:fromBase64(options.challenge),[known]:options[known].map(c=>({...c,id:fromBase64(c.id)}))}
  if(create)publicKey.user={...options.user,id:fromBase64(options.user.id)}
  let credential
  try{credential=await navigator.credentials[create?'create':'get']({publicKey})}
  catch(error){throw Error(t('the_browser_did_not_use_a')+error.name+').')}
  const {response}=credential, data={}
  for(const key of ['clientDataJSON','attestationObject','authenticatorData','signature'])if(response[key])data[key]=toBase64(response[key])
  if(create)data.transports=response.getTransports?.()||[]
  return {id:credential.id,response:data}
}
async function submitMfa(key){
  const task=mfaTask, enroll=!!task.enroll, path='users/'+task.user+'/mfa'
  $('mfaError').textContent=''
  $('mfaSubmit').disabled=$('mfaKey').disabled=true
  try{
    let proof={challenge_id:task.setup?.challenge_id,code:$('mfaCode').value}
    if(key||enroll&&!task.setup){
      const challenge=await api(path+'/challenge',enroll?{purpose:'enroll',type:$('mfaType').value}:{purpose:'verify'})
      if(challenge.secret)return showSetup(challenge)
      proof={challenge_id:challenge.challenge_id,credential:await useKey(challenge.options,enroll)}
    }
    if(enroll)proof.label=$('mfaName').value.trim()
    await api(enroll?path:path+'/verify',proof)
    mfaTask=null
    $('mfaDialog').close()
    task.done()
  }catch(error){$('mfaError').textContent=error.message}
  finally{$('mfaSubmit').disabled=$('mfaKey').disabled=false}
}
$('mfaForm').onsubmit=e=>{e.preventDefault();return submitMfa(false)}
$('mfaKey').onclick=()=>submitMfa(true)
$('mfaCancel').onclick=()=>mfaTask.locked?$('logout').onclick():$('mfaDialog').close()
$('mfaDialog').onclose=()=>{
  $('mfaSecret').textContent=$('mfaCode').value=''
  if(mfaTask?.locked)$('mfaDialog').showModal()
}
// Requests refused for lack of MFA share one prompt, then try again.
function unlock({user_id}){
  return unlocking??=(async()=>{
    try{
      const {methods,status}=await api('users/'+user_id+'/mfa')
      // Someone who has only methods the policy no longer accepts verifies with one before adding another.
      const enroll=status.enrollment_required&&(status.verified||!methods.length)&&status.accepted_methods
      if(!status.permitted)await openMfa({user:user_id,methods,enroll,locked:true})
    }finally{unlocking=null}
  })()
}
async function settings(){
  loadHub().catch(e=>$('hubStatus').textContent=e.message)
  recoveryPanel()
  Promise.all([refreshRemote(),coreEntries(),opStatus()]).catch(remoteError)
  licensePanel()
  mailSettings().catch(e=>$('mailResult').textContent=e.message)
  contextAction(null,true)
  updatePanel()
  const {projects}=await api('projects')
  current=projects.find(p=>p.id===project)
  $('projectIds').replaceChildren(...projects.map(p=>new Option(p.name,p.id)),new Option(t('all_projects'),'*'))
  $('projectCap').value=current.max_active_tasks??'';$('projectSaved').textContent=''
  const doc=await api('config');cfg=doc.config
  modelSettings()
  aiConnected=doc.workers_ai_connected
  aiStatus().catch(()=>{$('workersAi').hidden=true})
  $('json').value=JSON.stringify(cfg,null,2);$('advanced').open=false
  $('policy').value=cfg.policy||'round_robin';$('cap').value=cfg.max_jobs||4
  $('saved').textContent=t('version')+doc.config_version
  $('preferred').replaceChildren(new Option(t('all_providers'),''))
  for(const name in cfg.providers)$('preferred').add(new Option(name,name))
  $('preferred').value=cfg.default_providers?.length===1?cfg.default_providers[0]:''
  $('autoPr').checked=!!cfg.coordinator?.auto_pr
  $('paid').checked=!!cfg.allow_paid_fallback
  $('autoPick').checked=!!cfg.router?.auto_model_selection
  showPresets()
  $('included').checked=cliProviders().every(p=>p.included_only!==false)
  projectList=projects
  showVoice(await api('voice-models'))
  await loadAccess()
  catalog=(await api('connections/catalog')).catalog.map(service=>({
    ...service, category:categoryNames[service.category]||service.category,
    display_name:service.provider==='custom'?t('custom_secret'):service.display_name,
    hint:messages['hint_'+service.provider]||service.hint
  }))
  const categories=[...new Set(catalog.map(s=>s.category))]
  $('category').replaceChildren(new Option(t('all_categories'),''),...categories.map(c=>new Option(c,c)))
  $('service').replaceChildren()
  for(const name of categories){
    const group=add($('service'),'optgroup','');group.label=name
    for(const s of catalog.filter(s=>s.category===name))group.append(new Option(s.display_name,s.provider))
  }
  await reloadConnections()
}
$('save').onclick=async()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  else{
    cfg.coordinator={...cfg.coordinator,auto_pr:$('autoPr').checked}
    cfg.allow_paid_fallback=$('paid').checked
    cfg.max_jobs=Number($('cap').value);cfg.policy=$('policy').value
    if($('preferred').value)cfg.default_providers=[$('preferred').value];else if(cfg.default_providers?.length===1)delete cfg.default_providers
    if($('included').checked!==cliProviders().every(p=>p.included_only!==false))for(const p of cliProviders())p.included_only=$('included').checked
  }
  await api('config',cfg,'PUT');await loadPicks();settings()
}
function sourceControl(){
  const results=$('vResults'), detail=$('vDetail')
  let saved={}
  const product=()=>$('vProduct').value
  const target=()=>{
    const repo=$('vRepo').value.trim(), provider=$('vProvider').value
    if(repo)return {repo,provider}
    const binding=saved[product()]
    if(!binding||provider&&provider!==binding.provider)throw Error(t('enter_a_repository_or_select_a'))
    return binding
  }
  const read=(path,binding)=>api('vcs/'+path+'?'+new URLSearchParams(binding))
  const write=(path,binding)=>api('vcs/'+path,binding)
  function action(button,fn){
    button.onclick=async()=>{
      button.disabled=true
      detail.textContent=t('loading')
      try{
        const result=await fn()
        detail.textContent=result===undefined?'':JSON.stringify(result,null,2)
      }catch(e){detail.textContent=e.message}
      finally{button.disabled=false}
    }
  }
  function reset(){
    results.replaceChildren()
    detail.textContent=''
  }
  function bound(bindings){
    saved=bindings
    const b=bindings[product()]
    $('vBound').textContent=b?t('saved_for')+product()+' · '+b.provider+' / '+b.repo+t('clear_the_repository_field_to_use'):t('no_binding_saved_for')+product()
  }
  $('vProduct').onchange=()=>{
    $('vRepo').value=$('vProvider').value=''
    reset()
    bound(saved)
  }
  $('vRepo').oninput=$('vProvider').onchange=reset
  action($('vBind'),async()=>{
    if(!$('vRepo').value.trim())throw Error(t('enter_a_repository_first'))
    reset()
    bound(await write('bindings',{...target(),product:product()}))
  })
  action($('vClear'),async()=>{
    reset()
    bound(await api('vcs/bindings',{product:product()},'DELETE'))
  })
  action($('vCreate'),()=>{
    const binding=target(), title=prompt(t('pr_title'))
    if(!title)return
    const head=prompt(t('source_branch'))
    if(!head)return
    const base=prompt(t('target_branch'),'main')
    if(base)return write('prs',{...binding,title,head,base})
  })
  action($('vTrigger'),()=>{
    const binding=target(), workflow=prompt(t('workflow_file_or_custom_pipeline_blank'))
    if(workflow===null)return
    const ref=prompt(t('branch'),'main')
    if(ref)return write('actions/trigger',{...binding,workflow,ref})
  })
  async function list(pr){
    reset()
    const binding=target(), path=pr?'prs':'actions', items=await read(path,binding)
    if(JSON.stringify(binding)!==JSON.stringify(target()))return
    if(!items.length)add(results,'p',t('no_results'))
    for(const item of items){
      const id=pr?(item.number??item.pullNumber??item.id):(item.uuid??item.id)
      const route=path+'/'+encodeURIComponent(id)
      const row=add(results,'div','')
      row.className='row'
      const button=(name,fn)=>action(add(row,'button',name),fn)
      add(row,'strong','#'+id+' '+(item.title||item.name||item.target?.ref_name||'')+' '+(item.status||item.state?.name||item.state||''))
      if(!pr){
        const steps=add(row,'div','')
        button(t('steps'),async()=>{
          steps.replaceChildren()
          const list=await read(route+'/steps',binding)
          for(const step of list){
            if(!step.uuid||step.state?.name!=='PENDING')continue
            const start=add(steps,'button',t('resume')+(step.name||step.uuid))
            action(start,()=>confirm(t('resume_this_pipeline_step'))?
              write(route+'/steps/'+encodeURIComponent(step.uuid)+'/trigger',binding):undefined)
          }
          return list
        })
        button(t('cancel_run'),()=>confirm(t('cancel_run_label')+id+'?')?write(route+'/cancel',binding):undefined)
        continue
      }
      button(t('details'),()=>read(route,binding))
      button(t('reviews'),()=>read(route+'/reviews',binding))
      button(t('comments'),()=>read(route+'/comments',binding))
      button(t('comment'),()=>{
        const body=prompt(t('comment'))
        if(body)return write(route+'/comments',{...binding,body})
      })
      for(const event of ['APPROVE','REQUEST_CHANGES']){
        button(event==='APPROVE'?t('approve'):t('request_changes'),()=>{
          const body=prompt(t('review_message_bitbucket_records_the_decision'))
          if(body!==null)return write(route+'/reviews',{...binding,event,body})
        })
      }
      button(t('merge_status'),()=>read(route+'/merge-status',binding))
      const select=add(row,'select','')
      select.setAttribute('aria-label',t('merge_method'))
      for(const method of ['merge','squash','rebase'])add(select,'option',method)
      button(t('merge_label'),()=>{
        if(confirm(t('apply')+select.value+t('to')+id+t('in')+(binding.repo||binding.product)+t('origin_may_merge_parent_prs_in')))
          return write(route+'/merge',{...binding,method:select.value,sha:item.head?.sha||item.version?.headSha})
      })
    }
  }
  action($('vPrs'),()=>list(true))
  action($('vRuns'),()=>list(false))
  api('vcs/bindings').then(bound).catch(e=>detail.textContent=e.message)
}
sourceControl()
const accountKey='githubAccount:'+project
const githubSelection=()=>localStorage[accountKey]?{account_id:localStorage[accountKey]}:{}
let repoRequest=0
async function loadRepos(){
  const request=++repoRequest
  $('prs').replaceChildren()
  $('repoStatus').textContent=''
  $('repo').replaceChildren(new Option(t('current_checkout'),''))
  if(current.repos.length)$('repo').replaceChildren(...current.repos.map(r=>new Option(r,r)))
  else if(!$('githubAccount').disabled){
    $('repoStatus').textContent=t('loading_repositories')
    try{
      const repos=await api('github/repos?'+new URLSearchParams(githubSelection()))
      if(request!==repoRequest)return
      for(const r of repos)$('repo').add(new Option(r.full_name,r.full_name))
      $('repoStatus').textContent=''
    }catch{
      if(request===repoRequest)$('repoStatus').textContent=t('could_not_list_repositories_check')
      return
    }
  }
  $('repo').value=repo
  if($('repo').selectedIndex<0){
    repo=localStorage[repoKey]=current.primary_repo||''
    $('repo').value=repo
    showRepo()
  }
}
$('githubAccount').onchange=()=>{
  localStorage[accountKey]=$('githubAccount').value
  loadRepos()
}
showRepo()
$('repo').onchange=()=>{repo=localStorage[repoKey]=$('repo').value;showRepo();$('prs').replaceChildren()}
$('pulls').onclick=async()=>{
  if(!repo)throw Error(t('choose_a_repository_in_settings'))
  $('prs').replaceChildren()
  const target={repo,...githubSelection()}, request=repoRequest
  const pulls=await api('github/pulls?'+new URLSearchParams(target))
  if(request!==repoRequest||repo!==target.repo)return
  for(const p of pulls){
    const a=add($('prs'),'p','')
    a.id='pull-'+target.repo+'#'+p.number
    add(a,'a',p.title+' · '+p.head.sha.slice(0,8)+' ').href=p.html_url
    mergeButton(a,target.repo,p.number,p.head.sha,target)
  }
}
window.onunhandledrejection=e=>{
  $('error').textContent=e.reason
  const dialog=document.querySelector('dialog[open]')
  if(dialog){
    const error=dialog.querySelector('.minus')||add(dialog,'p','')
    error.className='minus';error.textContent=e.reason
  }
}
async function live(){
  try{
    await refresh()
    const reader=(await api('events')).pipeThrough(new TextDecoderStream()).getReader()
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(value.includes('data:'))await refresh()
    }
  }catch(e){$('error').textContent=e+t('reconnecting')}
  setTimeout(live,3000)
}
setInterval(()=>{if(Date.now()-lastRefresh>5000)refresh()},5000)
start().finally(live)
</script></html>
""".replace("__PRESETS__", presets.ui_json())

HTML = render(DASHBOARD_TEMPLATE)
LOGIN = render(LOGIN_TEMPLATE)
