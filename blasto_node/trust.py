"""Tenant policy state. Mutate only under the fleet lock, alongside the live queues."""

import csv
import hashlib
import io
import json
import math
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path

from .i18n import t
from .redaction import scrub

REGISTRY = json.loads(Path(__file__).with_name("trust.json").read_text())
CAPABILITIES = REGISTRY["capabilities"]
TIERS = list(REGISTRY["actions"])
SCOPES = {a.replace(".", ":") for actions in REGISTRY["actions"].values() for a in actions}
CONTEXT = REGISTRY["context"]
METRICS = REGISTRY["metrics"]
COLUMNS = "id at tenant actor surface bot_id task_id action risk_tier decision inputs outputs undo".split()
STATUS = {"forbidden": 403, "carplay_forbidden": 403, "invalid_lease": 403, "not_found": 404,
          "approval_required": 409, "approval_invalid": 409, "paused": 409, "breaker_open": 409,
          "undo_unavailable": 409, "CONTEXT_LIMIT_EXCEEDED": 413, "cap_exceeded": 429}


class Reject(Exception):
    def __init__(self, code="invalid_request", **details):
        self.code, self.details = code, details

    def response(self, lang):
        return STATUS.get(self.code, 400), dict(ok=False, api_version="v1", code=self.code,
                                               error=t("trust_" + self.code, lang), **self.details), ""


def require(condition, code="invalid_request"):
    if not condition:
        raise Reject(code)


def connector_lease(state, token, command):
    """A lease bearer is a capability for one scoped connector operation, never an API login."""
    require(command and command["action"] != "data.delete", "invalid_lease")
    hashed = digest(token)
    for db in state.get("trust", {}).values():
        for lease in db.get("leases", []):
            if secrets.compare_digest(lease["digest"], hashed):
                for k, v in context(lease).items():
                    require(command.get(k, v) == v, "invalid_lease")
                    command[k] = v
                command["lease_token"] = token
                return lease["user"]
    raise Reject("invalid_lease")


def identifier(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}", value))
    return value


def context(data):
    # Existing job identifiers can exceed the limit for newly introduced scope IDs.
    result = {k: identifier(data[k]) for k in CONTEXT if k in data and k != "task_id"}
    if "task_id" in data:
        task = data["task_id"]
        require(isinstance(task, str) and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.:@-]*", task))
        result["task_id"] = task
    return result


def surface(*values):
    selected = [v.strip().lower() for v in values if isinstance(v, str) and v.strip()]
    if "carplay" in selected:
        return "carplay"
    return next((v for v in selected if v in REGISTRY["surfaces"]), "api")


def tier(action, requested=None):
    floor = next((k for k, actions in REGISTRY["actions"].items() if action in actions), "high_risk")
    require(requested is None or requested in TIERS)
    return TIERS[max(TIERS.index(floor), TIERS.index(requested or floor))]


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def uid():
    return secrets.token_hex(16)


def find(rows, key):
    return next((r for r in rows if r["id"] == key), None)


def scale(key):
    return 1000000 if key == "spend_usd" else 1


def metrics(data):
    require(isinstance(data, dict) and not data.keys() - set(METRICS))
    for key, value in data.items():
        require(type(value) in (int, float) and 0 <= value <= (2**53 - 1) / scale(key))
        require(round(value * scale(key)) / scale(key) == value)
    return data


def matches(stop, item):
    scope = stop["scope"]
    return scope in ("tenant", "user", "global") or item.get(scope + "_id") == stop["scope_id"]


def control(path, method, data, params):
    """Map a concrete Core route to a server action, binding every effective argument."""
    action = next((a for m, p, a in REGISTRY["routes"] if method in m.split("|")
                   and re.fullmatch("/api/" + p, path)), None)
    if not action:
        return None
    require("lease_token" not in params, "invalid_lease")
    require(not ("project" in params and "project" in data and params["project"] != data["project"]))
    if method != "GET":
        require(all(k not in params or params[k] == data.get(k) for k in CONTEXT))
    args = params | data
    meta = {*CONTEXT, "risk_tier", "approval_id", "lease_token", "surface", "usage"}
    payload = {k: v for k, v in args.items() if k not in meta}
    return {k: v for k, v in args.items() if k in meta} | dict(
        action=action, payload=dict(method=method, path=path, body=payload))


