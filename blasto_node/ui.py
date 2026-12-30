"""Local dashboard. Only expose it to trusted clients."""

import base64
import hashlib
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
from pathlib import Path
from urllib.parse import parse_qs

from . import __version__, ai_route, auth, human, idp, intake, reviews, trust, turnstile, well_known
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
from .access import CHAT_PATH, THEME_PATH, users_of
from .switcher import ICONS, switcher
from .rbac import Refused
from .system_context import BASE, CAPABILITIES as CONTEXT, failure
from . import memory_import
from .job_waits import JobWaits
from .stack_updates import PATH as STACK_PATH, StackUpdates
from .updater import SelfUpdater
from .workspaces import WorkspaceManager

# Public files without account data. Everything else is sent with no-store.
ASSETS = {"/blasto-ui.css": (UI_KIT["css"], "text/css"), "/blasto-ui.js": (UI_KIT["js"], "text/javascript"),
          **{"/fonts/" + name: (base64.b64decode(font), "font/woff2") for name, font in UI_KIT["fonts"].items()},
          **{path: (icon, "image/svg+xml") for path, icon in ICONS.items()}}
VERSIONS = {path: hashlib.sha256(body if isinstance(body, bytes) else body.encode()).hexdigest()[:16] for path, (body, _) in ASSETS.items()}


def asset_cache(current):
    """How long a browser may keep a public file. Same rule as assetCache in cloudflare/blasto/access.blasto."""
    return "public, max-age=31536000, immutable" if current else "public, max-age=300, stale-while-revalidate=86400"


