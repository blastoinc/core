import copy
import json
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import test_fleet
from agent_foreman import worker_updates as updates
from test_runner import RepoTestCase, agent
from test_ui import serve
from agent_foreman.ui import server
from agent_foreman.fleet import Worker
from agent_foreman.cli import build_parser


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
        self.run_at(0, "policy", worker_id="a", mode="manual")
        monday = 4 * 86400
        self.assertFalse(self.run_at(monday)["active_rollouts"])
        self.assertEqual(self.run_at(monday + 25 * 3600)["active_rollouts"], ["b"])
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

    def test_failure_without_rollback(self):
        self.busy.clear()
        self.run_at(0, "policy", rollback_on_failure=False)
        self.run_at(0, "rollout")
        directive = self.heartbeat(1)["pending_update"]
        self.heartbeat(2, update_result=dict(id="stale", status="applied"))
        self.assertEqual(self.heartbeat(3)["pending_update"], directive)
        self.heartbeat(4, update_result=dict(id=directive["id"], status="failed", error="Unavailable"))
        row = self.run_at(5)["workers"][0]
        self.assertEqual(row["state"], "failed")
        self.assertEqual(row["failure"], {"code": "update_failed", "message": "Unavailable"})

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


class UpdateHTTPTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test")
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
            self.assertEqual(apply.call_args.args[0]["components"][0]["to"], "2")
            inventory.return_value = {"installed_versions": {"core_agent": "2"}}
            worker.tick()
            self.assertEqual(self.api("updates/status")["workers"][0]["state"], "verifying")
            worker.tick()
            self.assertEqual(self.api("updates/status")["workers"][0]["state"], "healthy")
            apply.assert_called_once()

    def test_endpoints(self):
        token = self.node("one")

        def beat(**data):
            return self.api("nodes/one/heartbeat", data, token)

        self.assertEqual(set(beat()), {"ok", "config_version", "paused", "revoked", "lease_ids", "ttl"})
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
