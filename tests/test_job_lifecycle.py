"""Deleted jobs, late results and telemetry limits. cloudflare/test/ covers the same rules for the Worker."""

import os
import re
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from test_fleet import FleetTests as Base
from test_intake import FEATURE

from blasto_node import fleet, health, intake
from blasto_node.fleet import Fleet

ROOT = Path(__file__).resolve().parents[1]


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="installation-test"))
        self.fleet = Fleet(Path(self.enterContext(tempfile.TemporaryDirectory())))
        self.clock = self.enterContext(patch("blasto_node.fleet.time.time", return_value=1_800_000_000))

    def api(self, path, data=None, token="installation-test", status=200, user="alice"):
        delegated = user if token == "installation-test" else ""
        result = self.fleet.handle("GET" if data is None else "POST", "/api/" + path, data or {},
                                   "Bearer " + token, "", user_id=delegated)
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, body)
        return body

    def running(self):
        self.token, self.other = (self.api("nodes/tokens", {})["token"] for _ in range(2))
        self.api("nodes/register", dict(node_id="one", providers=["codex"]), self.token)
        self.api("nodes/register", dict(node_id="two", providers=["codex"]), self.other)
        self.api("tasks/submit", dict(id="job", prompt="work"))
        return self.api("nodes/one/claim", {}, self.token)

    def finish(self, lease, status=200, node="one", token=None, **extra):
        data = dict(lease_id=lease["lease_id"], status="review", report="done", **extra)
        if status == 200:
            return self.api(f"nodes/{node}/complete", data, token or self.token)
        with self.assertRaises(fleet.Conflict):
            self.api(f"nodes/{node}/complete", data, token or self.token)

    def test_a_deleted_running_job_answers_polls_until_its_record_expires(self):
        lease = self.running()
        self.api("jobs/job/delete", {})
        gone = self.api("jobs/job")
        self.assertEqual((gone["task_id"], gone["status"], gone["deleted"], gone["cancelled"], gone["previous_status"]),
                         ("job", "deleted", True, True, "running"))
        self.assertNotIn("prompt", gone)
        deleted, expires = (datetime.fromisoformat(gone[k]) for k in ("deleted_at", "expires_at"))
        self.assertEqual((expires - deleted).total_seconds(), 600)
        self.assertEqual(self.api("nodes/one/heartbeat", dict(lease_ids=[lease["lease_id"]]), self.token)["lease_ids"], [])
        self.finish(lease, 409)
        self.assertEqual(self.api("state")["jobs"], [])
        self.assertEqual(self.api("jobs/job/delete", {}), {"ok": True})
        self.api("jobs/job", user="bob", status=404)
        self.api("jobs/job/delete", {}, user="bob", status=404)
        self.clock.return_value += 599
        self.assertEqual(self.api("jobs/job")["status"], "deleted")
        self.clock.return_value += 1
        self.api("jobs/job", status=404)

    def test_deleting_a_finished_job_is_no_cancellation_and_its_id_can_be_reused(self):
        self.finish(self.running())
        self.api("jobs/job/delete", {})
        self.assertFalse(self.api("jobs/job")["cancelled"])
        self.api("tasks/submit", dict(id="job", prompt="again"))
        self.assertEqual(self.api("jobs/job")["status"], "waiting")

    def test_only_the_newest_deleted_jobs_are_kept(self):
        with patch.object(fleet, "TOMBSTONES", 2):
            for name in "abc":
                self.api("tasks/submit", dict(id=name, prompt="work"))
                self.api(f"jobs/{name}/delete", {})
        self.api("jobs/a", status=404)
        self.assertEqual(self.api("jobs/c")["status"], "deleted")

    def test_a_finished_result_still_counts_after_its_lease_expired(self):
        lease = self.running()
        self.clock.return_value += 121
        waiting = self.api("jobs/job")
        self.assertEqual(waiting["status"], "waiting")
        self.assertNotIn("lost_lease", waiting)
        self.assertNotIn("lost_lease", self.api("state")["jobs"][0])
        self.finish(lease)
        job = self.api("jobs/job")
        self.assertEqual((job["status"], job["report"], job.get("lease_id")), ("review", "done", None))
        self.finish(lease, 409)

    def test_a_late_result_is_refused_from_others_and_once_the_job_moved_on(self):
        def claimed():
            self.api("nodes/two/heartbeat", {}, self.other)
            self.assertEqual(self.api("nodes/two/claim", {}, self.other)["task"]["id"], "job")

        def restarted():
            self.api("jobs/job/stop", {})
            self.api("jobs/job/resume", {})

        def aged():
            self.clock.return_value += 86400

        lease = self.running()
        self.clock.return_value += 121
        self.finish(lease, 409, "two", self.other)
        self.finish(dict(lease_id="guess"), 409)
        for change in (claimed, restarted, lambda: self.api("jobs/job/append", dict(text="also this")), aged):
            self.api("jobs/job/delete", {})
            self.api("nodes/one/heartbeat", {}, self.token)
            self.api("tasks/submit", dict(id="job", prompt="work"))
            lease = self.api("nodes/one/claim", {}, self.token)
            self.clock.return_value += 121
            self.assertEqual(self.api("jobs/job")["status"], "waiting")
            change()
            self.finish(lease, 409)

    def test_resume_adds_instructions_before_a_worker_can_take_the_job(self):
        lease = self.running()
        self.api("jobs/job/stop", {})
        for text in (" ", "", 4):
            with self.assertRaises((ValueError, AttributeError)):
                self.api("jobs/job/resume", dict(text=text))
        self.assertEqual(self.api("jobs/job")["status"], "stopped")
        self.assertEqual(self.api("jobs/job/resume", dict(text=" use blue ")), dict(ok=True, appended=True))
        claimed = self.api("nodes/one/claim", {}, self.token)
        self.assertEqual([item["text"] for item in claimed["task"]["additions"]], ["use blue"])
        self.assertEqual([item["text"] for item in self.api("jobs/job")["additions"]], ["use blue"])
        self.finish(lease, 409)
        self.assertEqual(self.api("jobs/job/stop", dict(text="ignored")), dict(ok=True))
        self.assertEqual(self.api("jobs/job/resume", {}), dict(ok=True))
        self.assertEqual(len(self.api("jobs/job")["additions"]), 1)

    def test_an_automatic_recovery_of_an_offline_worker_still_accepts_its_late_result(self):
        lease = self.running()
        self.clock.return_value += 121
        self.fleet.expire_stale_leases()
        state = self.fleet.peek()
        job = state["queues"]["default"]["job"]
        self.assertEqual((state["nodes"]["one"]["drained"], job["status"], job.get("node_id")), (True, "waiting", None))
        self.assertTrue(fleet.accepts_late(job, "one", lease["lease_id"], self.clock.return_value))
        self.finish(lease)

    def test_a_manual_recovery_or_revocation_refuses_a_late_result(self):
        def revoked():
            self.api("nodes/one/revoke", {})

        def enrolled_again():
            self.token = self.api("nodes/tokens", {})["token"]
            self.api("nodes/register", dict(node_id="one", providers=["codex"]), self.token)

        def recovered():
            self.api("workers/one/recover", {})
            event = self.fleet.peek()["recoveries"][-1]
            self.assertEqual((event["node_id"], event["reason"], event["scopes"]), ("one", "manual", ["default:job"]))

        lease = self.running()
        for steps in ((recovered,), (revoked, enrolled_again), (recovered, revoked, enrolled_again)):
            self.clock.return_value += 121
            self.fleet.expire_stale_leases()
            late = lambda: fleet.accepts_late(self.fleet.peek()["queues"]["default"]["job"], "one",
                                              lease["lease_id"], self.clock.return_value)
            self.api("workers/two/recover", {})  # another worker's recovery changes nothing
            self.assertTrue(late())
            for step in steps:
                step()
            self.assertFalse(late())
            self.finish(lease, 409)
            self.api("jobs/job/delete", {})
            self.api("nodes/one/heartbeat", {}, self.token)
            self.api("tasks/submit", dict(id="job", prompt="work"))
            lease = self.api("nodes/one/claim", {}, self.token)

    def test_a_manual_recovery_reaches_a_revoked_worker(self):
        node = dict(node_id="one", revoked=True, drained=True, last_heartbeat=0)
        lost = dict(lease_id="a", node_id="one", at=0)
        jobs = [dict(task_id="job", status="waiting", lost_lease=lost), dict(task_id="other", status="waiting",
                                                                         lost_lease=dict(lost, node_id="two"))]
        state = dict(nodes=dict(one=node))
        health.recover_offline_workers(state, jobs, 10, 120, fleet.expire, fleet.release)
        self.assertTrue(fleet.accepts_late(jobs[0], "one", "a", 10))
        health.recover_offline_workers(state, jobs, 10, 120, fleet.expire, fleet.release, "one")
        self.assertFalse(fleet.accepts_late(jobs[0], "one", "a", 10))
        self.assertTrue(fleet.accepts_late(jobs[1], "two", "a", 10))

    def test_grouped_telemetry_and_signals_count_every_occurrence(self):
        event = dict(service="orders", message="Failed", status_code=500)

        def send(*seen):
            return self.api("intake/telemetry", dict(events=[dict(event, occurrences=n) for n in seen]))["item"]

        first = send(40)
        self.assertEqual((first["occurrences"], first["state"]), (40, "building"))
        self.assertEqual(send("9", -5)["occurrences"], 42)
        self.assertEqual(send(5000)["occurrences"], 1042)
        self.assertEqual(self.api("intake/feature-requests", dict(FEATURE, occurrences=40))["item"]["occurrences"], 1)

    def test_limits_match_the_worker(self):
        source = {name: (ROOT / "cloudflare/blasto" / name).read_text() for name in ("fleet.blasto", "intake.blasto")}
        admission = source["intake.blasto"].split("export function windowStart")[1]
        for limit in (f"user >= {intake.TelemetryWindow.USER})", f"total >= {intake.TelemetryWindow.TOTAL})",
                      f">= {intake.TelemetryWindow.SECONDS * 1000} "):
            self.assertIn(limit, admission)
        rules = re.sub(r"[_\s]", "", source["fleet.blasto"])
        for limit in (f"{fleet.TOMBSTONE_S * 1000}", f"{fleet.TOMBSTONES}", f"{fleet.LATE_COMPLETION_S}"):
            self.assertIn(limit, rules)


