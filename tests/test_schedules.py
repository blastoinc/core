"""Exercise the authenticated schedule dispatcher against durable fleet state."""

import json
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
            trigger={"kind": "daily", "time": "09:00"})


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
        self.assertEqual(item["trigger"], dict(kind="daily", time="09:00", timezone="UTC"))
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

    def test_manual_run_history_and_guardrails(self):
        item = self.api(data=BODY, status=201)["schedule"]
        path = "/" + item["id"]
        self.api(path + "/pause", {})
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
        due = datetime.fromisoformat(item["next_run_at"].replace("Z", "+00:00")).timestamp()
        with patch("time.time", return_value=due), ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.fleet.tick_schedules(lambda: True), range(2)))
        self.assertEqual(sum(map(len, results)), 1)
        path = "/" + item["id"]
        run, = self.api(path + "/runs")["runs"]
        self.assertEqual(run["triggered_by"], "schedule")
        job = self.fleet.peek()["queues"]["demo"][run["job_id"]]
        self.assertEqual((job["schedule_id"], job["schedule_run_id"]), (item["id"], run["run_id"]))
        self.assertEqual((job["source_context"], job["owner_user_id"]), (SOURCE, "alice"))
        self.assertIn("submission_id", job)
        with patch("time.time", return_value=due + 86400):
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
                        dict(kind="interval", every_minutes=4), dict(kind="interval", every_seconds=330),
                        dict(kind="interval"), dict(kind="interval", every_minutes=5, every_seconds=300),
                        dict(kind="weekly", time="09:00", weekdays=[]), dict(kind="weekly", time="09:00", weekdays=[1, 1]),
                        dict(kind="weekly", time="09:00", weekdays=[7]), dict(kind="monthly", time="09:00", day=32),
                        dict(kind="daily", time="25:00"), dict(kind="daily", time="09:00", timezone="Bad/Zone"),
                        dict(kind="event", event_type="test", filter=[])]:
            self.api(data=BODY | dict(trigger=trigger), status=400)

    def test_flexible_triggers(self):
        self.assertTrue(self.api("/api/capabilities")["capabilities"]["flexible_schedules"])
        at = lambda value: datetime.fromisoformat(value).timestamp()
        five = dict(kind="interval", every_minutes=5)
        self.assertEqual(next_run(five, at("2026-03-09T08:00Z")), "2026-03-09T08:05:00.000Z")
        # A late check keeps the rhythm and combines what it missed.
        self.assertEqual(next_run(five, at("2026-03-09T08:12:04Z"), at("2026-03-09T08:05Z")), "2026-03-09T08:15:00.000Z")
        workdays = dict(kind="weekly", time="09:00", timezone="UTC", weekday=1, weekdays=[1, 2, 3, 4, 5])
        self.assertEqual(next_run(workdays, at("2026-03-13T08:00Z")), "2026-03-13T09:00:00.000Z")
        self.assertEqual(next_run(workdays, at("2026-03-13T10:00Z")), "2026-03-16T09:00:00.000Z")
        last = dict(kind="monthly", time="09:00", timezone="UTC", day=31)
        self.assertEqual(next_run(last, at("2026-01-31T10:00Z")), "2026-02-28T09:00:00.000Z")
        self.assertEqual(next_run(last, at("2026-02-28T10:00Z")), "2026-03-31T09:00:00.000Z")
        for given, saved in ((dict(kind="interval", every_seconds=600), dict(kind="interval", every_minutes=10)),
                             (dict(kind="weekly", time="09:00", weekdays=[5, 1]),
                              dict(kind="weekly", time="09:00", timezone="UTC", weekday=1, weekdays=[1, 5]))):
            self.assertEqual(self.api(data=BODY | dict(trigger=given), status=201)["schedule"]["trigger"], saved)

    def tick(self, item, seconds=0):
        """Check for due work when the next deadline arrives."""
        due = datetime.fromisoformat(self.api("/" + item["id"])["schedule"]["next_run_at"]).timestamp() + seconds
        with patch("time.time", return_value=due):
            return self.fleet.tick_schedules(lambda: True)

    def finish(self):
        """Mark every queued job as done, as a worker would."""
        path = self.fleet.root / "fleet.json"
        state = json.loads(path.read_text())
        for job in state["queues"]["default"].values():
            job["status"] = "completed"
        path.write_text(json.dumps(state))

    def test_an_interval_ends_after_its_runs_and_continues_with_a_new_limit(self):
        item = self.api(data=BODY | dict(trigger=dict(kind="interval", every_minutes=5), max_runs=2), status=201)["schedule"]
        path = "/" + item["id"]
        self.assertEqual((item["max_runs"], item["run_count"], item["ends_at"], item["ended_at"]), (2, 0, None, None))
        self.assertEqual(len(self.tick(item)), 1)
        # The first job still waits, so this deadline is skipped and does not count.
        self.assertEqual(self.tick(item), [])
        self.assertEqual(self.api(path)["schedule"]["run_count"], 1)
        # A failed manual run does not hide the job that still waits.
        self.api(path, dict(task=dict(prompt="Check", provider="missing")), method="PATCH")
        self.assertEqual(self.api(path + "/run", {})["run"]["status"], "failed")
        self.api(path, dict(task=BODY["task"]), method="PATCH")
        self.assertEqual(self.tick(item), [])
        self.finish()
        self.api(path + "/run", {})
        self.finish()
        self.assertEqual(len(self.tick(item)), 1)
        ended = self.api(path)["schedule"]
        self.assertEqual((ended["status"], ended["next_run_at"], ended["run_count"]), ("paused", None, 2))
        self.assertTrue(ended["ended_at"])
        self.api(path + "/resume", {}, status=400)
        self.api(path, dict(max_runs=2), method="PATCH", status=400)
        self.assertEqual(self.api(path, dict(name="Renamed"), method="PATCH")["schedule"]["ended_at"], ended["ended_at"])
        again = self.api(path, dict(max_runs=3), method="PATCH")["schedule"]
        self.assertEqual((again["status"], again["ended_at"], again["name"]), ("active", None, "Renamed"))
        self.assertTrue(again["next_run_at"])

    def test_a_schedule_stops_at_its_end_date(self):
        with patch("time.time", return_value=1800000000):
            for wrong in (dict(ends_at="2020-01-01T00:00:00Z"), dict(ends_at="2030-01-01"), dict(ends_at=5),
                          dict(ends_at="2099-02-30T09:00:00Z"), dict(ends_at="2099-13-01T09:00:00Z"),
                          dict(ends_at="2099-01-01T24:00:00Z"),
                          dict(max_runs=0), dict(max_runs=True), dict(max_runs="3")):
                self.api(data=BODY | wrong, status=400)
            item = self.api(data=BODY | dict(ends_at="2027-01-17T12:00:00+02:00"), status=201)["schedule"]
        self.assertEqual((item["next_run_at"], item["ends_at"]), ("2027-01-15T09:00:00.000Z", "2027-01-17T10:00:00.000Z"))
        path = "/" + item["id"]
        for _ in range(3):
            self.assertEqual(len(self.tick(item)), 1)
        self.assertEqual(self.api(path)["schedule"]["status"], "paused")
        with patch("time.time", return_value=1800000000 + 5 * 86400):
            self.api(path + "/resume", {}, status=400)
            more = self.api(path, dict(ends_at=None), method="PATCH")["schedule"]
            self.assertEqual((more["status"], more["ends_at"]), ("active", None))
            paused = self.api(path + "/pause", {})["schedule"]
            self.assertIsNone(paused["ended_at"])
            self.assertEqual(self.api(path, dict(max_runs=50), method="PATCH")["schedule"]["status"], "paused")
