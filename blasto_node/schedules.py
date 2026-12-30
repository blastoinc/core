"""Core schedule records. All mutations, including submission, run under the fleet lock."""

import calendar
import re
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .models import Task
from .rbac import has_permission
from .tenants import migrated_pick
from .trust import Reject, require

BASE = "/api/v1/schedules"
SOURCE_FIELDS = ("bot_id", "conversation_id", "vibe_project_id", "workspace_id", "repo")
OPTIONS = ("labels", "risk_tier", "usage", "org_id", "store_id")
MIN_MINUTES, MAX_MINUTES = 5, 525600
MAX_RUNS = 100000
INSTANT = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,3})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})"


def stamp(now):
    return datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def next_run(trigger, now, since=None):
    if trigger["kind"] == "interval":
        # Count from the last deadline, so a late check does not shift the ones after it.
        step = max(trigger.get("every_minutes") or trigger["every_seconds"] / 60, MIN_MINUTES) * 60
        since = now if since is None else since
        return stamp(since + (max(0, (now - since) // step) + 1) * step)
    zone = ZoneInfo(trigger["timezone"])
    hour, minute = map(int, trigger["time"].split(":"))
    local = datetime.fromtimestamp(now, zone)
    wall = local.replace(hour=hour, minute=minute, second=0, microsecond=0, fold=0)
    # Round-trip to skip missing times. A repeated wall clock fires only on its first fold.
    while (wall.timestamp() <= now or datetime.fromtimestamp(wall.timestamp(), zone) != wall
           or not on_day(trigger, wall)):
        wall += timedelta(days=1)
    return stamp(wall.timestamp())


def on_day(trigger, day):
    if trigger["kind"] == "weekly":
        return day.isoweekday() % 7 in trigger.get("weekdays", [trigger["weekday"]])
    if trigger["kind"] == "monthly":
        # A shorter month runs on its last day.
        return day.day == min(trigger["day"], calendar.monthrange(day.year, day.month)[1])
    return True


def instant(value):
    require(isinstance(value, str) and re.fullmatch(INSTANT, value))
    return stamp(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def continues(record, following):
    """Whether the next deadline is inside the end date and the number of runs."""
    ends, limit = record.get("ends_at"), record.get("max_runs")
    return not (ends and following > ends) and not (limit and record.get("run_count", 0) >= limit)


def text(value):
    require(isinstance(value, str) and value.strip())
    return value.strip()


def normalize(value):
    require(isinstance(value, dict))
    kind = value.get("kind")
    if kind == "interval":
        minutes, seconds = value.get("every_minutes"), value.get("every_seconds")
        require((minutes is None) != (seconds is None))
        if minutes is None:
            require(type(seconds) is int and seconds % 60 == 0)
            minutes = seconds // 60
        require(type(minutes) is int and MIN_MINUTES <= minutes <= MAX_MINUTES)
        return dict(kind=kind, every_minutes=minutes)
    require(kind in ("daily", "weekly", "monthly"))
    clock, zone = text(value.get("time")), text(value.get("timezone", "UTC"))
    require(re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", clock))
    require(re.fullmatch(r"[A-Za-z][A-Za-z0-9_+./-]*", zone) and not zone.startswith(("posix/", "right/")))
    ZoneInfo(zone)
    result = dict(kind=kind, time=clock, timezone=zone)
    if kind == "weekly" and "weekdays" in value:
        days = value["weekdays"]
        require(isinstance(days, list) and days and all(type(day) is int and 0 <= day <= 6 for day in days))
        require(len(set(days)) == len(days))
        # Clients that know a single weekday show the first one.
        result.update(weekday=min(days), weekdays=sorted(days))
    elif kind == "weekly":
        result["weekday"] = value.get("weekday", 1)
        require(type(result["weekday"]) is int and 0 <= result["weekday"] <= 6)
    elif kind == "monthly":
        result["day"] = value.get("day", 1)
        require(type(result["day"]) is int and 1 <= result["day"] <= 31)
    return result


def limits(fields):
    ends, limit = fields.get("ends_at"), fields.get("max_runs")
    require(limit is None or type(limit) is int and 1 <= limit <= MAX_RUNS)
    return dict(ends_at=None if ends is None else instant(ends), max_runs=limit)


def source(value):
    require(isinstance(value, dict) and isinstance(value.get("metadata", {}), dict))
    result = {"kind": text(value.get("kind", "core"))}
    result.update({key: text(value[key]) for key in SOURCE_FIELDS if key in value})
    if "metadata" in value:
        result["metadata"] = value["metadata"]
    return result


def task(value):
    if isinstance(value, str):
        value = {"prompt": value}
    require(isinstance(value, dict))
    item = {k: v for k, v in value.items() if k not in ("id", "owner_user_id", "spec", "spec_url")}
    item["prompt"] = text(value.get("prompt", value.get("spec", value.get("spec_url"))))
    for key in ("labels", "tags"):
        require(isinstance(item.get(key, []), list) and all(isinstance(s, str) for s in item.get(key, [])))
    Task(id=str(uuid4()), **{k: v for k, v in item.items() if k not in OPTIONS})
    return item


def submission(record, job_id):
    fields = record["task"].copy()
    options = {k: fields.pop(k) for k in OPTIONS if k in fields}
    return dict(project=record["project"], tasks=[dict(fields, id=job_id)], surface="api", **options)


def fire(state, record, now, manual, submit):
    if not manual:
        if record["status"] != "active" or not record["next_run_at"] or record["next_run_at"] > stamp(now):
            return
        due = datetime.fromisoformat(record["next_run_at"].replace("Z", "+00:00")).timestamp()
        following = next_run(record["trigger"], now, due)
        # A short interval must not pile up work behind a slow or missing worker.
        busy = record["trigger"]["kind"] == "interval" and any(
            job.get("schedule_id") == record["id"] and job["status"] in ("waiting", "running")
            for job in state["queues"][record["project"]].values())
        if not busy:
            record["run_count"] = record.get("run_count", 0) + 1
        record["next_run_at"] = following
        if not continues(record, following):
            record.update(status="paused", next_run_at=None, ended_at=stamp(now))
        if busy:
            return
    key, job_id = record["id"], str(uuid4())
    run = dict(run_id=str(uuid4()), schedule_id=key, started_at=stamp(now),
               triggered_by="manual" if manual else "schedule", job_id=None, status="failed")
    try:
        submit(record, submission(record, job_id))
        job = state["queues"][record["project"]][job_id]
        job.update(schedule_id=key, schedule_run_id=run["run_id"], source_context=record["source"])
        run.update(job_id=job_id, status="submitted")
    except Reject as error:
        run["error"] = error.code
    except Exception as error:
        if error.__class__.__name__ == "FreeLimit":
            run["error"] = "FREE_PREMIUM_LIMIT"
        elif isinstance(error, (ValueError, KeyError, TypeError, AttributeError, OverflowError)):
            run["error"] = "invalid_request"
        else:
            raise
    if run["status"] == "failed":
        state["queues"][record["project"]].pop(job_id, None)
    record["last_run"] = run
    history = state.setdefault("schedule_runs", {}).setdefault(key, [])
    history.insert(0, run)
    del history[100:]
    return run


def route(state, caller, current, method, path, params, data, now, submit):
    records = state.setdefault("schedules", {})
    write = method != "GET"

    def permitted(project):
        return has_permission(caller.user, "project:write" if write else "project:read", project)

    def visible(record):
        project = record["project"]
        if not permitted(project):
            return False
        if record["owner_user_id"] == current:
            return True
        share = state.get("project_shares", {}).get(project, {}).get(current)
        role = share.get("role") if share else None
        if not role and current == caller.user["id"]:
            role = caller.user["projects"].get(project)
        return bool(role and (not write or role != "viewer"))

    def matches(record):
        fields = dict(record["source"], source_kind=record["source"]["kind"],
                      project=record["project"], status=record["status"])
        return all(params[k] == fields.get(k) for k in
                   ("project", "source_kind", "bot_id", "conversation_id", "vibe_project_id", "status") if k in params)

    def migrated(record):
        return dict(record, task=migrated_pick(state, record["owner_user_id"], record["task"]))

    ok = dict(ok=True, api_version="v1")
    if path == BASE and not write:
        return dict(ok, schedules=[migrated(r) for r in records.values() if visible(r) and matches(r)])
    creating = path == BASE and method == "POST"
    key, _, action = path[len(BASE) + 1:].partition("/")
    record = records.get(key)
    if not creating:
        require(record and visible(record), "not_found")
    if not write and action == "runs":
        return dict(ok, runs=state.get("schedule_runs", {}).get(key, []))
    if not write and not action:
        return dict(ok, schedule=migrated(record))
    if method == "DELETE" and not action:
        del records[key]
        state.get("schedule_runs", {}).pop(key, None)
        return dict(ok, deleted=True, id=key)
    if method == "POST" and action == "run":
        run = fire(state, record, now, True, submit)
        return dict(ok, schedule=migrated(record), run=run)
    at = stamp(now)
    if creating or (method == "PATCH" and not action):
        try:
            fields = (record or {}) | data
            project = text(fields.get("project", params.get("project", "default")))
            require(project in state["projects"])
            require(permitted(project) and (creating or project == record["project"]), "forbidden")
            saved = task(data.get("task", data.get("prompt", data.get("spec", fields.get("task")))))
            trigger = normalize(fields.get("trigger"))
            end = limits(fields)
            if creating:
                record = dict(id=str(uuid4()), owner_user_id=current, project=project, created_at=at,
                              owner_created_at=state.get("users", {}).get(current, {}).get("created_at"),
                              status="active", last_run=None, run_count=0, ended_at=None)
            changed = dict(record, name=text(fields.get("name", saved["prompt"][:80])), task=saved, trigger=trigger,
                           source=source(fields.get("source", {})), **end)
            if creating or any(key in data for key in ("trigger", "ends_at", "max_runs")):
                # A new end keeps the current deadline.
                following = "trigger" not in data and changed.get("next_run_at") or next_run(trigger, now)
                require(continues(changed, following))
                if changed.get("ended_at"):
                    changed.update(status="active", ended_at=None)
                changed["next_run_at"] = following if changed["status"] == "active" else None
            record = changed
        except (ValueError, TypeError, OSError, AttributeError, OverflowError, ZoneInfoNotFoundError):
            raise Reject() from None
    elif method == "POST" and action in ("pause", "resume"):
        if action == "pause":
            record.update(status="paused", next_run_at=None)
        elif record["status"] == "paused":
            following = next_run(record["trigger"], now)
            require(continues(record, following))
            record.update(status="active", next_run_at=following, ended_at=None)
    else:
        raise Reject("not_found")
    record["updated_at"] = at
    record = migrated(record)
    records[record["id"]] = record
    result = dict(ok, schedule=record)
    return (201, result, "") if creating else result