class TelemetryLimitTests(Base):
    """A burst is refused before the license check and the fleet lock."""

    def test_a_burst_is_refused_with_retry_after_and_job_reads_continue(self):
        self.local.license = Mock(status=Mock(return_value=dict(valid=True)))
        event = dict(message="Failed", status_code=500)
        with patch("blasto_node.intake.time", SimpleNamespace(time=lambda: 1_800_000_000)), \
                patch.object(intake.TelemetryWindow, "USER", 3):
            for path in ("intake/telemetry", "intake/telemetry", "intake/telemetry"):
                self.api(path, event)
            checks = self.local.license.status.call_count
            with patch("blasto_node.fleet.Fleet.handle", side_effect=AssertionError("reached the state")), \
                    self.assertRaises(HTTPError) as caught:
                self.api("intake/telemetry", event)
            self.assertEqual((caught.exception.code, caught.exception.headers["Retry-After"]), (429, "10"))
            self.assertIn(b'"rate_limited"', caught.exception.read())
            self.assertEqual(self.local.license.status.call_count, checks)
            self.api("tasks/submit", dict(id="work", prompt="work"))
            self.assertEqual(self.api("jobs/work")["status"], "waiting")
            self.rejected(401, "intake/telemetry", event, token="wrong")

    def test_windows_limit_each_tenant_and_the_total_and_then_reopen(self):
        window = intake.TelemetryWindow()
        self.assertEqual([window.admit("a", 100_000) for _ in range(21)], [0] * 20 + [10])
        self.assertEqual([window.admit("b", 103_000) for _ in range(20)], [0] * 20)
        self.assertEqual(window.admit("c", 104_000), 6)
        self.assertEqual(window.admit("c", 110_000), 0)


# Only the helpers of the shared base are wanted here, not its tests.
for name in dir(Base):
    if name.startswith("test_"):
        setattr(TelemetryLimitTests, name, None)
del Base


if __name__ == "__main__":
    unittest.main()
