"""Exercise the authenticated schedule dispatcher against durable fleet state."""

import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from unittest.mock import patch

from blasto_node.fleet import Fleet
from blasto_node.schedules import BASE, next_run

TOKEN = "installation-test"
SOURCE = dict(kind="bots", bot_id="bot", conversation_id="chat", vibe_project_id="vibe",
              workspace_id="space", repo="org/repo", metadata={"topic": "test"})
BODY = dict(name="Check", task={"prompt": "Review changes"}, source=SOURCE, owner_user_id="bob",
            trigger={"kind": "interval", "every_minutes": 2})


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN=TOKEN))
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))

    def api(self, suffix="", data=None, *, method=None, status=200, user="alice", token=TOKEN):
        path = suffix if suffix.startswith("/api/") else BASE + suffix
        result = self.fleet.handle(method or ("GET" if data is None else "POST"), path, data or {},
                                   "Bearer " + token, "", user_id=user)
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, body)
        if path.startswith(BASE):
            self.assertEqual(body["api_version"], "v1")
            self.assertEqual(body["ok"], status < 400)
        return body

    def test_crud_filters_and_ownership(self):
        caps = self.api("/api/capabilities")["capabilities"]
        self.assertTrue(caps["schedules"])
        self.assertEqual(caps["schedules_api_version"], "v1")
        self.api(token="invalid", status=401)
        item = self.api(data=BODY, status=201)["schedule"]
        path = "/" + item["id"]
        self.assertEqual(item["owner_user_id"], "alice")
        self.assertEqual(item["trigger"], dict(kind="interval", every_seconds=120))
        self.assertEqual(self.api(path)["schedule"], item)
        query = "?project=default&bot_id=bot&source_kind=bots&conversation_id=chat&vibe_project_id=vibe&status=active"
        self.assertEqual(self.api(query)["schedules"], [item])
        self.assertEqual(self.api("?bot_id=other")["schedules"], [])
        self.assertEqual(self.api(user="bob")["schedules"], [])
        for method, suffix in (("GET", ""), ("GET", "/runs"), ("PATCH", ""), ("DELETE", ""),
                               ("POST", "/pause"), ("POST", "/resume"), ("POST", "/run")):
            self.api(path + suffix, method=method, user="bob", status=404)
        self.assertIsNone(self.api(path + "/pause", {})["schedule"]["next_run_at"])
        self.assertEqual(self.api("?status=paused")["schedules"][0]["id"], item["id"])
        changed = self.api(path, dict(name="New", owner_user_id="bob", task=dict(prompt="New task"),
                                      trigger=dict(kind="daily", time="09:15")), method="PATCH")["schedule"]
        self.assertEqual(changed["trigger"]["timezone"], "UTC")
        self.assertEqual(changed["owner_user_id"], "alice")
        self.assertIsNone(changed["next_run_at"])
        self.assertTrue(self.api(path + "/resume", {})["schedule"]["next_run_at"].endswith("T09:15:00.000Z"))
        self.assertEqual(self.api(path, method="DELETE"), dict(ok=True, api_version="v1", deleted=True, id=item["id"]))
        self.api(path, status=404)

    def test_manual_event_history_and_guardrails(self):
        trigger = dict(kind="event", event_type="opened", filter={"label": "ready"})
        item = self.api(data=BODY | dict(trigger=trigger), status=201)["schedule"]
        self.assertEqual(item["trigger"], trigger)
        self.assertIsNone(item["next_run_at"])
        path = "/" + item["id"]
        first = self.api(path + "/run", {})["run"]
        self.assertEqual((first["status"], first["triggered_by"]), ("submitted", "manual"))
        self.api("/api/trust/kill-switch/pause", dict(scope="tenant"))
        failed = self.api(path + "/run", {})["run"]
        self.assertEqual((failed["status"], failed["error"], failed["job_id"]), ("failed", "paused", None))
        self.assertEqual(self.api(path + "/runs")["runs"], [failed, first])

    def test_scheduled_pick_migrates_on_submission_and_keeps_speed_mode(self):
        task = dict(prompt="Review changes", provider="codex", model="gpt-5.4", speed_mode="speed")
        self.api(data=dict(BODY, task=dict(task, speed_mode="turbo")), status=400)
        item = self.api(data=dict(BODY, task=task), status=201)["schedule"]
        self.assertEqual(item["task"]["model"], "gpt-6.3-astra")
        self.assertEqual(self.api("/" + item["id"])["schedule"]["task"], item["task"])
        run = self.api("/" + item["id"] + "/run", {})["run"]
        job = self.fleet.peek()["queues"]["default"][run["job_id"]]
        self.assertEqual((job["model"], job["speed_mode"], job["owner_user_id"]),
                         ("gpt-6.3-astra", "speed", "alice"))

    def test_tick_rechecks_under_lock_and_submits_as_owner(self):
        self.api("/api/projects", dict(id="demo", name="Demo", repos=["org/repo"]))
        with patch("time.time", return_value=1800000000):
            item = self.api(data=BODY | dict(project="demo"), status=201)["schedule"]
        with patch("time.time", return_value=1800000120), ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.fleet.tick_schedules(lambda: True), range(2)))
        self.assertEqual(sum(map(len, results)), 1)
        path = "/" + item["id"]
        run, = self.api(path + "/runs")["runs"]
        self.assertEqual(run["triggered_by"], "schedule")
        job = self.fleet.peek()["queues"]["demo"][run["job_id"]]
        self.assertEqual((job["schedule_id"], job["schedule_run_id"]), (item["id"], run["run_id"]))
        self.assertEqual((job["source_context"], job["owner_user_id"]), (SOURCE, "alice"))
        self.assertIn("submission_id", job)
        with patch("time.time", return_value=1800000240):
            failed, = self.fleet.tick_schedules(lambda: False)
            self.assertEqual(failed["error"], "license_suspended")
            self.assertEqual(self.fleet.tick_schedules(lambda: True), [])
        self.assertEqual(len(self.fleet.peek()["queues"]["demo"]), 1)

    def test_personal_token_and_explicit_grant(self):
        self.api("/api/users", dict(id="sam", username="Sam", projects={"default": "contributor"}), user="owner")
        token = self.api("/api/users/sam/token", {}, user="owner")["token"]
        item = self.api(data=BODY, token=token, user="bob", status=201)["schedule"]
        self.assertEqual(item["owner_user_id"], "sam")
        path = "/" + item["id"]
        self.api("/api/projects/default/shares", dict(user_id="bob", role="viewer"), user="owner")
        self.assertEqual(self.api(path, user="bob")["schedule"], item)
        self.api(path + "/run", {}, user="bob", status=404)
        self.api("/api/projects/default/shares", dict(user_id="bob", role="editor"), user="owner")
        run = self.api(path + "/run", {}, user="bob")["run"]
        self.assertEqual(self.fleet.peek()["queues"]["default"][run["job_id"]]["owner_user_id"], "sam")

        self.api("/api/users/sam", dict(active=False), user="owner", method="PATCH")
        self.assertEqual(self.api(path + "/run", {}, user="bob")["run"]["error"], "forbidden")

    def test_dst_and_validation(self):
        for now, clock, expected in (
            ("2026-03-08T05:00Z", "02:30", "2026-03-09T06:30:00.000Z"),
            ("2026-11-01T04:00Z", "01:30", "2026-11-01T05:30:00.000Z"),
            ("2026-11-01T05:31Z", "01:30", "2026-11-02T06:30:00.000Z"),
        ):
            trigger = dict(kind="daily", time=clock, timezone="America/New_York")
            self.assertEqual(next_run(trigger, datetime.fromisoformat(now).timestamp()), expected)
        weekly = dict(kind="weekly", time="09:00", timezone="UTC", weekday=1)
        monday = datetime.fromisoformat("2026-03-09T08:00Z").timestamp()
        self.assertEqual(next_run(weekly, monday), "2026-03-09T09:00:00.000Z")
        self.assertEqual(next_run(weekly, datetime.fromisoformat("2026-03-09T10:00Z").timestamp()),
                         "2026-03-16T09:00:00.000Z")
        skipped = dict(kind="weekly", time="02:30", timezone="America/New_York", weekday=0)
        self.assertEqual(next_run(skipped, datetime.fromisoformat("2027-03-07T07:31Z").timestamp()),
                         "2027-03-21T06:30:00.000Z")
        for trigger in [dict(kind="interval", every_seconds=59), dict(kind="interval", every_minutes=True),
                        dict(kind="daily", time="25:00"), dict(kind="daily", time="09:00", timezone="Bad/Zone"),
                        dict(kind="event", event_type="test", filter=[])]:
            self.api(data=BODY | dict(trigger=trigger), status=400)
