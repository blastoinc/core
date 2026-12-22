import hashlib
import tempfile
import threading
import unittest

from agent_foreman.component_updates import API, ORDER, Busy, ComponentUpdates


def migration(**changes):
    script = "add_title"
    return dict(dict(version=1, phase="expand", script=script,
                     checksum=hashlib.sha256(script.encode()).hexdigest()), **changes)


class ComponentTests(unittest.TestCase):
    def setUp(self):
        self.root = self.enterContext(tempfile.TemporaryDirectory())
        self.now = 1000
        self.calls = []
        self.configs = {n: dict(url="https://example.test", current_version="1", target_version="2")
                        for n in ORDER}
        self.health = {}
        self.updates = self.client()
        self.post = lambda path, **b: self.updates.handle("POST", path, b)

    def client(self):
        client = ComponentUpdates(self.root, self.configs, self.adapter, lambda: self.now)
        self.addCleanup(lambda: client.timer and client.timer.cancel())
        return client

    def adapter(self, cfg, action, data, timeout):
        n = data["component"]
        self.calls.append((n, action))
        if action == "health":
            return dict(dict(ok=True, version="2", schema_version=0, db_read_write=True,
                             heartbeat=self.now), **self.health.get(n, {}))
        return dict(ok=True, snapshot_id="private-" + n, backward_compatible=True)

    def status(self):
        return self.updates.handle("GET", "recovery/status")

    def test_order_and_skips(self):
        del self.configs["worker_regular"]
        r = self.post("updates/rollout")
        self.assertTrue(r["ok"])
        self.assertEqual([n for n, action in self.calls if action == "deploy"], list(self.configs))
        self.assertEqual(r["steps"][-2]["status"], "skipped")
        self.assertFalse(any(n == "worker_regular" for n, _ in self.calls))
        self.assertEqual([a for _, a in self.calls[:6]], ["snapshot"] * 6)
        self.assertNotIn("private-", str(self.status()))
        self.assertEqual(self.status()["capabilities"], API["capabilities"])
        self.assertEqual(len(self.status()["components"]), 7)

    def test_migration_integrity_and_replay(self):
        for m in [migration(checksum="bad"), migration(version=2), migration(phase="contract")]:
            self.assertFalse(self.post("updates/rollout", migrations={"core": [m]})["ok"])
        self.assertNotIn(("core", "deploy"), self.calls)
        self.health["core"] = dict(schema_version=1)
        for _ in range(2):
            self.assertTrue(self.post("updates/rollout", migrations={"core": [migration()]})["ok"])
        self.assertEqual(self.calls.count(("core", "migrate")), 1)
        self.assertLess(self.calls.index(("core", "dry-run")), self.calls.index(("core", "migrate")))
        self.assertEqual(len(self.status()["migrations"]), 1)

    def test_health_rollback_and_halt(self):
        for bad in [dict(ok=False), dict(db_read_write=False), dict(schema_version=3),
                    dict(heartbeat=900), dict(version="1")]:
            self.calls.clear()
            self.health["admin"] = bad
            r = self.post("updates/rollout")
            self.assertEqual(r["incident"]["component"], "admin")
            self.assertEqual(self.calls[-2:], [("admin", "restore"), ("core", "restore")])
            self.assertNotIn(("bots", "deploy"), self.calls)
            self.assertEqual(self.status()["components"][0]["current_version"], "1")
            self.assertIsNone(self.status()["active"])

    def test_lease_timeout_and_release(self):
        other = self.client()
        blocked = threading.Event()

        def stall(*args):
            if args[1] == "deploy":
                try:
                    other.handle("POST", "updates/rollout")
                except Busy:
                    blocked.set()
                threading.Event().wait(0.4)
            return self.adapter(*args)

        self.updates.call = stall
        r = self.post("updates/rollout", timeout_seconds=0.15)
        self.assertTrue(blocked.is_set())
        self.assertEqual(r["incident"]["reason"], "slot timeout")
        self.assertIn(("core", "restore"), self.calls)
        self.assertTrue(other.handle("POST", "recovery/snapshots")["ok"])

    def test_manual_restore(self):
        sid = self.post("updates/rollout")["snapshot_id"]
        self.post("recovery/snapshots")
        self.post("updates/rollback", component="admin", snapshot_id=sid)
        self.assertEqual([c["current_version"] for c in self.status()["components"][:2]], ["2", "1"])
        self.post("recovery/restore", snapshot_id=sid)
        self.assertEqual(self.calls[-7:], [(n, "restore") for n in reversed(ORDER)])

    def test_crash_window_survives_restart(self):
        self.post("updates/rollout")
        self.post("recovery/crash-report", component="core")
        self.now += 301
        self.updates = self.client()
        for i in range(3):
            r = self.post("recovery/crash-report", component="core")
            self.assertEqual(r["safe_mode"], i == 2)
        self.assertEqual(r["current_version"], "1")
        self.assertEqual(self.status()["incidents"][-1]["reason"], "crash loop")

    def test_abandoned_lease(self):
        sid = self.post("recovery/snapshots")["snapshot_id"]
        s = self.updates.load()
        s["active"] = dict(component="core", touched=["core"], expires=self.now - 1,
                           id="abandoned", snapshot_id=sid)
        self.updates.save(s, s["revision"])
        self.client().expire()
        self.assertIsNone(self.status()["active"])
        self.assertEqual(self.calls[-1], ("core", "restore"))

    def test_migration_startup_and_restore_failures(self):
        for action in ("dry-run", "migrate", "deploy"):
            self.calls.clear()

            def fail(*args):
                if args[1] in (action, "restore"):
                    return {"ok": False}
                return self.adapter(*args)

            self.updates.call = fail
            r = self.post("updates/rollout", migrations={"core": [migration()]})
            self.assertEqual(r["incident"]["action"], action)
            self.assertEqual(r["incident"]["restore_failed"], [] if action == "dry-run" else ["core"])
            self.assertIsNone(self.status()["active"])
            self.assertNotIn(("admin", "deploy"), self.calls)

    def test_http_routes(self):
        import json
        from pathlib import Path
        from unittest.mock import Mock, patch
        from agent_foreman.ui import server

        runner = Mock()
        runner.license.status.return_value = {"valid": True}
        runner.state.root = Path(self.root)
        self.enterContext(patch.dict("os.environ", FOREMAN_API_TOKEN="test", BLASTO_UPDATE_ADAPTERS="{}"))
        with patch("agent_foreman.ui.ThreadingHTTPServer") as http:
            server(runner)
            handler = http.call_args.args[1]

        def request(endpoint, body=None, auth=True):
            h = object.__new__(handler)
            h.headers = {"Authorization": "Bearer test"} if auth else {}
            h.command = "POST" if body is not None else "GET"
            h.path = "/api/" + endpoint
            h.send = Mock()
            self.assertTrue(h.route(body))
            self.assertEqual(h.send.call_args.kwargs.get("code", 200), 200 if auth else 401)
            return json.loads(json.dumps(h.send.call_args.args[0]))

        request("updates/rollout", {}, False)
        for path in ("health", "status", "updates/components", "recovery/status", "recovery/snapshots"):
            self.assertEqual(request(path)["api_version"], API["api_version"])
        self.assertTrue(all(step["status"] == "skipped" for step in request("updates/rollout", {})["steps"]))
        sid = request("recovery/snapshots", {})["snapshot_id"]
        for path in ("updates/rollback", "recovery/restore"):
            self.assertTrue(request(path, {"snapshot_id": sid})["ok"])
        self.assertEqual(request("recovery/crash-report", {"component": "core"})["crash_count"], 1)
