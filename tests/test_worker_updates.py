import copy
import json
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import test_fleet
from blasto_node import worker_updates as updates
from test_runner import RepoTestCase, agent
from test_ui import serve
from blasto_node.ui import server
from blasto_node.fleet import Worker
from blasto_node.cli import build_parser


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.s = {"nodes": {n: {"installed_versions": {"node": "1"}} for n in ("a", "b")}}
        self.busy = [{"node_id": "a"}]
        self.run_at(0, "policy", manifest={"stable": {"node": "2"}})

    def run_at(self, now, route="status", **data):
        return updates.run(self.s, self.busy, now, route, data)

    def heartbeat(self, now, **data):
        return updates.run(self.s, self.busy, now, "heartbeat", data, "a")

    def test_policy(self):
        window = dict(days=[0], start_hour=22, end_hour=2)
        for invalid in (dict(mode="off"), dict(channel="test"), dict(max_concurrent_updates=0),
                        dict(max_concurrent_updates=True), dict(worker_classes=["other"]), dict(unknown=True),
                        dict(maintenance_window=dict(window, days=[7])), dict(maintenance_window=dict(window, end_hour=25))):
            with self.assertRaises(ValueError):
                updates.validate_policy(invalid)
        self.run_at(0, "policy", mode="auto", maintenance_window=window)
        monday = 4 * 86400
        self.assertFalse(self.run_at(monday)["active_rollouts"])
        opened = monday + 25 * 3600
        self.run_at(opened)
        started = self.run_at(opened + updates.digest("a:start") % 301)["active_rollouts"]
        self.assertTrue(started)
        self.assertTrue(set(started) <= {"a", "b"})
        self.assertFalse(updates.in_window(window, monday + 26 * 3600))

    def test_targets(self):
        node = dict(installed_versions={"node": "1.10", "codex_cli": "old", "core_agent": "1.0-rc.1"})
        releases = {"stable": {"codex_cli": {"version": "new", "signature": "signed"}, "node": "1.9",
                               "core_agent": "1.0", "ai:local": "1"}}
        parts = updates.diff(node, updates.DEFAULT, releases)["pending"]
        self.assertEqual([p["name"] for p in parts], ["core_agent", "codex_cli", "ai:local"])
        self.assertEqual(parts[1]["signature"], "signed")
        pinned = dict(updates.DEFAULT, mode="pinned", pinned_versions={"node": "1.9"})
        self.assertEqual(updates.diff(node, pinned, releases)["pending"][0]["to"], "1.9")
        self.assertEqual(updates.diff(dict(node, worker_classes=["regular"]), updates.DEFAULT, releases)
                         ["target_versions"], {"core_agent": "1.0", "node": "1.9"})

    def test_drain_and_batch(self):
        before = copy.deepcopy(self.s)
        self.assertEqual(len(self.run_at(1, "rollout", dry_run=True)["plan"]), 2)
        self.assertEqual(self.s, before)
        result = self.run_at(1, "rollout")
        self.assertEqual(result["active_rollouts"], ["a"])
        self.assertEqual(result["workers"][0]["state"], "draining")
        self.assertEqual(self.heartbeat(2), {"draining": True})
        self.assertTrue(self.run_at(602)["workers"][0]["deferred"])
        self.busy.clear()
        directive = self.heartbeat(603)["pending_update"]
        self.heartbeat(604, update_result=dict(id=directive["id"], status="applied"))
        self.assertEqual(self.run_at(605)["workers"][0]["state"], "verifying")
        self.heartbeat(606, installed_versions={"node": "2"}, healthy=True)
        self.assertEqual(self.s["worker_updates"]["workers"]["a"]["state"], "healthy")
        self.assertEqual(self.run_at(607)["active_rollouts"], ["b"])

    def test_force(self):
        self.run_at(0, "rollout", force=True)
        row = self.run_at(700)["workers"][0]
        self.assertFalse(row["deferred"])
        self.assertEqual(row["state"], "draining")
        self.busy.clear()
        self.assertIn("pending_update", self.heartbeat(701))

    def test_failure_always_rolls_back(self):
        self.busy.clear()
        self.run_at(0, "policy", rollback_on_failure=False)
        self.assertTrue(self.run_at(0)["policy"]["rollback_on_failure"])
        self.run_at(0, "rollout")
        directive = self.heartbeat(1)["pending_update"]
        self.heartbeat(2, update_result=dict(id="stale", status="applied"))
        self.assertEqual(self.heartbeat(3)["pending_update"], directive)
        self.heartbeat(4, update_result=dict(id=directive["id"], status="failed", error="Unavailable"))
        row = self.run_at(5)["workers"][0]
        self.assertEqual(row["state"], "rolling_back")
        self.assertEqual(self.heartbeat(6)["pending_update"]["action"], "rollback")

    def test_timeout_and_rollback(self):
        self.busy.clear()
        self.run_at(0, "rollout")
        directive = self.heartbeat(1)["pending_update"]
        self.heartbeat(2, update_result=dict(id=directive["id"], status="applied"))
        self.heartbeat(3, installed_versions={"node": "2"}, healthy="unhealthy")
        row = self.run_at(303)["workers"][0]
        self.assertEqual(row["failure"]["code"], "health_timeout")
        rollback = self.heartbeat(304)["pending_update"]
        self.assertEqual(rollback["action"], "rollback")
        self.assertEqual(rollback["components"][0]["to"], "1")
        self.heartbeat(305, update_result=dict(id=rollback["id"], status="applied", versions={"node": "1"}))
        self.assertEqual(self.run_at(306)["workers"][0]["state"], "rolled_back")


