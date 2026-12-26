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

from . import __version__, auth, core_safety, human, idp, intake, presets, reviews, safety_bundles, signup, trust, turnstile
from .redaction import scrub
from .i18n import UI_KIT, format_date, format_time, normalize_language, render, resolve_language, t
from .auto import model_catalog
from .browser import BrowserSessions
from .connections import OAUTH_REASON, SecretStore, redact
from .daemon import license_routes

CLAIM_COPY = {
    "MACHINE_ALREADY_CLAIMED": "machine_already_claimed",
    "MACHINE_TRANSFER_COOLDOWN": "machine_transfer_cooldown",
}


def license_denied(state, lang):
    key = CLAIM_COPY.get(state.get("code"))
    return dict(state, error=t(key, lang)) if key else state
from .events import recent
from .component_updates import API, ComponentUpdates
from .contract import metadata
from .fleet import Conflict, Denied, FileDownload, Fleet, LocalJob, current_user, deleted_local, user_language, versioned
from .access import THEME_PATH, users_of
from .switcher import ICONS, switcher
from .rbac import Refused
from .system_context import BASE, CAPABILITIES as CONTEXT, failure
from . import memory_import
from .updater import SelfUpdater
from .workspaces import WorkspaceManager

ASSETS = {"/blasto-ui.css": (UI_KIT["css"], "text/css"), "/blasto-ui.js": (UI_KIT["js"], "text/javascript")}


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
    providers = {p["provider"]: p for p in model_catalog(runner.config, set())}
    for name, provider in runner.config.providers.items():
        until = runner.router.states[name].unavailable_until
        path = runner.state.root / "cooldowns" / f"{name}.json"
        cooldown = max(0, until - time.monotonic())
        if path.exists():
            cooldown = max(cooldown, json.loads(path.read_text())["until"] - time.time())
        providers[name].update({
            "active": active[name],
            "max_concurrency": provider.max_concurrency,
            "cooldown_s": round(cooldown, 1),
        })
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
        "capabilities": CONTEXT,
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

    telemetry = intake.TelemetryWindow()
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
                preview = self.command == "POST" and self.path.partition("?")[0] == BASE + "/import/preview"
                if size <= (memory_import.MULTIPART_LIMIT if preview else 16000000):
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

        def send(self, body, mime="application/json", code=200, cookie="", headers=None):
            if (code >= 400 and code != 402
                    and self.path.startswith(("/api/storage/", "/api/health/", "/api/state/checkpoints", "/api/workers/"))
                    and body.get("code") not in ("safety_attestation_required", "LICENSE_UNAVAILABLE")):
                body = dict(metadata(), ok=False, error=body.get("error") or t("rejected", self.language()))
            if re.match(r"/api/(workers|capabilities|browser/[^?]*)(\?|$)", self.path):
                body = versioned(body, code)
            data = (body if isinstance(body, str) else json.dumps(body)).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            if "Cache-Control" not in (headers or {}):
                self.send_header("Cache-Control", "no-store")
            if self.command in ("POST", "OPTIONS") and self.path.partition("?")[0] in signup.WAITLIST:
                self.waitlist_headers()
            elif origin := self.local_origin():
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Credentials", "true")
                self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Blasto-Surface, X-Blasto-User-Id, X-Blasto-MFA, X-Foreman-MFA")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE")
            for cookie in filter(None, [cookie] if isinstance(cookie, str) else cookie):
                if self.local() and not (os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL", "")).lower().startswith("https:"):
                    cookie = cookie.replace("; Secure", "")
                self.send_header("Set-Cookie", cookie)
                if cookie.startswith(auth.SESSION_COOKIE + "=;"):
                    self.send_header("Set-Cookie", cookie.replace(auth.SESSION_COOKIE + "=", "foreman=", 1))
            for name, value in (idp.page_headers() if isinstance(body, idp.Page) else headers or {}).items():
                self.send_header(name, value)
            if code == 401 and idp.handles(self.path.partition("?")[0]) and not isinstance(body, idp.Page):
                self.send_header("WWW-Authenticate", 'Bearer error="invalid_token"' if self.path.startswith("/userinfo")
                                 else 'Basic realm="Blasto Core"')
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

        def telemetry_busy(self):
            try:
                caller = fleet.identify(fleet.peek(), self.headers.get("Authorization", ""), self.headers.get("Cookie", ""),
                                        self.headers.get("Cf-Access-Jwt-Assertion", ""))
                current = current_user(caller, self.headers.get("X-Blasto-User-Id", ""))
            except (Denied, Refused, ValueError):
                return False  # the normal checks refuse it
            wait = telemetry.admit(current) if caller else 0
            if wait:
                self.send(dict(ok=False, api_version="v1", code="rate_limited", retry_after=wait,
                               error=t("intake_busy", self.language())), code=429, headers={"Retry-After": str(wait)})
            return bool(wait)

        def route(self, data=None):
            path = self.path.split("?")[0]
            # Check for room before the license check-in and the fleet lock, which cost time under load.
            if self.command == "POST" and intake.canonical(path) == intake.BASE + "telemetry" and self.telemetry_busy():
                return True
            worker_action = re.fullmatch(r"/api/nodes/(?:register|[\w.-]+/(?:claim|heartbeat|complete))", path)
            license_snapshot = None
            if (self.command != "GET" or worker_action or intake.handles(path)) and path not in (
                    "/auth/setup", "/auth/login", "/auth/logout", "/api/license/activate", "/api/license/redeem",
                    "/api/auth/sso/backchannel-logout", "/authorize", "/logout", "/revoke"):
                license_snapshot = license_request("CHECK", path, {})
                state = license_snapshot
                if not state["valid"]:
                    self.send(license_denied(state, self.language(unauthenticated=True)),
                              code=503 if state.get("status") == "unavailable" else 402)
                    return True
            cookies = self.headers.get("Cookie", "")
            if self.command != "GET" and cookies and not self.local_origin() and self.headers.get("Sec-Fetch-Site") == "cross-site":
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules", safety_bundles.BASE)):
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
                        authorization.startswith("Bearer ") or auth.session_cookie(cookies).startswith("sso.")
                        or auth.session_cookie(cookies).count(".") == 2):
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
                if self.command == "GET" and path == "/api/app-switcher":
                    current = fleet.authorize(authorization, cookies, assertion, self.command, path,
                                              auth.mfa_header(self.headers), uid)
                    state = license_request("CHECK", path, {})
                    if not state["valid"]:
                        denied = license_denied(state, self.language())
                        self.send(dict(code=denied.get("code"), error=denied.get("error"), renewUrl=denied.get("renewUrl")),
                                  code=503 if state["status"] == "unavailable" else 402)
                    else:
                        self.send(switcher(state, users_of(fleet.peek()).get(current), os.environ,
                                          self.headers.get("Host", "")))
                    return True
                if path.startswith("/api/license/"):
                    fleet.authorize(authorization, cookies, assertion, self.command, path, auth.mfa_header(self.headers))
                    if self.command != "GET" and not authorization.startswith("Bearer ") and origin != base:
                        self.send({}, code=403)
                        return True
                    state = license_request(self.command, path, data)
                    if state and not state.get("valid") and state.get("code") in (
                            "MACHINE_ALREADY_CLAIMED", "MACHINE_TRANSFER_COOLDOWN"):
                        state = license_denied(state, self.language())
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
                public = path in ("/auth/setup", "/api/auth/password") or idp.handles(path)
                lang = self.language(public=True) if public else None
                if path.startswith(("/api/help/", BASE)):
                    lang = resolve_language(header=self.headers.get("Accept-Language"))
                elif path.startswith(("/api/connectors/", "/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")) or path in ("/api/connections/providers", "/api/preferences", THEME_PATH):
                    lang = self.language()
                result = fleet.handle(
                    self.command,
                    self.path,
                    data if path.startswith("/api/files") else (data or {}),
                    authorization,
                    base, cookies, assertion, origin,
                    auth.mfa_header(self.headers),
                    uid,
                    lang=lang, surface=self.headers.get("X-Blasto-Surface", ""),
                    ip=self.client_address[0], license=license_snapshot,
                )
                if path in ("/", "/security"):
                    page = DASHBOARD_TEMPLATE if result == "dashboard" else LOGIN_TEMPLATE.replace("__MODE__", result)
                    lang = self.language(public=result not in ("dashboard", "settings"))
                    html = render(page, lang).replace("__TURNSTILE__", turnstile.site_key())
                    extra = {"Content-Security-Policy": "img-src 'self' data: blob: https:"} if result == "dashboard" else {"Content-Security-Policy": turnstile.login_csp()}
                    self.send(html, "text/html", headers=extra)
                    return True
                if isinstance(result, tuple):
                    code, body, cookie = result
                    if isinstance(body, dict) and body.get("code") == "sso_error":
                        body["error"] = t("sso_error", self.language())
                    if code == 400 and path.startswith("/api/connections/oauth/") and isinstance(body, dict) and "error" in body:
                        key = "oauth_reason" if body["error"] == OAUTH_REASON else "connect_failed"
                        body = dict(body, error=t(key, self.language()))
                    self.send(body, "text/html" if isinstance(body, idp.Page) else "application/json", code, cookie)
                    return True
                if isinstance(result, FileDownload):
                    self.send_response(200)
                    self.send_header("Content-Type", result.mime)
                    self.send_header("Content-Length", str(len(result.body)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(result.body)
                    return True
                if isinstance(result, LocalJob):
                    record = runner.state.load(result.task_id)
                    if not record or record.status == "deleted":
                        gone = result.deleted or (record and deleted_local(record))
                        if gone:
                            self.send(gone)
                        return bool(gone)
                    directory = runner.state.job_dir(record.task_id)
                    job = reviews.present(asdict(record), "default", result.reviews, runner.state)
                    detail = dict(job, **artifacts(directory), events=recent(directory))
                    result = redact(detail, SecretStore(runner.state.root).values(self.current), keys=False)
                if path == "/api/preferences" and self.command == "GET":
                    result["preferred_language"] = self.language()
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
                    for name, provider in result["providers"].items():
                        local["providers"].setdefault(name, {}).update(provider)
                    local["jobs"].extend(result["jobs"])
                    local["provider_metrics"].update(result["provider_metrics"])
                    for j in result["jobs"]:
                        local["counts"][j["status"]] = local["counts"].get(j["status"], 0) + 1
                    result = redact(dict(local, nodes=result["nodes"], api_version=result["api_version"],
                                         capabilities=[*result["capabilities"], *API["capabilities"]]), SecretStore(runner.state.root).values(self.current), keys=False)
                if result is None:
                    return False
                self.send(result, "text/csv" if path == "/api/trust/audit/export" and isinstance(result, str)
                          else "text/markdown" if path == BASE + "/export" and isinstance(result, str)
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
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules", safety_bundles.BASE)):
                    exc.body.update(ok=False, api_version="v1", code="forbidden", error=t("trust_forbidden", self.language()))
                self.send(exc.body, code=exc.code)
            except Conflict:
                self.send({}, code=409)
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules", safety_bundles.BASE)):
                    self.send(dict(ok=False, api_version="v1", error=t("trust_invalid_request", self.language()),
                                   code="invalid_request"), code=400)
                    return True
                key = "invalid_language" if path == "/api/preferences" else (
                    "storage_unavailable" if path.startswith("/api/storage/") else "invalid_request")
                self.send({"error": t(key, self.language())}, code=400)
            return True

        def do_GET(self):
            icon = ICONS.get(self.path.partition("?")[0])
            if icon:
                return self.send(icon, "image/svg+xml")
            asset = ASSETS.get(self.path.partition("?")[0])
            if asset:
                return self.send(*asset, headers={"Cache-Control": "public, max-age=86400"})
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
                if (self.command == "POST" and idp.handles(path) and 0 <= size <= 65536
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    return self.route(idp.parse_form(self.read_body(size).decode()))
                if (self.path == "/api/auth/sso/backchannel-logout" and 0 < size <= 16384
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    from urllib.parse import parse_qs
                    form = parse_qs(self.read_body(size).decode())
                    return self.route({"logout_token": form["logout_token"][0] if form.get("logout_token") else ""})
                if path.startswith("/api/files/") and self.command in ("PUT", "POST"):
                    if not 0 <= size <= 16000000:
                        raise ValueError("expected file body")
                    return self.route(self.read_body(size))
                if (intake.canonical(path) == intake.BASE + "feature-requests" and self.command == "POST" and 0 < size <= 16000000
                        and self.headers.get_content_type() == "multipart/form-data"):
                    return self.route(intake.multipart(self.headers["Content-Type"], self.read_body(size)))
                preview = path == BASE + "/import/preview" and self.command == "POST"
                if preview:
                    if size > memory_import.MULTIPART_LIMIT:
                        return self.send(failure("import_too_large", t("context_import_too_large", self.language())), code=413)
                    if size > 0 and self.headers.get_content_type() == "multipart/form-data":
                        return self.route(memory_import.multipart(self.headers["Content-Type"], self.read_body(size)))
                if not 0 <= size <= (memory_import.MULTIPART_LIMIT if preview else 16000000) or (
                    size and self.headers.get_content_type() != "application/json"
                ):
                    raise ValueError("expected JSON")
                data = json.loads(self.read_body(size) or b"{}")
                if not isinstance(data, dict):
                    raise TypeError("expected an object")
                if public:
                    lang = resolve_language(header=self.headers.get("Accept-Language"))
                    origin = os.getenv("BLASTO_PUBLIC_URL") or os.getenv("FOREMAN_PUBLIC_URL") or ("http://" + self.headers.get("Host", ""))
                    blocked = turnstile.guard(path, data, self.client_address[0], turnstile.hostname_of(origin), lang, "waitlist")
                    if blocked:
                        return self.send(blocked[1], code=blocked[0])
                    status, body = signup.waitlist(data, lang)
                    request_id = ((body.get("data") or {}).get("request") or {}).get("id") if isinstance(body, dict) else None
                    if status == 200 and request_id:
                        try:
                            fleet.record_waitlist(data, request_id)
                        except (OSError, TypeError, ValueError):
                            pass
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
                    record = match[2] == "delete" and runner.state.load(match[1])
                    if not (record and record.status == "deleted" and deleted_local(record)):  # repeating a delete is safe
                        runner.state.control(match[1], match[2])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/append", path):
                    human.append(runner.state, match[1], data.get("text"), lang=self.language())
                else:
                    return self.send_error(404)
                self.send({"ok": True})
            except human.NotQueued as exc:
                self.send({"error": str(exc)}, code=409)
            except (TypeError, ValueError) as exc:
                if self.path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules", safety_bundles.BASE)):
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
            next_cleanup = 0
            while not stopped.is_set():
                try:
                    fleet.tick_schedules(lambda: license_request("CHECK", "/api/tasks/submit", {})["valid"])
                    if time.monotonic() >= next_cleanup:
                        next_cleanup = time.monotonic() + 60
                        memory_import.expire_previews(fleet.root)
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


LOGIN_TEMPLATE = r"""<!doctype html><html lang="__LANG__" dir="ltr" data-mode="__MODE__" data-turnstile="__TURNSTILE__" data-module="core" data-blasto-module="core"><head>
__THEME_HEAD__
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>[[blasto_core]]</title>
<link rel="stylesheet" href="/blasto-ui.css?v=2.1.0">
<style>
main{max-width:480px;margin:clamp(16px,6vh,64px) auto;padding:0 max(16px,env(safe-area-inset-right,0px)) max(24px,env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px));font-size:var(--blasto-text-md)}
h1{margin:.25em 0}small,summary{color:var(--muted)}summary{cursor:pointer;min-height:44px;align-content:center}a{color:var(--blasto-accent-text)}code,output{overflow-wrap:anywhere}
label,output,main code{display:block;margin:.8em 0}
input:not([type=checkbox]),textarea,#account select,#security select{display:block;width:100%;margin-top:6px}
input:not([type=checkbox]),select,textarea{min-height:44px;padding:8px 12px;background:var(--card);color:inherit;border:1px solid var(--blasto-line-strong);font-family:inherit;font-size:16px}
input[type=checkbox]{width:18px;height:18px;vertical-align:middle;accent-color:var(--accent)}fieldset{min-width:0;border:1px solid var(--line);border-radius:var(--blasto-radius-md)}
main .btn{width:100%;margin:8px 0}
#forgotToggle,#verifyToggle,#haveResetCode,#resendReset,#resetRequestBack,#resetConfirmBack,#verifyBack{width:auto;padding-inline:0;color:var(--blasto-accent-text)}
#authLinks{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center}
section{margin:1.5em 0;border-top:1px solid var(--line)}
#message:not(:empty){position:sticky;top:calc(var(--blasto-topbar-h) + 8px);z-index:1;padding:10px 14px;background:var(--blasto-surface-raised);border:1px solid var(--line);border-radius:var(--blasto-radius-md)}
.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:var(--blasto-danger-bg);color:var(--blasto-danger-text);border:2px solid var(--blasto-danger-text);border-radius:var(--blasto-radius-md);font-size:1.1rem;font-weight:700;line-height:1.4}
.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:var(--blasto-danger-solid);color:var(--blasto-on-danger);display:inline-flex;align-items:center;justify-content:center;font-weight:800}
.login-error strong{font-weight:800}
.cf-turnstile:empty{display:none}
.sheetHead{display:flex;align-items:center;justify-content:space-between}
</style>
</head><body>
<header class="blasto-topbar">
<button type="button" id="menu" class="icon-btn blasto-topbar-menu" aria-label="[[menu]]" aria-controls="navSheet" aria-haspopup="dialog" aria-expanded="false">☰</button>
<div class="blasto-app-switcher"><button type="button" id="appSwitch" class="blasto-app-switcher-btn" data-blasto-app-switcher aria-label="[[switcher_aria_label]]" aria-haspopup="menu" aria-expanded="false"></button></div>
<a class="blasto-topbar-brand" href="/"><img src="/repo-icons/core.svg" alt=""><span class="blasto-topbar-name">[[blasto_core]]</span></a>
<span class="blasto-topbar-spacer"></span>
<div class="blasto-topbar-actions"><select id="language" aria-label="[[language]]"><option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select></div></header>
<div id="navSheet" class="blasto-nav-sheet" aria-label="[[menu]]" hidden>
<div class="sheetHead"><strong>[[menu]]</strong><button type="button" data-blasto-nav-close class="icon-btn" aria-label="[[close]]">✕</button></div>
<div data-blasto-app-list></div></div>
<main>
<h1 id="title"></h1>
<div id="loginError" class="login-error" role="alert" aria-live="assertive" hidden><span class="login-error-icon" aria-hidden="true">!</span><strong id="loginErrorText"></strong></div>
<p role="status" id="message"></p>
<a hidden href="/#settings" id="back">[[dashboard_settings]]</a>
<a hidden id="ssoSign">[[sso_sign]]</a>
<button class="btn btn-secondary" hidden id="emergency">[[sso_emergency]]</button>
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
<div class="cf-turnstile" data-action="login"></div>
<button class="btn btn-primary" id="submit"></button></form>
<details hidden id="waitlist"><summary>[[signup_toggle]]</summary>
<form id="waitForm">
<label>[[signup_name]]<input name="name" autocomplete="name" required></label>
<label>[[email]]<input name="email" type="email" autocomplete="email" required></label>
<label>[[signup_company]]<input name="company" autocomplete="organization"></label>
<label>[[signup_use]]<input name="use_case"></label>
<div class="cf-turnstile" data-action="waitlist"></div>
<button class="btn btn-secondary">[[signup_send]]</button></form>
<p role="status" id="waitStatus"></p>
<a href="https://blasto.dev/#waitlist">[[signup_link]]</a></details>
<p id="authLinks"><button type="button" class="btn btn-ghost" id="forgotToggle">[[forgot_password]]</button>
<button type="button" class="btn btn-ghost" id="verifyToggle">[[verify_email]]</button></p>
<section id="resetRequest" hidden>
<h2>[[reset_password]]</h2>
<label>[[email]]<input id="recoveryEmail" type="email" autocomplete="email"></label>
<div class="cf-turnstile" data-action="recovery"></div>
<button type="button" class="btn btn-secondary" id="forgot">[[send_reset_code]]</button>
<p><button type="button" class="btn btn-ghost" id="haveResetCode">[[already_have_a_code]]</button></p>
<button type="button" class="btn btn-ghost" id="resetRequestBack">[[back_to_sign_in]]</button>
<p role="status" id="resetRequestStatus"></p></section>
<section id="resetConfirm" hidden>
<h2>[[reset_password]]</h2>
<p id="resetSentNote"></p>
<label>[[one_time_code]]<input id="code" autocomplete="one-time-code"></label>
<label>[[new_password_for_reset]]<input id="replacement" type="password" autocomplete="new-password"></label>
<button type="button" class="btn btn-secondary" id="resetPassword">[[reset_password]]</button>
<p><button type="button" class="btn btn-ghost" id="resendReset">[[resend_code]]</button></p>
<button type="button" class="btn btn-ghost" id="resetConfirmBack">[[back_to_sign_in]]</button>
<p role="status" id="resetConfirmStatus"></p></section>
<section id="verifyEmail" hidden>
<h2>[[verify_email]]</h2>
<label>[[email]]<input id="verifyEmailAddress" type="email" autocomplete="email"></label>
<div class="cf-turnstile" data-action="recovery"></div>
<button type="button" class="btn btn-secondary" id="verifyRequest">[[send_verification_code]]</button>
<label>[[one_time_code]]<input id="verifyCode" autocomplete="one-time-code"></label>
<button type="button" class="btn btn-secondary" id="confirmEmail">[[verify_email]]</button>
<button type="button" class="btn btn-ghost" id="verifyBack">[[back_to_sign_in]]</button>
<p role="status" id="verifyStatus"></p></section>
<a hidden id="signin" href="/auth/github/login">[[sign_in_with_github]]</a>
<div id="security" hidden>
<section><h2>[[sso_title]]</h2>
<button class="btn btn-secondary" hidden id="linkSso">[[sso_link]]</button> <button class="btn btn-secondary" hidden id="logoutSso">[[sso_logout]]</button>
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
<button class="btn btn-secondary">[[sso_save]]</button></form></section><form id="providers" method="post"><button class="btn btn-secondary">[[save_sign_in_options]]</button></form>
<section><h2>[[programmatic_api_token]]</h2>[[for_cli_clients_and_automation]]
<button class="btn btn-secondary" id="rotate">[[generate_token]]</button><button class="btn btn-secondary" hidden id="revoke">[[revoke_token]]</button><output id="issued"></output></section></div>
</main>
<script src="/blasto-ui.js?v=2.1.0"></script>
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
    showLoginError(t('invalid_request'))
  }
}
const $=id=>document.getElementById(id), mode=document.documentElement.dataset.mode
function showLoginError(text){
  $('message').textContent=''
  $('loginErrorText').textContent=text
  $('loginError').hidden=false
  $('loginError').scrollIntoView({block:'nearest'})
}
function clearLoginError(){
  $('loginError').hidden=true
  $('loginErrorText').textContent=''
}
function loginFailure(err){
  if(err instanceof TypeError)return t('login_unreachable')
  const text=typeof err==='string'?err:err&&err.message
  if(!text||/failed to fetch|networkerror|load failed/i.test(text))return t('login_unreachable')
  return text
}
BlastoUI.initTheme()
const settings=mode==='settings', setup=mode==='setup'||mode==='protected'
BlastoUI.initNavSheet($('navSheet'))
// Signed out, this lists every app for this environment. After sign-in it lists the apps this person can open.
const described=apps=>(apps.length?apps:BlastoUI.getDefaultApps()).map(app=>app.id==='core'?{...app,descriptions:null,description:t('switcher_desc_core')}:app)
const switcher=BlastoUI.initAppSwitcher({currentApp:'core',apps:described([])})
if(settings)fetch('/api/app-switcher',{cache:'no-store'}).then(async response=>{
  if(response.ok)switcher.update({apps:described((await response.json()).switcher.entitled_apps)})
}).catch(()=>{})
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
const turnstileSite=document.documentElement.dataset.turnstile
const turnstileWidgets=new Map()
function turnstileShown(node){
  for(let el=node;el;el=el.parentElement){
    if(el.hidden)return false
    if(el.tagName==='DETAILS'&&!el.open)return false
  }
  return true
}
function turnstileToken(root){
  return turnstileSite?(root.querySelector('[name="cf-turnstile-response"]')||{}).value||'':''
}
function resetTurnstile(root){
  if(!turnstileSite||!window.turnstile)return
  const node=root.querySelector('.cf-turnstile')
  if(node)try{turnstile.reset(node)}catch{}
}
function withTurnstile(root,data){
  return turnstileSite?{...data,'cf-turnstile-response':turnstileToken(root)}:data
}
function syncTurnstile(){
  if(!turnstileSite||!window.turnstile)return
  for(const node of document.querySelectorAll('.cf-turnstile')){
    const shown=turnstileShown(node), id=turnstileWidgets.get(node)
    if(shown&&id==null){
      try{turnstileWidgets.set(node,turnstile.render(node,{sitekey:turnstileSite,action:node.dataset.action}))}catch{}
    }else if(!shown&&id!=null){
      try{turnstile.remove(id)}catch{}
      turnstileWidgets.delete(node)
      node.replaceChildren()
    }
  }
}
if(turnstileSite){
  if(setup)$('account').querySelector('.cf-turnstile').dataset.action='setup'
  const script=document.createElement('script')
  script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
  script.async=true
  script.onload=syncTurnstile
  document.head.append(script)
}
async function request(path,data){
  $('message').textContent=''
  const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  if(!res.ok){
    const result=await res.clone().json().catch(()=>({}))
    if(result.code==='TURNSTILE_FAILED')throw Error(t('turnstile_failed'))
    if(result.code==='TURNSTILE_MISCONFIGURED')throw Error(t('turnstile_misconfigured'))
    if(res.status===429)throw Error(t('too_many_attempts'))
    if(path==='/auth/setup'||path==='/api/v1/waitlist'){
      if(path==='/api/v1/waitlist')throw Error(t(res.status===400?'signup_fields':'signup_unavailable'))
      if(result.error==='INVITE_REQUIRED')throw Error(t('signup_required'))
      if(result.error?.startsWith('INVITE_'))throw Error(t('signup_invalid'))
      if(res.status>=500)throw Error(t('signup_unavailable'))
    }
    if(res.status===403&&result.mfa)throw Error(t('verify_with_two_factor_authentication_on'))
    if(res.status>=500)throw Error(t('login_server_error'))
    if(res.status===400&&(path==='/api/auth/reset-password'||path==='/api/auth/verify-email/confirm'))
      throw Error(t('invalid_or_expired_reset_code'))
  }
  if(!res.ok)throw Error(({401:t('check_your_credentials_or_sign'),403:t('check_the_current_password_and'),409:t('settings_changed_reload_the_page')})[res.status]||t('check_the_fields_and_try'))
  return res.json()
}
function action(element,fn,pendingLabel=t('working_label')){
  const form=element.tagName==='FORM'
  element[form?'onsubmit':'onclick']=async e=>{
    e.preventDefault()
    clearLoginError()
    // The banner above the form shows the error, so the inline box stays off the page.
    const {ok,error}=await BlastoUI.runAction(e.submitter||(form?element.querySelector('button'):element),fn,
      {pendingLabel,errorBox:document.createElement('div')})
    if(error){
      showLoginError(loginFailure(error))
      resetTurnstile(form?element:element.closest('section')||element.closest('details')||document)
    }
    return ok
  }
}
const ssoPath='/api/auth/sso/', configPath='/api/admin/sso/config'
const langParam='ui_locales='+document.documentElement.lang
const ssoStatus=new URLSearchParams(location.search).get('sso')
if(ssoStatus==='denied')showLoginError(t('sso_denied'))
else if(ssoStatus==='login_required')showLoginError(t('sso_login_required'))
else if(ssoStatus==='error')showLoginError(t('sso_error'))
if(new URLSearchParams(location.search).get('oauth')==='error')showLoginError(t('oauth_login_failed'))
if(!settings&&!setup)request(ssoPath+'providers').then(c=>{
  if(!c.sso_broker_enabled)return
  ssoReady=true
  $('ssoSign').hidden=authView!=='signin'
  $('ssoSign').href=ssoPath+'start?'+langParam
  if(ssoStatus==='silent')location.replace($('ssoSign').href+'&prompt=none')
  if(c.sso_only){
    ssoOnly=true
    $('account').hidden=true
    $('emergency').hidden=authView!=='signin'
    $('emergency').onclick=()=>{ssoOnly=false;$('account').hidden=authView!=='signin';$('emergencyKey').hidden=false}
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
  }).catch(()=>{showLoginError(t('sso_error'))})
  $('ssoConfig').oninput=()=>BlastoUI.setFormDirty($('ssoConfig'))
  action($('ssoConfig'),async()=>{
    BlastoUI.setFormDirty($('ssoConfig'),'saving')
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
      BlastoUI.setFormDirty($('ssoConfig'),'saved')
      BlastoUI.toast(t('sso_saved'),{kind:'success'})
    }catch{
      BlastoUI.setFormDirty($('ssoConfig'),'error')
      throw Error(t('sso_error'))
    }
  },t('saving'))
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
    await request('/api/v1/waitlist',withTurnstile(form,{...Object.fromEntries(new FormData(form)),language:document.documentElement.lang,source:'core'}))
    form.reset()
    status.textContent=t('signup_sent')
  }catch(err){throw err instanceof TypeError?Error(t('signup_unavailable')):err}
},t('sending'))
if(settings)request('/api/email/status').then(s=>{$('signupAddress').hidden=!!s.email})
let authView='signin', ssoReady=false, ssoOnly=false
function recoveryNote(id,text){
  $(id).textContent=text
  $('message').textContent=text
}
function showAuthView(view,quiet){
  if(settings||setup)return
  authView=view
  const signin=view==='signin'
  $('account').hidden=!signin||ssoOnly
  $('authLinks').hidden=!signin
  $('resetRequest').hidden=view!=='reset-request'
  $('resetConfirm').hidden=view!=='reset-confirm'
  $('verifyEmail').hidden=view!=='verify'
  $('ssoSign').hidden=!ssoReady||!signin
  $('emergency').hidden=!ssoOnly||!signin
  $('signin').hidden=mode!=='github'||!signin
  $('title').textContent=signin?t('sign_in'):view==='verify'?t('verify_email'):t('reset_password')
  if(!quiet){
    clearLoginError()
    $('message').textContent=''
  }
  syncTurnstile()
  if(view==='reset-request')$('recoveryEmail').focus()
  if(view==='reset-confirm')$('code').focus()
  if(view==='verify')$('verifyEmailAddress').focus()
}
if(settings||setup){
  $('authLinks').hidden=$('resetRequest').hidden=$('resetConfirm').hidden=$('verifyEmail').hidden=true
}else showAuthView('signin',true)
$('waitlist').ontoggle=syncTurnstile
$('forgotToggle').onclick=()=>showAuthView('reset-request')
$('verifyToggle').onclick=()=>showAuthView('verify')
$('haveResetCode').onclick=()=>{
  $('resetSentNote').textContent=t('enter_reset_code')
  showAuthView('reset-confirm')
}
for(const id of ['resetRequestBack','resetConfirmBack','verifyBack'])$(id).onclick=()=>showAuthView('signin')
action($('forgot'),async()=>{
  const result=await request('/api/auth/forgot-password',withTurnstile($('resetRequest'),{email:$('recoveryEmail').value}))
  if(result.recovery_email_set===false)recoveryNote('resetRequestStatus',t('recovery_email_missing'))
  else if(result.mail_configured===false)recoveryNote('resetRequestStatus',t('recovery_mail_unconfigured'))
  else{
    $('resetSentNote').textContent=t('reset_code_sent')
    showAuthView('reset-confirm')
    recoveryNote('resetConfirmStatus',t('if_eligible_check_your_email_for'))
  }
})
action($('resendReset'),async()=>{
  if(turnstileSite){
    showAuthView('reset-request')
    return
  }
  const result=await request('/api/auth/forgot-password',{email:$('recoveryEmail').value})
  if(result.recovery_email_set===false)recoveryNote('resetConfirmStatus',t('recovery_email_missing'))
  else if(result.mail_configured===false)recoveryNote('resetConfirmStatus',t('recovery_mail_unconfigured'))
  else recoveryNote('resetConfirmStatus',t('if_eligible_check_your_email_for'))
})
action($('verifyRequest'),async()=>{
  await request('/api/auth/verify-email/request',withTurnstile($('verifyEmail'),{email:$('verifyEmailAddress').value}))
  recoveryNote('verifyStatus',t('if_eligible_check_your_email_for'))
})
action($('confirmEmail'),async()=>{
  await request('/api/auth/verify-email/confirm',{token:$('verifyCode').value.trim()})
  recoveryNote('verifyStatus',t('email_verified'))
  $('verifyCode').value=''
})
action($('resetPassword'),async()=>{
  await request('/api/auth/reset-password',{token:$('code').value.trim(),password:$('replacement').value})
  recoveryNote('resetConfirmStatus',t('password_reset_complete'))
  location.replace('/')
})
action($('account'),async()=>{
  const data={username:$('username').value,password:$('password').value}
  if($('recoveryKey').value)data.break_glass=$('recoveryKey').value
  if(settings)Object.assign(data,{current:$('current').value,email:$('ownerEmail').value})
  if(setup)Object.assign(data,options(),{invite_code:$('inviteCode').value,setup_token:$('setupToken').value,email:$('ownerEmail').value})
  await request(settings?'/api/auth/password':setup?'/auth/setup':'/auth/login',settings?data:withTurnstile($('account'),data))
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
  }).catch(err=>showLoginError(loginFailure(err)))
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
<html lang="__LANG__" dir="ltr" data-module="core" data-blasto-module="core"><head>
__THEME_HEAD__
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>[[blasto_core]]</title>
<link rel="stylesheet" href="/blasto-ui.css?v=2.1.0">
<style>
strong{font-size:19px;margin-right:auto}a{color:var(--blasto-accent-text)}small,summary{color:var(--muted)}summary{cursor:pointer;min-height:44px;align-content:center}
h2{font:600 var(--blasto-text-card-title)/1.25 var(--blasto-font-heading);margin:0 0 12px}h3{font:600 16px/1.3 var(--blasto-font-heading)}
.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
article,dialog,.layout>div>nav{background:var(--blasto-surface-glass);color:inherit;border:1px solid var(--blasto-card-line);padding:var(--blasto-card-pad);border-radius:var(--blasto-radius-card);box-shadow:var(--blasto-shadow-card)}
article{margin-bottom:var(--blasto-card-gap)}
dialog{background:var(--blasto-surface-raised);border-radius:var(--blasto-radius-lg);width:min(540px,94vw);max-height:90dvh;overflow:auto}dialog::backdrop{background:rgba(20,19,24,.55)}
input:not([type=checkbox]),select,textarea{min-height:44px;padding:8px 12px;background:var(--card);color:inherit;border:1px solid var(--blasto-line-strong);font-family:inherit;font-size:var(--blasto-text-md)}
input[type=checkbox]{flex:none;width:18px;height:18px;margin:0;accent-color:var(--accent)}
textarea{width:100%;min-height:115px;resize:vertical}::placeholder{color:var(--muted);opacity:1}
[aria-invalid=true]{border-color:var(--bad)!important}
label{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-height:44px}
label:has(>:is(select,textarea,input:not([type=checkbox]))){display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:6px;font-weight:500}
label>:is(select,textarea,input:not([type=checkbox])){width:100%}
.row>label:has(>:is(select,input:not([type=checkbox]))){flex:1 1 185px;max-width:340px}
.row:has(>label>:is(select,input:not([type=checkbox])))>.btn{align-self:end}
.selected{color:var(--blasto-accent-text);border-color:var(--accent)}
.layout{display:grid;grid-template-columns:230px minmax(0,1fr);gap:22px;max-width:1520px;margin:24px auto;padding:0 max(16px,3vw)}
.layout>*{min-width:0}#sidebar nav{position:sticky;top:calc(var(--blasto-topbar-h) + 16px);padding:10px}.nav-item{margin-bottom:4px}
pre,code{background:var(--blasto-bg-sunken);white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border-radius:9px;font:13px/1.6 var(--blasto-font-mono)}
pre{max-height:52vh;overflow:auto}details{padding:7px 0;border-bottom:1px solid var(--line)}
.plus{color:var(--good)}.minus,#error{color:var(--bad)}.action-error:empty{display:none}
.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:var(--blasto-danger-bg);color:var(--blasto-danger-text);border:2px solid var(--blasto-danger-text);border-radius:var(--blasto-radius-md);font-size:1.1rem;font-weight:700;line-height:1.4}
.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:var(--blasto-danger-solid);color:var(--blasto-on-danger);display:inline-flex;align-items:center;justify-content:center;font-weight:800}
.login-error strong{font-weight:800}
.badge{font-size:12px;border-radius:20px;padding:3px 9px;background:var(--blasto-neutral-bg);color:var(--blasto-neutral-text);font-weight:600;border:1px solid var(--blasto-neutral-border)}
.badge.plus{background:var(--blasto-success-bg);color:var(--blasto-success-text);border-color:var(--blasto-success-border)}
#systemContext{overflow-wrap:anywhere}
#systemContext .btn{white-space:normal;min-height:44px;height:auto}
#ctxSubtitle{display:block;margin-bottom:10px}
#ctxTabs [aria-selected=true]{background:var(--blasto-accent-soft);border-color:var(--accent)}
#ctxForm{flex-wrap:nowrap;margin:8px 0}
#ctxContent,#ctxSearchMore{flex:1 1 14rem;min-width:0}
#systemContext :is(input,select,label){max-width:100%;min-width:0}
#ctxSearch{width:100%}
#ctxAdvanced{border:0}
#ctxAdvanced[open]{border-bottom:1px solid var(--line);margin-bottom:12px}
#ctxList .identity{white-space:pre-wrap}
#ctxList form,#ctxItems textarea{width:100%}
#systemContext textarea{min-height:72px}
#ctxPeers .row,#ctxSync{margin:10px 0}
#ctxStatus:not(:empty){display:block;margin-top:12px}
#systemContext dialog .row{justify-content:flex-end}
#ctxImportTitle{margin:0 auto 0 0}
#ctxDrop{padding:12px;border:1px dashed var(--blasto-line-strong);border-radius:var(--blasto-radius-md)}
#ctxItems label{margin-right:auto}
#ctxItems select{flex:1 1 10rem}
#ctxCommitBar{position:sticky;bottom:0;background:var(--blasto-surface-raised);padding:8px 0}
#helpPanel{width:min(760px,95vw)}
#helpPanel .row{margin-bottom:14px}#helpSearch{flex:1;min-width:0}
#helpList,#helpLog{max-height:36vh;overflow:auto;margin:12px 0}
#helpList .btn{display:block;width:100%;padding:10px 14px;text-align:left;margin-bottom:6px}
#helpList small{display:block;font-weight:400}
#helpPanel p{white-space:pre-wrap;margin:8px 0}
#helpLog article{padding:10px 14px;margin:6px 0}
#helpLog .question{margin-left:12%;border-left:3px solid var(--accent)}
.blasto-md{line-height:1.55;overflow-wrap:anywhere}#helpLog .blasto-md p{white-space:normal}
.blasto-md>:first-child{margin-top:0}.blasto-md>:last-child{margin-bottom:0}
.blasto-md :is(h3,h4,h5,h6){margin:14px 0 6px;font:600 15px/1.35 var(--blasto-font-heading)}.blasto-md h3{font-size:17px}
.blasto-md :is(ul,ol){margin:8px 0;padding-left:24px}.blasto-md li{margin:4px 0}
.blasto-md blockquote{margin:8px 0;padding:2px 14px;border-left:3px solid var(--blasto-line-strong);color:var(--muted)}
.blasto-md code{padding:2px 6px;border-radius:6px}.blasto-md pre{margin:8px 0;border:1px solid var(--line)}.blasto-md pre code{padding:0;background:none}
.blasto-md hr{margin:12px 0;border:0;border-top:1px solid var(--line)}
.blasto-md-table{margin:8px 0;overflow-x:auto}.blasto-md table{border-collapse:collapse;font-size:14px}
.blasto-md :is(th,td){padding:6px 10px;border:1px solid var(--line);text-align:left;vertical-align:top}.blasto-md th{background:var(--blasto-bg-sunken);font-weight:600}
.blasto-md .center{text-align:center}.blasto-md .right{text-align:right}
.repoPick{position:relative;display:block;width:100%}
#vRepoList{position:absolute;z-index:6;left:0;right:0;top:100%;max-height:240px;overflow:auto;background:var(--blasto-surface-raised);border:1px solid var(--blasto-line-strong);border-radius:9px;padding:6px}
#vRepoList .btn{display:block;width:100%;text-align:left;margin:2px 0}
#vRepoCreate{margin-top:8px}
#helpLog .btn{border-radius:24px;font-size:13px;margin:3px}
dialog form{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}dialog input:not([type=checkbox]),dialog select{width:100%}
#vault h2,.head h2{margin:0 auto 0 0}#vaultFilters{margin:16px 0}#connectionSearch{flex:3 1 260px}#category{flex:1 1 180px}
#accounts>div,.rows>div,#workerVersions>div{padding:14px 0;border-top:1px solid var(--line)}
.provider{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:12px 14px;margin:10px 0;background:var(--card);border:1px solid var(--line);border-radius:var(--blasto-radius-md)}
.provider .identity{flex:1 1 200px;overflow-wrap:anywhere}.provider .identity small{display:block}
#hubAccounts{margin:12px 0}#hubFilter{width:100%;margin:8px 0}#hubProviders details{border:0}
#vault .action-group{margin:12px 0}#vault h3{margin:0 0 6px}
.advanced{border:0;margin-bottom:var(--blasto-card-gap)}.advanced>summary{font-weight:600}.advanced>article{margin-top:12px}
.rows{margin:12px 0}.identity{flex:1 1 320px;min-width:0}#accounts small,.rows small{display:block;margin:4px 0 8px}#accounts code{font-size:12px}
#connectionForm h2,#connectionForm h3,#connectionForm p,dialog .fields h2,dialog .fields h3,dialog .fields p{margin:0}
dialog form>.row:last-child{justify-content:flex-end}
#credentials,#hubFields,#mfaPolicy{display:grid;gap:12px}#hubFields:empty{display:none}#credentials textarea,#hubFields textarea{min-height:60px;-webkit-text-security:disc}
#mailAdvanced{flex:1 1 100%;border:0}
#workersAi label,#opSetup label,#remoteStart label,#coreVault label{max-width:none}
#rolloutOptions{grid-column:1/-1}#rolloutOptions .fields{margin-bottom:12px}
#workerPolicy .form-actions,#workerPolicy .action-error{grid-column:1/-1}
.preset{padding:8px 0;border-bottom:1px solid var(--line)}.preset span{flex:1;min-width:0}.preset small{display:block}.preset pre{width:100%}
[data-page] code{padding:4px}#error{padding:0 max(16px,3vw)}
#topTools{min-width:0}.toolbar{display:flex;align-items:center;justify-content:flex-end;flex-wrap:nowrap;gap:6px}
#navSheet nav,#navSheet #appActions{display:grid;gap:4px}
#navSheet #appActions{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
#navSheet .sheetHead{display:flex;align-items:center;justify-content:space-between}
@media(max-width:767px){
  .layout{display:block;margin:16px auto;padding:0 max(12px,env(safe-area-inset-right,0px)) max(24px,env(safe-area-inset-bottom,0px)) max(12px,env(safe-area-inset-left,0px))}
  #sidebar,#topTools{display:none}
  input:not([type=checkbox]),select,textarea{font-size:var(--blasto-text-input-mobile)}
}
@media(max-width:639px){
  .row>label:has(>:is(select,input:not([type=checkbox]))),.row>:is(input:not([type=checkbox]),select){flex:1 1 100%;max-width:none;width:100%}
  .row>button.btn{flex:1 1 auto}
  .provider .identity,.provider .action-group{flex:1 1 100%}
}
#license,article{scroll-margin-top:calc(var(--blasto-topbar-h) + 16px)}
#appJump{width:480px;max-width:calc(100vw - 32px);margin:max(48px,12vh) auto 0;padding:0;border-radius:16px;max-height:80dvh}
#appJump label{display:flex;flex-wrap:nowrap;align-items:center;height:48px;gap:10px;padding:0 16px;border-bottom:1px solid var(--line)}
#appJump input{border:none;min-width:0;flex:1;padding:5px}
#appJump kbd{border:1px solid var(--muted);border-radius:4px;padding:1px 5px;font:11px/16px monospace;color:var(--muted)}
#appResults{padding:6px}
#appJump [aria-selected=true]{outline:2px solid var(--blasto-focus);outline-offset:-2px;background:var(--blasto-accent-soft)}
#appNoResults:not(:empty){text-align:center;color:var(--muted);padding:16px}
@media(prefers-reduced-motion:no-preference){#appJump[open]{animation:appJumpIn 140ms ease-out}}
@keyframes appJumpIn{from{opacity:0;transform:scale(.98)}}
</style>
</head><body>
<header class="blasto-topbar">
<button type="button" id="menu" class="icon-btn blasto-topbar-menu" aria-label="[[menu]]" aria-controls="navSheet" aria-haspopup="dialog" aria-expanded="false">☰</button>
<div class="blasto-app-switcher"><button type="button" id="appSwitch" class="blasto-app-switcher-btn" data-blasto-app-switcher aria-label="[[switcher_aria_label]]" aria-haspopup="menu" aria-expanded="false" aria-keyshortcuts="Control+K Meta+K"></button></div>
<a class="blasto-topbar-brand" href="/"><img src="/repo-icons/core.svg" alt=""><span class="blasto-topbar-name">[[blasto_core]]</span></a>
<span id="pageTitle" class="blasto-topbar-title">[[settings]]</span>
<span class="blasto-topbar-spacer"></span>
<div id="topTools" class="blasto-topbar-actions"><div id="appActions" class="toolbar">
<select id="language" aria-label="[[language]]"><option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select>
<a hidden id="updateHint" class="badge" href="#settings"></a><button class="btn btn-ghost" id="helpOpen" data-blasto-nav-close>[[help_name]]</button><button class="btn btn-ghost" id="theme">[[light_dark]]</button><button class="btn btn-danger" id="emergency">[[trust_pause]]</button><button class="btn btn-secondary" id="resumeTrust" hidden>[[trust_resume]]</button></div></div>
<div class="blasto-topbar-account"><button type="button" class="btn btn-ghost" id="signOut">[[sign_out]]</button></div></header>
<div id="navSheet" class="blasto-nav-sheet" aria-label="[[menu]]" hidden>
<div class="sheetHead"><strong>[[menu]]</strong><button type="button" data-blasto-nav-close class="icon-btn" aria-label="[[close]]">✕</button></div>
<div data-blasto-app-list></div>
<div id="sheetPages"></div><div id="sheetTools"></div>
<button type="button" class="nav-item" id="sheetLogout">[[sign_out]]</button></div>
<dialog id="appJump" aria-modal="true" aria-label="[[switcher_sheet_title]]"><label><svg aria-hidden="true" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="5"/><path d="m11 11 4 4"/></svg>
<input id="appSearch" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="appResults" aria-label="[[switcher_search_placeholder]]" placeholder="[[switcher_search_placeholder]]"><kbd>[[switcher_escape_key]]</kbd></label>
<div id="appResults"></div><div id="appNoResults" role="status"></div></dialog>
<div id="connectError" class="login-error" role="alert" aria-live="assertive" hidden><span class="login-error-icon" aria-hidden="true">!</span><strong id="connectErrorText"></strong></div>
<dialog id="helpPanel" aria-labelledby="helpHeading">
<div class="row"><strong id="helpHeading">[[help_name]]</strong><small id="helpVersion"></small><button class="btn btn-secondary" id="helpClose">[[close]]</button></div>
<div class="row"><button class="btn btn-secondary" id="helpBrowse">[[help_docs]]</button><button class="btn btn-secondary" id="helpChat">[[help_chat]]</button></div>
<div id="helpReader">
<div class="row"><input type="search" id="helpSearch" placeholder="[[help_search]]" aria-label="[[help_search]]">
<select id="helpFilter" aria-label="[[help_all]]"></select></div>
<div id="helpList"></div><article hidden id="helpArticle" tabindex="-1"></article>
</div>
<div hidden id="helpConversation">
<small>[[help_notice]]</small><div id="helpLog" role="log"></div>
<form id="helpForm"><textarea id="helpQuestion" required maxlength="4000" placeholder="[[help_ask]]" aria-label="[[help_ask]]"></textarea>
<button class="btn btn-primary" id="helpSend">[[help_send]]</button></form>
</div>
<div id="helpStatus" role="status"></div>
</dialog>

<div id="error" role="alert"></div>
<div class="layout"><div id="sidebar"><nav id="nav" aria-label="[[settings]]">
<button class="nav-item" aria-current="page" data-open="general">[[settings]]</button><button class="nav-item" data-open="access">[[team_permissions]]</button>
<button class="nav-item" data-open="connections">[[connections_secrets]]</button><button class="nav-item" data-open="system">[[system]]</button><button class="nav-item" data-open="schedules">[[schedules]]</button><button class="nav-item" data-open="waitlist">[[waitlist]]</button></nav></div>
<div><section data-page="general">
<p>[[coding_in_vibe]] <a hidden id="vibeLink">[[open_vibe]]</a></p>
<article hidden id="guide"><h2>[[setup_walkthrough]]</h2>
<p>[[check_each_step_as_you_review]]</p>
<ol id="guideSteps"></ol>
<p>[[database_recommendation]]</p>
<p><button class="btn btn-primary" data-database="hyperdrive_mysql">[[hyperdrive_mysql_recommended]]</button> <button class="btn btn-secondary" data-database="d1">[[d1]]</button></p>
<p>[[optional_remote_control_requires_a_trusted]]</p>
<a href="https://github.com/blastoinc/core/blob/main/docs/SETUP.md" target="_blank" rel="noopener">[[deployment_and_pairing_guide]]</a> ·
<a href="/security">[[verify_email_manage_sign_in]]</a>
<p>[[sso_guide]]</p>
<p>[[trust_walkthrough]]</p>
<p>[[schedule_guide]]</p>
<button class="btn btn-secondary" id="guideTest">[[send_test_email]]</button> <button class="btn btn-secondary" id="guideRefresh">[[refresh]]</button>
<button class="btn btn-secondary" id="guideDismiss">[[dismiss]]</button><p role="status" id="guideResult"></p></article>
<article id="appearance"><h2>[[appearance]]</h2>
<h3 id="themeLabel">[[theme]]</h3><div data-blasto-theme-control aria-labelledby="themeLabel"></div>
<p><small>[[theme_help]]</small></p></article>
<article id="aiConfig"><h2>[[global_ai_config]]</h2><div class="row">
<label>[[prefer]] <select id="preferred"></select></label>
<label><input type="checkbox" id="included"> [[subscription_cli_only]]</label>
<label><input type="checkbox" id="paid"> [[allow_paid_fallback]]</label>
<label><input type="checkbox" id="autoPick"> [[auto_pick_model_family_by]]</label>
<label><input type="checkbox" id="autoPr"> [[auto_open_github_prs_auto]]</label></div>
<p><small>[[auto_pick_ranks_the_providers]]</small></p>
<div class="row"><label>[[provider]] <select id="modelProvider"></select></label>
<label>[[default_model]] <input id="providerModel" list="providerModels"></label><datalist id="providerModels"></datalist>
<label>[[speed_mode]] <select id="providerSpeed"><option value="standard">[[standard]]</option><option value="fast">[[fast]]</option><option value="speed">[[speed]]</option></select></label>
<span id="providerStatus" class="badge"></span></div>
<details><summary>[[advanced_ai]]</summary>
<div class="row"><label>[[routing]] <select id="policy"><option value="round_robin">[[take_turns]]</option><option value="least_busy">[[least_busy]]</option><option value="weighted">[[weighted]]</option></select></label>
<label>[[parallel_jobs]] <input type="number" id="cap" min="1" max="1024"></label>
<button class="btn btn-secondary" id="addPool">[[server_pool]]</button></div><small>[[server_model_hint]]</small>
<details id="catalog"><summary>[[popular_provider_presets]]</summary><div class="row">
<select id="presetGroup" aria-label="[[preset_category]]"><option value="">[[all]]</option><option value="subscription_cli">[[subscription_cli]]</option><option value="cloud_api">[[cloud_api]]</option><option value="self_hosted">[[self_hosted]]</option></select>
<input id="presetSearch" type="search" aria-label="[[search_presets]]" placeholder="[[search_presets]]"></div><div id="presets"></div></details>
<details id="advanced"><summary>[[advanced_json]]</summary><textarea id="json" rows="16"></textarea></details></details>
<p><button class="btn btn-primary" id="save">[[save_settings]]</button> <span class="form-status" role="status"></span> <small id="saved"></small></p></article>
<article><h2>[[server_ai]]</h2>
<form class="row" id="workersAi">
<label>[[server_account]]<input required id="accountId" pattern="[A-Za-z0-9_\-]{1,128}"></label>
<label>[[server_ai_token]]<input required id="aiToken" type="password" autocomplete="off"></label>
<button class="btn btn-secondary">[[server_connect]]</button><span role="status" id="aiStatus"></span><button class="btn btn-danger" type="button" hidden id="aiDisconnect">[[server_disconnect]]</button></form>
<small>[[server_ai_help]]</small></article>
<article><div class="row head"><h2>[[voice_ai_models]]</h2><button class="btn btn-primary" id="newVoice">[[add_voice_model]]</button></div>
<small>[[connected_apps_read_these_settings_they]]</small>
<div id="voiceModels" class="rows"></div>
<div class="row"><label><input type="checkbox" id="voiceEnabled"> [[start_in_conversation_mode]]</label>
<label><input type="checkbox" id="voiceRealtime"> [[realtime_speech]]</label>
<label><input type="checkbox" id="voiceBargeIn"> [[let_people_interrupt]]</label>
<label>[[fallback_voice]] <input id="voiceDefault" maxlength="100" placeholder="[[none]]"></label></div>
<small id="voiceStatus" role="status"></small></article>
<article><h2>[[email_delivery]]</h2>
<button class="btn btn-secondary" id="guideOpen">[[reopen_setup_walkthrough]]</button>
<p>[[email_provider_help]]</p>
<form id="mailConfig" class="row">
<label>[[email_provider]] <select id="mailProvider">
<option value="cloudflare">[[cloudflare_email_sending]]</option>
<option value="gmail">[[gmail]]</option>
<option value="microsoft">[[microsoft_365]]</option>
<option value="apple">[[apple_icloud]]</option>
<option value="smtp">[[custom_smtp]]</option></select></label>
<label>[[sender_address]] <input type="email" id="mailFrom" autocomplete="off"></label>
<label>[[sender_name]] <input id="mailFromName" maxlength="100" autocomplete="off"></label>
<label>[[email_username]] <input id="mailUsername" autocomplete="off"></label>
<label>[[access_token]] <input type="password" id="mailToken" autocomplete="off" placeholder="[[leave_blank_to_keep_secret]]"></label>
<label>[[app_password]] <input type="password" id="mailPassword" autocomplete="off" placeholder="[[leave_blank_to_keep_secret]]"></label>
<details id="mailAdvanced"><summary>[[advanced_email]]</summary><div class="row">
<label>[[email_transport]] <select id="mailTransport">
<option value="api">[[gmail_api]]</option>
<option value="graph">[[graph_api]]</option>
<option value="smtp">[[smtp_label]]</option></select></label>
<label>[[reply_to_address]] <input type="email" id="mailReplyTo" autocomplete="off"></label>
<label>[[smtp_host]] <input id="mailSmtpHost" autocomplete="off"></label>
<label>[[smtp_port]] <input type="number" id="mailSmtpPort" min="1" max="65535" value="587"></label>
</div></details>
<button class="btn btn-secondary">[[save_email_settings]]</button></form>
<p id="mailStatus"></p><div class="row"><label>[[test_recipient]]<input type="email" id="testTo"></label>
<button class="btn btn-secondary" id="mailTest">[[send_test_email]]</button></div><p role="status" id="mailResult"></p>
<h3>[[email_notification_preferences]]</h3><div id="mailPrefs"></div>
<p>[[security_alerts_and_account_recovery_emails]]</p></article>
<article id="systemContext">
<h2>[[memory]]</h2>
<small id="ctxSubtitle">[[memory_about]]</small>
<div class="row" id="ctxTabs" role="tablist" aria-label="[[memory]]" hidden>
<button class="btn btn-secondary" id="ctxPersonal" role="tab" aria-controls="ctxPanel">[[memory_personal]]</button>
<button class="btn btn-secondary" id="ctxCompany" role="tab" aria-controls="ctxPanel">[[memory_company]]</button>
</div>
<div id="ctxPanel" hidden>
<p id="ctxReadOnly" hidden>[[memory_read_only]]</p>
<label id="ctxLearning"><input type="checkbox" id="ctxAuto" role="switch"> [[memory_auto]]</label>
<form class="row" id="ctxForm">
<input id="ctxContent" required placeholder="[[memory_add]]" aria-label="[[memory_add]]"><button class="btn btn-primary">[[add]]</button></form>
<div id="ctxSearchTop"></div>
<details id="ctxAdvanced"><summary>[[memory_advanced]]</summary>
<div class="row" id="ctxFilters">
<div id="ctxSearchMore"><input type="search" id="ctxSearch" placeholder="[[memory_search]]" aria-label="[[memory_search]]"></div>
<select id="ctxFilter" aria-label="[[filter_by_category]]"><option value="">[[all_categories]]</option></select>
<select id="ctxSource" aria-label="[[memory_source_app]]"></select>
<label><input type="checkbox" id="ctxGroup"> [[memory_group]]</label>
<label><input type="checkbox" id="ctxForgotten"> [[memory_forgotten]]</label>
</div>
<div id="ctxAdmin" hidden>
<label><input type="checkbox" id="ctxGlobalAuto" role="switch"> [[memory_global_auto]]</label>
<p><small>[[memory_required_help]]</small></p>
<div id="ctxSuggested" class="rows"></div>
</div>
<div id="ctxAdvancedRows"></div>
<div class="row">
<select id="ctxExportScope" aria-label="[[memory_export_scope]]">
<option value="user">[[memory_personal]]</option><option value="global">[[memory_company]]</option><option value="all">[[all]]</option></select>
<select id="ctxFormat" aria-label="[[memory_export_format]]">
<option value="json">[[memory_json]]</option><option value="markdown">[[memory_markdown]]</option></select>
<button class="btn btn-secondary" id="ctxExport">[[memory_export]]</button></div>
<div id="ctxSyncTools">
<h3>[[memory_sync]]</h3>
<details id="ctxPeerSettings" hidden><summary>[[memory_sync_settings]]</summary>
<p>[[memory_sync_help]]</p>
<form id="ctxPeerForm" autocomplete="off"><div id="ctxPeers"></div><button class="btn btn-secondary">[[save_changes]]</button></form>
</details>
<button class="btn btn-secondary" id="ctxSync">[[sync_now]]</button>
<div id="ctxPeerStatus" role="status"></div>
</div>
</details>
<div id="ctxSimpleRows"><div id="ctxList" class="rows" aria-label="[[memory_saved]]"></div></div>
<div class="row" id="ctxFooter">
<button class="btn btn-secondary" id="ctxImport">[[memory_import]]</button>
<button class="btn btn-ghost minus" id="ctxClear">[[memory_clear]]</button>
</div>
</div>
<small role="status" id="ctxStatus"></small>
<dialog id="ctxConfirm" aria-labelledby="ctxConfirmTitle" aria-describedby="ctxConfirmMessage">
<h2 id="ctxConfirmTitle"></h2><p id="ctxConfirmMessage"></p>
<label id="ctxStopLearning" hidden><input type="checkbox" id="ctxStop"> [[memory_stop]]</label>
<div class="row"><button class="btn btn-secondary" autofocus onclick="this.closest('dialog').close()">[[cancel]]</button><div id="ctxConfirmAction"></div></div>
</dialog>
<dialog id="ctxImportDialog" aria-labelledby="ctxImportTitle">
<div class="row"><h2 id="ctxImportTitle">[[memory_import_title]]</h2><button class="btn btn-ghost" id="ctxImportCancel">[[cancel]]</button></div>
<p id="ctxTarget"></p>
<form id="ctxUpload" autocomplete="off">
<div class="row">
<label id="ctxDestination" hidden>[[memory_scope]] <select id="ctxImportScope">
<option value="user">[[memory_personal]]</option><option value="global">[[memory_company]]</option></select></label>
<label>[[memory_from]] <select id="ctxImportSource">
<option value="auto">[[memory_detect]]</option><option value="chatgpt">[[memory_chatgpt]]</option>
<option value="claude">[[memory_claude]]</option><option value="cursor">[[memory_cursor]]</option>
<option value="blasto">[[memory_blasto]]</option><option value="generic">[[memory_other]]</option></select></label>
</div>
<small id="ctxHint"></small>
<label>[[memory_paste]]<textarea id="ctxText" spellcheck="false"></textarea></label>
<label id="ctxDrop">[[memory_choose]]<input type="file" id="ctxFile" accept=".zip,.json,.md,.txt,.cursorrules,.mdc"></label>
<small>[[memory_limits]]</small>
<button class="btn btn-primary" id="ctxPreview">[[memory_preview]]</button>
</form>
<div id="ctxReview" hidden>
<p id="ctxCounts" role="status" tabindex="-1"></p>
<div id="ctxItems" class="rows"></div>
<div id="ctxCommitBar" class="row"></div>
</div>
<div id="ctxImportError" class="minus" role="alert"></div>
</dialog>
</article>
<article><h2>[[source_control]]</h2>
<div class="row">
<label>[[product]] <select id="vProduct"><option value="core">[[core]]</option><option value="vibe">[[vibe]]</option><option value="bots">[[bots]]</option><option value="blasto">[[blasto]]</option></select></label>
<label>[[provider]] <select id="vProvider"><option value="">[[auto_label]]</option><option value="github">[[github]]</option><option value="bitbucket">[[bitbucket]]</option><option value="origin">[[origin_cursor_grok]]</option></select></label>
<label>[[repository]] <span class="repoPick"><input id="vRepo" placeholder="[[url_or_blastoinc_core]]" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="vRepoList" aria-label="[[search_repositories]]"><span id="vRepoList" role="listbox" hidden></span></span></label>
<button class="btn btn-secondary" id="vBind">[[save_binding]]</button><button class="btn btn-secondary" id="vClear">[[unbind]]</button></div>
<div class="row" id="vRepoCreate" hidden>
<label>[[repository_name]] <input id="vRepoName" autocomplete="off"></label>
<label>[[github_organization]] <input id="vRepoOrg" autocomplete="off" placeholder="[[optional_label]]"></label>
<label><input type="checkbox" id="vRepoPrivate" checked> [[private_repository]]</label>
<button class="btn btn-secondary" type="button" id="vRepoCreateBtn">[[create_repository]]</button></div>
<small id="vBound">[[leave_repository_blank_to_use_the]]</small>
<div class="row"><button class="btn btn-secondary" id="vPrs">[[pull_requests]]</button><button class="btn btn-secondary" id="vCreate">[[open_pr]]</button>
<button class="btn btn-secondary" id="vRuns">[[actions_pipelines]]</button><button class="btn btn-secondary" id="vTrigger">[[trigger_run]]</button></div>
<div id="vResults"></div><pre id="vDetail" role="status"></pre></article>
<article id="license">
<h2>[[license_trial]]</h2>
<p id="licenseStatus" aria-live="polite"></p>
<div class="row">
<form id="activateLicense"><input type="password" aria-label="[[license_key]]" placeholder="[[blasto_core_license_key]]" autocomplete="off" required>
<button class="btn btn-secondary">[[activate_license_key]]</button></form>
<form id="redeemLicense"><input type="password" aria-label="[[blasto_admin_code]]" placeholder="[[invite_trial_or_comp_code]]" autocomplete="off" required>
<button class="btn btn-secondary">[[redeem_code]]</button></form>
</div><small id="licenseNote" role="status"></small>
</article></section>
<section data-page="access" hidden>
<article class="row"><a href="/security">[[auth_security]]</a><button class="btn btn-secondary" id="logout">[[sign_out]]</button></article>
<article><div class="row head"><h2>[[team_permissions]]</h2><button class="btn btn-primary" id="newUser">[[add_user]]</button></div>
<small>[[only_the_owner_signs_in_here]]</small>
<div id="users" class="rows"></div><p id="userStatus" role="status"></p>
<h3>[[two_factor_authentication_2fa]]</h3>
<form id="mfaPolicy"><label>[[policy]] <select id="mfaMode"><option value="optional">[[optional_label]]</option><option value="required">[[required_for_everyone]]</option><option value="required_for_roles">[[required_for_some_roles]]</option></select></label>
<div id="mfaRolesRow">[[roles_that_need_2fa]]<div class="row" id="mfaRoles"></div></div>
<div>[[allowed_methods]]<div class="row" id="mfaAllowed"></div></div>
<div>[[accept_only_these_when_2fa_is]]<div class="row" id="mfaRequired"></div></div>
<div class="row"><button class="btn btn-secondary">[[save_policy]]</button><span class="form-status" role="status"></span></div></form></article>
<details class="advanced"><summary>[[advanced_access]]</summary>
<article id="identityApps"><div class="row head"><h2>[[idp_title]]</h2><button class="btn btn-secondary" id="newIdentity">[[add_user]]</button></div>
<small>[[idp_intro]]</small>
<div id="appUsers" class="rows"></div>
<h3>[[idp_sessions]]</h3><small>[[idp_sessions_hint]]</small>
<div id="ssoSessions" class="rows"></div><p id="sessionStatus" role="status"></p></article></details></section>
<section data-page="connections" hidden>
<article id="blastoHub">
<h2>[[connections_secrets]]</h2>
<small>[[hub_intro]]</small>
<div id="hubAccounts"></div><p id="hubStatus" role="status"></p>
<input id="hubFilter" type="search" aria-label="[[hub_search]]" placeholder="[[hub_search]]">
<div id="hubProviders"></div>
<section class="subsection" id="vault"><h3>[[saved_keys]]</h3>
<small>[[saved_keys_help]]</small>
<div class="action-group"><button class="btn btn-secondary" id="hubNew">[[hub_new]]</button>
<button class="btn btn-secondary" id="newSecret" disabled>[[add_custom_secret]]</button>
<button class="btn btn-secondary" id="newConnection" disabled>[[add_job_key]]</button></div>
<div class="row" id="vaultFilters">
<select id="category" aria-label="[[filter_by_category]]"><option value="">[[all_categories]]</option></select>
<input id="connectionSearch" type="search" aria-label="[[search_connections_and_secrets]]" placeholder="[[search_connections_and_secrets]]"></div>
<div id="accounts"></div><small id="vaultStatus" role="status"></small>
</section>
<dialog id="hubDialog"><form id="hubForm" autocomplete="off">
<h3 id="hubTitle"></h3>
<p id="hubHint"></p>
<p><input required id="hubName" aria-label="[[hub_label]]" placeholder="[[hub_label]]"></p>
<p><select id="hubType" aria-label="[[hub_type]]"><option value="mcp">[[hub_mcp]]</option><option value="rest">[[hub_rest]]</option><option value="mail_dav">[[hub_mail_dav]]</option><option value="webhook">[[hub_webhook]]</option></select></p>
<p><input id="hubUrl" placeholder="[[hub_url]]" aria-label="[[hub_address]]"></p>
<p><input id="hubEmail" type="email" placeholder="[[email]]" aria-label="[[email]]"></p>
<p><select id="hubPreset" aria-label="[[hub_preset]]"></select></p>
<p><input id="hubPassword" type="password" autocomplete="new-password" placeholder="[[hub_password]]" aria-label="[[hub_password]]"></p>
<div id="hubFields"></div>
<p id="hubAccountRow"><input id="hubAccountId" autocomplete="off" spellcheck="false" placeholder="[[hub_account_id]]" aria-label="[[hub_account_id]]" aria-describedby="hubAccountHint">
<small id="hubAccountHint">[[hub_account_id_hint]]</small></p>
<p><button class="btn btn-primary" id="hubSave">[[hub_connect]]</button> <button class="btn btn-secondary" type="button" id="hubCancel">[[cancel]]</button></p>
</form></dialog>
</article>
<details class="advanced"><summary>[[advanced_connections]]</summary>
<article>
<h2>[[blasto_core_secrets]]</h2>
<form class="row" id="coreVault" autocomplete="off">
<label>[[entry_type]]<select id="coreKind" name="kind"><option value="login">[[login]]</option><option value="api_key">[[api_key]]</option><option value="note">[[private_note]]</option></select></label>
<label>[[label]]<input required name="label"></label>
<span class="row" id="coreLogin"><label>[[domain]]<input name="domain"></label><label>[[username]]<input name="username"></label>
<label>[[password]]<input type="password" name="password" autocomplete="new-password"></label>
<label>[[optional_totp_seed]]<input type="password" name="totp_secret"></label></span>
<label hidden id="coreValue">[[key_or_note]]<input type="password" name="value"></label>
<button class="btn btn-primary">[[save_secret]]</button></form>
<div id="coreEntries"></div></article>
<article><h2>[[1password_connector]]</h2>
<p id="opStatus"></p>
<form class="row" id="opSetup" autocomplete="off">
<label>[[mode]]<select name="mode"><option value="connect">[[connect_server]]</option><option value="service_account">[[service_account]]</option></select></label>
<label>[[connect_or_adapter_url]]<input name="connect_url" type="url"></label>
<label>[[token]]<input required name="token" type="password" autocomplete="new-password"></label>
<button class="btn btn-primary">[[connect_to_blasto]]</button></form>
<button class="btn btn-danger" id="opRemove">[[disconnect]]</button></article>
<article>
<h2>[[blasto_remote]]</h2>
<p>[[start_a_session_then_connect_the]]</p>
<form class="row" id="remoteStart"><label>[[worker]]<input name="worker" value="default" required></label>
<label>[[mode]]<select name="mode"><option value="desktop">[[desktop]]</option><option value="browser">[[browser]]</option><option value="app">[[app]]</option></select></label>
<label>[[browser_url]]<input name="url" type="url"></label><label>[[application]]<input name="app_name"></label>
<button class="btn btn-primary">[[start_session]]</button></form>
<select id="remoteList" aria-label="[[remote_session]]"></select>
<div hidden id="remoteTools">
<p>[[session_id]] <code id="remoteCode"></code></p>
<div class="row">
<button class="btn btn-secondary" data-handoff="takeover">[[take_control]]</button>
<button class="btn btn-secondary" data-handoff="release_to_ai">[[return_to_ai]]</button>
<button class="btn btn-secondary" data-handoff="pause_ai">[[pause]]</button>
<button class="btn btn-secondary" id="remoteClose">[[close_session]]</button>
<small id="remoteOwner" role="status"></small>
<select id="remoteWindow" aria-label="[[focus_window]]"></select>
<label>[[stream]] <select id="remoteSpeed"><option value="15">[[balanced]]</option><option value="6">[[low_bandwidth]]</option><option value="30">[[smooth]]</option></select></label>
<button class="btn btn-secondary" id="remoteRefresh">[[refresh_windows]]</button></div>
<img draggable="false" referrerpolicy="no-referrer" id="remoteView" alt="[[waiting_for_a_frame_from_the]]" tabindex="0" style="display:block;width:100%;height:auto;touch-action:none;margin:12px 0;border-radius:10px;background:#191919;color:white">
<form id="remoteType" class="row"><input name="text" required aria-label="[[type_on_remote_computer]]" placeholder="[[type_on_remote_computer]]"><button class="btn btn-secondary">[[send_text]]</button></form>
<select id="remoteLogin" aria-label="[[saved_login]]"></select><button class="btn btn-secondary" id="remoteFill">[[fill_login]]</button><button class="btn btn-secondary" id="remoteOtp">[[fill_code]]</button>
</div></article></details></section>
<section data-page="system" hidden>
<article><h2>[[control_plane]] <span hidden class="badge" id="updateBadge">[[update_available]]</span></h2><p id="updateInfo">[[checking_for_updates]]</p>
<div class="row"><button class="btn btn-secondary" id="updateCheck">[[check_for_updates]]</button><button class="btn btn-primary" id="updateStart" disabled>[[update_control_plane]]</button>
<a hidden id="releaseLink" target="_blank" rel="noopener noreferrer">[[release_notes]]</a></div><p id="updateStatus" role="status"></p></article>
<details class="advanced" id="systemAdvanced"><summary>[[advanced_system]]</summary>
<article><h2>[[recovery_title]]</h2>
<p id="watchdog"></p><div id="componentList"></div>
<details><summary>[[recovery_history]]</summary><div id="migrationList"></div></details>
<h3>[[recovery_snapshots]]</h3><div class="row">
<label>[[recovery_component]]<select id="restoreScope"></select></label>
<label>[[recovery_snapshot]]<select id="snapshotList"></select></label>
<button class="btn btn-secondary" id="makeSnapshot">[[recovery_create]]</button>
<button class="btn btn-primary" id="safeRollout">[[recovery_start]]</button>
<button class="btn btn-secondary" id="recover">[[recovery_rollback]]</button></div>
<p role="status" id="recoveryResult"></p></article>
<article id="workerUpdates"><h2>[[worker_auto_updates]]</h2>
<div class="action-group"><button class="btn btn-secondary" id="workerCheck">[[check_updates]]</button><button id="workerRollout" class="btn btn-primary">[[roll_out_now]]</button></div>
<div id="workerStrip"></div>
<section class="subsection"><h3>[[worker_policy]]</h3>
<form class="fields" id="workerPolicy">
<label>[[mode]] <select id="workerMode"><option value="manual">[[manual]]</option><option value="auto">[[auto]]</option><option value="pinned">[[pinned]]</option></select></label>
<label>[[channel]] <select id="workerChannel"><option value="stable">[[stable]]</option><option value="beta">[[beta]]</option><option value="pinned">[[pinned]]</option></select></label>
<label>[[batch_size]] <input id="workerBatch" type="number" min="1" required></label>
<label><input id="workerRollback" type="checkbox"> [[auto_rollback]]</label>
<details id="rolloutOptions"><summary>[[rollout_settings]]</summary>
<div class="fields"><label><input data-policy="staged_rollout" type="checkbox"> [[rollout_staged]]</label>
<label>[[rollout_waves]] <input data-policy="rollout_waves" required pattern="\s*\d{1,3}(\s*,\s*\d{1,3})*\s*"></label>
<label>[[rollout_wave_interval]] <input data-policy="wave_interval_seconds" type="number" min="1" max="2592000" required></label>
<label>[[rollout_start_jitter]] <input data-policy="start_jitter_seconds" type="number" min="0" max="2592000" required></label>
<label>[[rollout_max_starts]] <input data-policy="max_update_starts" type="number" min="1" max="10000" placeholder="[[rollout_off]]"></label>
<label>[[rollout_start_window]] <input data-policy="update_start_window_seconds" type="number" min="1" max="2592000" required></label>
<label>[[rollout_check_in]] <input data-policy="check_in_interval_seconds" type="number" min="1" max="3600" placeholder="[[rollout_off]]"></label>
<label>[[rollout_check_in_jitter]] <input data-policy="check_in_jitter_seconds" type="number" min="0" max="3600" required></label></div>
<div class="fields"><label><input data-policy="circuit_breaker" type="checkbox"> [[breaker]]</label>
<label>[[breaker_min_samples]] <input data-policy="breaker_min_samples" type="number" min="1" max="100" required></label>
<label>[[breaker_failure_percent]] <input data-policy="breaker_failure_percent" type="number" min="1" max="100" required></label>
<label>[[breaker_health_percent]] <input data-policy="breaker_health_percent" type="number" min="1" max="100" required></label>
<label>[[breaker_rollback_percent]] <input data-policy="breaker_rollback_percent" type="number" min="1" max="100" required></label>
<label>[[breaker_server_error_percent]] <input data-policy="breaker_server_error_percent" type="number" min="1" max="100" required></label>
<label>[[breaker_server_load_percent]] <input data-policy="breaker_server_load_percent" type="number" min="1" max="100" required></label>
<label>[[breaker_check_in]] <input data-policy="breaker_check_in_seconds" type="number" min="1" max="3600" placeholder="[[rollout_off]]"></label></div></details>
<div class="form-actions"><button class="btn btn-secondary">[[save_policy]]</button><span class="form-status" role="status"></span></div></form></section>
<section class="subsection"><h3>[[worker_rollout]]</h3><p><small id="rolloutInfo"></small></p>
<div class="action-group"><button class="btn btn-secondary" id="rolloutPause">[[rollout_pause]]</button><button class="btn btn-secondary" id="rolloutResume" aria-describedby="rolloutHint">[[rollout_resume]]</button></div>
<small id="rolloutHint" hidden>[[rollout_nothing_paused]]</small>
<div class="row"><label>[[rollout_step]] <select id="rolloutWave"></select></label><button class="btn btn-secondary" id="rolloutOverride">[[rollout_open_wave]]</button></div></section>
<section class="subsection"><h3>[[workers]]</h3><div id="workerVersions"></div></section></article>
<article><h2>[[storage_recovery]]</h2><p id="storageStatus" role="status"></p>
<details id="storageOptions"><summary>[[configure_storage]]</summary>
<div class="row"><label>[[database]] <select id="database"><option value="hyperdrive_mysql">[[hyperdrive_mysql_recommended]]</option><option value="d1">[[d1]]</option>
<optgroup label="[[other_databases]]"><option value="durable_object">[[durable_object_standalone]]</option><option value="hyperdrive">[[hyperdrive]]</option></optgroup></select></label>
<label>[[objects]] <select id="objects"><option value="local">[[local]]</option><option value="r2">[[r2]]</option><option value="s3">[[s3]]</option><option value="azure_blob">[[azure_blob]]</option><option value="gcs">[[gcs]]</option><option value="node">[[node]]</option></select></label></div>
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
</div></details><div class="row"><button class="btn btn-secondary" id="testStorage">[[test]]</button><button class="btn btn-secondary" id="saveStorage">[[save_storage]]</button></div></details>
<div id="storageRules"></div><h3>[[recent_recoveries]]</h3><div id="recoveries"></div></article></details></section>
<section data-page="schedules" hidden>
<article><div class="row"><h2>[[schedules]]</h2><button class="btn btn-primary" id="scheduleNew">[[schedule_new]]</button></div>
<form id="scheduleForm" hidden>
<div class="row"><label>[[name]] <input id="scheduleName" required></label><label>[[project]] <select id="scheduleProject"></select></label></div>
<label>[[schedule_prompt]]<textarea id="schedulePrompt" required></textarea></label>
<label>[[speed_mode]] <select id="scheduleSpeed"><option value="">[[default]]</option><option value="standard">[[standard]]</option><option value="fast">[[fast]]</option><option value="speed">[[speed]]</option></select></label>
<div class="row"><label>[[schedule_trigger]] <select id="scheduleKind">
<option value="interval">[[schedule_interval]]</option><option value="daily">[[schedule_daily]]</option>
<option value="event">[[schedule_event]]</option></select></label>
<label id="scheduleInterval">[[schedule_seconds]] <input type="number" min="60" step="any" id="scheduleSeconds" required></label>
<span class="row" id="scheduleDaily"><label>[[schedule_time]] <input type="time" id="scheduleTime" required></label>
<label>[[schedule_zone]] <input id="scheduleZone" required></label></span>
<label id="scheduleEvent">[[schedule_event_type]] <input id="scheduleType" required></label></div>
<p class="row"><button class="btn btn-primary" id="scheduleSave">[[save_changes]]</button>
<button class="btn btn-secondary" type="button" id="scheduleCancel">[[cancel]]</button><span role="alert" id="scheduleError"></span></p>
</form></article><div id="scheduleList" aria-live="polite"></div></section>
<section data-page="waitlist" hidden>
<article><div class="row"><h2>[[waitlist]]</h2>
<button class="btn btn-primary" id="waitlistApproveSelected" disabled>[[waitlist_approve_selected]]</button>
<span id="waitlistSelected"></span></div>
<label><input type="checkbox" id="waitlistSelectAll" aria-label="[[waitlist_select_all]]"> [[waitlist_select_all]]</label>
</article>
<div id="waitlistList" aria-live="polite"></div>
<div class="row"><button class="btn btn-secondary" id="waitlistPrev">[[waitlist_prev]]</button>
<span id="waitlistPage"></span>
<button class="btn btn-secondary" id="waitlistNext">[[waitlist_next]]</button>
<span id="waitlistTotal"></span></div>
<p role="status" id="waitlistStatus"></p></section>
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
<button class="btn btn-secondary" type="button" id="connectionOAuth" hidden></button>
<h3 id="authMode">[[api_key_token]]</h3>
<small id="oauthReason"></small><small id="serviceHint"></small>
<div id="credentials"></div>
<p class="minus" role="alert" id="connectionError"></p>
<div class="row"><button class="btn btn-secondary" type="button" onclick="this.closest('dialog').close()">[[cancel]]</button>
<button class="btn btn-primary" id="saveConnection">[[save_connection]]</button></div>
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
<div class="row"><button class="btn btn-secondary" type="button" onclick="this.closest('dialog').close()">[[cancel]]</button><button class="btn btn-primary">[[save_voice_model]]</button></div>
</form></dialog>
<dialog id="userDialog" aria-labelledby="userTitle"><form id="userForm" class="fields" autocomplete="off">
<h2 id="userTitle"></h2>
<label>[[email]]<input id="userEmail" type="email" maxlength="254"></label>
<label>[[username]]<input id="userName" maxlength="100"></label>
<label>[[display_name]]<input id="userDisplay" maxlength="100"></label>
<label>[[core_role]]<select id="userCore"></select></label>
<label>[[vibe_role]]<select id="userVibe"></select></label>
<div id="userIdentity">
<label>[[password]]<input id="userPassword" type="password" minlength="8" maxlength="1024" autocomplete="new-password"></label>
<label class="row" id="userClearRow"><input type="checkbox" id="userClearPassword"> [[idp_clear_password]]</label>
<h3>[[idp_app_roles]]</h3><small>[[idp_app_roles_hint]]</small><div id="userApps"></div></div>
<div><h3>[[project_roles]]</h3><small>[[core_owners_and_admins_can_open]]</small><div id="userProjects"></div></div>
<label class="row"><input type="checkbox" id="userActive"> [[active_label]]</label>
<p class="minus" role="alert"></p>
<div class="row"><button class="btn btn-secondary" type="button" onclick="this.closest('dialog').close()">[[cancel]]</button><button class="btn btn-primary">[[save_user]]</button></div>
</form></dialog>
<dialog id="methods" aria-labelledby="methodsTitle"><h2 id="methodsTitle"></h2><small id="methodsHint"></small>
<div id="methodList" class="rows"></div><p class="minus" role="alert"></p>
<div class="row"><button id="addMethod" class="btn btn-primary">[[add_method]]</button><button class="btn btn-secondary" id="verifyMethod">[[verify_this_session]]</button>
<button class="btn btn-secondary" onclick="this.closest('dialog').close()">[[done]]</button></div></dialog>
<dialog id="mfaDialog" aria-labelledby="mfaTitle"><form id="mfaForm" class="fields" autocomplete="off">
<h2 id="mfaTitle"></h2><p id="mfaHint"></p>
<div id="mfaNew"><label>[[method]]<select id="mfaType"></select></label>
<label>[[name]]<input id="mfaName" maxlength="100" placeholder="[[my_phone]]"></label></div>
<div id="mfaSetup">[[add_this_key_to_your_authenticator]]<code id="mfaSecret"></code>
<a id="mfaUri">[[open_in_an_authenticator_app_on]]</a></div>
<label id="mfaCodeLabel">[[6_digit_code]]<input id="mfaCode" required inputmode="numeric" autocomplete="one-time-code" pattern="\s*(\d\s*){6}"></label>
<div id="mfaError" class="login-error" role="alert" aria-live="assertive" hidden><span class="login-error-icon" aria-hidden="true">!</span><strong id="mfaErrorText"></strong></div>
<div class="row"><button class="btn btn-secondary" type="button" id="mfaCancel"></button><button class="btn btn-secondary" type="button" id="mfaKey">[[use_security_key_or_passkey]]</button>
<button class="btn btn-primary" id="mfaSubmit"></button></div></form></dialog>
<script src="/blasto-ui.js?v=2.1.0"></script>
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
    BlastoUI.toast(t('invalid_request'),{kind:'error'})
  }
}
const $=id=>document.getElementById(id)
const project=new URLSearchParams(location.search).get('project')||'default'
if(new URLSearchParams(location.search).get('oauth')==='connect'){
  $('connectErrorText').textContent=t('connect_failed')
  $('connectError').hidden=false
}
let page='general', cfg
function add(parent,tag,text,style='btn-secondary'){
  const el=document.createElement(tag)
  if(tag==='button')el.className='btn '+style
  el.textContent=text
  parent.append(el)
  return el
}
const detailSeparator=document.documentElement.lang==='es'?' · ':' - '
function notify(error){
  const message=error?.message||String(error)
  // A failed poll repeats, so show each open message once.
  if(![...document.querySelectorAll('.toast-message')].some(node=>node.textContent===message))BlastoUI.toast(message,{kind:'error'})
}
const notice=message=>BlastoUI.toast(message,{kind:'success'})
// Whether a button may be used once it is idle. Buttons that are working stay locked.
const allowed=new WeakMap()
function allow(button,on){
  allowed.set(button,on)
  if(button.dataset.state!=='busy')button.disabled=!on
}
async function act(button,task,opts){
  const result=await BlastoUI.runAction(button,task,opts)
  if(allowed.has(button))button.disabled=!allowed.get(button)
  // The list that held the button may have been drawn again.
  if(result.error&&!button.isConnected)notify(result.error)
  return result
}
// The top bar has no room for an inline error.
const toastErrors=()=>({errorBox:document.createElement('div'),onError:notify})
// Work that returns nothing, such as a declined confirmation, shows no feedback.
function onAction(button,work,opts){
  button.onclick=()=>{
    const start=()=>{try{return work()}catch(error){return Promise.reject(error)}}
    let first=start()
    if(!first)return
    return act(button,()=>{
      const run=first||start()||Promise.reject(Error(t('action_canceled')))
      first=null
      return run
    },opts)
  }
}
function onSave(form,task,{button=form.querySelector('[type=submit],button:not([type])'),track=true,...opts}={}){
  const mark=state=>{if(track)BlastoUI.setFormDirty(form,state)}
  form.oninput=()=>mark('dirty')
  form.onsubmit=async event=>{
    event.preventDefault()
    mark('saving')
    const {ok}=await act(button,task,{pendingLabel:track?t('saving'):undefined,successLabel:track?t('saved'):undefined,...opts,
      onSuccess:value=>{mark('saved');opts.onSuccess?.(value)},onError:()=>mark('error')})
    return ok
  }
}
const isEditing=form=>['dirty','saving','error'].includes(form.dataset.formState)
const profileTheme='profile/theme'
document.addEventListener('blasto:themechange',event=>{
  $('theme').textContent=event.detail.resolved==='dark'?t('light'):t('dark')
})
async function saveTheme(theme_preference){
  try{await api(profileTheme,{theme_preference},'PUT');notice(t('theme_saved'))}
  catch(error){
    BlastoUI.toast(t('theme_not_saved'),{kind:'error',action:{label:t('try_again'),onClick:()=>saveTheme(theme_preference)}})
  }
}
BlastoUI.initTheme({onChange:saveTheme})
$('theme').onclick=()=>BlastoUI.setPreference(BlastoUI.resolveTheme()==='dark'?'light':'dark')
// The page list and utilities move from the sidebar and top bar into the sheet on phones.
const phone=matchMedia('(max-width:767px)')
function placeNav(){
  BlastoUI.closeNavSheet()
  $(phone.matches?'sheetPages':'sidebar').append($('nav'))
  $(phone.matches?'sheetTools':'topTools').append($('appActions'))
}
BlastoUI.initNavSheet($('navSheet'))
phone.onchange=placeNav
placeNav()
async function api(path,data,method=data?'POST':'GET',download=false){
  const url=new URL('/api/'+path,location.origin)
  if(!path.startsWith('v1/schedules'))url.searchParams.set('project',project)
  const upload=typeof FormData!=='undefined'&&data instanceof FormData
  const headers=upload?{}:{'Content-Type':'application/json'}
  const r=await fetch(url,{headers,method,body:upload?data:JSON.stringify(data)})
  if(r.status===402){const denied=r.clone?await r.clone().json().catch(()=>({})):{};if(!denied.code||denied.code==='LICENSE_SUSPENDED')switcherUI.suspend()}
  if(r.status===401){
    switcherUI.clear()
    location.replace(project==='default'?'/':'/?project='+encodeURIComponent(project))
    await new Promise(()=>{})
  }
  if(r.status===403||r.status===409&&/^(users|mfa|trust)/.test(path)||r.status===429){
    const {error,mfa}=await r.json().catch(()=>({}))
    if(mfa&&!/\/mfa\b/.test(path)){
      await unlock(mfa)
      return api(path,data,method,download)
    }
    if(error)throw Object.assign(Error(error.message||error),{status:r.status})
  }
  if(r.status===409&&path==='update')throw Object.assign(Error(t('already_up_to_date_or')),{status:r.status})
  if(r.status===409)throw Object.assign(Error(t('not_saved_conflict')),{status:r.status})
  if(!r.ok){
    const body=await r.json().catch(()=>({}))
    throw Object.assign(Error(body.error?.message||body.error||t('request_failed',{status:r.status})),{status:r.status})
  }
  $('error').textContent=''
  return download?r.blob():r.json()
}
// Render GitHub Flavored Markdown as safe HTML. All source text is escaped, only the tags below are added, and links
// keep only web, email and relative addresses. \x60 is a backtick, which cannot appear in this page.
function markdown(source){
  const word=/[\p{L}\p{N}_]/u, marker=/^( *)([-*+]|\d{1,9}[.)])(?: +(.*)|$)/
  const address=/^(?:https?:\/\/[^\/]|mailto:|#|\/(?![\/\\])|\.{1,2}\/|[\w-][\w.-]*(?:\/|$))/i
  const escape=text=>text.replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';')
  const wrap=(tag,html)=>'<'+tag+'>'+html+'</'+tag+'>'
  const link=(url,label)=>address.test(url)?'<a href="'+escape(url)+'"'+
    (/^http/i.test(url)?' target="_blank" rel="noopener noreferrer"':'')+'>'+label+'</a>':label
  const at=(pattern,text,index)=>{pattern.lastIndex=index;return pattern.exec(text)}
  const run=(text,index)=>{let end=index;while(text[end]===text[index]&&end<text.length)end++;return end-index}
  // The end of a code span, or -1 when it is not closed.
  function codeEnd(text,index){
    const size=run(text,index)
    for(let i=text.indexOf('\x60',index+size);i>=0;i=text.indexOf('\x60',i)){
      const found=run(text,i)
      if(found===size)return i
      i+=found
    }
    return -1
  }
  // Skip escaped characters and code spans while looking for a closing mark.
  function skip(text,i){
    if(text[i]==='\\')return i+2
    const end=text[i]==='\x60'?codeEnd(text,i):-1
    return end<0?i+(text[i]==='\x60'?run(text,i):1):end+run(text,i)
  }
  function closing(text,start,char,size){
    if(!text[start]||/\s/.test(text[start]))return -1
    for(let i=start;i<text.length;){
      if(text[i]!==char){i=skip(text,i);continue}
      const found=run(text,i), end=i+found-size
      if((size===1?found!==2:found>=2)&&end>start&&!/\s/.test(text[i-1]||' ')&&
        (char!=='_'||!word.test(text[end+size]||' ')))return end
      i+=found
    }
    return -1
  }
  function labelEnd(text,start){
    for(let i=start,open=1;i<text.length;){
      if(text[i]==='[')open++
      else if(text[i]===']'&&!--open)return i
      i=skip(text,i)
    }
    return -1
  }
  function inline(text,depth,linked){
    let html='', plain=''
    const flush=()=>{html+=escape(plain).replace(/ *\n */g,'<br>');plain=''}
    const put=(part,next)=>{flush();html+=part;return next}
    if(depth>8)return escape(text)
    for(let i=0;i<text.length;){
      const char=text[i], before=text[i-1]||' '
      let found
      if(char==='\\'&&/[!-\/:-@[-\x60{-~]/.test(text[i+1]||'')){plain+=text[i+1];i+=2;continue}
      if(char==='\x60'){
        const size=run(text,i), end=codeEnd(text,i)
        if(end<0){plain+=text.slice(i,i+size);i+=size;continue}
        const code=text.slice(i+size,end).replace(/\n/g,' ')
        i=put(wrap('code',escape(/^ .*[^ ].* $/.test(code)?code.slice(1,-1):code)),end+size)
        continue
      }
      if(char==='['||char==='!'&&text[i+1]==='['){
        const start=i+(char==='!'?2:1), end=labelEnd(text,start)
        found=end>=0&&at(/\(\s*([^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/y,text,end+1)
        if(found){
          const label=inline(text.slice(start,end),depth+1,true)
          i=put(linked?label:link(found[1],label),end+1+found[0].length)
          continue
        }
      }
      if(char==='<'&&!linked&&(found=at(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy,text,i))){
        i=put(link(found[1],escape(found[1])),i+found[0].length)
        continue
      }
      if(char==='h'&&!linked&&!word.test(before)&&(found=at(/https?:\/\/[^\s<>\x60]+/y,text,i))){
        let url=found[0].replace(/[.,;:!?'"*_~]+$/,'')
        if(url.endsWith(')')&&!url.includes('('))url=url.slice(0,-1)
        i=put(link(url,escape(url)),i+url.length)
        continue
      }
      if('*_~'.includes(char)){
        const size=run(text,i)
        for(const count of char==='~'?[2]:[2,1]){
          if(size<count||char==='_'&&word.test(before))continue
          const end=closing(text,i+count,char,count)
          if(end<0)continue
          found=wrap(char==='~'?'del':count===2?'strong':'em',inline(text.slice(i+count,end),depth+1,linked))
          i=put(found,end+count)
          break
        }
        if(!found){plain+=text.slice(i,i+size);i+=size}
        continue
      }
      plain+=char
      i++
    }
    flush()
    return html
  }
  const cells=line=>line.trim().replace(/\\\|/g,'\0').replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim().replace(/\0/g,'|'))
  const table=(lines,i)=>{
    if(!lines[i].includes('|')||!/^[\s|:-]*-[\s|:-]*$/.test(lines[i+1]||''))return
    const align=cells(lines[i+1])
    return align.length===cells(lines[i]).length&&align.every(cell=>/^:?-+:?$/.test(cell))&&align
  }
  const fence=line=>/^ {0,3}(\x60{3,}|~{3,})([^\x60]*)$/.exec(line)
  const rule=line=>/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)
  const heading=line=>/^ {0,3}(#{1,6}) +(\S.*)$/.exec(line)
  const starts=(lines,i)=>fence(lines[i])||rule(lines[i])||heading(lines[i])||/^ {0,3}>/.test(lines[i])||
    /^ *(?:[-*+]|1[.)]) +\S/.test(lines[i])||table(lines,i)
  function blocks(lines,depth,tight){
    let html=''
    for(let i=0;i<lines.length;){
      const line=lines[i], open=fence(line), title=heading(line), item=marker.exec(line), align=table(lines,i)
      if(!line.trim())i++
      else if(open){
        const body=[]
        const closed=text=>{const end=fence(text);return end&&!end[2].trim()&&end[1].startsWith(open[1])}
        for(i++;i<lines.length&&!closed(lines[i]);i++)body.push(lines[i])
        i++
        html+=wrap('pre',wrap('code',escape(body.join('\n'))))
      }else if(title){
        // The panel already has a heading, so answers start two levels down.
        html+=wrap('h'+Math.min(6,title[1].length+2),inline(title[2].replace(/ +#+ *$/,'').trim(),0))
        i++
      }else if(rule(line)){html+='<hr>';i++}
      else if(/^ {0,3}>/.test(line)&&depth<8){
        const body=[]
        for(;i<lines.length&&/^ {0,3}>/.test(lines[i]);i++)body.push(lines[i].replace(/^ {0,3}> ?/,''))
        html+=wrap('blockquote',blocks(body,depth+1))
      }else if(align){
        const row=(line,tag)=>{
          const values=cells(line)
          return wrap('tr',align.map((side,n)=>'<'+tag+(side.endsWith(':')?' class="'+(side[0]===':'?'center':'right')+'"':'')+
            '>'+inline(values[n]||'',0)+'</'+tag+'>').join(''))
        }
        let body=''
        const head=wrap('thead',row(line,'th'))
        for(i+=2;i<lines.length&&lines[i].includes('|');i++)body+=row(lines[i],'td')
        html+='<div class="blasto-md-table">'+wrap('table',head+(body&&wrap('tbody',body)))+'</div>'
      }else if(item&&depth<8){
        const indent=item[1].length, ordered=/\d/.test(item[2]), type=item[2].slice(-1), items=[]
        let loose=false, blank=false
        for(;i<lines.length;i++){
          const text=lines[i], next=marker.exec(text), spaces=run(' '+text,0)-1
          if(!text.trim()){blank=true;items.at(-1).push('');continue}
          if(next&&spaces<indent+2&&!rule(text)){
            if(spaces<indent||next[2].slice(-1)!==type)break
            items.push([next[3]||''])
          }else if(spaces>=indent+2)items.at(-1).push(text.slice(Math.min(spaces,indent+item[2].length+1)))
          else if(blank||starts(lines,i))break
          else items.at(-1).push(text.trim())
          loose=loose||blank
          blank=false
        }
        const start=ordered&&parseInt(item[2],10)
        html+=(ordered?'<ol'+(start===1?'':' start="'+start+'"')+'>':'<ul>')+
          items.map(body=>wrap('li',blocks(body,depth+1,!loose))).join('')+(ordered?'</ol>':'</ul>')
      }else{
        const body=[line.trim()]
        for(i++;i<lines.length&&lines[i].trim()&&!starts(lines,i);i++)body.push(lines[i].trim())
        const text=inline(body.join('\n'),0)
        html+=tight?text:wrap('p',text)
      }
    }
    return html
  }
  return blocks(String(source??'').replace(/\r\n?/g,'\n').replace(/\0/g,'\uFFFD').replace(/\t/g,'    ').split('\n'),0)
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
      if(message.role==='assistant'){
        const answer=add(box,'div','')
        answer.className='blasto-md'
        answer.innerHTML=markdown(message.content)
      }else{
        box.className='question'
        add(box,'p',message.content)
      }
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
  onAction($('helpOpen'),async()=>{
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
    }catch{throw Error(t('help_error'))}
  },{...toastErrors(),pendingLabel:t('loading')})
  $('helpClose').onclick=()=>panel.close()
  $('helpBrowse').onclick=()=>mode(false)
  $('helpChat').onclick=()=>mode(true)
  search.oninput=filter.onchange=browse
  $('helpForm').onsubmit=async event=>{
    event.preventDefault()
    const content=question.value.trim(), send=$('helpSend')
    if(!content||content.length>4000||send.disabled)return
    question.disabled=$('helpOpen').disabled=true
    await act(send,async()=>{try{
      status.textContent=t('help_wait')
      history.push({role:'user',content})
      renderChat()
      const messages=history.slice(-24).map(({role,content})=>({role,content:[...content].slice(0,4000).join('')}))
      const reply=await api('help/ask',{messages,language:bundle.language,platform:'web',expected_user:bundle.user_id})
      history.push({role:'assistant',content:reply.answer,citations:reply.citations})
      history=history.slice(-24)
      try{sessionStorage.setItem(key,JSON.stringify(history))}catch{}
      question.value=status.textContent=''
    }catch{
      history.pop()
      status.textContent=''
      throw Error(t('help_error'))
    }finally{
      renderChat()
      question.disabled=$('helpOpen').disabled=false
      question.focus()
    }},{pendingLabel:t('sending')})
  }
}
for(const button of $('nav').children)button.onclick=()=>{
  page=button.dataset.open
  $('pageTitle').textContent=button.textContent
  for(const other of $('nav').children)other.setAttribute('aria-current',other===button?'page':'false')
  for(const section of document.querySelectorAll('[data-page]'))section.hidden=section.dataset.page!==page
  if(page==='connections')refreshRemote(remoteId).catch(remoteError)
  return refresh()
}
const openPage=name=>$('nav').querySelector('[data-open='+name+']').click()
function appSwitcher(){
  const dialog=$('appJump'), search=$('appSearch'), results=$('appResults')
  const current={id:'core',web_url:location.origin}
  // With no list from the server, the kit shows every app for this environment.
  // The kit describes the other apps. Core names what its own pages do.
  const described=apps=>(apps.length?apps:BlastoUI.getDefaultApps()).map(app=>app.id==='core'?{...app,descriptions:null,description:t('switcher_desc_core')}:app)
  const switcher=BlastoUI.initAppSwitcher({currentApp:'core',apps:described([])})
  let rows=[], selected=0, previous, revision, sequence=0, last=0, stopped=false
  $('appSwitch').title=t('switcher_shortcut_hint')+' ('+(/Mac/.test(navigator.platform)?'⌘ K':'Ctrl K')+')'
  function closeJump(){
    if(!dialog.open)return
    dialog.close()
    previous?.focus()
  }
  function select(index){
    selected=index
    rows.forEach((row,i)=>row.setAttribute('aria-selected',String(i===index)))
    if(!rows[index])return search.removeAttribute('aria-activedescendant')
    search.setAttribute('aria-activedescendant',rows[index].id)
    rows[index].scrollIntoView({block:'nearest'})
  }
  search.oninput=()=>{
    const name=search.value.trim().toLowerCase()
    const apps=switcher.apps.filter(app=>app.name.toLowerCase().includes(name))
    results.hidden=!apps.length
    rows=apps.length?BlastoUI.renderSwitcherItems(results,apps,{currentApp:'core',heading:false}):[]
    results.setAttribute('role','listbox')
    for(const row of rows){
      row.id='jump-'+row.dataset.blastoApp
      row.tabIndex=-1
      row.setAttribute('role','option')
    }
    $('appNoResults').textContent=apps.length?'':t('switcher_no_results')
    select(0)
  }
  // Leave the list open while this tab navigates. iPhone Safari drops a link that is hidden during the tap.
  results.onclick=event=>{
    const row=event.target.closest('a')
    if(row&&!BlastoUI.isSameTabNavigation(event,row))setTimeout(closeJump)
  }
  dialog.onkeydown=event=>{
    const count=rows.length
    const next=count?{Home:0,End:count-1,ArrowDown:(selected+1)%count,ArrowUp:(selected+count-1)%count}[event.key]:undefined
    if(next!==undefined)select(next)
    else if(event.key==='Enter'&&count){
      if(event.metaKey||event.ctrlKey){
        window.open(rows[selected].href,'_blank','noopener,noreferrer')
        closeJump()
      }else rows[selected].click()
    }
    else if(event.key==='Escape')closeJump()
    else if(event.key==='Tab')search.focus()
    else return
    event.preventDefault()
  }
  dialog.onclick=event=>{if(event.target===dialog)closeJump()}
  dialog.oncancel=event=>{event.preventDefault();closeJump()}
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.altKey||event.shiftKey||!(event.metaKey||event.ctrlKey)||event.key.toLowerCase()!=='k')return
    if(switcher.apps.length<2||document.querySelector('dialog[open]'))return
    event.preventDefault()
    switcher.close()
    BlastoUI.closeNavSheet()
    previous=document.activeElement
    dialog.showModal()
    search.value=''
    search.focus()
    search.oninput()
  })
  function show(apps,next){
    sequence++
    revision=next
    closeJump()
    switcher.update({apps:described(apps)})
  }
  const clear=()=>show([])
  function suspend(){
    show([current])
    $('licenseStatus').textContent=t('license_suspended')
    if($('license').closest('[hidden]'))openPage('general')
    $('license').scrollIntoView({block:'center'})
  }
  function display({entitled_apps:apps,revision:next}){
    if(next!==undefined&&revision===next)return
    show(!apps.length||apps.some(app=>app.id==='core')?apps:[current,...apps],next)
  }
  async function refresh(force=false){
    if(stopped||(!force&&Date.now()-last<15000))return
    last=Date.now()
    const ticket=++sequence
    try{
      const response=await fetch('/api/app-switcher',{cache:'no-store'})
      if(ticket!==sequence)return
      if(response.status===402){const denied=response.clone?await response.clone().json().catch(()=>({})):{};if(!denied.code||denied.code==='LICENSE_SUSPENDED')return suspend()}
      if(response.status===401)clear()
      // Another failure keeps the last list, or every app before the first answer.
      if(!response.ok){last=0;return}
      const {switcher:answer}=await response.json()
      if(ticket===sequence)display(answer)
    }catch{if(ticket===sequence)last=0}
  }
  window.addEventListener('focus',()=>refresh())
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()})
  window.addEventListener('pagehide',clear)
  window.addEventListener('pageshow',e=>{if(e.persisted)refresh(true)})
  window.addEventListener('blasto:entitlements',()=>refresh(true))
  refresh()
  return {refresh,clear,suspend,logout(){stopped=true;clear()}}
}
const switcherUI=appSwitcher()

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
  const target=record?.project||project, names=new Map([[target,target],...projectList.map(p=>[p.id,p.name])])
  $('scheduleProject').replaceChildren(...Array.from(names,([id,name])=>new Option(name,id)))
  $('scheduleProject').value=target
  $('scheduleProject').disabled=!!record
  $('schedulePrompt').value=record?.task.prompt||''
  $('scheduleSpeed').value=record?.task.speed_mode||''
  $('scheduleKind').value=trigger?.kind||'interval'
  $('scheduleSeconds').value=trigger?.every_seconds||3600
  $('scheduleTime').value=trigger?.time||''
  $('scheduleZone').value=trigger?.timezone||Intl.DateTimeFormat(locale).resolvedOptions().timeZone||'UTC'
  $('scheduleType').value=trigger?.event_type||''
  $('scheduleError').textContent=''
  BlastoUI.setFormDirty($('scheduleForm'),false)
  scheduleFields()
  $('scheduleForm').hidden=false
  $('scheduleName').focus()
}
$('scheduleKind').onchange=scheduleFields
$('scheduleNew').onclick=()=>scheduleEditor()
$('scheduleCancel').onclick=()=>{$('scheduleForm').hidden=true;BlastoUI.setFormDirty($('scheduleForm'),false)}
onSave($('scheduleForm'),async()=>{
  const record=editingSchedule, kind=$('scheduleKind').value
  const trigger=kind==='daily'?{kind,time:$('scheduleTime').value,timezone:$('scheduleZone').value}:
    kind==='event'?{kind,event_type:$('scheduleType').value,filter:record?.trigger.filter}:
    {kind,every_seconds:Number($('scheduleSeconds').value)}
  const task={...record?.task,prompt:$('schedulePrompt').value}
  if($('scheduleSpeed').value)task.speed_mode=$('scheduleSpeed').value
  else delete task.speed_mode
  const body={name:$('scheduleName').value,task,project:$('scheduleProject').value}
  if(!record||JSON.stringify(trigger)!==JSON.stringify(record.trigger))body.trigger=trigger
  try{await api(schedulesPath+(record?'/'+record.id:''),body,record?'PATCH':'POST')}
  catch(error){throw error.status===400?Error(t('schedule_invalid')):error}
  $('scheduleForm').hidden=true
  notice(t('saved'))
  await loadSchedules()
},{button:$('scheduleSave'),errorBox:$('scheduleError')})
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
    rowAction(row,t('edit'),()=>scheduleEditor(s))
    const action=async name=>{await api(path+'/'+name,{});notice(s.name+' · '+t('done'));await loadSchedules()}
    rowAction(row,active?t('pause'):t('resume'),()=>action(active?'pause':'resume'))
    rowAction(row,t('schedule_run'),()=>action('run'))
    const remove=async()=>{
      await api(path,{},'DELETE')
      if(editingSchedule?.id===s.id)$('scheduleCancel').onclick()
      notice(t('deleted')+s.name)
      await loadSchedules()
    }
    rowAction(row,t('delete_alt'),()=>confirm(t('schedule_delete',{name:s.name}))&&remove(),'btn-danger')
  }
}
function rowAction(row,label,action,style,opts){
  const button=add(row,'button',label,style)
  onAction(button,action,opts)
  return button
}
const list=value=>value.split(',').map(x=>x.trim()).filter(Boolean)
const signOut=async()=>{
  const response=await fetch('/auth/logout',{method:'POST'})
  if(!response.ok)throw Error(t('request_failed',{status:response.status}))
  switcherUI.logout()
  sessionStorage.removeItem('blasto_core')
  sessionStorage.removeItem('foreman')
  for(const name of Object.keys(sessionStorage))if(name.startsWith('blasto.help.'))sessionStorage.removeItem(name)
  location.reload()
}
for(const id of ['signOut','sheetLogout','logout'])
  onAction($(id),signOut,{...toastErrors(),pendingLabel:t('signing_out')})
let serverModels=[], configuredModels=[], aiConnected=false
const modelStatus=online=>t(online?'provider_online':'provider_offline')
function modelOptions(options,name,p={}){
  const preset=presets.find(item=>item.id===name)||presets.find(item=>item.id===p.type)
  const extra=(p.type||name)==='model_server'?serverModels:p.type==='claude'?['opus','sonnet','haiku']:[]
  const listed=configuredModels.find(item=>item.provider===name)?.models||[]
  const models=[p.model,...extra,...Object.values(p.options?.tier_models||{}),...listed.map(m=>m.model),
    ...Object.values(preset?.models||{}),...(preset?.extra_models||[])]
  options.replaceChildren(...[...new Set(models.filter(Boolean))].map(m=>{
    const item=listed.find(entry=>entry.model===m)
    return new Option(item?m+' · '+modelStatus(item.online):m,m)
  }))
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
  allow($('updateStart'),!updating&&found&&!!r.method)
}
function showUpdate(s){
  const box=$('updateStatus')
  box.textContent=s.message+' '
  if(s.run_url){const a=add(box,'a',t('view_deployment'));a.href=s.run_url;a.target='_blank';a.rel='noopener noreferrer'}
  return ['running','restarting'].includes(s.state)
}
async function watchUpdate(){
  if(updating)return
  updating=true
  allow($('updateStart'),false)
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
$('updateHint').onclick=e=>{e.preventDefault();openPage('system')}
onAction($('updateCheck'),()=>checkUpdate(true),{pendingLabel:t('checking'),successLabel:t('checked')})
onAction($('updateStart'),()=>confirm(t('confirm_update',{version:release.latest_version}))&&api('update',{}).then(showUpdate),
  {pendingLabel:t('working_label'),onSuccess:watchUpdate})
setInterval(()=>checkUpdate().catch(()=>{}),3600000)
const workerStrip=BlastoUI.statusStrip.create($('workerStrip'),{})
let workerCheck=null, workerRows=''
const policyFields=[...document.querySelectorAll('[data-policy]')]
const policyValue=f=>f.type==='checkbox'?f.checked:f.type==='number'?(f.value?Number(f.value):null):f.value.split(',').map(Number)
for(const f of [...policyFields,$('workerBatch')]){
  f.oninvalid=()=>{
    if(f!==$('workerBatch'))$('rolloutOptions').open=true
    f.setAttribute('aria-invalid','true')
  }
  f.onchange=()=>{if(f.validity.valid)f.removeAttribute('aria-invalid')}
}
onSave($('workerPolicy'),async()=>{
  try{await api('updates/policy',{mode:$('workerMode').value,channel:$('workerChannel').value,
    max_concurrent_updates:Number($('workerBatch').value),rollback_on_failure:$('workerRollback').checked,
    ...Object.fromEntries(policyFields.map(f=>[f.dataset.policy,policyValue(f)]))},'PUT')}
  catch(error){throw error.status===409?Error(t('worker_policy_conflict')):error}
  await loadWorkers()
})
async function loadWorkers(){showWorkerUpdates(await api('updates/status'))}
async function workerAction(path,data={}){
  await api('updates/'+path,data)
  if(path==='check')workerCheck=new Date()
  await loadWorkers()
}
const workerFeedback=(pendingLabel,successLabel)=>({pendingLabel:t(pendingLabel),successLabel:t(successLabel),toast:t(successLabel),statusStrip:workerStrip})
onAction($('workerCheck'),()=>workerAction('check'),workerFeedback('checking','checked'))
onAction($('workerRollout'),()=>confirm(t('rollout_confirm'))&&workerAction('rollout',{scope:'all'}),workerFeedback('rollout_starting','rollout_started'))
onAction($('rolloutPause'),()=>workerAction('pause'),workerFeedback('rollout_pausing','rollout_state_paused'))
onAction($('rolloutResume'),()=>workerAction('resume'),workerFeedback('rollout_resuming','rollout_resumed'))
onAction($('rolloutOverride'),()=>{
  const wave=Number($('rolloutWave').value)
  return confirm(t('rollout_open_wave_confirm',{wave}))&&workerAction('override',{wave})
},workerFeedback('rollout_opening','rollout_opened'))
const rolloutKinds={idle:'neutral',waiting:'queued',rolling:'info',paused:'warning',halted:'danger'}
const workerKinds={update_available:'queued',draining:'info',updating:'info',verifying:'info',rolling_back:'warning',
  healthy:'success',rolled_back:'warning',failed:'danger'}
function showRollout({policy,workers,rollout:r,breaker:b}){
  const open=r.channels[policy.channel], tripped=b.enabled&&b.state==='open', waves=policy.rollout_waves, select=$('rolloutWave')
  const progress=open&&t('rollout_wave_progress',{wave:open.wave,count:r.wave_count,percent:open.percent}), rolling=r.state==='rolling'
  const found=workerCheck&&t('worker_checked',{workers:workers.length.toLocaleString(locale),
    updates:workers.filter(w=>w.state==='update_available').length.toLocaleString(locale)})
  BlastoUI.statusStrip.update(workerStrip,{kind:rolloutKinds[r.state],label:t('rollout_state_'+r.state),
    summary:[rolling&&progress,found||t('worker_not_checked')].filter(Boolean).join(' · '),
    timestamp:workerCheck,progress:rolling&&open?open.percent:null})
  $('rolloutInfo').textContent=[
    progress,
    open?.next_wave_at&&t('rollout_next_wave',{time:new Date(open.next_wave_at*1000).toLocaleString(locale)}),
    tripped?t('breaker_open',{reason:t('breaker_reason_'+b.reason)}):t(b.enabled?'breaker_closed':'breaker_off'),
    b.samples&&t('breaker_results',{samples:b.samples,failures:b.failures,health:b.health_failures,rollbacks:b.rollbacks}),
  ].filter(Boolean).join(' · ')
  const resumable=policy.rollout_paused||b.state==='open'
  allow($('rolloutPause'),!policy.rollout_paused)
  allow($('rolloutResume'),resumable)
  $('rolloutHint').hidden=resumable
  allow($('rolloutOverride'),!!open)
  select.disabled=!open
  if(select.dataset.waves!==String(waves)){
    select.dataset.waves=waves
    select.replaceChildren(...waves.map((percent,i)=>new Option(t('rollout_step_option',{wave:i+1,percent}),i+1)))
  }
}
function showWorkerUpdates(status){
  const {policy,workers}=status
  showRollout(status)
  if(!isEditing($('workerPolicy'))){
    $('workerMode').value=policy.mode
    $('workerChannel').value=policy.channel
    $('workerBatch').value=policy.max_concurrent_updates
    $('workerRollback').checked=policy.rollback_on_failure
    for(const f of policyFields){
      const value=policy[f.dataset.policy]
      if(f.type==='checkbox')f.checked=value
      else f.value=Array.isArray(value)?value.join(', '):value??''
    }
  }
  // Redraw only on a change, so that a poll never replaces a button that is working or showing an error.
  const rows=JSON.stringify(workers,(key,value)=>key==='last_heartbeat'?undefined:value)
  if(rows===workerRows)return
  workerRows=rows
  $('workerVersions').replaceChildren()
  if(!workers.length)add($('workerVersions'),'p',t('no_workers'))
  for(const w of workers){
    const row=add($('workerVersions'),'div','')
    row.className='row'
    add(row,'strong',w.worker_id)
    add(row,'span',w.worker_classes.join(' + ')).className='badge'
    add(row,'span',(messages['worker_state_'+w.state]||w.state.replaceAll('_',' '))+(w.deferred?t('deferred'):w.queued?t('queued_label'):'')).className='pill pill-'+(workerKinds[w.state]||'neutral')
    if(w.wave)add(row,'span',t('rollout_wave')+' '+w.wave).className='badge'
    const names=Object.keys({...w.installed_versions,...w.target_versions})
    add(row,'small',names.map(k=>k+' '+(w.installed_versions[k]??'-')+' → '+(w.target_versions[k]??'-')).join(' · ')||t('no_inventory'))
    if(w.failure)add(row,'small',w.failure.message)
    allow(rowAction(row,t('rollback'),()=>workerAction('workers/'+encodeURIComponent(w.worker_id)+'/rollback'),undefined,
      {pendingLabel:t('worker_state_rolling_back'),toast:t('rollback_started')}),
      w.can_rollback&&!['draining','updating','verifying','rolling_back'].includes(w.state))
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
  const show={endpoint:type!=='local'&&type!=='node',prefix:type!=='local'&&type!=='node',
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
  }catch(e){
    if(action)throw e
    $('storageStatus').textContent=e.message
  }
}
onAction($('testStorage'),()=>storagePanel('test'),{pendingLabel:t('testing')})
onAction($('saveStorage'),()=>storagePanel('save'),{pendingLabel:t('saving'),successLabel:t('saved'),toast:true})
for(const button of document.querySelectorAll('[data-database]'))onAction(button,async()=>{
  // Load the saved settings first so they cannot replace the choice.
  await storagePanel()
  openPage('system')
  $('systemAdvanced').open=$('storageOptions').open=true
  $('database').value=button.dataset.database
  $('storageOptions').scrollIntoView()
})
let waitlistPage=1, waitlistPending=[]
const waitlistSelected=new Set()
function waitlistNote(email){
  return t(email==='sent'?'waitlist_email_sent':email==='error'?'waitlist_email_error':'waitlist_email_skipped')
}
function syncWaitlistSelection(){
  $('waitlistSelected').textContent=t('waitlist_selected',{count:waitlistSelected.size})
  allow($('waitlistApproveSelected'),waitlistSelected.size>0)
  $('waitlistSelectAll').checked=waitlistPending.length>0&&waitlistPending.every(id=>waitlistSelected.has(id))
}
async function loadWaitlist(){
  const data=await api('waitlist?page='+waitlistPage+'&limit=20')
  // Deleting the last entry of a page leaves that page empty.
  if(waitlistPage>data.total_pages){waitlistPage=data.total_pages;return loadWaitlist()}
  const list=$('waitlistList'), when=new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeStyle:'short'})
  list.replaceChildren()
  waitlistPending=data.requests.filter(row=>row.status==='pending').map(row=>row.id)
  for(const id of [...waitlistSelected])if(!waitlistPending.includes(id))waitlistSelected.delete(id)
  if(!data.requests.length)add(list,'p',t('waitlist_none'))
  for(const row of data.requests){
    const card=add(list,'article',''), head=add(card,'div','')
    head.className='row'
    if(row.status==='pending'){
      const box=add(head,'input')
      box.type='checkbox'
      box.checked=waitlistSelected.has(row.id)
      box.setAttribute('aria-label',row.name)
      box.onchange=()=>{box.checked?waitlistSelected.add(row.id):waitlistSelected.delete(row.id);syncWaitlistSelection()}
    }
    add(head,'strong',row.name)
    add(card,'p',row.email)
    add(card,'p',t(row.status==='approved'?'waitlist_approved':'waitlist_pending')+' · '+when.format(new Date(row.created_at)))
    if(row.status==='pending'){
      rowAction(card,t('waitlist_approve'),async()=>{
        const result=await api('waitlist/'+encodeURIComponent(row.id)+'/approve',{})
        $('waitlistStatus').textContent=waitlistNote(result.email)
        notice(waitlistNote(result.email))
        waitlistSelected.delete(row.id)
        await loadWaitlist()
      })
    }
    const remove=async()=>{
      try{await api('waitlist/'+encodeURIComponent(row.id),undefined,'DELETE')}
      catch(error){throw error.status===404||error.status>=500?Error(t('waitlist_delete_failed')):error}
      waitlistSelected.delete(row.id)
      $('waitlistStatus').textContent=t('waitlist_deleted')
      notice(t('waitlist_deleted'))
      await loadWaitlist()
    }
    rowAction(card,t('delete_alt'),()=>confirm(t('waitlist_delete_confirm'))&&remove(),'btn-danger')
  }
  $('waitlistPage').textContent=t('waitlist_page',{page:data.page,pages:data.total_pages})
  $('waitlistTotal').textContent=t('waitlist_total',{count:data.total})
  allow($('waitlistPrev'),data.has_prev)
  allow($('waitlistNext'),data.has_next)
  syncWaitlistSelection()
}
async function openWaitlist(step){
  waitlistPage+=step
  try{await loadWaitlist()}catch(error){waitlistPage-=step;throw error}
}
onAction($('waitlistPrev'),()=>waitlistPage>1&&openWaitlist(-1),{pendingLabel:t('loading')})
onAction($('waitlistNext'),()=>openWaitlist(1),{pendingLabel:t('loading')})
$('waitlistSelectAll').onchange=()=>{
  if($('waitlistSelectAll').checked)for(const id of waitlistPending)waitlistSelected.add(id)
  else for(const id of waitlistPending)waitlistSelected.delete(id)
  loadWaitlist()
}
onAction($('waitlistApproveSelected'),async()=>{
  const result=await api('waitlist/bulk-approve',{ids:[...waitlistSelected]})
  $('waitlistStatus').textContent=t('waitlist_bulk_done',{approved:result.approved.length,skipped:result.already_approved.length,failed:result.failed.length})
  notice($('waitlistStatus').textContent)
  waitlistSelected.clear()
  await loadWaitlist()
})
async function refresh(){
  if(page==='schedules')return loadSchedules()
  if(page==='waitlist')return loadWaitlist()
  if(page!=='system')return
  await loadWorkers()
  if(!$('storageStatus').textContent)storagePanel()
  try{
    const {events}=await api('health/fleet'), log=$('recoveries')
    log.replaceChildren()
    if(!events.length)add(log,'p',t('no_recoveries_recorded'))
    for(const e of events.slice(-5).reverse())add(log,'p',new Date(e.at*1000).toLocaleString(locale)+' · '+e.node_id+' · '+e.reason+' · '+e.scopes.length+t('released'))
  }catch{$('recoveries').textContent=t('recovery_history_unavailable')}
}
onAction($('emergency'),async()=>{
  await api('trust/kill-switch/pause',{scope:'tenant',surface:'admin'})
  $('resumeTrust').hidden=false
  BlastoUI.toast(t('trust_stopped'),{kind:'warning'})
  refresh()
},{...toastErrors(),pendingLabel:t('rollout_pausing'),successLabel:t('paused')})
async function resumeAll(reason){
  await api('trust/kill-switch/resume',{scope:'tenant',surface:'admin',reason})
  $('resumeTrust').hidden=true
  notice(t('trust_resumed'))
  refresh()
}
onAction($('resumeTrust'),()=>{
  const reason=prompt(t('trust_reason'))
  return reason?.trim()&&resumeAll(reason)
},{...toastErrors(),pendingLabel:t('rollout_resuming')})
api('trust/kill-switch').then(result=>{$('resumeTrust').hidden=!result.stops.some(s=>s.scope==='tenant')}).catch(()=>{})
async function aiStatus(){
  const status=await api('workers-ai/status')
  aiConnected=status.connected
  $('accountId').value=status.account_id||''
  $('aiStatus').textContent=status.connected?t('server_connected')+' · ****':t('server_disconnected')
  $('aiDisconnect').hidden=!status.connected
}
onSave($('workersAi'),async()=>{
  await api('workers-ai/connect',{account_id:$('accountId').value.trim(),token:$('aiToken').value})
  $('aiToken').value=''
  await aiStatus()
},{track:false,pendingLabel:t('connecting'),toast:t('server_connected')})
onAction($('aiDisconnect'),async()=>{await api('workers-ai/disconnect',{});await aiStatus()},{toast:t('server_disconnected')})
const presets=__PRESETS__
const presetGroups={subscription_cli:t('subscription_cli'),cloud_api:t('cloud_api'),self_hosted:t('self_hosted')}
function showPresets(){
  const group=$('presetGroup').value, query=$('presetSearch').value.trim().toLowerCase()
  $('presets').replaceChildren()
  for(const p of presets){
    const models=[...new Set([...Object.values(p.models),...(p.extra_models||[])])].join(' · ')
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
  $('providerSpeed').value=p?.options?.speed_mode||'standard'
  const entry=configuredModels.find(item=>item.provider===name)
  $('providerStatus').textContent=entry?modelStatus(entry.online):''
  $('providerStatus').hidden=!entry
  modelOptions($('providerModels'),name,p)
}
$('providerSpeed').onchange=()=>{
  const p=cfg.providers[$('modelProvider').value]
  p.options={...p.options,speed_mode:$('providerSpeed').value}
  $('json').value=JSON.stringify(cfg,null,2)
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
  BlastoUI.setFormDirty($('aiConfig'))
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
let connections=[], catalog=[], editing=null
const serviceFor=id=>catalog.find(c=>c.provider===id)
const keyLabel=key=>messages['key_'+key]||(key.endsWith('_TOKEN')?t('field_token'):key.endsWith('_KEY')?t('field_api_key'):key)
function renderConnections(){
  $('vaultFilters').hidden=connections.length<2
  if($('vaultFilters').hidden)$('connectionSearch').value=$('category').value=''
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
    const mode=c.provider==='custom'?'':c.auth_mode==='oauth'?t('signed_in'):t('api_key_token')
    add(info,'small',[service.display_name,mode,scope,c.status==='connected'?t('connected'):c.status].filter(Boolean).join(' · '))
    const fields=add(info,'div','');fields.className='row'
    for(const key of c.env_vars)add(fields,'code',(c.provider==='custom'?key:keyLabel(key))+' '+c.masked_preview[key]).title=key
    if(!c.is_default)
      rowAction(row,t('set_default'),()=>changeConnection(c,{is_default:true}))
    add(row,'button',t('edit')).onclick=()=>openConnection(c.provider,c)
    rowAction(row,t('delete_alt'),()=>confirm(t('confirm_credentials',{account:c.account_label}))&&changeConnection(c),'btn-danger')
  }
  if(!rows.childElementCount)add(rows,'p',connections.length?t('no_matches_try_another_search'):
    t('add_a_service_account_or'))
}
$('category').onchange=$('connectionSearch').oninput=renderConnections
async function reloadConnections(message=''){
  // Accounts from Connectors already have a card above, with their own actions.
  connections=(await api('connections')).connections.filter(c=>c.source!=='connectors')
  renderConnections()
  $('vaultStatus').textContent=message
  if(message)notice(message)
  $('newConnection').disabled=$('newSecret').disabled=false
}
async function changeConnection(c,update){
  await api('connections/'+c.id,update,update?'PATCH':'DELETE')
  await reloadConnections(update?t('default_account_updated'):t('deleted')+c.account_label+'.')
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
  $('authMode').textContent=oauth?t('signed_in'):t('api_key_token')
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
    const label=add(fields,'label',custom?t('value'):keyLabel(key)+(optional?t('optional'):''))
    label.title=custom?'':key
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
      clear.append(t('remove_alt')+keyLabel(key))
      box.onchange=()=>field.disabled=box.checked
    }
  }
}
$('newConnection').onclick=()=>openConnection('github')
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
  const [button,other]=oauth?[$('connectionOAuth'),$('saveConnection')]:[$('saveConnection'),$('connectionOAuth')]
  other.disabled=true
  const {ok}=await act(button,async()=>{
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
  },{errorBox:$('connectionError'),pendingLabel:t(oauth?'connecting':'saving'),successLabel:t('done')})
  other.disabled=false
  if(!ok||oauth)return
  $('connectionSearch').value=$('category').value=''
  await reloadConnections(provider==='custom'?t('secret_saved'):t('connection_saved'))
}
$('connectionOAuth').onclick=()=>saveConnection(true)
$('connectionForm').onsubmit=e=>{e.preventDefault();return saveConnection(false)}
// The keys are the API category names. Their order is the display order.
const categoryNames={
  'Hosting & Cloud':t('category_hosting'),
  'Code & Ops':t('category_code'),
  'Email & Calendar':t('category_email'),
  'Chat & Messaging':t('category_chat'),
  'Projects & Docs':t('category_projects'),
  'Business & Billing':t('category_business'),
  'AI & Voice':t('category_ai'),
  'Files & Design':t('category_files'),
  'Custom':t('category_custom')
}
const orderCategories=found=>[...new Set([...Object.keys(categoryNames).filter(name=>found.includes(name)),...found])]
async function loadHub(){
 const button=rowAction
 const request=(path,...args)=>api('connectors/'+path,...args)
 const {providers,categories}=await request('providers')
 const needsAccountId=p=>!!p?.env_vars?.includes('CLOUDFLARE_ACCOUNT_ID')
 // One input for each detail a service needs. Core never sends a saved secret back, only its name.
 const fieldLabel=(p,name)=>t(messages['field_'+p.provider+'_'+name]?'field_'+p.provider+'_'+name:'field_'+name)
 const fieldInputs=(p,saved)=>{
  const parent=$('hubFields');parent.replaceChildren()
  return (p?.fields||[]).map(f=>{
   const label=add(parent,'label',fieldLabel(p,f.name)+(f.optional?t('optional'):f.alternative?t('field_alternative'):''))
   const input=add(label,f.options?'select':f.multiline?'textarea':'input','')
   const kept=!!f.secret&&!!saved?.credential_fields?.includes(f.name)
   if(f.options)input.append(...f.options.map(option=>new Option(messages['option_'+option]||option,option)))
   else{
    if(f.secret&&!f.multiline)input.type='password'
    input.autocomplete=f.secret?'new-password':'off';input.spellcheck=false
    input.placeholder=kept?t('saved_leave_blank_to_keep'):f.placeholder||''
   }
   const initial=f.secret?'':saved?.settings?.[f.name]||f.options?.[0]||''
   input.value=initial
   let remove
   if(kept&&f.optional){
    const row=add(parent,'label','');row.className='row'
    remove=add(row,'input','');remove.type='checkbox'
    row.append(t('hub_remove_saved',{field:fieldLabel(p,f.name)}))
    remove.onchange=()=>input.disabled=remove.checked
   }
   return {...f,input,kept,remove,initial}
  })
 }
 const readFields=(p,fields)=>{
  const typed=f=>!!f.input.value.trim(),main=fields.filter(f=>!f.optional&&!f.alternative),other=fields.find(f=>f.alternative)
  const blank=f=>!typed(f)&&!f.kept,changed=f=>typed(f)&&f.input.value.trim()!==f.initial
  // A saved alternative, such as an access token, stays in use until the other details are filled in. Saved ones do not count.
  const instead=!!other&&(typed(other)||other.kept&&main.some(blank)&&!main.some(changed))
  // A Jira token saved without a site and an email is an access token. It stays one until either is filled in.
  const kept=fields.some(f=>f.name==='token'&&f.kept),bare=p.provider==='jira'&&kept&&!fields.some(f=>!f.secret&&(f.initial||typed(f)))
  // A Shopify or Zendesk connection saved without an address can use the one set on the server, so it may stay blank.
  const fallback=kept&&{shopify:'domain',zendesk:'subdomain'}[p.provider]
  const missing=!instead&&!bare&&main.find(f=>blank(f)&&(f.name!==fallback||f.initial))
  if(missing){missing.input.focus();throw Error(t('hub_field_missing',{field:fieldLabel(p,missing.name)}))}
  const settings={},credentials={}
  for(const f of fields){
   const value=f.input.value.trim(),unused=!!other&&!f.optional&&instead!==(f===other)
   if(!f.secret){if(value||f.initial)settings[f.name]=value}
   else if(f.remove?.checked||unused&&f.kept)credentials[f.name]=null
   else if(value&&!unused)credentials[f.name]=value
  }
  return {settings,...(Object.keys(credentials).length?{credentials}:{})}
 }
 const manual=(p,saved)=>{
  const mail=p&&['apple','imap_smtp'].includes(p.provider)
  const dialog=$('hubDialog'),form=$('hubForm')
  form.reset()
  form.querySelector('.action-error')?.replaceChildren()
  $('hubTitle').textContent=p?p.display_name:$('hubNew').textContent
  $('hubName').value=saved?saved.account_label:p?p.display_name:''
  $('hubType').hidden=!!p
  $('hubEmail').hidden=!!p&&!mail
  $('hubHint').textContent=p?messages['hint_'+p.provider]||p.hint||'':''
  $('hubHint').hidden=!p
  const fields=fieldInputs(p,saved)
  $('hubPassword').hidden=!!fields.length
  $('hubPassword').required=!!p&&!saved&&!fields.length
  $('hubAccountRow').hidden=!needsAccountId(p)
  $('hubAccountId').value=saved?.provider_account_id||''
  $('hubSave').textContent=t(saved?'save_changes':'hub_connect')
  $('hubPreset').hidden=!p?.presets
  $('hubPreset').replaceChildren(...Object.keys(p?.presets||{}).map(k=>new Option(t('hub_'+k),k)))
  const change=()=>{
   $('hubUrl').hidden=!!p&&$('hubPreset').value!=='custom';$('hubUrl').required=!$('hubUrl').hidden
   const label=t(saved?'leave_blank_to_keep_secret':!p&&$('hubType').value==='webhook'?'signing_secret':'hub_password')
   $('hubPassword').placeholder=label;$('hubPassword').setAttribute('aria-label',label)
  }
  $('hubPreset').onchange=$('hubType').onchange=change;change()
  $('hubCancel').onclick=()=>dialog.close()
  dialog.onclose=()=>{form.reset();$('hubFields').replaceChildren()}
  onSave(form,async()=>{
   const type=$('hubType').value,url=$('hubUrl').value,secret=$('hubPassword').value
   const d={account_label:$('hubName').value}
   if(!$('hubEmail').hidden)d.email=$('hubEmail').value
   if(!$('hubAccountRow').hidden)d.account_id=$('hubAccountId').value.trim()
   if(p){
    d.provider=p.provider
    if(p.presets){d.preset=$('hubPreset').value;if(d.preset==='custom')d.imap=url}
   }else{d.type=type;if(type==='mail_dav')d.imap=url;else d.url=url}
   if(secret)d.credentials=mail||(!p&&type==='mail_dav')?{app_password:secret}:!p&&type==='webhook'?{hmac_secret:secret}:{token:secret}
   if(fields.length)Object.assign(d,readFields(p,fields))
   if(saved)await request('accounts/'+saved.id,d,'PATCH')
   else await request(p?'accounts':'custom',d)
   dialog.close()
   notice(t('connection_saved'))
   await accounts()
  },{track:false,button:$('hubSave'),pendingLabel:t('connecting')})
  dialog.showModal()
 }
 $('hubNew').onclick=()=>manual()
 // One bordered card per service. Its buttons wrap inside the card, never next to another service.
 function card(parent,name,note){
  const row=add(parent,'div','');row.className='provider'
  const info=add(row,'div','');info.className='identity'
  add(info,'b',name)
  if(note)add(info,'small',note)
  const actions=add(row,'div','');actions.className='action-group'
  return actions
 }
 async function accounts(){
  const parent=$('hubAccounts'); parent.replaceChildren()
  for(const kind of ['accounts','custom']){
   for(const a of (await request(kind))[kind]){
    const p=a.type?null:providers.find(p=>p.provider===a.provider)
    const row=card(parent,a.account_label,(a.type?t('hub_'+a.type):p?.display_name||a.provider)+' · '+t('hub_'+a.health))
    const path=kind+'/'+a.id
    button(row,t('hub_test'),async()=>{const {note}=await request(path+'/test',{});notice(note||t('hub_success'));await accounts()},undefined,{pendingLabel:t('testing')})
    if(p&&a.auth_mode==='api_key')button(row,t('edit'),()=>manual(p,a))
    button(row,t('disconnect'),async()=>{await request(path,undefined,'DELETE');notice(t('disconnected'));await accounts()},'btn-danger')
   }
  }
 }
 function render(){
  const parent=$('hubProviders'),term=$('hubFilter').value.toLocaleLowerCase(locale)
  parent.replaceChildren()
  for(const group of orderCategories(categories)){
   const label=categoryNames[group]||group
   const matches=providers.filter(p=>p.category===group&&p.provider!=='custom'&&(p.display_name+' '+p.provider+' '+label).toLocaleLowerCase(locale).includes(term))
   if(!matches.length)continue
   const first=!parent.childElementCount
   const section=add(parent,'details','');section.open=!!term||first
   add(section,'summary',label+' · '+matches.length.toLocaleString(locale))
   for(const p of matches){
    const actions=card(section,p.display_name)
    if(p.oauth_available)button(actions,t('hub_oauth'),async()=>{location.assign((await request('oauth/'+p.provider+'/start',{})).authorize_url)},'btn-primary',{pendingLabel:t('connecting')})
    button(actions,t('hub_manual'),()=>manual(p))
   }
  }
 }
 $('hubFilter').oninput=render;render();await accounts()
}
async function recoveryPanel(action){
  const describe=value=>t('recovery_'+value.replaceAll(' ','_'))
  const buttons=[$('makeSnapshot'),$('safeRollout'),$('recover')]
  const result=$('recoveryResult')
  let failure
  buttons.forEach(b=>allow(b,false))
  try{
    if(action){
      const r=await api(action,action==='updates/rollback'?{snapshot_id:$('snapshotList').value,component:$('restoreScope').value||undefined}:{})
      if(!r.ok)failure=Error(describe(r.incident.reason)+' · '+t('recovery_check'))
      result.textContent=!r.ok?'':r.steps?t('recovery_summary',{updated:r.steps.filter(x=>x.status==='updated').length,skipped:r.steps.filter(x=>x.status==='skipped').length}):t('done')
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
    buttons.forEach(b=>allow(b,!active))
    allow($('recover'),!active&&snapshots.length>0)
    if(active)setTimeout(()=>recoveryPanel(),3000)
  }catch(e){
    failure=e.status===409?Error(t('recovery_busy')):e
    if(!action)result.textContent=failure.message
    buttons.forEach(b=>allow(b,true))
  }
  if(action&&failure)throw failure
}
for(const [id,path] of [['makeSnapshot','recovery/snapshots'],['safeRollout','updates/rollout'],['recover','updates/rollback']])
  onAction($(id),()=>recoveryPanel(path),{toast:true})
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
const remoteError=notify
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
    if(generation!==remoteGeneration||id!==remoteId||page!=='connections')return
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
onAction($('remoteRefresh'),selectRemote,{pendingLabel:t('loading')})
$('remoteList').onchange=selectRemote
onSave($('remoteStart'),async()=>{
  const data=Object.fromEntries(new FormData($('remoteStart')))
  if(data.mode==='browser'&&!data.url)throw Error(t('enter_a_browser_url'))
  const {session}=await api(remotePath,data)
  await refreshRemote(session.id)
},{track:false,pendingLabel:t('connecting')})
onAction($('remoteClose'),async()=>{await remoteCall('',undefined,'DELETE');await refreshRemote()})
for(const btn of document.querySelectorAll('[data-handoff]'))onAction(btn,async()=>{
  const {session}=await remoteCall('/control',{action:btn.dataset.handoff})
  $('remoteOwner').textContent=t('control')+session.controller
})
$('remoteWindow').onchange=e=>remoteCall('/focus',{mode:'app',window_id:e.target.value})
$('remoteSpeed').onchange=async e=>{
  const fps=Number(e.target.value)
  await remoteCall('',{fps,scale:fps===6?.5:1,quality:fps===6?45:80},'PATCH')
  remoteFps=fps
}
function sendRemote(type,data){return remoteCall('/input',{source:'human',type,...data}).catch(()=>notify(t('take_control_before_sending_input')))}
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
onSave($('remoteType'),async()=>{
  const form=$('remoteType')
  try{await remoteCall('/input',{source:'human',type:'type_text',text:form.elements.text.value})}
  catch{throw Error(t('take_control_before_sending_input'))}
  form.reset()
},{track:false,pendingLabel:t('sending')})
function fillRemote(fields){
  if(!$('remoteLogin').value)throw Error(t('remote_no_login'))
  return remoteCall('/fill-credential',{...JSON.parse($('remoteLogin').value),fields})
}
onAction($('remoteFill'),()=>fillRemote(['username','password']))
onAction($('remoteOtp'),()=>fillRemote(['totp']))
async function coreEntries(){
  const {secrets}=await api('secrets?provider=core_secrets')
  $('coreEntries').replaceChildren(...secrets.map(i=>{
    const row=document.createElement('p')
    row.textContent=[i.label,i.kind,i.username,...i.domains].filter(Boolean).join(' · ')+' '
    rowAction(row,t('delete_alt'),async()=>{await api('secrets/'+i.id,undefined,'DELETE');notice(t('deleted')+i.label);await coreEntries()},'btn-danger')
    return row
  }))
}
const coreForm=$('coreVault')
$('coreKind').onchange=()=>{
  const login=$('coreKind').value==='login'
  $('coreLogin').hidden=!login;$('coreValue').hidden=login
}
onSave(coreForm,async()=>{
  const {kind,label,domain,username,password,totp_secret,value}=Object.fromEntries(new FormData(coreForm))
  await api('secrets',kind==='login'?{kind,label,domains:domain?[domain]:[],username,password,totp_secret}:{kind,label,value})
  coreForm.reset();$('coreKind').onchange();await coreEntries()
},{track:false,pendingLabel:t('saving'),successLabel:t('saved'),toast:t('secret_saved')})
async function opStatus(){
  const s=await api(opPath+'/status')
  $('opStatus').textContent=s.healthy?t('connected_label')+s.vault_count+t('vaults'):s.configured?t('connection_unavailable'):t('disconnected')
  $('opRemove').hidden=!s.configured
}
onSave($('opSetup'),async()=>{
  const {mode,connect_url,token}=Object.fromEntries(new FormData($('opSetup')))
  await api(opPath+'/configure',{mode,connect_url,[mode==='connect'?'connect_token':'service_account_token']:token})
  $('opSetup').reset();await opStatus()
},{track:false,pendingLabel:t('connecting'),toast:t('connection_saved')})
onAction($('opRemove'),async()=>{await api(opPath,undefined,'DELETE');await opStatus()},{toast:t('disconnected')})

const ctxPath='context/system'
const ctxCategories=['preference','convention','background','interest','project_learning','goal']
const ctxApps={core:t('blasto_core'),vibe:t('schedule_vibe'),bots:t('schedule_bots'),pulse:t('memory_pulse'),command_center:t('memory_command')}
const ctxResults={}
let contextState,ctxScope='user'
function ctxApp(source){
  const name=source.replace(/-(app|mobile|desktop)$/,'').replace('-','_')
  const app=ctxApps[name]||source
  return name===source.replace('-','_')?app:t(source.endsWith('-desktop')?'memory_desktop':'memory_mobile',{app})
}
function ctxOptions(select){
  for(const c of ctxCategories)select.append(new Option(t('memory_'+c),c))
}
ctxOptions($('ctxFilter'))
function ctxFields(parent,item){
  const text=add(parent,'textarea',''),category=add(parent,'select','')
  text.setAttribute('aria-label',t('memory'))
  text.value=item.content
  category.setAttribute('aria-label',t('memory_category'))
  ctxOptions(category)
  category.value=item.category
  return {text,category,values:()=>({content:text.value.trim(),category:category.value})}
}
function ctxGroup(parent,entries,draw){
  for(const category of ctxCategories){
    const matching=entries.filter(e=>e.category===category)
    if(!matching.length)continue
    add(parent,'h3',t('memory_'+category))
    matching.forEach(draw)
  }
}
function ctxSelect(scope){
  ctxScope=scope
  // Never carry a draft from the private tab into the shared tab.
  $('ctxContent').value=$('ctxSearch').value=$('ctxFilter').value=$('ctxSource').value=''
  $('ctxForgotten').checked=$('ctxGroup').checked=false
  $('ctxExportScope').value=scope
  $('ctxStatus').textContent=''
  drawContext()
}
for(const [id,scope] of [['ctxPersonal','user'],['ctxCompany','global']]){
  $(id).onclick=()=>ctxSelect(scope)
  $(id).onkeydown=event=>{
    if(!['ArrowRight','ArrowLeft','Home','End'].includes(event.key))return
    event.preventDefault()
    const company=event.key==='End'||(event.key!=='Home'&&scope==='user')
    ctxSelect(company?'global':'user')
    $(company?'ctxCompany':'ctxPersonal').focus()
  }
}
function ctxConfirm(title,message,work,stop=false){
  const dialog=$('ctxConfirm'),actions=$('ctxConfirmAction')
  $('ctxConfirmTitle').textContent=title
  $('ctxConfirmMessage').textContent=message
  $('ctxStopLearning').hidden=!stop
  $('ctxStop').checked=false
  actions.replaceChildren()
  rowAction(actions,title,async()=>{
    await work()
    dialog.close()
  },'btn-danger')
  dialog.showModal()
}
function ctxRow(parent,e){
  const row=add(parent,'div',''),copy=add(row,'div',e.content),actions=add(row,'div','')
  row.className='row'
  copy.className='identity'
  actions.className='row'
  const advanced=$('ctxAdvanced').open,company=e.scope==='global'
  const path='/'+encodeURIComponent(e.id),scope='?scope='+(e.scope||'user')
  const patch=changes=>contextAction(()=>api(ctxPath+path+scope,changes,'PATCH'))
  if(advanced){
    add(copy,'small',[t('memory_'+e.category),ctxApp(e.source_service),!e.active&&t('memory_inactive'),
      company&&contextState.can_edit_global&&e.updated_by&&t('memory_updated_by',{user:e.updated_by})].filter(Boolean).join(' · '))
  }
  if(company&&!contextState.can_edit_global)return
  const forget=label=>rowAction(actions,label,()=>ctxConfirm(label,t(company?'memory_forget_company':'memory_forget'),
    ()=>contextAction(()=>api(ctxPath+path+scope,{},'DELETE'))),'btn-ghost minus')
  if(e.status==='suggested'){
    rowAction(actions,t('approve'),()=>contextAction(()=>api(ctxPath+'/global/approve',{ids:[e.id]})))
    forget(t('memory_discard'))
    return
  }
  if(!e.active){
    rowAction(actions,t('memory_restore'),()=>patch({active:true}))
    return
  }
  rowAction(actions,t('edit'),()=>{
    row.replaceChildren()
    const form=add(row,'form','')
    form.className='row'
    const fields=ctxFields(form,e)
    fields.text.required=true
    const save=add(form,'button',t('memory_save'),'btn-primary')
    const cancel=add(form,'button',t('cancel'))
    cancel.type='button'
    cancel.onclick=drawContext
    onSave(form,()=>patch(fields.values()),{button:save,track:false})
    fields.text.focus()
  },'btn-ghost')
  forget(t('delete_alt'))
  if(advanced){
    rowAction(actions,e.pinned?t('unpin'):t('pin'),()=>contextAction(()=>api(ctxPath+path+'/pin'+scope,{pinned:!e.pinned})))
    if(company){
      const label=add(actions,'label',''),box=add(label,'input','')
      box.type='checkbox'
      box.checked=e.required
      label.append(t('memory_required'))
      box.onchange=()=>patch({required:box.checked}).catch(()=>{box.checked=e.required})
    }
  }
}
function drawContext(){
  if(!contextState)return
  const {entries,can_edit_global,multi_user}=contextState
  const tabs=multi_user||entries.some(e=>e.scope==='global')
  if(!tabs&&ctxScope==='global')return ctxSelect('user')
  const company=ctxScope==='global',readOnly=company&&!can_edit_global
  $('ctxPanel').hidden=false
  $('ctxSubtitle').textContent=t(tabs?'memory_about_shared':'memory_about')
  $('ctxTabs').hidden=!tabs
  $('ctxPanel').setAttribute('role',tabs?'tabpanel':'group')
  $('ctxPanel').setAttribute('aria-label',t(company?'memory_company':'memory_personal'))
  for(const id of ['ctxPersonal','ctxCompany']){
    const selected=company===(id==='ctxCompany')
    $(id).setAttribute('aria-selected',String(selected))
    $(id).tabIndex=selected?0:-1
  }
  $('ctxLearning').hidden=company
  $('ctxForm').hidden=$('ctxFooter').hidden=$('ctxSyncTools').hidden=readOnly
  $('ctxReadOnly').hidden=!readOnly
  $('ctxAdmin').hidden=!company||readOnly
  $('ctxClear').textContent=t(company?'memory_clear_company':'memory_clear')
  const scoped=entries.filter(e=>(e.scope||'user')===ctxScope)
  const active=scoped.filter(e=>e.active)
  $('ctxClear').disabled=!active.length
  const suggested=$('ctxSuggested')
  suggested.replaceChildren()
  const queue=active.filter(e=>e.status==='suggested')
  if(company&&can_edit_global&&queue.length){
    add(suggested,'h3',t('memory_suggested'))
    queue.forEach(e=>ctxRow(suggested,e))
  }
  const list=$('ctxList'),advanced=$('ctxAdvanced').open,source=$('ctxSource')
  const saved=scoped.filter(e=>e.status!=='suggested')
  const large=saved.filter(e=>e.active).length>8
  // Keep a single list and move it into Advanced only while its extra actions are visible.
  const parent=$(advanced?'ctxAdvancedRows':'ctxSimpleRows')
  if(list.parentElement!==parent)parent.append(list)
  const search=$('ctxSearch')
  const slot=$(large?'ctxSearchTop':'ctxSearchMore')
  if(search.parentElement!==slot)slot.append(search)
  $('ctxSearchMore').hidden=large
  const sources=[...new Set(saved.map(e=>e.source_service))]
  const selected=source.value
  source.replaceChildren(new Option(t('memory_all_apps'),''),...sources.map(s=>new Option(ctxApp(s),s)))
  source.value=sources.includes(selected)?selected:''
  const q=large||advanced?search.value.trim().toLowerCase():''
  const cat=advanced&&$('ctxFilter').value,app=advanced&&source.value
  const matches=saved.filter(e=>(e.active||advanced&&$('ctxForgotten').checked)&&(!cat||e.category===cat)
    &&(!app||e.source_service===app)&&e.content.toLowerCase().includes(q)).sort((a,b)=>b.pinned-a.pinned)
  list.replaceChildren()
  if(!matches.length)add(list,'p',t(q||cat||app?'memory_no_match':'memory_empty'))
  const draw=e=>ctxRow(list,e)
  if(advanced&&$('ctxGroup').checked)ctxGroup(list,matches,draw)
  else matches.forEach(draw)
  $('ctxPeerStatus').textContent=ctxResults[ctxScope]||''
}
$('ctxSearch').oninput=$('ctxAdvanced').ontoggle=drawContext
for(const id of ['ctxFilter','ctxSource','ctxGroup','ctxForgotten'])$(id).onchange=drawContext
async function contextAction(action,loadPeers=false){
  const status=$('ctxStatus')
  status.textContent=t('working_label')
  let result
  try{
    result=await action?.()
  }catch(err){
    if(contextState){
      $('ctxAuto').checked=contextState.auto_learn
      $('ctxGlobalAuto').checked=contextState.global_auto_learn
    }
    if(err.status===403&&ctxScope==='global')err.message=t('memory_read_only')
    status.textContent=err.message
    throw err
  }
  // A failed refresh must not offer to repeat a completed write.
  try{
    const couldEdit=contextState?.can_edit_global
    contextState=await api(ctxPath+'?scope=all&include_inactive=true&include_suggested=true')
    $('ctxAuto').checked=contextState.auto_learn
    $('ctxGlobalAuto').checked=contextState.global_auto_learn
    if(loadPeers||couldEdit!==contextState.can_edit_global)ctxLoadPeers()
    if(result?.imported_count!==undefined)ctxSelect(result.scope)
    else drawContext()
    if(result?.peer_status||result?.imported_count!==undefined)ctxReport(result.scope,result.peer_status||result.peers)
    status.textContent=action?t('saved_label'):''
    if(result?.cleared_count!==undefined)status.textContent=t(result.cleared_count===1?'memory_cleared_one':'memory_cleared',{count:result.cleared_count})
    if(result?.imported_count!==undefined)status.textContent=t('memory_imported',{count:result.imported_count,merged:result.merged_count,skipped:result.skipped_count})
  }catch(err){status.textContent=err.message}
}
for(const [id,key] of [['ctxAuto','auto_learn'],['ctxGlobalAuto','global_auto_learn']]){
  $(id).onchange=()=>contextAction(()=>api(ctxPath+'/settings',{[key]:$(id).checked},'PUT')).catch(notify)
}
onSave($('ctxForm'),()=>contextAction(async()=>{
  await api(ctxPath+'/learn',{scope:ctxScope,explicit:true,entry:{category:'preference',content:$('ctxContent').value.trim()}})
  $('ctxContent').value=''
}),{track:false,pendingLabel:t('saving'),successLabel:t('saved')})
$('ctxClear').onclick=()=>{
  const scope=ctxScope
  const count=contextState.entries.filter(e=>e.active&&(e.scope||'user')===scope).length
  ctxConfirm($('ctxClear').textContent,t((scope==='user'?'memory_clear':'memory_clear_company')+(count===1?'_one':'_message'),{count}),
    ()=>contextAction(()=>api(ctxPath+'/clear',{scope,confirm:'CLEAR',disable_auto_learn:scope==='user'&&$('ctxStop').checked})),scope==='user')
}
onAction($('ctxExport'),async()=>{
  const scope=$('ctxExportScope').value,format=$('ctxFormat').value
  const file=await api(ctxPath+'/export?scope='+scope+'&format='+format+'&include_inactive='+$('ctxForgotten').checked,undefined,'GET',true)
  const link=document.createElement('a')
  link.href=URL.createObjectURL(file)
  link.download='blasto-'+scope+(format==='json'?'.json':'.md')
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
})
function ctxLoadPeers(){
  const {peers,peer_auth,can_edit_global}=contextState
  $('vibeLink').hidden=!peers.vibe_url
  if(peers.vibe_url)$('vibeLink').href=peers.vibe_url+'/vibe/coding.html'
  const list=$('ctxPeers')
  list.replaceChildren()
  $('ctxPeerSettings').hidden=!can_edit_global
  if(!can_edit_global)return
  for(const [name,app] of Object.entries(ctxApps)){
    const row=add(list,'div','')
    row.className='row'
    const url=add(add(row,'label',t('memory_peer_url',{app})),'input','')
    url.type='url'
    url.name=name+'_url'
    url.value=peers[url.name]||''
    const token=add(add(row,'label',t('memory_peer_token',{app})),'input','')
    token.type='password'
    token.autocomplete='new-password'
    token.name=name+'_token'
    if(peer_auth[name]){
      token.placeholder=t('saved_leave_blank_to_keep')
      const label=add(row,'label',''),box=add(label,'input','')
      box.type='checkbox'
      box.name=name+'_remove'
      box.onchange=()=>{token.disabled=box.checked}
      label.append(t('memory_remove_token'))
    }
  }
}
onSave($('ctxPeerForm'),()=>contextAction(()=>{
  const fields=new FormData($('ctxPeerForm')),peers={},peer_tokens={}
  for(const name of Object.keys(ctxApps)){
    const url=name+'_url',token=name+'_token'
    peers[url]=fields.get(url).trim()
    if(fields.has(name+'_remove'))peer_tokens[token]=''
    else if(fields.get(token).trim())peer_tokens[token]=fields.get(token).trim()
  }
  return api(ctxPath+'/settings',{peers,peer_tokens},'PUT')
},true))
function ctxReport(scope,peers={}){
  const results=Object.entries(peers)
  ctxResults[scope]=results.map(([name,status])=>{
    const key=!status.ok?'memory_failed':status.unsupported_scopes?.length?'memory_unsupported':'memory_synced'
    return ctxApps[name]+' · '+t(key)
  }).join(' / ')
  if(ctxScope===scope)$('ctxPeerStatus').textContent=ctxResults[scope]
  if(results.some(([,s])=>!s.ok||s.unsupported_scopes?.length))notify(t('memory_check_sync'))
}
$('ctxSync').onclick=()=>{
  const scope=ctxScope,targets=Object.values(contextState.peers).filter(Boolean)
  if(!targets.length)return notify(t('enter_a_peer_url_first'))
  ctxConfirm(t('sync_now'),t('memory_confirm_sync',{targets:targets.join(', ')}),
    ()=>contextAction(()=>api(ctxPath+'/sync',{scope})))
}

const ctxDialog=$('ctxImportDialog'),ctxUpload=$('ctxUpload'),ctxFile=$('ctxFile'),ctxText=$('ctxText')
function ctxTarget(){
  $('ctxTarget').textContent=t($('ctxImportScope').value==='global'?'memory_into_company':'memory_into_personal')
}
$('ctxImportScope').onchange=ctxTarget
$('ctxImportSource').onchange=()=>{$('ctxHint').textContent=t('memory_hint_'+$('ctxImportSource').value)}
function ctxStart(scope){
  $('ctxDestination').hidden=!contextState.can_edit_global
  $('ctxImportScope').value=scope
  ctxTarget()
  $('ctxImportSource').onchange()
}
$('ctxImport').onclick=()=>{
  ctxStart(ctxScope)
  ctxDialog.showModal()
}
function ctxReset(){
  ctxUpload.reset()
  ctxUpload.hidden=false
  $('ctxReview').hidden=true
  $('ctxItems').replaceChildren()
  $('ctxCommitBar').replaceChildren()
  $('ctxImportError').textContent=''
}
$('ctxImportCancel').onclick=()=>ctxDialog.close()
ctxDialog.onclose=ctxReset
ctxDialog.oncancel=event=>{if($('ctxImportCancel').disabled)event.preventDefault()}
$('ctxDrop').ondragover=event=>event.preventDefault()
$('ctxDrop').ondrop=event=>{
  event.preventDefault()
  if(event.dataTransfer.files.length){
    ctxFile.files=event.dataTransfer.files
    ctxFile.onchange()
  }
}
ctxFile.onchange=()=>{if(ctxFile.files.length)ctxText.value=''}
ctxText.oninput=()=>{if(ctxText.value)ctxFile.value=''}
function ctxReview(preview){
  const {scope,items,counts,preview_id}=preview
  ctxStart(scope)
  ctxUpload.hidden=true
  $('ctxReview').hidden=false
  const rows=[],list=$('ctxItems')
  const commit=add($('ctxCommitBar'),'button','','btn-primary')
  function count(){
    const selected=rows.filter(row=>row.check.checked).length
    $('ctxCounts').textContent=t('memory_counts',{total:items.length,selected,skipped:counts.skipped||0})
    commit.textContent=t(selected===1?'memory_commit_one':'memory_commit',{count:selected})
    allow(commit,selected>0)
  }
  ctxGroup(list,items,item=>{
    const row=add(list,'div',''),label=add(row,'label',''),check=add(label,'input','')
    row.className='row'
    check.type='checkbox'
    check.disabled=item.status==='dropped_secret'
    check.checked=!check.disabled&&item.selected
    check.onchange=count
    label.append(t('memory_include',{number:item.index+1}))
    const badge=add(row,'span',t('memory_'+item.status))
    badge.className='badge'+(item.status==='new'?' plus':'')
    if(item.status==='forgotten_before')add(row,'small',t(scope==='user'?'memory_you_forgot':'memory_admin_forgot'))
    if(item.note==='company_as_personal')add(row,'small',t('memory_as_personal'))
    const fields=ctxFields(row,item)
    fields.text.disabled=fields.category.disabled=check.disabled
    rows.push({index:item.index,check,fields})
  })
  count()
  $('ctxCounts').focus()
  onAction(commit,async()=>{
    const selected=rows.filter(row=>row.check.checked).map(row=>({index:row.index,...row.fields.values()}))
    if(!selected.length)return
    $('ctxImportCancel').disabled=true
    try{
      await contextAction(()=>api(ctxPath+'/import/commit',{preview_id,scope,items:selected,sync:true}))
      ctxDialog.close()
    }catch(err){
      if(err.status===403&&scope==='global')throw Error(t('memory_read_only'))
      if(err.status!==404)throw err
      ctxReset()
      ctxStart(scope)
      $('ctxImportError').textContent=t('memory_expired')
    }finally{$('ctxImportCancel').disabled=false}
  },{errorBox:$('ctxImportError')})
}
onSave(ctxUpload,async()=>{
  const scope=$('ctxImportScope').value,source=$('ctxImportSource').value
  let body={scope,source,text:ctxText.value}
  if(ctxFile.files.length){
    body=new FormData()
    body.append('file',ctxFile.files[0])
    body.append('scope',scope)
    body.append('source',source)
  }else if(!ctxText.value.trim())throw Error(t('memory_need_input'))
  $('ctxImportCancel').disabled=true
  try{
    const preview=await api(ctxPath+'/import/preview',body)
    ctxText.value=ctxFile.value=''
    ctxReview(preview)
  }catch(err){
    if(err.status===403&&scope==='global')throw Error(t('memory_read_only'))
    throw err
  }finally{$('ctxImportCancel').disabled=false}
},{track:false,errorBox:$('ctxImportError')})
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
    const title=step.id==='email'?t('email_delivery'):messages['guide_'+step.id]||step.title
    label.append(box,' '+title+(step.id==='storage'?' ('+(database==='durable_object'?backend:databaseLabel(database))+')':'')+detailSeparator+(messages['guide_'+step.status]||step.status))
    li.append(label)
    return li
  }))
}
onAction($('guideDismiss'),()=>showGuide({dismissed:true}))
onAction($('guideOpen'),async()=>{await showGuide({dismissed:false});$('guide').scrollIntoView()},{pendingLabel:t('loading')})
onAction($('guideRefresh'),()=>showGuide(),{pendingLabel:t('loading')})
const showMailServer=()=>{$('mailAdvanced').open=$('mailProvider').value==='smtp'}
$('mailProvider').onchange=showMailServer
async function mailSettings(){
  const status=await api('email/status')
  const config=status.config||{}
  $('mailProvider').value=config.provider||status.provider||'cloudflare'
  $('mailTransport').value=config.transport||($('mailProvider').value==='microsoft'?'graph':'api')
  showMailServer()
  $('mailFrom').value=config.from||''
  $('mailFromName').value=config.from_name||''
  $('mailReplyTo').value=config.reply_to||''
  $('mailUsername').value=config.username||''
  $('mailSmtpHost').value=config.smtp_host||''
  $('mailSmtpPort').value=config.smtp_port||587
  $('mailToken').value=''
  $('mailPassword').value=''
  $('mailStatus').textContent=status.mode+' · '+(status.email||t('no_recovery_email'))+(status.verified?t('email_verified_badge'):'')+
    (status.tested?t('last_test_accepted'):'')
  $('testTo').value=status.email||''
  const prefs=await api('notifications/email/preferences')
  $('mailPrefs').replaceChildren(...Object.entries(prefs).map(([key,value])=>{
    const label=document.createElement('label'),box=document.createElement('input')
    box.type='checkbox';box.checked=value
    box.onchange=async()=>{
      try{await api('notifications/email/preferences',{[key]:box.checked},'PUT');notice(t('saved'))}
      catch(e){box.checked=!box.checked;notify(e)}
    }
    label.append(box,' '+(messages['mail_'+key]||key.replaceAll('_',' ')));return label
  }))
}
onSave($('mailConfig'),async()=>{
    const body={provider:$('mailProvider').value,transport:$('mailTransport').value,from:$('mailFrom').value,
      from_name:$('mailFromName').value,reply_to:$('mailReplyTo').value,username:$('mailUsername').value,
      smtp_host:$('mailSmtpHost').value,smtp_port:$('mailSmtpPort').value}
    if($('mailToken').value)body.token=$('mailToken').value
    if($('mailPassword').value)body.password=$('mailPassword').value
    if(body.provider==='cloudflare'&&body.token){body.api_token=body.token;body.account_id=body.username}
    await api('email/config',body,'PUT')
    await mailSettings()
    await showGuide()
},{toast:t('email_settings_saved')})
for(const [id,result] of [['mailTest','mailResult'],['guideTest','guideResult']]){
  onAction($(id),async()=>{
    $(result).textContent=''
    let r
    try{r=await api('email/test',{to:id==='mailTest'?$('testTo').value:undefined})}
    catch{throw Error(t('check_the_test_recipient_in_settings'))}
    if(!r.ok)throw Error(t('delivery_failed_check_sender_configuration'))
    $(result).textContent=r.mode==='outbox'?t('saved_to_the_development_outbox'):t('accepted_for_delivery')
    await showGuide()
    if(id==='mailTest')await mailSettings()
  },{pendingLabel:t('sending')})
}
showGuide().catch(notify)
async function licensePanel(action='status',data){
  const note=$('licenseNote')
  const buttons=$('license').querySelectorAll('button')
  if(action==='status')buttons.forEach(b=>b.disabled=true)
  note.textContent=t('checking_license')
  try{
    const s=await api('license/'+action,data)
    if(s.code==='LICENSE_SUSPENDED'){
      switcherUI.suspend()
      note.textContent=''
      if(action==='status')return
      throw Error(t('license_suspended'))
    }
    if(s.code==='MACHINE_ALREADY_CLAIMED'||s.code==='MACHINE_TRANSFER_COOLDOWN'){
      note.textContent=s.error||t(s.code==='MACHINE_ALREADY_CLAIMED'?'machine_already_claimed':'machine_transfer_cooldown')
      if(action==='status')return
      throw Error(note.textContent)
    }
    if(action!=='status'&&!s.valid)throw Error('Blasto Admin · '+s.status.replaceAll('_',' '))
    $('licenseStatus').textContent=t('blasto_core_mode')+s.mode+t('plan_label')+(s.plan||'-')+t('status')+s.status+
      t('trial_days_remaining')+(s.trial_days_remaining??'-')
    if(action!=='status')switcherUI.refresh(true)
    note.textContent=action==='status'?'':t('license_activated')
  }catch(e){
    note.textContent=action==='status'?e.message:''
    if(action!=='status')throw e
  }finally{if(action==='status')buttons.forEach(b=>b.disabled=false)}
}
for(const [id,action,field] of [['activateLicense','activate','license_key'],['redeemLicense','redeem','code']]){
  onSave($(id),async()=>{
    const input=$(id).querySelector('input')
    await licensePanel(action,{[field]:input.value.trim()})
    input.value=''
  },{track:false,pendingLabel:t('checking'),toast:t('license_activated')})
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
    else rowAction(row,t('set_default'),()=>saveVoice({default_model:m.id}))
    add(info,'small',[m.provider,m.model,m.family,m.speed,m.voice&&t('voice_label')+m.voice,m.realtime&&t('realtime')].filter(Boolean).join(' · '))
    add(row,'button',t('edit')).onclick=()=>openVoice(m)
    allow(rowAction(row,t('remove'),()=>{
      const models=voice.models.filter(x=>x!==m)
      return confirm(t('remove_alt')+m.label+'?')&&saveVoice({models,default_model:m.id===voice.default_model?models[0].id:voice.default_model})
    },'btn-danger'),voice.models.length>1)
  }
}
async function saveVoice(update){
  showVoice(await api('voice-models',update,'PUT'))
  // Save settings sends the whole config, so its copy must include this change.
  if($('advanced').open)cfg=JSON.parse($('json').value)
  const {resolved,...saved}=voice
  cfg.voice_models=saved
  $('json').value=JSON.stringify(cfg,null,2)
  notice(t('voice_settings_saved'))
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
onSave($('voiceForm'),async()=>{
  const entry={id:$('voiceId').value,label:$('voiceLabel').value.trim()||$('voiceId').value,provider:$('voiceProvider').value,
    model:$('voiceModel').value,family:$('voiceFamily').value.trim()||null,speed:$('voiceSpeed').value||null,
    voice:$('voiceName').value.trim()||null,realtime:$('voiceModelRealtime').checked}
  if(!voiceId&&voice.models.some(m=>m.id===entry.id))throw Error(t('that_id_is_taken'))
  await saveVoice({models:voiceId?voice.models.map(m=>m.id===voiceId?entry:m):[...voice.models,entry]})
  $('voiceDialog').close()
},{track:false,errorBox:$('voiceForm').querySelector('.minus'),pendingLabel:t('saving'),successLabel:t('saved')})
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
  if(!isEditing($('mfaPolicy'))){
    $('mfaMode').value=policy.mode
    $('mfaRolesRow').hidden=policy.mode!=='required_for_roles'
    checkboxes('mfaRoles',Object.fromEntries(Object.keys(roles.core).map(r=>[r,r])),policy.required_roles)
    checkboxes('mfaAllowed',mfaNames,policy.allowed_methods)
    checkboxes('mfaRequired',mfaNames,policy.required_methods)
  }
  $('userStatus').textContent=message
  $('users').replaceChildren()
  $('appUsers').replaceChildren()
  for(const u of users){userRow(u);appRow(u)}
  await loadSessions()
}
const appNames={core:'Core',vibe:'Vibe',bots:'Bots',pulse:'Pulse',command_center:'Command Center',admin:'Admin'}
// Owners hold the top role of every Blasto app that is not set to none.
const appRole=(u,app)=>u.core_role==='owner'&&roles.apps[app]&&(app==='admin'||u.apps[app]?.role!=='none')
  ?Object.keys(roles.apps[app])[0]:u.apps[app]?.role||'none'
function appRow(u){
  const row=add($('appUsers'),'div',''), info=add(row,'div',''), name=add(info,'div',''), badges=add(info,'div','')
  row.className=name.className=badges.className='row';info.className='identity'
  add(name,'b',userTitle(u))
  add(name,'span',u.has_password?t('idp_password_set'):t('idp_no_password')).className='badge'
  for(const app of Object.keys({...roles.apps,...u.apps})){
    const role=appRole(u,app)
    if(u.active&&role!=='none')add(badges,'span',(appNames[app]||app)+' · '+role).className='badge'
  }
  if(!badges.children.length)add(badges,'small',t('no_access'))
  add(row,'button',t('edit')).onclick=()=>openUser(u)
}
async function loadSessions(message=''){
  const {sessions}=await api('admin/sso/sessions').catch(()=>({sessions:[]}))
  const when=new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeStyle:'short'})
  $('sessionStatus').textContent=message
  $('ssoSessions').replaceChildren()
  if(!sessions.length)add($('ssoSessions'),'small',t('idp_no_sessions'))
  for(const s of sessions){
    const row=add($('ssoSessions'),'div',''), info=add(row,'div',''), name=add(info,'div','')
    row.className=name.className='row';info.className='identity'
    add(name,'b',s.username||s.email||s.user_id)
    if(s.current)add(name,'span',t('idp_this_session')).className='badge'
    add(info,'small',t('idp_session_times',{start:when.format(new Date(s.auth_time*1000)),end:when.format(new Date(s.expires*1000))}))
    const revoke=async()=>{
      await api('admin/sso/sessions/'+s.id,undefined,'DELETE')
      notice(t('revoked'))
      await loadSessions(t('revoked'))
    }
    rowAction(row,t('idp_revoke'),()=>confirm(t('idp_revoke_confirm'))&&revoke(),'btn-danger')
  }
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
  rowAction(row,'2FA',()=>openMethods(u.id),undefined,{pendingLabel:t('loading')})
  if(u.id==='owner')return
  const path='users/'+u.id
  const finish=async message=>{notice(message);await loadAccess(message)}
  const issue=async()=>{
    const {token}=await api(path+'/token',{})
    await loadAccess(t('copy_now_shown_only_once')+token)
    $('userStatus').scrollIntoView({block:'center'})
  }
  rowAction(row,u.has_token?t('rotate_token'):t('issue_token'),()=>(!u.has_token||confirm(t('rotate_the_api_token_the_current')))&&issue())
  const revoke=async()=>{await api(path+'/token',{revoke:true});await finish(t('token_revoked'))}
  if(u.has_token)rowAction(row,t('revoke_token'),()=>confirm(t('revoke_the_api_token_of')+userTitle(u)+'?')&&revoke(),'btn-danger')
  const remove=async()=>{await api(path,undefined,'DELETE');await finish(t('user_removed'))}
  rowAction(row,t('remove'),()=>confirm(t('remove_alt')+userTitle(u)+'?')&&remove(),'btn-danger')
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
  $('userIdentity').hidden=u?.id==='owner'
  $('userPassword').value='';$('userPassword').placeholder=u?.has_password?t('saved_leave_blank_to_keep'):''
  $('userClearPassword').checked=false;$('userClearRow').hidden=!u?.has_password
  $('userApps').replaceChildren()
  for(const [app,catalog] of Object.entries(roles.apps)){
    const box=add($('userApps'),'details',''), grant=u?.apps[app]
    box.dataset.app=app
    add(box,'summary',(appNames[app]||app)+(grant?' · '+grant.role:''))
    if(!['core','vibe'].includes(app)){
      const select=add(add(box,'label',t('idp_role')),'select','')
      select.name='role'
      select.append(new Option(t('default'),''),...Object.keys(catalog).map(r=>new Option(r,r)))
      select.value=grant?.role||''
    }
    for(const [field,text] of [['allow',t('idp_allow')],['deny',t('idp_deny')]]){
      const input=add(add(box,'label',text),'input','')
      input.name=field;input.value=(grant?.[field]||[]).join(', ')
    }
  }
  $('userForm').querySelector('.minus').textContent=''
  $('userDialog').showModal()
}
// Grants for apps this form does not list, and their scopes, are kept as they are.
function appGrants(){
  const apps={...editingUser?.apps}
  for(const box of $('userApps').children){
    const app=box.dataset.app, field=name=>box.querySelector('[name='+name+']')
    const list=name=>field(name).value.split(',').map(p=>p.trim()).filter(Boolean)
    const role=app==='core'?$('userCore').value:app==='vibe'?$('userVibe').value:field('role').value
    const allow=list('allow'), deny=list('deny')
    if(!role&&(allow.length||deny.length))throw Error(t('idp_choose_role'))
    if(role)apps[app]={...apps[app],role,allow,deny}
    else delete apps[app]
  }
  return apps
}
$('newUser').onclick=$('newIdentity').onclick=()=>openUser()
onSave($('userForm'),async()=>{
  const projects=Object.fromEntries(Array.from($('userProjects').querySelectorAll('select'),s=>[s.dataset.project,s.value]).filter(([,role])=>role))
  const data={email:$('userEmail').value.trim()||null,display_name:$('userDisplay').value.trim()||null,projects}
  if(editingUser?.id!=='owner')Object.assign(data,{username:$('userName').value.trim()||null,
    core_role:$('userCore').value,vibe_role:$('userVibe').value,active:$('userActive').checked,apps:appGrants(),
    ...($('userClearPassword').checked?{password:null}:$('userPassword').value?{password:$('userPassword').value}:{})})
  if(data.username===null&&!data.email)throw Error(t('enter_an_email_or_a_username'))
  await api(editingUser?'users/'+editingUser.id:'users',data,editingUser?'PUT':'POST')
  $('userDialog').close()
  notice(t('user_saved'))
  await loadAccess(t('user_saved'))
},{track:false,errorBox:$('userForm').querySelector('.minus'),pendingLabel:t('saving'),successLabel:t('saved')})
$('mfaMode').onchange=()=>$('mfaRolesRow').hidden=$('mfaMode').value!=='required_for_roles'
onSave($('mfaPolicy'),async()=>{
  await api('mfa/policy',{mode:$('mfaMode').value,required_roles:chosen('mfaRoles'),
    allowed_methods:chosen('mfaAllowed'),required_methods:chosen('mfaRequired')},'PUT')
  await loadAccess()
})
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
    const rename=async label=>{await api(path+'/'+m.id,{label},'PATCH');await reload()}
    rowAction(row,t('rename'),()=>{
      const label=prompt(t('name'),m.label)?.trim()
      return label&&rename(label)
    })
    const remove=async()=>{
      try{await api(path+'/'+m.id,undefined,'DELETE')}
      catch(error){
        if(error.status!==409)throw error
        if(!confirm(error.message+t('remove_it_anyway')))return
        await api(path+'/'+m.id,{override:true},'DELETE')
      }
      await reload()
    }
    rowAction(row,t('remove'),()=>confirm(t('remove_alt')+m.label+'?')&&remove(),'btn-danger')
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
  $('mfaError').hidden=true
  $('mfaErrorText').textContent=''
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
  $('mfaError').hidden=true
  $('mfaErrorText').textContent=''
  const button=$(key?'mfaKey':'mfaSubmit')
  $('mfaSubmit').disabled=$('mfaKey').disabled=true
  button.dataset.state='busy'
  button.setAttribute('aria-busy','true')
  try{
    let proof={challenge_id:task.setup?.challenge_id,code:$('mfaCode').value}
    if(key||enroll&&!task.setup){
      const challenge=await api(path+'/challenge',enroll?{purpose:'enroll',type:$('mfaType').value}:{purpose:'verify'})
      if(challenge.secret)return showSetup(challenge)
      proof={challenge_id:challenge.challenge_id,credential:await useKey(challenge.options,enroll)}
    }
    if(enroll)proof.label=$('mfaName').value.trim()
    await api(enroll?path:path+'/verify',proof)
    switcherUI.refresh(true)
    mfaTask=null
    $('mfaDialog').close()
    task.done()
  }catch(error){$('mfaErrorText').textContent=error.message;$('mfaError').hidden=false;$('mfaError').scrollIntoView({block:'nearest'})}
  finally{
    $('mfaSubmit').disabled=$('mfaKey').disabled=false
    delete button.dataset.state
    button.removeAttribute('aria-busy')
  }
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
  api(profileTheme).then(({theme_preference})=>BlastoUI.initTheme({profilePreference:theme_preference})).catch(()=>{})
  loadHub().catch(e=>$('hubStatus').textContent=e.message)
  recoveryPanel()
  Promise.all([refreshRemote(remoteId),coreEntries(),opStatus()]).catch(remoteError)
  licensePanel()
  mailSettings().catch(e=>{$('mailResult').textContent=e.message})
  contextAction(null,true)
  updatePanel()
  const {projects}=await api('projects')
  projectList=projects
  $('projectIds').replaceChildren(...projects.map(p=>new Option(p.name,p.id)),new Option(t('all_projects'),'*'))
  const doc=await api('config');cfg=doc.config
  configuredModels=doc.model_catalog?.providers||[]
  serverModels=(await api('nodes')).nodes.filter(n=>n.role==='model_server'&&n.status==='online').flatMap(n=>n.models)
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
  showVoice(await api('voice-models'))
  await loadAccess()
  catalog=(await api('connections/catalog')).catalog.map(service=>({
    ...service,
    display_name:service.provider==='custom'?t('custom_secret'):service.display_name,
    hint:messages['hint_'+service.provider]||service.hint
  }))
  const categories=orderCategories(catalog.map(s=>s.category))
  $('category').replaceChildren(new Option(t('all_categories'),''),...categories.map(c=>new Option(categoryNames[c]||c,c)))
  $('service').replaceChildren()
  for(const name of categories){
    const group=add($('service'),'optgroup','');group.label=categoryNames[name]||name
    for(const s of catalog.filter(s=>s.category===name))group.append(new Option(s.display_name,s.provider))
  }
  await reloadConnections()
}
// Searching the presets is not a change to the settings.
$('aiConfig').oninput=event=>{if(!event.target.closest('#catalog'))BlastoUI.setFormDirty($('aiConfig'))}
onAction($('save'),async()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  else{
    cfg.coordinator={...cfg.coordinator,auto_pr:$('autoPr').checked}
    cfg.allow_paid_fallback=$('paid').checked
    cfg.max_jobs=Number($('cap').value);cfg.policy=$('policy').value
    if($('preferred').value)cfg.default_providers=[$('preferred').value];else if(cfg.default_providers?.length===1)delete cfg.default_providers
    if($('included').checked!==cliProviders().every(p=>p.included_only!==false))for(const p of cliProviders())p.included_only=$('included').checked
  }
  await api('config',cfg,'PUT')
  BlastoUI.setFormDirty($('aiConfig'),'saved')
  await settings()
},{pendingLabel:t('saving'),successLabel:t('saved'),toast:t('settings_saved'),onError:()=>BlastoUI.setFormDirty($('aiConfig'),'error')})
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
    onAction(button,()=>{
      const work=fn()
      return work&&Promise.resolve(work).then(result=>{
        detail.textContent=result?JSON.stringify(result,null,2):''
      })
    },{pendingLabel:t('loading')})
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
  let repos=null, listing=null
  const repoList=$('vRepoList'), repoCreate=$('vRepoCreate')
  const githubPicker=()=>{
    const provider=$('vProvider').value
    return !provider||provider==='github'
  }
  function hideRepos(){
    if(!repoList)return
    repoList.hidden=true
    $('vRepo').setAttribute('aria-expanded','false')
  }
  function pickGithub(fullName){
    $('vRepo').value=fullName
    if($('vProvider'))$('vProvider').value='github'
    hideRepos()
    reset()
  }
  function showRepos(){
    if(!repos||!repoList||!githubPicker())return
    const q=$('vRepo').value.trim().toLowerCase()
    repoList.replaceChildren()
    const matches=repos.filter(item=>!q||String(item.full_name||'').toLowerCase().includes(q)).slice(0,50)
    for(const item of matches){
      const option=add(repoList,'button',item.full_name)
      option.type='button'
      option.setAttribute('role','option')
      option.onmousedown=event=>event.preventDefault()
      option.onclick=()=>pickGithub(item.full_name)
    }
    const create=add(repoList,'button',t('create_new_repository'))
    create.type='button'
    create.onmousedown=event=>event.preventDefault()
    create.onclick=()=>{
      hideRepos()
      if($('vProvider'))$('vProvider').value='github'
      if(repoCreate)repoCreate.hidden=false
      const typed=$('vRepo').value.trim(), parts=typed.split('/')
      if($('vRepoName'))$('vRepoName').value=parts.length>1?parts.at(-1):typed
      if($('vRepoOrg'))$('vRepoOrg').value=parts.length>1?parts[0]:''
    }
    if(!matches.length)add(repoList,'p',t('no_results'))
    repoList.hidden=false
    $('vRepo').setAttribute('aria-expanded','true')
  }
  async function loadRepos(){
    if(repos)return repos
    if(listing)return listing
    listing=(async()=>{
      try{
        const listed=await api('github/repos')
        repos=Array.isArray(listed)?listed:[]
      }catch{
        repos=null
        hideRepos()
        if(repoCreate)repoCreate.hidden=true
      }finally{
        listing=null
      }
      return repos
    })()
    return listing
  }
  $('vRepo').onfocus=async()=>{
    if(!githubPicker())return
    await loadRepos()
    if(repos)showRepos()
  }
  $('vRepo').oninput=()=>{
    reset()
    if(!githubPicker())return
    if(repos)showRepos()
    else loadRepos().then(()=>{if(repos)showRepos()})
  }
  $('vRepo').onblur=event=>{
    const next=event?.relatedTarget
    if(next&&(next===$('vRepo')||repoList?.contains?.(next)))return
    setTimeout(()=>{
      const active=typeof document!=='undefined'?document.activeElement:null
      if(active===$('vRepo')||repoList?.contains?.(active))return
      hideRepos()
    },150)
  }
  $('vProvider').onchange=()=>{
    reset()
    hideRepos()
    if(!githubPicker()&&repoCreate)repoCreate.hidden=true
  }
  if($('vRepoCreateBtn'))action($('vRepoCreateBtn'),async()=>{
    const name=($('vRepoName')?.value||'').trim(), org=($('vRepoOrg')?.value||'').trim()
    const created=await api('github/repos',{name,org:org||undefined,private:!!$('vRepoPrivate')?.checked,auto_init:true})
    pickGithub(created.full_name||created.repo?.full_name||'')
    repos=null
    if(repoCreate)repoCreate.hidden=true
    return created
  })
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
window.onunhandledrejection=e=>{
  notify(e.reason)
  const dialog=document.querySelector('dialog[open]')
  if(dialog){
    const error=dialog.querySelector('.minus')||add(dialog,'p','')
    error.className='minus';error.textContent=e.reason?.message||e.reason
  }
}
settings()
// Pause while hidden, and leave rows alone while one of their buttons reports its state.
setInterval(()=>{if(!document.hidden&&!document.querySelector('.btn[data-state]'))refresh()},5000)
</script></body></html>
""".replace("__PRESETS__", presets.ui_json())

HTML = render(DASHBOARD_TEMPLATE)
LOGIN = render(LOGIN_TEMPLATE).replace("__TURNSTILE__", "")