class Trust:
    def __init__(self, state, user, now, origin="api", clean=scrub):
        self.state, self.user, self.now, self.surface = state, user, now, origin
        self.clean = clean
        self.at = datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self.db = state.get("trust", {}).get("u:" + user, {})

    def rows(self, name):
        return self.db.get(name, [])

    def append(self, name, row):
        self.state.setdefault("trust", {})["u:" + self.user] = self.db
        self.db.setdefault(name, []).append(row)
        return row

    def audit(self, action, decision, ctx, inputs=None, outputs=None, risk="write_reversible", undo=None):
        row = dict(id=uid(), at=self.at, actor=self.user, tenant=self.user, surface=self.surface,
                   action=action, risk_tier=risk, decision=decision, inputs=inputs, outputs=outputs, **context(ctx))
        if undo:
            row["undo"] = undo
        return self.append("audit", self.clean(row))["id"]

    def paused(self, ctx):
        return bool(self.state.get("trust_global")) or any(matches(s, ctx) for s in self.rows("stops"))

    def stopped_at(self):
        """When everything of this user was stopped last. It stays known after the stop has ended."""
        return max(self.state.get("trust_stopped_at", 0), self.db.get("stopped_at", 0))

    def usage(self, ctx, delta=None, record=False, *, observed=False):
        change = metrics(delta if delta is not None else {})
        headroom, alerts, updates = [], [], []
        frozen = exceeded = False
        for scope in ("tenant", "user", "bot"):
            if scope == "bot" and not ctx.get("bot_id"):
                continue
            key = scope + (":" + ctx["bot_id"] if scope == "bot" else "")
            policy = find(self.rows("policies"), key) or {}
            for period, date in (("daily", self.at[:10]), ("monthly", self.at[:7])):
                bucket = key + "/" + period
                old = self.db.get("counts", {}).get(bucket, {})
                counts = old.get("counts", {}) if old.get("date") == date else {}
                new = {}
                for metric in METRICS:
                    factor = scale(metric)
                    used = counts.get(metric, 0)
                    amount = used + round(change.get(metric, 0) * factor)
                    require(amount <= 2**53 - 1)
                    new[metric] = amount
                    limit = policy.get(period, {}).get(metric)
                    row = dict(scope=scope, period=period, date=date, metric=metric, used=used / factor,
                               limit=limit, remaining=None)
                    if scope == "bot":
                        row["bot_id"] = ctx["bot_id"]
                    if limit is not None:
                        ceiling = round(limit * factor)
                        row["remaining"] = max(0, ceiling - used) / factor
                        frozen |= used >= ceiling
                        exceeded |= amount > ceiling
                        for threshold in (75, 90):
                            if used * 100 >= ceiling * threshold:
                                alerts.append(row | {"threshold": threshold})
                    headroom.append(row)
                updates.append((bucket, dict(date=date, counts=new)))
        if delta is not None and (frozen or exceeded) and not observed:
            raise Reject("cap_exceeded", headroom=headroom, alerts=alerts, frozen=frozen)
        if record:
            self.state.setdefault("trust", {})["u:" + self.user] = self.db
            self.db.setdefault("counts", {}).update(updates)
            return self.usage(ctx)
        return dict(headroom=headroom, alerts=alerts, frozen=frozen)

    def reserve_run(self, job, action, inputs):
        require(not self.paused(job), "paused")
        usage = {"tool_calls": 1}
        # Unpriced providers must not silently bypass a configured money or token cap.
        for row in self.usage(job)["headroom"]:
            metric = row["metric"]
            if metric in ("tokens", "spend_usd") and row["limit"] is not None:
                bound = os.getenv("BLASTO_AI_MAX_" + metric.upper())
                if not bound or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", bound) or float(bound) <= 0:
                    raise Reject("cap_exceeded", metric=metric)
                usage[metric] = float(bound)
        self.usage(job, usage, True)
        self.audit(action, "allow", job, inputs, usage, tier(action))
        return usage

    def model_result(self, job, reserved, usage, message):
        extra = {}
        for key, field in (("tokens", "total_tokens"), ("spend_usd", "spend_usd")):
            value = usage.get(field) if isinstance(usage, dict) else None
            if type(value) in (int, float) and 0 < value < 10**9:
                units = round(value * scale(key)) - round(reserved.get(key, 0) * scale(key))
                if units > 0:
                    extra[key] = units / scale(key)
        if extra:
            self.usage(job, extra, True, observed=True)
        self.audit("model.infer", "completed", job, outputs=dict(message=message, additional_usage=extra), risk="read")

    def finish_run(self, job, data):
        self.audit("jobs.run", job["status"], job, outputs={k: data[k] for k in
                   ("report", "patch", "error", "model", "provider", "duration_s") if k in data})

    def report_tools(self, job, events, previous=()):
        """Heartbeats and completions carry overlapping windows of the same stream."""
        if not isinstance(events, (list, tuple)):
            return False
        overlap = min(len(previous), len(events))
        while overlap and previous[-overlap:] != events[:overlap]:
            overlap -= 1
        calls = [event for event in events[overlap:]
                 if isinstance(event, dict) and event.get("type") == "tool_call"]
        if not calls:
            return False
        for event in calls:
            self.audit("tool.call", "reported", job, event, risk="high_risk")
        return self.usage(job, {"tool_calls": len(calls)}, True, observed=True)["frozen"]

    def lease(self, data, ctx, scopes):
        token = data.get("lease_token")
        require(isinstance(token, str) and token, "invalid_lease")
        lease = next((r for r in self.rows("leases") if secrets.compare_digest(r["digest"], digest(token))), None)
        require(lease and not lease["revoked"] and lease["expires_at"] > self.now and
                context(lease) == ctx and set(scopes) <= set(lease["scopes"]), "invalid_lease")
        require(not self.paused(ctx), "paused")
        return lease

    def action(self, data, mode, *, direct=False):
        ctx, action = context(data), identifier(data.get("action"))
        risk = tier(action, data.get("risk_tier"))
        payload = data.get("payload", {})
        require(isinstance(payload, dict))
        delta = dict(metrics(data.get("usage", {})))
        delta["tool_calls"] = max(0 if action == "jobs.submit" else 1, delta.get("tool_calls", 0))
        external = risk == "high_risk" or action in ("calendar.write", "tasks.write", "email.draft")
        if external:
            delta["outbound_actions"] = max(1, delta.get("outbound_actions", 0))
        binding = digest(json.dumps([action, risk, ctx, payload, data.get("usage", {})], sort_keys=True, allow_nan=False))
        preview = self.clean(payload)
        if action in ("browser.action", "remote.input") and isinstance(preview.get("body"), dict):
            for key in ("text", "value", "key", "keys"):
                if key in preview["body"]:
                    preview["body"][key] = "[REDACTED]"
        result = dict(action=action, risk_tier=risk, decision="allow", preview=preview,
                      side_effects=["external_action"] if external else [] if risk == "read" else ["write"],
                      headroom=self.usage(ctx)["headroom"])
        commit = mode == "commit"
        try:
            require(not self.paused(ctx), "paused")
            if action in ("model.infer", "jobs.run"):
                for row in result["headroom"]:
                    key = row["metric"]
                    if key in ("tokens", "spend_usd") and row["limit"] is not None and not delta.get(key):
                        raise Reject("cap_exceeded", metric=key)
            self.usage(ctx, delta)
            if data.get("lease_token") is not None or (commit and "bot_id" in ctx and not direct):
                lease = self.lease(data, ctx, [action.replace(".", ":")])
                self.surface = surface(self.surface, lease["surface"])
            approval = find(self.rows("approvals"), data.get("approval_id"))
            if data.get("approval_id") is not None:
                require(approval and approval["status"] == "approved" and approval["binding"] == binding,
                        "approval_invalid")
                self.surface = surface(self.surface, approval["surface"], approval["decision_surface"])
            if risk == "high_risk":
                if self.surface == "carplay":
                    require(action in REGISTRY["spoken_carplay"] and
                            (not approval or approval["spoken_confirmation"]), "carplay_forbidden")
                # Once a tenant uses the queue for an action, removing metadata or
                # changing an argument cannot opt that action back into inline approval.
                direct = (direct and commit and self.surface != "carplay" and
                          action in REGISTRY["actions"]["high_risk"] and not any(
                              r["action"] == action and not r.get("direct_consent") for r in self.rows("approvals")))
                if direct and not approval:
                    approval = self.append("approvals", dict(
                        id=uid(), user=self.user, actor=self.user, action=action, risk_tier=risk, status="approved",
                        surface=self.surface, decision_surface=self.surface, created_at=self.at, decided_at=self.at,
                        binding=binding, preview=preview, direct_consent=True, spoken_confirmation=False, **ctx))
                    self.audit(action, "approved", ctx, dict(approval_id=approval["id"]), public(approval), risk)
                if not approval:
                    result.update(decision="approval_required", code="approval_required")
                    if mode != "dry-run":
                        approval = self.append("approvals", dict(
                            id=uid(), user=self.user, action=action, risk_tier=risk, status="pending",
                            surface=self.surface, created_at=self.at, binding=binding, preview=preview, **ctx))
                        result["approval"] = public(approval)
                    if commit:
                        raise Reject("approval_required", approval=result["approval"])
            if commit:
                self.usage(ctx, delta, True)
                if approval:
                    approval["status"] = "consumed"
                    result["approval"] = public(approval)
        except Reject as error:
            result.update(decision="deny", code=error.code)
            if mode != "dry-run":
                self.audit(action, error.code, ctx, preview, {"code": error.code}, risk)
                raise
        if mode != "dry-run":
            result["audit_id"] = self.audit(action, result["decision"], ctx, preview,
                dict(usage=delta, approval_id=approval["id"] if approval else None, committed=commit,
                     direct_consent=direct and risk == "high_risk"), risk)
        return result

    def gate(self, data, *, session_bot=None):
        # Existing authenticated interactive commands are explicit direct consent.
        # Automated commands and restricted surfaces always take the full approval path.
        direct = self.surface == "api" and not any(
            k in data for k in ("bot_id", "store_id", "org_id", "surface", "usage", "lease_token", "approval_id", "risk_tier"))
        if session_bot:
            require(data.get("bot_id", session_bot) == session_bot, "invalid_lease")
            data = dict(data, bot_id=session_bot)
        if data["action"] == "jobs.submit":
            for task in data["payload"]["body"].get("tasks", []):
                require(isinstance(task, dict) and not set(task).intersection(
                    ("bot_id", "store_id", "org_id", "lease_token", "risk_tier", "approval_id")))
        if data["action"] == "jobs.submit" and "bot_id" in data:
            body = data["payload"]["body"]
            require("tasks" not in body and body.get("id") == data.get("task_id"), "invalid_lease")
        return self.action(data, "commit", direct=direct)

    def queued(self, project, jobs, data):
        revision = uid()
        for job in jobs:
            job["submission_id"] = revision
        task_ids = [job["task_id"] for job in jobs]
        risk = tier("jobs.submit", data.get("risk_tier"))
        hook = dict(kind="cancel_queued", project=project, task_ids=task_ids, revision=revision)
        self.audit("jobs.submit", "queued", data, outputs=dict(task_ids=task_ids), risk=risk,
                   undo=hook if risk == "write_reversible" else None)

    def pause(self, stop):
        drained = dict(jobs=0, approvals=0, leases=0)
        global_stop = stop["scope"] == "global"
        if global_stop:
            self.state["trust_stopped_at"] = self.now
        elif stop["scope"] != "bot":
            self.db["stopped_at"] = self.now
        if global_stop:
            self.state["trust_global"] = stop
        elif not find(self.rows("stops"), stop["id"]):
            self.append("stops", stop)
        for key, db in self.state.get("trust", {}).items():
            if not global_stop and key != "u:" + self.user:
                continue
            for row in db.get("approvals", []):
                if matches(stop, row) and row["status"] in ("pending", "approved"):
                    row["status"] = "cancelled"
                    drained["approvals"] += 1
            for row in db.get("leases", []):
                if matches(stop, row) and not row["revoked"] and row["expires_at"] > self.now:
                    row["revoked"] = True
                    drained["leases"] += 1
        for queue in self.state.get("queues", {"default": self.state.get("jobs", {})}).values():
            for job in queue.values():
                if not global_stop and job.get("owner_user_id", "owner") != self.user:
                    continue
                if matches(stop, job) and job["status"] in ("waiting", "running", "needs_human"):
                    for field in ("lease_id", "lease_expires_at", "node_id", "lost_lease"):
                        job.pop(field, None)
                    job.update(status="stopped")
                    drained["jobs"] += 1
        self.audit("kill.pause", "paused", {}, stop, drained)
        return dict(stop=stop, drained=drained)

    def undo(self, key, reason):
        row = find(self.rows("audit"), key)
        require(row, "not_found")
        require(row["risk_tier"] == "write_reversible" and row.get("undo"), "undo_unavailable")
        previous = next((r for r in self.rows("audit") if r["action"] == "audit.undo"
                         and r["inputs"].get("audit_id") == key and r["decision"] == "undone"), None)
        if previous:
            return dict(undone=True, audit_id=previous["id"])
        hook = row["undo"]
        if hook["kind"] == "revoke_lease":
            find(self.rows("leases"), hook["id"])["revoked"] = True
        elif hook["kind"] == "cancel_queued":
            queue = self.state.get("queues", {}).get(hook["project"], {})
            jobs = [queue.get(k) for k in hook["task_ids"]]
            require(all(j and j.get("owner_user_id", "owner") == self.user and j["status"] == "waiting"
                        and j.get("submission_id") == hook["revision"] for j in jobs), "undo_unavailable")
            for job in jobs:
                job["status"] = "stopped"
        elif hook["kind"] == "restore_caps":
            policy = find(self.rows("policies"), hook["id"])
            require(policy and policy["revision"] == hook["revision"], "undo_unavailable")
            self.rows("policies").remove(policy)
            if hook["previous"]:
                self.append("policies", hook["previous"])
        else:
            raise Reject("undo_unavailable")
        event = self.audit("audit.undo", "undone", row, dict(audit_id=key, reason=reason))
        return dict(undone=True, audit_id=event)

    def query(self, data):
        limit = str(data.get("limit", "100"))
        require(re.fullmatch("[0-9]{1,4}", limit) and 1 <= int(limit) <= 1000)
        filters = {"actor": "actor", "bot": "bot_id", "tenant": "tenant", "action": "action",
                   "surface": "surface", "risk_tier": "risk_tier"}
        def stamp(value):
            try:
                dt = datetime.fromisoformat(value)
                return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()
            except (ValueError, OverflowError):
                raise Reject() from None
        start = stamp(data["from"]) if "from" in data else -math.inf
        end = stamp(data["to"]) if "to" in data else math.inf
        q = data.get("q", "").lower()
        rows = []
        for row in reversed(self.rows("audit")):
            if any(data.get(k) and data[k] != row.get(v) for k, v in filters.items()):
                continue
            if start <= stamp(row["at"]) <= end and q in json.dumps(row, ensure_ascii=False).lower():
                rows.append(row)
                if len(rows) == int(limit):
                    break
        return rows

    def route(self, method, path, data):
        ctx = context(data)
        if self.surface == "carplay" and method != "GET":
            require(path in ("/api/trust/evaluate", "/api/trust/dry-run", "/api/trust/actions/commit",
                             "/api/trust/kill-switch/pause", "/api/trust/redact", "/api/trust/usage/check")
                    or re.fullmatch("/api/trust/approvals/[^/]+/(approve|deny)", path), "carplay_forbidden")
        reason = data.get("reason", "")
        require(isinstance(reason, str) and len(reason) <= 1000)
        reason = self.clean(reason.strip())
        route = method + " " + path.removeprefix("/api/trust/")
        if route in ("POST evaluate", "POST dry-run", "POST actions/commit"):
            return self.action(data, {"POST evaluate": "evaluate", "POST dry-run": "dry-run",
                                      "POST actions/commit": "commit"}[route])
        if route == "POST redact":
            require("value" in data)
            return dict(value=self.clean(data["value"]))
        if route == "GET approvals":
            filters = {"status": "status", "bot": "bot_id", "user": "user", "risk_tier": "risk_tier"}
            return dict(approvals=[public(a) for a in reversed(self.rows("approvals"))
                                   if all(not data.get(k) or a.get(v) == data[k] for k, v in filters.items())])
        if match := re.fullmatch(r"POST approvals/([^/]+)/(approve|deny)", route):
            row = find(self.rows("approvals"), match[1])
            require(row, "not_found")
            require(row["status"] == "pending", "approval_invalid")
            spoken = data.get("spoken_confirmation", False)
            require(type(spoken) is bool)
            if match[2] == "approve":
                require(not self.paused(row), "paused")
                if surface(row["surface"], self.surface) == "carplay" and not (
                        spoken and row["action"] in REGISTRY["spoken_carplay"]):
                    self.audit(row["action"], "carplay_forbidden", row, dict(approval_id=row["id"]), risk=row["risk_tier"])
                    raise Reject("carplay_forbidden")
            row.update(status="approved" if match[2] == "approve" else "denied",
                       actor=self.user, decision_surface=self.surface, reason=reason,
                       spoken_confirmation=spoken, decided_at=self.at)
            self.audit(row["action"], row["status"], row, dict(approval_id=row["id"]), public(row), row["risk_tier"])
            return dict(approval=public(row))
        if route == "GET caps":
            return dict(policies=self.rows("policies"))
        if route == "PUT caps":
            scope = data.get("scope")
            require(scope in ("bot", "user", "tenant"))
            policy = dict(id=scope, scope=scope, daily=metrics(data.get("daily", {})),
                          monthly=metrics(data.get("monthly", {})), revision=uid())
            if scope == "bot":
                bot = identifier(ctx.get("bot_id"))
                policy.update(id="bot:" + bot, bot_id=bot)
            old = find(self.rows("policies"), policy["id"])
            if old:
                self.rows("policies").remove(old)
            self.append("policies", policy)
            hook = dict(kind="restore_caps", id=policy["id"], revision=policy["revision"], previous=old)
            return dict(policy=policy, audit_id=self.audit("caps.update", "allow", ctx, policy, undo=hook))
        if route == "GET usage":
            return self.usage(ctx)
        if route in ("POST usage/check", "POST usage/record"):
            require(not self.paused(ctx), "paused")
            record = route.endswith("record")
            result = self.usage(ctx, metrics(data.get("usage")), record)
            if record:
                self.audit("usage.record", "allow", ctx, data["usage"], dict(frozen=result["frozen"]))
            return result
        if route in ("GET audit", "GET audit/export"):
            require(data.get("format", "json") in ("json", "csv"))
            rows = self.query(data)
            if route.endswith("export") and data.get("format") == "csv":
                out = io.StringIO()
                writer = csv.writer(out)
                writer.writerow(COLUMNS)
                for row in rows:
                    writer.writerow(csv_cell(row.get(col, "")) for col in COLUMNS)
                return out.getvalue()
            return dict(entries=rows)
        if match := re.fullmatch("POST audit/([^/]+)/undo", route):
            return self.undo(match[1], reason)
        if route in ("POST leases", "POST leases/verify"):
            scopes = data.get("scopes")
            require(isinstance(scopes, list) and scopes and all(isinstance(k, str) and k in SCOPES for k in scopes))
            require("bot_id" in ctx and "task_id" in ctx)
            if route.endswith("verify"):
                return dict(valid=True, lease=public(self.lease(data, ctx, scopes)))
            require(not self.paused(ctx), "paused")
            ttl = data.get("ttl_seconds", 300)
            require(type(ttl) is int and 1 <= ttl <= 900)
            token = "bt_" + secrets.token_hex(32)
            lease = self.append("leases", dict(id=uid(), user=self.user, digest=digest(token), scopes=scopes,
                        surface=self.surface, expires_at=self.now + ttl, revoked=False, **ctx))
            hook = dict(kind="revoke_lease", id=lease["id"])
            event = self.audit("leases.issue", "allow", ctx, public(lease), undo=hook)
            return dict(lease=public(lease), lease_token=token, audit_id=event)
        if match := re.fullmatch("POST leases/([^/]+)/revoke", route):
            lease = find(self.rows("leases"), match[1])
            require(lease, "not_found")
            lease["revoked"] = True
            self.audit("leases.revoke", "revoked", lease, dict(id=lease["id"], reason=reason))
            return dict(lease=public(lease))
        if route == "GET kill-switch":
            stops = list(self.rows("stops"))
            if self.state.get("trust_global"):
                stops.append(dict(scope="global", id="global", scope_id="global"))
            return dict(stops=stops, paused=bool(stops))
        if route in ("POST kill-switch/pause", "POST kill-switch/resume"):
            scope = data.get("scope")
            require(scope in ("bot", "user", "store", "org", "global", "tenant"))
            require(scope != "global" or self.user == "owner", "forbidden")
            if scope in ("user", "tenant", "global"):
                target = "global" if scope == "global" else self.user
                require(data.get("scope_id", target) == target, "forbidden")
                key = scope
            else:
                target = identifier(data.get("scope_id", ctx.get(scope + "_id")))
                key = scope + ":" + target
            if route.endswith("pause"):
                return self.pause(dict(id=key, scope=scope, scope_id=target, actor=self.user, reason=reason, at=self.at))
            require(reason)
            if scope == "bot":
                require(not any(r["bot_id"] == target and r["open"] for r in self.rows("rules")), "breaker_open")
            if scope == "global":
                self.state.pop("trust_global", None)
            elif stop := find(self.rows("stops"), key):
                self.rows("stops").remove(stop)
            self.audit("kill.resume", "resumed", ctx, dict(id=key, reason=reason))
            return dict(resumed=True)
        if route == "GET breakers":
            return dict(rules=[public(r) for r in self.rows("rules")], alerts=self.rows("alerts"))
        if route in ("PUT breakers", "POST breakers/signals"):
            bot, service = identifier(ctx.get("bot_id")), identifier(data.get("service"))
            signal = data.get("signal")
            require(signal in ("error", "invariant"))
            rule = next((r for r in self.rows("rules") if r["bot_id"] == bot and r["service"] == service
                         and r["signal"] == signal), None)
            if route == "PUT breakers":
                threshold, window = data.get("threshold"), data.get("window_seconds", 60)
                require(type(threshold) is int and 1 <= threshold <= 10000 and type(window) is int and 1 <= window <= 86400)
                if not rule:
                    rule = self.append("rules", dict(id=uid(), bot_id=bot, service=service, signal=signal, open=False))
                require(not rule["open"], "breaker_open")
                rule.update(threshold=threshold, window_seconds=window, hits=[])
                self.audit("breaker.configure", "allow", ctx, public(rule))
                return dict(rule=public(rule))
            require(rule, "not_found")
            require(data.get("source") in ("pulse", "vibe"))
            count = 1 if data.get("count") is None else data["count"]  # senders that group equal failures set this
            require(type(count) is int and 1 <= count <= 1000)
            tripped = False
            if not rule["open"]:
                rule["hits"] = [v for v in rule["hits"] if v > self.now - rule["window_seconds"]] + [self.now] * count
                if len(rule["hits"]) >= rule["threshold"]:
                    tripped = rule["open"] = True
                    self.append("alerts", dict(id=uid(), at=self.at, source=data["source"], rule_id=rule["id"],
                                               bot_id=bot, service=service, signal=signal))
                    self.pause(dict(id="bot:" + bot, scope="bot", scope_id=bot, actor=self.user,
                                    reason="breaker_open", at=self.at))
            self.audit("breaker.signal", "open" if rule["open"] else "closed", ctx, public(rule))
            return dict(rule=public(rule), tripped=tripped)
        if match := re.fullmatch("POST breakers/([^/]+)/reset", route):
            rule = find(self.rows("rules"), match[1])
            require(rule, "not_found")
            require(reason)
            rule.update(open=False, hits=[])
            self.audit("breaker.reset", "closed", rule, dict(id=rule["id"], reason=reason))
            return dict(rule=public(rule))
        raise Reject("not_found")


def public(row):
    return {k: v for k, v in row.items() if k not in ("digest", "binding", "hits")}


def csv_cell(value):
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return "'" + text if re.match(r"\s*[=+@-]", text) else text
