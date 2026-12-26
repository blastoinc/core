"""Tenant-private intake. All queue mutations and task admission run under the fleet lock."""
import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
from email import policy
from email.parser import BytesParser
from pathlib import Path

from . import ai_keys
from .connections import redact
from .i18n import t
from .redaction import MASK, scrub
from .trust import Reject, require

BASE = "/api/intake/"
ALIAS = "/v1/intake/"
RULES = json.loads(Path(__file__).with_name("intake.json").read_text())
PII = re.compile(RULES["pii"], re.I)
SENSITIVE = re.compile(RULES["sensitive"], re.I)
TERMINAL = {"closed", "resolved", "merged", "rejected"}
LIMITS = {r["name"]: r for r in RULES["limits"]}
CHOICES = {r["name"]: r["values"] for r in RULES["choices"]}
DEFAULTS = {k: r["initial"] for k, r in LIMITS.items()} | {k: v[0] for k, v in CHOICES.items()}
DEFAULTS["pr_builder"] = dict(mode="core_managed", provider="", model="", configured=False)
DAY = 86_400_000


class TelemetryWindow:
    """Limit uploads per tenant and in total, so job reads and completions always get their turn.

    Keep the limits the same as telemetryAdmission in cloudflare/blasto/intake.blasto.
    """

    USER, TOTAL, SECONDS = 20, 40, 10

    def __init__(self):
        self.users, self.total, self.lock = {}, (0, 0), threading.Lock()

    def admit(self, uid, now=None):
        """Return the seconds to wait before another upload, or 0 when Core takes this one."""
        now = int(time.time() * 1000) if now is None else now
        span = self.SECONDS * 1000

        def current(window):
            return window if 0 <= now - window[0] < span else (now, 0)

        with self.lock:
            user, total = current(self.users.get(uid, (0, 0))), current(self.total)
            wait = max((start + span - now for (start, count), limit in ((user, self.USER), (total, self.TOTAL))
                        if count >= limit), default=0)
            added = 0 if wait else 1
            self.users.pop(uid, None)
            self.users[uid] = (user[0], user[1] + added)
            self.total = (total[0], total[1] + added)
            if len(self.users) > 1000:
                del self.users[next(iter(self.users))]
        return -(-wait // 1000)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def handles(path):
    return path.startswith((BASE, ALIAS))


def canonical(path):
    if path.startswith(ALIAS):
        path = BASE + path[len(ALIAS):]
    if path == BASE + "features" or path.startswith(BASE + "features/"):
        path = BASE + "feature-requests" + path[len(BASE + "features"):]
    return path


def safe_url(value):
    text = str(value).strip()
    if not text or len(text.encode()) > 2048 or not text.startswith(("http://", "https://")):
        return False
    rest = text.split("://", 1)[1]
    if not rest or rest.startswith("/") or any(ch in rest for ch in " \t\r\n\\@"):
        return False
    host = rest.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    return bool(host) and not host.startswith(":") and ".." not in host


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def cut(text, size):
    return text.encode()[:size].decode(errors="ignore")


def clean(text):
    return PII.sub(MASK, scrub(text))


def number(value):
    s = str(value).partition(".")[0]
    return int(s) if re.fullmatch("[0-9]{1,18}", s) else 0


def first(data, keys):
    for key in keys.split():
        value = data.get(key)
        if isinstance(value, list):
            return "\n".join(s for s in value if isinstance(s, str))
        if type(value) in (str, int, float) and str(value).strip():
            return str(value).strip()
    return ""


def failure(status, code, lang):
    label = {400: "invalid_request", 403: "trust_forbidden", 404: "trust_not_found", 503: "storage_unavailable"}
    return status, dict(ok=False, api_version="v1", code=code, error=t(label.get(status, "trust_cap_exceeded"), lang)), ""


def settings(saved, data, vault, uid):
    cfg = {**DEFAULTS, **saved}
    if cfg.get("mode") in ("off", "alert_only"):
        cfg["mode"] = "pr_only"
    for k, v in data.items():
        if k in LIMITS:
            require(type(v) is int and LIMITS[k]["low"] <= v <= LIMITS[k]["high"])
        elif k in CHOICES:
            if k == "mode" and v in ("off", "alert_only"):
                v = "pr_only"
            require(v in CHOICES[k])
        else:
            require(k == "pr_builder" and isinstance(v, dict) and v.keys() <= {"mode", "provider", "model", "api_key"})
            continue
        cfg[k] = v
    if "pr_builder" in data:
        change = data["pr_builder"]
        prior = cfg["pr_builder"]
        builder = {**prior, **change}
        provider, model = builder["provider"], builder["model"]
        for text, size in ((provider, 80), (model, 160)):
            require(isinstance(text, str) and len(text) <= size and clean(text) == text and MASK not in text)
        byok = builder["mode"] == "byok"
        require(byok or builder["mode"] == "core_managed" and "api_key" not in change)
        if byok:
            require(provider in ai_keys.PROVIDERS and model.strip())
            require("api_key" in change or prior["configured"] and provider == prior["provider"])
        if "api_key" in change or not byok:
            key = builder.pop("api_key", None)
            if byok:
                require(isinstance(key, str) and key.isprintable() and key.strip() and len(key) <= 8192)
            if prior["configured"] and prior["provider"] != provider:
                vault.set_ai_key("intake:" + prior["provider"], None, uid)
            vault.set_ai_key("intake:" + provider, key.strip() if byok else None, uid)
        cfg["pr_builder"] = dict(builder, configured=byok)
    cfg["mode"] = "pr_only"
    return cfg


def multipart(content_type, raw):
    message = BytesParser(policy=policy.default).parsebytes(
        b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + raw)
    if not message.is_multipart():
        raise ValueError()
    fields, files = {}, []
    for part in message.iter_parts():
        data = part.get_payload(decode=True)
        if part.get_filename() is not None:
            files.append(dict(name=part.get_filename(), type=part.get_content_type(), _bytes=data))
        else:
            fields[part.get_param("name", header="content-disposition")] = data.decode()
    return dict(fields, attachments=files)


def uploads(items, feature, uid, lang):
    require(isinstance(items, list))
    if len(items) > 5:
        return failure(413, "attachment_limit", lang)
    files, blobs = [], {}
    for item in items:
        if isinstance(item, str):
            item = dict(url=item)
        require(isinstance(item, dict))
        name = first(item, "name filename")
        mime = first(item, "content_type mime_type type")
        url = first(item, "url")
        data = item.get("_bytes")
        encoded = next((item[k] for k in ("base64", "data_base64", "data") if k in item), None)
        if encoded is not None:
            require(isinstance(encoded, str))
            data = base64.b64decode(encoded, validate=True)
        require(data is None or isinstance(data, bytes))
        size = len(data) if data is not None else item.get("size", item.get("size_bytes", 0))
        require(type(size) is int and size >= 0)
        if size > 5 * 1024**2:
            return failure(413, "attachment_limit", lang)
        if url and not safe_url(url):
            return failure(400, "invalid_attachment", lang)
        key = ""
        if feature:
            uploaded = bool(data) and (mime == "image/png" and data.startswith(b"\x89PNG\r\n\x1a\n")
                                       or mime == "image/jpeg" and data.startswith(b"\xff\xd8\xff")
                                       or mime == "image/webp" and data.startswith(b"RIFF") and data[8:12] == b"WEBP"
                                       or mime == "application/pdf" and data.startswith(b"%PDF-"))
            linked = bool(url) and data is None
            if not uploaded and not linked:
                return failure(400, "invalid_attachment", lang)
            if uploaded:
                key = "intake/" + digest(uid) + "/" + secrets.token_hex(16)
                blobs[key] = data
        elif data is not None:
            return failure(400, "invalid_attachment", lang)
        files.append(dict(name=cut(clean(name), 160), content_type=cut(clean(mime), 64), size=size, key=key,
                          url=cut(clean(url), 2048)))
    return files, blobs


def attributes(record):
    values = record.get("attributes", {})
    if isinstance(values, dict):
        return values
    return {a["key"]: first(a.get("value", {}), "stringValue intValue doubleValue")
            or str(a.get("value", {}).get("boolValue", "")).lower() for a in values}


def records(body, telemetry):
    if telemetry:
        require(all(isinstance(body.get(name, []), list) for name in ("events", "resourceLogs", "resourceSpans")))
    if telemetry and ("resourceLogs" in body or "resourceSpans" in body):
        for group, children in (("Logs", "logRecords"), ("Spans", "spans")):
            for resource in body.get("resource" + group, []):
                shared = attributes(resource.get("resource", {}))
                for scope in resource.get("scope" + group, []):
                    for record in scope.get(children, []):
                        attrs = {**shared, **attributes(record)}
                        for event in record.get("events", []):
                            if event.get("name") == "exception":
                                attrs.update(attributes(event))
                                record = dict(record, error=True)
                        yield record, attrs, True
    else:
        for item in body.get("events", [body]) if telemetry else [body]:
            yield item, attributes(item), False


def module_for(path="", name=""):
    for mod in RULES["modules"]:
        if not path and name in (mod["name"], "core." + mod["name"] + ".v1"):
            return mod["name"]
        for route in mod["paths"] if path else []:
            parts, actual = route.split("/"), path.split("/")
            if len(parts) == len(actual) and all(x == y or x.startswith("{") and y for x, y in zip(parts, actual)):
                return mod["name"]
    return ""


def normalize(record, attrs, otlp, kind, cfg, uid, files):
    feature, telemetry = kind == "feature-requests", kind == "telemetry"

    def text(keys, size=256, fallback=""):
        return cut(clean(first(record, keys) or fallback), size)

    exception = record.get("exception", {})
    if not isinstance(exception, dict):
        exception = {}
    status = record.get("status")
    code = str(status.get("code")) if isinstance(status, dict) else ""
    status = number(first(record, "status_code http_status http_status_code status")
                    or first(attrs, "http.response.status_code http.status_code"))
    klass = text("exception_class exception_type error_type", 128, first(exception, "type") or first(attrs, "exception.type"))
    trace = text("stack_trace stackTrace stack", cfg["max_stack_bytes"],
                 first(exception, "stacktrace") or first(attrs, "exception.stacktrace"))
    path = text("route path url", fallback=first(attrs, "http.route url.path")).partition("?")[0]
    service = text("service service_name app", 128, first(attrs, "service.name"))
    repo = text("repo repository", 160)
    level = text("severity_hint severity level severityText", 32).lower()
    duration = number(first(record, "duration_ms latency_ms request_ms"))
    if otlp:
        start, end = (str(record.get(k, "")) for k in ("startTimeUnixNano", "endTimeUnixNano"))
        if len(start) > 6 and len(end) > 6:
            duration = max(0, number(end[:-6]) - number(start[:-6]))
    cpu = number(first(record, "cpu_time_ms cpu_ms"))
    slow = duration >= cfg["slow_request_ms"] or cpu >= cfg["cpu_time_ms"]
    error = (klass or trace or status >= 400 or code in ("2", "STATUS_CODE_ERROR") or "error" in record
             or number(record.get("severityNumber")) >= 17 or level in ("error", "fatal", "critical", "high") or slow)
    if telemetry and not error and (otlp or level or duration or cpu or status):
        return None
    description = text("description problem_statement problem", 4096)
    if feature and not description:
        description = text("title", 4096)
    nested = record.get("error") or record.get("body")
    message = first(nested, "message stringValue") if isinstance(nested, dict) else ""
    title = text("title message error body", 512, message or first(record, "name")
                 or first(attrs, "exception.message") or description)
    if not title and telemetry and error:
        title = f"{klass} HTTP {status} {path}"
    require(description if feature else title or klass)
    module = text("module spec_module target_module workflow", 128)
    route_module, explicit = module_for(path), module_for(name=module)
    conflict = bool(module and route_module and explicit != route_module)
    detail = dict(title=title, description=description, service=service, app=text("app", 128), repo=repo, module=module, attachments=files)
    missing = []
    if feature:
        expected = text("expected_behavior expected", 2048)
        criteria = text("acceptance_criteria criteria", 2048)
        missing = [k for k, v in (("problem", description), ("expected", expected),
                                   ("target", module or path), ("criteria", criteria)) if not v]
        weight = (4 - len(missing)) * 18 + 8 * (len(description) >= 40) + 5 * bool(files)
        detail.update(expected_behavior=expected, acceptance_criteria=criteria)
    else:
        repro = text("repro_steps steps_to_reproduce reproduction_steps", 2048)
        fatal = any(k in (klass + " " + title).lower() for k in ("oom", "outofmemory", "timeout", "unhandled", "crash"))
        critical = path.startswith(("/auth", "/billing", "/payments", "/api/tasks", "/oauth", "/sso"))
        weight = (25 if status >= 500 else 12 if status >= 400 else 5) + (22 if fatal else 12 if klass else 0)
        weight += 15 * critical + 8 * bool(trace) + 7 * bool(repro) + 8 * slow + 8 * (level in ("high", "critical", "fatal"))
        kept = {}
        for k, v in attrs.items():
            if (type(v) in (str, bool, int, float) and len(kept) < 24
                    and k not in ("user.id", "session.id", "enduser.id", "exception.stacktrace")):
                value = str(v).lower() if isinstance(v, bool) else str(v)
                kept[cut(clean(k), 80)] = MASK if SENSITIVE.search(k) else cut(clean(value), 256)
        logs = text("logs log", cfg["max_stack_bytes"])
        detail.update(stack_trace=trace, exception_class=klass, status_code=status, severity_hint=level,
                      repro_steps=repro, environment=text("environment env"), duration_ms=duration, cpu_time_ms=cpu,
                      attributes=kept, logs="\n".join(logs.split("\n")[:cfg["max_log_lines"]]))
    signature = [service, repo, "" if klass else path, str(status), description if feature else klass or title]
    queue = "feature" if feature else "bug"
    fingerprint = digest(compact([uid, [queue] + [s.strip().lower() for s in signature]]))
    user = first(record, "user_id userId") or first(attrs, "user.id enduser.id")
    session = first(record, "session_id sessionId") or first(attrs, "session.id")
    seen = record.get("occurrences") if telemetry else 1  # senders that group equal failures set this
    return dict(occurrences=max(1, min(1000, int(seen))) if type(seen) in (int, float) else 1,
                fingerprint=fingerprint, detail=detail, route=path, spec_module=route_module or explicit,
                conflict=conflict, weight=weight, missing=missing, user=user and digest(uid + "/" + user),
                session=session and digest(uid + "/" + session))


def score(row):
    event = row["event"]
    total = event["weight"]
    if row["feature"]:
        total += min(10, row["count"] - 1) + 15 * bool(row["spec_module"])
        total -= 20 * (event["conflict"] and row["spec_module"] == event["spec_module"])
    else:
        radius = sum(len(row[k]) for k in ("users", "sessions", "routes"))
        total += min(15, row["count"] * 3) + min(15, radius * 2) + 8 * bool(row["spec_module"])
    return min(100, max(0, total))


def view(row, uid, lang):
    event = row["event"]
    public = {k: row[k] for k in ("state", "task_id", "triage_task_id", "spec_module", "notes", "assignment",
                                  "first_seen", "last_seen", "guardrail_decision")}
    public.update(event["detail"], id=event["fingerprint"], fingerprint=event["fingerprint"], route=event["route"],
                  owner_user_id=uid, occurrences=row["count"], distinct_users=len(row["users"]),
                  distinct_sessions=len(row["sessions"]), distinct_routes=len(row["routes"]), score=score(row))
    if row["feature"]:
        missing = [t("intake_" + name, lang) for name in event["missing"] if name != "target" or not row["spec_module"]]
        public.update(demand_count=row["count"], whats_missing=t("intake_missing", lang) + " · " + ", ".join(missing)
                      if missing else "", spec_conflict=event["conflict"] and row["spec_module"] == event["spec_module"])
    else:
        public.update(severity=public["score"])
    return public


def sync(row, jobs):
    if not row["task_id"]:
        return
    job = jobs.get(row["task_id"], {})
    merge = job.get("merge_status")
    if merge == "merged":
        row["state"] = "merged"
    elif job.get("pr") and merge != "closed":
        row["state"] = "pr_opened"
    elif job.get("status") in ("waiting", "running", "needs_human"):
        row["state"] = "building"
    elif row["state"] in ("building", "pr_opened") and (merge == "closed" or job.get("status") in (
            "blocked", "stopped", "completed", "review")):
        row["state"] = "ready" if row["feature"] else "confirmed"


def decision(cfg, db, row, jobs, now, cutoff, manual, triage):
    if len(db["hits"]) > min(cfg["storm_threshold"], 999):  # a full window is always a storm
        return "storm_threshold"
    if triage:
        if cfg["ai_triage"] != "shortlist_only" or cfg["scoring_mode"] != "shortlist_ai" or score(row) < 60:
            return "not_shortlisted"
        if len(db["triage"]) >= cfg["ai_triage_daily_cap"]:
            return "ai_triage_daily_cap"
    else:
        if row["feature"]:
            if not manual or row["state"] not in ("approved_for_pr", "ready"):
                return "approval_required"
        elif sum(x > cutoff for x in row["times"]) < cfg["min_occurrences"]:
            return "min_occurrences"
        elif row["state"] not in ("confirmed", "triaged", "approved_for_pr"):
            return "state"
        opened = sum(r["state"] in ("building", "pr_opened") for r in db["rows"].values())
        if opened >= cfg["max_open_autofix_prs"]:
            return "max_open_autofix_prs"
    if sum(x > now - 3600000 for x in db["tasks"]) >= cfg["max_tasks_per_hour"]:
        return "max_tasks_per_hour"
    if len(db["tasks"]) >= cfg["max_tasks_per_day"]:
        return "max_tasks_per_day"
    if sum(j["status"] == "waiting" for j in jobs.values()) >= cfg["max_pending_queue_depth"]:
        return "max_pending_queue_depth"
    if row["last_task"] and row["last_task"] + cfg["fingerprint_cooldown_hours"] * 3600000 > now:
        return "fingerprint_cooldown_hours"
    return "submitted"


def listing(rows, feature, query, uid, lang):
    items = [view(r, uid, lang) for r in rows.values() if r["feature"] == feature]
    field = query.get("sort")
    if field not in ("state", "fingerprint", "demand_count") or field == "demand_count" and not feature:
        field = "score"
    exact = first(query, "severity score")
    selected = [item for item in items if all(item[k] == query.get(k, item[k]) for k in ("state", "fingerprint"))
                and item["score"] >= number(first(query, "min_score min_severity"))
                and item["occurrences"] >= number(query.get("demand_count"))
                and (not exact or exact == str(item["score"]))]
    return sorted(selected, key=lambda item: item[field], reverse=query.get("order") != "asc")


def route(state, vault, uid, caller, bearer, method, path, data, query, now, lang, submit):
    path = canonical(path)
    parts = path.removeprefix(BASE).split("/")
    kind = parts[0]
    reply = dict(ok=True, api_version="v1")
    db = state.setdefault("intake", {}).setdefault(uid, dict(rows={}, tasks=[], hits=[], triage=[]))
    cfg = {**DEFAULTS, **db.get("settings", {})}
    cfg["mode"] = "pr_only"
    if parts == ["settings"] and method in ("GET", "PUT"):
        if method == "PUT":
            cfg = db["settings"] = settings(cfg, data, vault, uid)
        return dict(reply, settings=cfg)
    if parts == ["simulate-error"] and method == "POST":
        if os.getenv("BLASTO_INTAKE_DEV") != "true" or not bearer or caller.user["core_role"] not in ("admin", "owner"):
            return failure(403, "forbidden", lang)
        data = dict(title=t("intake_synthetic", lang), status_code=500, exception_class="BlastoSimulation", route=path)
    elif kind not in ("bugs", "feature-requests") and not (parts in (["telemetry"], ["alerts"]) and method == "POST"):
        return failure(404, "not_found", lang)
    feature = kind == "feature-requests"
    rows = db["rows"]
    jobs = {k: j for k, j in state["queues"]["default"].items() if j.get("owner_user_id", "owner") == uid}
    for row in rows.values():
        sync(row, jobs)
    if method == "GET" and len(parts) == 1:
        return dict(reply, items=listing(rows, feature, query, uid, lang))
    now = int(now * 1000)
    cutoff = now - cfg["window_minutes"] * 60000
    for key in ("tasks", "triage", "hits"):
        db[key] = [x for x in db[key] if x > (cutoff if key == "hits" else now - DAY)]
    data = redact(data, vault.values(uid))
    manual = len(parts) > 1
    triage = method == "PATCH" and data.get("ai_triage") is True
    blobs = {}
    if manual:
        row = rows.get(parts[1])
        if (not row or row["feature"] != feature or not (method == "PATCH" and len(parts) == 2
                                                        or method == "POST" and parts[2:] == ["build-pr"])):
            return failure(404, "not_found", lang)
        if method == "PATCH":
            nxt = data.get("state", row["state"])
            require(nxt in RULES["features" if feature else "bugs"])
            if row["task_id"] and row["state"] in ("building", "pr_opened") and nxt != row["state"] and (
                    row["state"] == "building" and nxt != "pr_opened" or nxt not in ("pr_opened", "merged", "closed", "rejected")):
                return failure(409, "state", lang)
            if "spec_module" in data:
                mod = module_for(name=data["spec_module"])
                require(mod)
                row["spec_module"] = mod
            row["state"] = nxt
            for names, size in (("notes triage_notes", 2048), ("assignment assignee", 128)):
                if any(k in data for k in names.split()):
                    row[names.split()[0]] = cut(clean(first(data, names)), size)
        events = [row["event"]]
    elif method == "POST":
        attached = uploads(data.get("attachments", []), feature, uid, lang)
        if len(attached) == 3:
            return attached
        files, blobs = attached
        require(not files or kind in ("bugs", "feature-requests", "alerts"))
        batch = list(records(data, kind == "telemetry"))
        if len(batch) > 50:
            return failure(413, "batch_limit", lang)
        events = [e for record, attrs, otlp in batch if
                  (e := normalize(record, attrs, otlp, kind, cfg, uid, files))]
        fresh = {e["fingerprint"] for e in events} - rows.keys()
        depth = sum(r["state"] not in TERMINAL for r in rows.values())
        if fresh and (depth + len(fresh) > cfg["max_pending_queue_depth"] or len(rows) + len(fresh) > 500):
            return failure(429, "max_pending_queue_depth", lang)
    else:
        return failure(404, "not_found", lang)
    output = []
    for e in events:
        key = e["fingerprint"]
        if not manual:
            seen = e.pop("occurrences")
            db["hits"] = (db["hits"] + [now] * seen)[-1000:]
            row = rows.setdefault(key, dict(feature=feature, event=e, spec_module=e["spec_module"], state="new",
                                             first_seen=now, times=[], count=0, users=[], sessions=[], routes=[],
                                             notes="", assignment="", task_id="", triage_task_id="", last_task=0))
            if e["weight"] > row["event"]["weight"]:
                row.update(event=e, spec_module=e["spec_module"])
            for name in ("user", "session", "route"):
                values = row[name + "s"]
                if e[name] and len(values) < 128 and e[name] not in values:
                    values.append(e[name])
            row["count"] += seen
            row["last_seen"] = now
            row["times"] = ([x for x in row["times"] if x > cutoff] + [now] * seen)[-1000:]
            if feature and row["state"] in ("new", "scored", "needs_info"):
                row["state"] = "needs_info" if row["event"]["missing"] or row["event"]["conflict"] else "ready"
            if not feature and row["state"] == "new" and len(row["times"]) >= cfg["min_occurrences"]:
                row["state"] = "confirmed"
        if method != "PATCH" or triage:
            reason = decision(cfg, db, row, jobs, now, cutoff, manual, triage)
            row["guardrail_decision"] = reason
            if reason == "submitted":
                builder = cfg["pr_builder"]
                prompt = t("intake_triage" if triage else "intake_build", lang)
                prompt += "\n" + compact(row["event"]["detail"]) + "\n" + compact(row["event"]["route"])
                task_id = "intake-" + secrets.token_hex(16)
                body = dict(id=task_id, prompt=prompt, kind="research" if triage else "code")
                body.update({k: builder[k] for k in ("provider", "model") if builder[k]})
                submit(body)
                job = state["queues"]["default"][task_id]
                job.update(intake_id=key, pr_only=not triage, auto_merge=False, auto_deploy=False)
                if builder["configured"]:
                    job["intake_provider"] = builder["provider"]
                jobs[task_id] = job
                db["tasks"].append(now)
                row["last_task"] = now
                if triage:
                    db["triage"].append(now)
                    row["triage_task_id"] = task_id
                else:
                    row.update(state="building", task_id=task_id)
            elif manual:
                status, result, cookie = failure(409, reason, lang)
                return status, dict(result, item=view(row, uid, lang)), cookie
        output.append(view(row, uid, lang))
    if blobs:
        for file in output[0]["attachments"]:
            if file["key"] in blobs:
                dest = vault.path.parent / file["key"]
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with os.fdopen(os.open(dest, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
                    stream.write(blobs[file["key"]])
    return dict(reply, item=output[-1] if output else None, items=output)