def versioned_page(page):
    """Name the content of every public file that a page loads, so a browser can keep the file until it changes."""
    return re.sub(r'\b(href|src)="(/[\w./-]+)(?:\?v=[^"]*)?"',
                  lambda m: f'{m[1]}="{m[2]}?v={VERSIONS[m[2]]}"' if m[2] in VERSIONS else m[0], page)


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
    waits = JobWaits(runner.state, fleet.partial)
    sessions = BrowserSessions(runner.state.root, browser_driver)
    workspaces = WorkspaceManager(runner.state.root / "workspaces", workspace_dispatch)

    def stop_for_restart():
        httpd.restarting = True
        httpd.shutdown()

    components = ComponentUpdates(runner.state.root)
    def stops(user):
        policy = trust.Trust(fleet.peek(), user, time.time())
        return policy.paused({}), policy.stopped_at()

    stack = StackUpdates(runner.state.root / "stack_updates.json", stops=stops)
    updates = SelfUpdater(runner.state.root / "updated", stop_for_restart)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # the live inspector polls frequently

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
                    and body.get("code") != "LICENSE_UNAVAILABLE"):
                body = dict(metadata(), ok=False, error=body.get("error") or t("rejected", self.language()))
            if re.match(r"/api/(workers|capabilities|browser/[^?]*)(\?|$)", self.path):
                body = versioned(body, code)
            data = body if isinstance(body, bytes) else (body if isinstance(body, str) else json.dumps(body)).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime + ("" if mime == "font/woff2" else "; charset=utf-8"))
            if code != 304:
                self.send_header("Content-Length", str(len(data)))
            if "Cache-Control" not in (headers or {}):
                self.send_header("Cache-Control", "no-store")
            if origin := self.local_origin():
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Credentials", "true")
                self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Blasto-Surface, X-Blasto-User-Id, X-Blasto-MFA, X-Foreman-MFA, X-QR-Poll-Token")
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
                    "/api/auth/sso/backchannel-logout", "/authorize", "/logout", "/revoke",
                    "/api/auth/qr/create", "/api/auth/qr/redeem", "/api/auth/qr/approve"):
                license_snapshot = license_request("CHECK", path, {})
                state = license_snapshot
                if not state["valid"]:
                    self.send(license_denied(state, self.language(unauthenticated=True)),
                              code=503 if state.get("status") == "unavailable" else 402)
                    return True
            cookies = self.headers.get("Cookie", "")
            if self.command != "GET" and cookies and not self.local_origin() and self.headers.get("Sec-Fetch-Site") == "cross-site":
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")):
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
                app_session = self.headers.get("X-Blasto-Session", "")
                # An app that proved its client secret is no browser, so it needs no origin either.
                machine = authorization.startswith("Bearer ") or bool(app_session and not cookies and idp.client_caller(
                    fleet.peek(), self.command, path, authorization, app_session))
                if not path.startswith("/api/help/") and (machine or auth.session_cookie(cookies).startswith("sso.")
                        or auth.session_cookie(cookies).count(".") == 2):
                    caller = fleet.identify(fleet.peek(), authorization, cookies, assertion, self.command, path, app_session)
                    self.current = current_user(caller, uid)
                # These dispatchers live outside Fleet.handle. Apply identical RBAC, origin and policy gates.
                from urllib.parse import parse_qsl
                params = dict(parse_qsl(self.path.partition("?")[2]))
                command = trust.control(path, self.command, data or {}, params)
                if command and (path.startswith(("/api/workspaces/", "/api/browser/", "/api/recovery/"))
                                or path in ("/api/update", STACK_PATH, STACK_PATH + "/settings", "/api/updates/rollback")
                                or path == "/api/updates/rollout" and not any(
                                    k in data for k in ("scope", "worker_ids", "force", "dry_run"))):
                    caller = fleet.identify(fleet.peek(), authorization, cookies, assertion, self.command, path, app_session)
                    current = fleet.authorize(authorization, cookies, assertion, self.command, path,
                                              auth.mfa_header(self.headers), uid, app_session)
                    origin = self.headers.get("Origin")
                    if not machine and (origin != base if path != "/api/update" else (origin is not None and origin != base)):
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
                if path == STACK_PATH or path.startswith(STACK_PATH + "/"):
                    current = fleet.authorize(authorization, cookies, assertion, self.command, path,
                                              auth.mfa_header(self.headers), uid)
                    if self.command != "GET" and not authorization.startswith("Bearer ") and origin != base:
                        raise trust.Reject("forbidden")
                    caller = fleet.identify(fleet.peek(), authorization, cookies, assertion)
                    if self.command != "GET" and caller.kind == "token" and caller.user.get("token_surface"):
                        raise trust.Reject("carplay_forbidden")
                    code, result = stack.handle(self.command, path, data, caller.kind == "service", self.language(), current)
                    self.send(result, code=code)
                    return True
                if path == "/api/update" or path.startswith("/api/update/"):
                    self.update(path, cookies)
                    return True
                if path.startswith("/api/browser/"):
                    code, body = browser_api(
                        fleet, sessions, self.command, self.path, data or {}, authorization,
                        base, cookies, assertion, origin,
                        auth.mfa_header(self.headers), uid, app_session,
                    )
                    if isinstance(body, dict):
                        self.send(body, code=code)
                    else:
                        self.stream(json.dumps(versioned(frame)) for frame in body)
                    return True
                if path == "/api/workspaces" or path.startswith("/api/workspaces/"):
                    current = fleet.authorize(
                        authorization, cookies, assertion, self.command, path, auth.mfa_header(self.headers), uid,
                        app_session,
                    )
                    if self.command != "GET" and not machine and origin != base:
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
                if path.startswith(("/api/help/", BASE)) or path == ai_route.PATH:
                    lang = resolve_language(header=self.headers.get("Accept-Language"))
                elif path.startswith(("/api/connectors/", "/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")) or path in ("/api/connections/providers", "/api/preferences", THEME_PATH, CHAT_PATH):
                    lang = self.language()
                def read():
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
                        poll_token=self.headers.get("X-QR-Poll-Token", ""),
                        app_session=app_session,
                    )
                    if not isinstance(result, LocalJob):
                        return result
                    record = runner.state.load(result.task_id)
                    if not record or record.status == "deleted":
                        return result.deleted or (record and deleted_local(record)) or None
                    directory = runner.state.job_dir(record.task_id)
                    job = reviews.present(asdict(record), "default", result.reviews, runner.state)
                    detail = dict(job, **artifacts(directory), events=recent(directory))
                    return redact(detail, SecretStore(runner.state.root).values(self.current), keys=False)

                job = self.command == "GET" and re.fullmatch(r"/api/jobs/([\w.-]+)", path)
                result = waits.answer(params, job[1], self.current, read) if job else read()
                if path in ("/", "/security"):
                    page = DASHBOARD_TEMPLATE if result == "dashboard" else LOGIN_TEMPLATE.replace("__MODE__", result)
                    lang = self.language(public=result not in ("dashboard", "settings"))
                    html = versioned_page(render(page, lang)).replace("__TURNSTILE__", turnstile.site_key())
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
                self.send({}, code=401)
            except Refused as exc:
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")):
                    exc.body.update(ok=False, api_version="v1", code="forbidden", error=t("trust_forbidden", self.language()))
                self.send(exc.body, code=exc.code)
            except Conflict:
                self.send({}, code=409)
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                if path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")):
                    self.send(dict(ok=False, api_version="v1", error=t("trust_invalid_request", self.language()),
                                   code="invalid_request"), code=400)
                    return True
                key = "invalid_language" if path == "/api/preferences" else (
                    "storage_unavailable" if path.startswith("/api/storage/") else "invalid_request")
                self.send({"error": t(key, self.language())}, code=400)
            return True

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if path in ASSETS:
                body, mime = ASSETS[path]
                etag = f'"{VERSIONS[path]}"'
                seen = [tag.strip().removeprefix("W/") for tag in self.headers.get("If-None-Match", "").split(",")]
                fresh = etag in seen or "*" in seen
                headers = {"Cache-Control": asset_cache(parse_qs(query).get("v", [""])[0] == VERSIONS[path]), "ETag": etag}
                return self.send("" if fresh else body, mime, 304 if fresh else 200, headers=headers)
            known = well_known.body(path)
            if known:
                return self.send(known, headers={"Cache-Control": "no-store"})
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

        def do_OPTIONS(self):
            if self.local_origin():
                return self.send({})
            return self.send_error(404)

        def do_POST(self):
            path = self.path.partition("?")[0]
            try:
                size = int(self.headers.get("Content-Length", 0))
                if (path in ("/auth/setup", "/api/auth/password") and 0 < size <= 65536
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    from urllib.parse import parse_qsl
                    return self.route(dict(parse_qsl(self.rfile.read(size).decode(), keep_blank_values=True)))
                if (self.command == "POST" and idp.handles(path) and 0 <= size <= 65536
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    return self.route(idp.parse_form(self.rfile.read(size).decode()))
                if (self.path == "/api/auth/sso/backchannel-logout" and 0 < size <= 16384
                        and self.headers.get_content_type() == "application/x-www-form-urlencoded"):
                    form = parse_qs(self.rfile.read(size).decode())
                    return self.route({"logout_token": form["logout_token"][0] if form.get("logout_token") else ""})
                if path.startswith("/api/files/") and self.command in ("PUT", "POST"):
                    if not 0 <= size <= 16000000:
                        raise ValueError("expected file body")
                    return self.route(self.rfile.read(size))
                if (intake.canonical(path) == intake.BASE + "feature-requests" and self.command == "POST" and 0 < size <= 16000000
                        and self.headers.get_content_type() == "multipart/form-data"):
                    return self.route(intake.multipart(self.headers["Content-Type"], self.rfile.read(size)))
                preview = path == BASE + "/import/preview" and self.command == "POST"
                if preview:
                    if size > memory_import.MULTIPART_LIMIT:
                        return self.send(failure("import_too_large", t("context_import_too_large", self.language())), code=413)
                    if size > 0 and self.headers.get_content_type() == "multipart/form-data":
                        return self.route(memory_import.multipart(self.headers["Content-Type"], self.rfile.read(size)))
                if not 0 <= size <= (memory_import.MULTIPART_LIMIT if preview else 16000000) or (
                    size and self.headers.get_content_type() != "application/json"
                ):
                    raise ValueError("expected JSON")
                data = json.loads(self.rfile.read(size) or b"{}")
                if not isinstance(data, dict):
                    raise TypeError("expected an object")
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
                if self.path.startswith(("/api/trust/", intake.BASE, intake.ALIAS, "/api/v1/schedules")):
                    return self.send(dict(ok=False, api_version="v1", error=t("trust_invalid_request", self.language()),
                                          code="invalid_request"), code=400)
                if self.path.startswith("/api/updates/"):
                    return self.send({"ok": False, "api_version": "1", "error": {
                        "code": "invalid_request", "message": t("invalid_body", self.language())}}, code=400)
                lang = self.language()
                detail = str(exc) if lang == "en" or self.path.endswith(("/answer", "/append")) else t("invalid_request", lang)
                self.send(failure("invalid_request", t("expected_object", lang)) if self.path.startswith(BASE) else {"error": detail}, code=400)

        do_PUT = do_PATCH = do_DELETE = do_POST

    httpd = ThreadingHTTPServer((host, port), Handler)
    # The dashboard asks for its parts at once. With the default of 5, more connections wait a second and try again.
    httpd.socket.listen(128)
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


def page_template(name):
    """Read a page that the Worker imports as JavaScript. The page is the text between the backticks.

    An installed package has no JavaScript files. setup.py compiles the pages into the _pages module instead.
    """
    source = Path(__file__).with_name(name + ".js")
    if source.exists():
        return source.read_text(encoding="utf8").split("`")[1]
    from . import _pages
    return getattr(_pages, name)


LOGIN_TEMPLATE = page_template("login")
DASHBOARD_TEMPLATE = page_template("dashboard")

HTML = render(DASHBOARD_TEMPLATE)
LOGIN = render(LOGIN_TEMPLATE).replace("__TURNSTILE__", "")