class StagedTests(unittest.TestCase):
    """Mirrors the staged tests in cloudflare/test/worker_updates.test.mjs."""

    def setUp(self):
        self.names = [f"n{i}" for i in range(10)]
        self.s = {"nodes": {n: {"installed_versions": {"node": "1"}} for n in self.names}}
        self.run_at(0, "policy", mode="auto", max_concurrent_updates=100, manifest={"stable": {"node": "2"}})

    def run_at(self, now, route="status", **data):
        return updates.run(self.s, [], now, route, data)

    def active(self, now):
        return self.run_at(now)["active_rollouts"]

    def beat(self, name, now, **data):
        return updates.run(self.s, [], now, "heartbeat", data, name)

    def fail_worker(self, name, now):
        directive = self.beat(name, now)["pending_update"]
        self.beat(name, now, update_result=dict(id=directive["id"], status="failed"))

    def stage(self, **fields):
        self.run_at(0, "policy", **dict(staged_rollout=True) | fields)
        for i, name in enumerate(self.names):
            self.run_at(0, "policy", worker_id=name, rollout_ring=1 if i < 1 else 2 if i < 5 else 3)
        self.run_at(0)

    def test_policy_fields(self):
        for invalid in (dict(rollout_waves=[]), dict(rollout_waves=[10, 50]), dict(rollout_waves=[50, 10, 100]),
                        dict(rollout_waves=[0, 100]), dict(wave_interval_seconds=0), dict(start_jitter_seconds=-1),
                        dict(max_update_starts=0), dict(rollout_paused=1), dict(circuit_breaker="on"),
                        dict(breaker_min_samples=101), dict(breaker_failure_percent=0), dict(rollout_ring=21),
                        dict(check_in_interval_seconds=3601), dict(rollout_wave=1)):
            with self.subTest(invalid), self.assertRaises(ValueError):
                updates.validate_policy(invalid)
        for fields in (dict(rollout_paused=True), dict(breaker_min_samples=1), dict(rollout_waves=[100])):
            with self.assertRaises(ValueError):
                self.run_at(0, "policy", worker_id="n0", **fields)

    def test_buckets(self):
        self.assertEqual([updates.digest(x) for x in ("a", "worker-1", "build.eu_2")],
                         [444641715, 1525519687, 1595247316])
        self.s["nodes"] = {n: {"installed_versions": {"node": "1"}} for n in ("worker-1", "build.eu_2", "a")}
        self.run_at(0, "policy", staged_rollout=True)
        for now in (0, 1):
            # Buckets are 87, 16 and 15. The lowest bucket is the canary.
            self.assertEqual([w["wave"] for w in self.run_at(now)["workers"]], [5, 3, 1])

    def test_waves(self):
        self.stage()
        start = updates.digest("n0:start") % 301
        self.assertEqual(self.active(start), ["n0"])
        channel = self.run_at(start)["rollout"]["channels"]["stable"]
        self.assertEqual((channel["wave"], channel["percent"], channel["opened_at"], channel["next_wave_at"]),
                         (1, 1, 0, 3600))
        self.assertEqual(self.run_at(3600)["rollout"]["wave"], 2)
        self.assertTrue(set(self.active(3900)) <= set(self.names[:5]))
        self.assertIn("n0", self.active(3900))
        # A long gap between evaluations opens one wave, not all of them.
        self.run_at(0, "policy", manifest={"stable": {"node": "3"}})
        self.assertEqual(self.run_at(1000)["rollout"]["wave"], 1)
        self.assertEqual(self.run_at(9000)["rollout"]["wave"], 2)
        self.assertTrue(set(self.active(9300)) <= set(self.names[:5]))
        self.assertEqual(self.run_at(12600)["rollout"]["wave"], 3)
        self.assertEqual(set(self.active(12900)), set(self.names))

    def test_waves_wait_for_the_window(self):
        self.stage(maintenance_window=dict(days=[3], start_hour=0, end_hour=1))
        self.assertEqual(self.run_at(0)["rollout"]["wave"], 1)
        self.assertEqual(self.run_at(7200)["rollout"]["wave"], 1)
        self.assertGreaterEqual(self.run_at(7 * 86400)["rollout"]["wave"], 2)

    def test_offline_workers_wait(self):
        self.stage()
        start = updates.digest("n0:start") % 301
        self.s["nodes"]["n0"]["health"] = "offline"
        self.assertEqual(self.active(start), [])
        self.s["nodes"]["n0"]["health"] = "healthy"
        self.assertEqual(self.active(start), ["n0"])

    def test_start_jitter(self):
        self.stage()
        offset = updates.digest("n0:start") % 301  # capped by the wave interval
        self.assertEqual(offset, 124)
        self.assertEqual(self.active(0), [])
        self.assertEqual(self.active(offset - 1), [])
        self.assertEqual(self.active(offset), ["n0"])

    def test_start_cap(self):
        self.run_at(0, "policy", max_update_starts=2, update_start_window_seconds=100)
        self.run_at(0, "override", wave=5)
        status = self.run_at(400)
        self.assertEqual((len(status["active_rollouts"]), status["rollout"]["recent_starts"]), (2, 2))
        self.assertEqual(len(self.active(499)), 2)
        self.assertEqual(len(self.active(500)), 4)

    def test_pause(self):
        self.stage()
        start = updates.digest("n0:start") % 301
        self.assertEqual(self.active(start), ["n0"])
        paused = self.run_at(start + 10, "pause")
        self.assertEqual((paused["rollout"]["state"], paused["active_rollouts"]), ("paused", []))
        self.assertEqual(self.beat("n0", start + 20), {})
        self.assertEqual(self.run_at(3599)["rollout"]["wave"], 1)
        # The wave clock lost no time while paused.
        resumed = self.run_at(4000, "resume")["rollout"]["channels"]["stable"]
        self.assertEqual(resumed["wave"], 1)
        self.assertGreater(resumed["next_wave_at"], 4000)
        self.assertEqual(self.active(4000), ["n0"])

    def test_pause_keeps_delivered_and_requested_updates(self):
        self.run_at(0, "policy", mode="auto", max_concurrent_updates=2)
        self.run_at(0, "rollout", worker_ids=["n0", "n1"])
        directive = self.beat("n0", 1)["pending_update"]
        self.run_at(2, "policy", rollout_paused=True)
        self.assertEqual(self.beat("n0", 3)["pending_update"], directive)
        self.assertEqual(self.active(4), ["n0"])
        self.assertTrue(self.run_at(5)["workers"][1]["queued"])
        self.assertEqual(self.run_at(6, "resume")["active_rollouts"], ["n0", "n1"])

    def test_breaker(self):
        self.run_at(0, "policy", breaker_check_in_seconds=60, max_concurrent_updates=5)
        self.run_at(0, "override", wave=5)
        started = self.active(400)
        self.assertEqual(len(started), 5)
        for name in started[:4]:
            self.fail_worker(name, 401)
        self.assertEqual(self.run_at(401)["breaker"]["state"], "closed")
        self.fail_worker(started[4], 402)
        status = self.run_at(403)
        self.assertEqual(status["rollout"]["state"], "halted")
        self.assertEqual(status["breaker"]["state"], "open")
        self.assertEqual(status["breaker"]["reason"], "failure_rate")
        self.assertEqual(status["breaker"]["samples"], 5)
        self.assertEqual(status["active_rollouts"], started[:5])  # only rollbacks continue
        self.assertEqual(self.beat(started[0], 403)["pending_update"]["action"], "rollback")
        idle = next(name for name in self.names if name not in started)
        self.assertEqual(self.beat(idle, 403), {"check_in": dict(interval_seconds=60, jitter_seconds=5)})
        self.assertEqual(self.active(100000), started[:5])  # never closes by itself
        breaker = self.run_at(100001, "resume")["breaker"]
        self.assertEqual((breaker["state"], breaker["samples"]), ("closed", 0))
        self.assertTrue(self.active(100400))

    def test_breaker_override(self):
        self.run_at(0, "signals", server_error_percent=9.5)
        self.assertEqual(self.run_at(1)["breaker"]["state"], "closed")
        self.assertEqual(self.run_at(2, "signals", server_error_percent=10)["breaker"]["reason"], "server_error")
        self.assertEqual(self.active(3), [])
        self.run_at(4, "policy", circuit_breaker=False)
        self.assertEqual(self.run_at(5)["breaker"]["state"], "open")
        self.assertEqual(self.active(5), [])
        self.run_at(6, "resume")
        for invalid in ({}, dict(server_load_percent=101), dict(server_load_percent=True), dict(load=1)):
            with self.assertRaises(ValueError):
                self.run_at(6, "signals", **invalid)

    def test_health_failures_open_the_breaker(self):
        self.run_at(0, "policy", max_concurrent_updates=1)
        self.stage()
        start = updates.digest("n0:start") % 301
        directive = self.beat("n0", start)["pending_update"]
        self.beat("n0", start + 1, update_result=dict(id=directive["id"], status="applied"))
        breaker = self.run_at(start + 301)["breaker"]
        self.assertEqual(breaker["health_failures"], 1)
        self.assertEqual(breaker["state"], "closed")

    def test_wave_override(self):
        self.stage()
        start = updates.digest("n0:start") % 301
        self.assertEqual(self.active(start), ["n0"])
        for invalid in (dict(wave=6), dict(wave=0), dict(wave=1, channel="pinned"), {}):
            with self.assertRaises(ValueError):
                self.run_at(1, "override", **invalid)
        self.assertEqual(self.run_at(1, "override", wave=3)["rollout"]["wave"], 3)
        self.assertEqual(set(self.active(400)), set(self.names))

    def test_saved_policy_without_new_fields(self):
        policy = {k: updates.DEFAULT[k] for k in (
            "channel", "worker_classes", "max_concurrent_updates", "drain_timeout_seconds",
            "health_check_timeout_seconds", "rollback_on_failure", "pinned_versions", "maintenance_window")}
        self.s["worker_updates"] = dict(policy=dict(policy, mode="auto"), overrides={}, workers={}, history=[], sequence=0,
                                        manifest={"stable": {"node": "2"}, "beta": {}})
        status = self.run_at(0)
        self.assertEqual((status["rollout"]["staged"], status["breaker"]["state"]), (True, "closed"))
        self.assertIsNotNone(status["workers"][0]["wave"])
        self.assertEqual(self.run_at(2, "policy", max_concurrent_updates=2)["policy"]["mode"], "auto")
        self.assertEqual(self.run_at(2)["policy"]["channel"], "stable")


class UpdateHTTPTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    api = test_fleet.FleetTests.api
    node = test_fleet.FleetTests.node

    def test_worker_adapter(self):
        token = self.api("nodes/tokens", {})["token"]
        args = build_parser().parse_args(["worker", "--control-plane", "https://example.org",
                                          "--token", token, "--node-id", "one", "--update-adapter", "local"])
        worker = Worker(args)
        worker.api = lambda path, data=None: self.api(path, data, token)
        self.addCleanup(lambda: worker.pool and worker.pool.shutdown())
        self.api("updates/policy", {"mode": "auto", "manifest": {"stable": {"core_agent": "2"}}}, method="PUT")
        with patch.object(worker.updater, "inventory") as inventory, patch.object(worker.updater, "apply") as apply:
            inventory.return_value = {"installed_versions": {"core_agent": "1"}}
            worker.tick()
            self.api("updates/rollout", {"worker_ids": ["one"]})
            worker.tick()
            self.assertEqual(apply.call_args.args[0]["components"][0]["to"], "2")
            inventory.return_value = {"installed_versions": {"core_agent": "2"}}
            worker.tick()
            self.assertEqual(self.api("updates/status")["workers"][0]["state"], "verifying")
            worker.tick()
            self.assertEqual(self.api("updates/status")["workers"][0]["state"], "healthy")
            apply.assert_called_once()

    def test_check_in_hint(self):
        args = build_parser().parse_args(["worker", "--control-plane", "https://example.org",
                                          "--token", "t", "--node-id", "one"])
        worker = Worker(args)
        self.assertEqual(worker.next_delay(120), 5)  # an older control plane sends no hint
        for interval, jitter, low, high in ((30, 5, 30, 35), (300, 10, 30, 40), (0.1, 0, 1, 1)):
            worker.check_in = dict(interval_seconds=interval, jitter_seconds=jitter)
            for _ in range(20):
                self.assertTrue(low <= worker.next_delay(120) <= high)
        for invalid in ("30", {}, dict(interval_seconds="30"), dict(interval_seconds=-1), dict(interval_seconds=True)):
            worker.check_in = invalid
            self.assertEqual(worker.next_delay(120), 5)
        worker.check_in = dict(interval_seconds=30)
        worker.active = {"lease": None}
        self.assertEqual(worker.next_delay(120), 1)

    def test_rollout_controls(self):
        token = self.node("one")
        self.api("updates/policy", {"check_in_interval_seconds": 20}, method="PUT")
        hint = self.api("nodes/one/heartbeat", {}, token)["check_in"]
        self.assertEqual(hint, dict(interval_seconds=20, jitter_seconds=5))
        self.assertEqual(self.api("updates/pause", {})["rollout"]["state"], "paused")
        self.assertTrue(self.api("updates/policy")["policy"]["rollout_paused"])
        self.assertEqual(self.api("updates/signals", {"server_load_percent": 95})["breaker"]["state"], "open")
        status = self.api("updates/resume", {})
        self.assertEqual((status["rollout"]["state"], status["breaker"]["state"]), ("idle", "closed"))
        for path in ("override", "signals"):
            with self.assertRaises(HTTPError) as caught:
                self.api("updates/" + path, {})
            self.assertEqual(caught.exception.code, 400)
            caught.exception.close()

    def test_endpoints(self):
        token = self.node("one")

        def beat(**data):
            return self.api("nodes/one/heartbeat", data, token)

        self.assertEqual(set(beat()), {"ok", "config_version", "paused", "revoked", "lease_ids", "ttl", "partials"})
        beat(installed_versions={"codex_cli": "1"}, worker_classes=["ai"])
        status = self.api("updates/status")
        self.assertEqual(status["api_version"], "1")
        self.assertIn("worker_updates.ai", status["capabilities"])
        self.api("updates/policy", {"max_concurrent_updates": 2}, method="PUT")
        self.assertEqual(self.api("updates/policy")["policy"]["max_concurrent_updates"], 2)
        checked = self.api("updates/check", {"manifest": {"stable": {"codex_cli": "2"}}})
        self.assertEqual(checked["workers"][0]["state"], "update_available")
        self.api("updates/rollout", {"scope": "ai"})
        self.api("tasks/submit", {"spec": "Queued"})
        self.assertIsNone(self.api("nodes/one/claim", {}, token)["task"])
        directive = beat(installed_versions={"codex_cli": "1"})["pending_update"]
        beat(update_result=dict(id=directive["id"], status="applied"))
        beat(installed_versions={"codex_cli": "2"}, healthy=True)
        self.api("updates/workers/one/rollback", {})
        self.assertEqual(beat(installed_versions={"codex_cli": "2"})["pending_update"]["action"], "rollback")
        for path, data, method, code in (("policy", {"mode": "bad"}, "PUT", 400),
                                         ("workers/missing/rollback", {}, "POST", 404)):
            with self.assertRaises(HTTPError) as caught:
                self.api("updates/" + path, data, method=method)
            self.assertEqual(caught.exception.code, code)
            body = json.load(caught.exception)
            self.assertEqual(body["api_version"], "1")
            self.assertFalse(body["ok"])
            self.assertIn("message", body["error"])
