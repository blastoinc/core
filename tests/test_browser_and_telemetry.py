import json
import os
import time
import unittest
from collections import namedtuple
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.browser import ACTIONS
from blasto_node.control_plane import ControlPlane
from blasto_node.fleet import (
    METRICS, collect_worker_telemetry, detect_worker_capabilities, meets, select_worker, worker_report,
)
from blasto_node.models import Task
from blasto_node.ui import server

GIB = 2**30


def worker(name, *features, tools=None, disk=100 * GIB, load=0.0, slots=1, **fields):
    return dict(
        fields, node_id=name, max_concurrency=slots,
        capabilities={"os": "linux", "arch": "x86_64", "toolchains": tools or {}, "features": list(features)},
        telemetry={"disk_free_bytes": disk, "load_avg": [load, load, load], "cpu_count": 4},
    )


class TelemetryTests(unittest.TestCase):
    def test_collects_every_field(self):
        report = collect_worker_telemetry(active_workspaces=2, active_browser_sessions=1)
        self.assertEqual(set(report), {*METRICS, "load_avg", "hostname", "collected_at"})
        self.assertEqual((report["active_workspaces"], report["active_browser_sessions"]), (2, 1))
        self.assertGreater(report["disk_total_bytes"], 0)
        self.assertEqual(report["cpu_count"], os.cpu_count())
        json.dumps(report, allow_nan=False)

    def test_calculations(self):
        usage = namedtuple("usage", "total used free")(1000, 875, 125)
        meminfo = "MemTotal:  2048 kB\nMemFree:  10 kB\nMemAvailable:  512 kB\n"
        with patch("shutil.disk_usage", return_value=usage), patch("os.cpu_count", return_value=8), \
                patch("os.getloadavg", return_value=(0.456, 1, 2)), \
                patch("pathlib.Path.read_text", return_value=meminfo):
            report = collect_worker_telemetry()
        self.assertEqual((report["disk_used_bytes"], report["disk_free_bytes"]), (875, 125))
        self.assertEqual(report["disk_free_pct"], 12.5)
        self.assertEqual((report["mem_total_bytes"], report["mem_free_bytes"]), (2048 * 1024, 512 * 1024))
        self.assertEqual((report["cpu_count"], report["load_avg"]), (8, [0.46, 1, 2]))

    def test_unavailable_readings_are_empty(self):
        with patch("shutil.disk_usage", side_effect=OSError), patch("os.getloadavg", side_effect=OSError):
            report = collect_worker_telemetry("missing")
        self.assertIsNone(report["disk_free_pct"])
        self.assertIsNone(report["load_avg"])

    def test_capabilities(self):
        with patch("blasto_node.fleet.installed_toolchains", return_value={"python": "3.13.1", "docker": ""}), \
                patch("shutil.which", side_effect=lambda name: name == "chromium" and "/bin/chromium"):
            found = detect_worker_capabilities(3, 1)
        self.assertEqual(found["features"], ["browser", "docker"])
        self.assertEqual((found["max_concurrency"], found["active_jobs"]), (3, 1))
        self.assertEqual(found["toolchains"]["python"], "3.13.1")

    def test_report_is_validated(self):
        report = worker_report({"capabilities": {"toolchains": ["node"], "extra": 1}, "telemetry": {"cpu_count": 2}})
        self.assertEqual(report["capabilities"], {"os": "", "arch": "", "toolchains": {"node": ""}, "features": []})
        self.assertEqual(report["telemetry"]["cpu_count"], 2)
        self.assertEqual(worker_report({}), {})
        for bad in ({"telemetry": {"cpu_count": "2"}}, {"telemetry": {"load_avg": 1}},
                    {"capabilities": {"features": "browser"}}):
            with self.subTest(bad), self.assertRaises((TypeError, ValueError)):
                worker_report(bad)


class SelectionTests(unittest.TestCase):
    def pick(self, nodes, loads=None, home=None, **needs):
        chosen = select_worker(nodes, needs, loads or {}, home)
        return chosen and chosen["node_id"]

    def test_requirements(self):
        node = worker("a", "gpu", tools={"node": "20.9.0", "rust": ""}, disk=10 * GIB, labels=["office"])
        for needs, expected in (
            ({}, True),
            ({"required_capabilities": ["linux", "gpu", "node", "office"]}, True),
            ({"required_capabilities": ["darwin"]}, False),
            ({"required_features": ["gpu"]}, True),
            ({"required_features": ["node"]}, False),
            ({"required_toolchains": ["node", "rust"]}, True),
            ({"required_toolchains": ["flutter"]}, False),
            ({"required_toolchains": {"node": "20"}}, True),
            ({"required_toolchains": {"node": "20.10"}}, False),
            ({"required_toolchains": {"rust": "1.80"}}, False),
            ({"needs_browser": True}, False),
            ({"min_disk_free_bytes": 10 * GIB}, True),
            ({"min_disk_free_bytes": 10 * GIB + 1}, False),
        ):
            with self.subTest(needs):
                self.assertEqual(meets(node, needs), expected)

    def test_browser_and_disk_filters(self):
        nodes = [worker("a"), worker("b", "browser", disk=GIB), worker("c", "browser")]
        self.assertEqual(self.pick(nodes, needs_browser=True, min_disk_free_bytes=2 * GIB), "c")
        self.assertIsNone(self.pick(nodes, required_features=["gpu"]))

    def test_affinity_needs_a_capable_free_worker(self):
        nodes = [worker("a", load=0), worker("b", load=3), worker("c", load=2)]
        self.assertEqual(self.pick(nodes, preferred_worker_id="b", home="c"), "b")
        self.assertEqual(self.pick(nodes, home="c"), "c")
        self.assertEqual(self.pick(nodes, {"b": 1}, preferred_worker_id="b"), "a")
        self.assertEqual(self.pick(nodes, preferred_worker_id="missing"), "a")

    def test_ranking(self):
        self.assertEqual(self.pick([worker("a", slots=2), worker("b", slots=4)], {"a": 1, "b": 1}), "b")
        self.assertEqual(self.pick([worker("a", load=2), worker("b", load=1)]), "b")
        self.assertEqual(self.pick([worker("a", disk=GIB), worker("b", disk=2 * GIB)]), "b")
        self.assertIsNone(self.pick([worker("a")], {"a": 1}))

    def test_task_validation(self):
        Task("t", "p", required_toolchains={"node": "20.1"}, needs_browser=True)
        for bad in ({"needs_browser": 1}, {"required_features": "gpu"}, {"min_disk_free_bytes": -1},
                    {"required_toolchains": {"node": "latest"}}, {"preferred_worker_id": "../x"}):
            with self.subTest(bad), self.assertRaises(ValueError):
                Task("t", "p", **bad)


class ServerTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def open(self, path, data=None, token="offline-test", method=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        body = None if data is None else json.dumps(data).encode()
        return urlopen(Request(self.url + "/api/" + path, body, headers, method=method), timeout=5)

    def api(self, *args, **kwargs):
        with self.open(*args, **kwargs) as response:
            return json.load(response)

    def refused(self, status, *args, **kwargs):
        with self.assertRaises(HTTPError) as caught:
            self.api(*args, **kwargs)
        with caught.exception as response:
            self.assertEqual(response.code, status)
            return json.loads(response.read() or b"{}")

    def join(self, name, *features, **fields):
        token = self.api("nodes/tokens", {})["token"]
        report = worker(name, *features, **fields)
        self.api("nodes/register", dict(report, providers=["codex"]), token)
        return token

    def claim(self, name, token):
        task = self.api(f"nodes/{name}/claim", {}, token)["task"]
        return task and task["id"]


class RoutingTests(ServerTests):
    def test_only_a_capable_worker_claims(self):
        a, b = self.join("a"), self.join("b", "browser", tools={"node": "22.1.0"})
        self.api("tasks/submit", {"id": "t", "prompt": "Check it", "needs_browser": True,
                                  "required_toolchains": {"node": "20"}})
        self.assertIsNone(self.claim("a", a))
        self.assertEqual(self.claim("b", b), "t")

    def test_job_waits_briefly_for_a_better_worker(self):
        a, _ = self.join("a"), self.join("b")
        self.api("tasks/submit", {"id": "t", "prompt": "Check it", "preferred_worker_id": "b"})
        self.assertIsNone(self.claim("a", a))
        later = time.time() + 31
        with patch("blasto_node.fleet.time.time", return_value=later):
            self.assertEqual(self.claim("a", a), "t")

    def test_workspace_returns_to_its_worker(self):
        a, b = self.join("a", load=1), self.join("b", load=2)
        self.api("tasks/submit", {"id": "one", "prompt": "One", "workspace_affinity": "w", "preferred_worker_id": "b"})
        lease = self.api("nodes/b/claim", {}, b)
        self.api("nodes/b/complete", {"lease_id": lease["lease_id"], "status": "completed"}, b)
        self.api("tasks/submit", {"id": "two", "prompt": "Two", "workspace_affinity": "w"})
        self.assertIsNone(self.claim("a", a))
        self.assertEqual(self.claim("b", b), "two")

    def test_low_disk_is_skipped_until_a_heartbeat_reports_room(self):
        a = self.join("a", disk=GIB)
        self.api("tasks/submit", {"id": "t", "prompt": "Build", "min_disk_free_bytes": 5 * GIB})
        self.assertIsNone(self.claim("a", a))
        self.api("nodes/a/heartbeat", {"telemetry": {"disk_free_bytes": 6 * GIB}}, a)
        self.assertEqual(self.claim("a", a), "t")

    def test_batch_shares_requirements_and_rejects_invalid_ones(self):
        self.api("tasks/submit", {"needs_browser": True, "tasks": [
            {"id": "one", "prompt": "One"}, {"id": "two", "prompt": "Two", "needs_browser": False}]})
        self.assertTrue(self.api("jobs/one")["needs_browser"])
        self.assertFalse(self.api("jobs/two")["needs_browser"])
        self.refused(400, "tasks/submit", {"prompt": "Three", "needs_browser": "yes"})

    def test_workers_endpoint(self):
        a = self.join("a", "browser", tools={"node": "22.1.0"}, slots=2)
        self.api("tasks/submit", {"id": "t", "prompt": "Check it"})
        self.claim("a", a)
        self.api("browser/sessions", {})
        [found] = self.api("workers")["workers"]
        self.assertEqual((found["worker_id"], found["status"]), ("a", "online"))
        self.assertEqual(found["capabilities"], {
            "os": "linux", "arch": "x86_64", "toolchains": {"node": "22.1.0"}, "features": ["browser"],
            "max_concurrency": 2, "active_jobs": 1})
        self.assertEqual(found["telemetry"]["disk_free_bytes"], 100 * GIB)
        self.assertEqual(found["telemetry"]["active_browser_sessions"], 1)
        self.refused(401, "workers", token="wrong")
        self.refused(400, "nodes/a/heartbeat", {"telemetry": {"cpu_count": "many"}}, a)

    def test_sync_payload_reports_the_machine(self):
        runner = self.runner({"a": agent("pass")}, control_plane={"url": self.url, "project": "default"})
        batch, _ = ControlPlane(runner).batch()
        self.assertEqual(batch["capabilities"]["max_concurrency"], runner.config.max_jobs)
        self.assertGreater(batch["telemetry"]["disk_total_bytes"], 0)


class ContractTests(ServerTests):
    def test_capabilities_endpoint(self):
        self.assertEqual(self.api("capabilities"), {
            "ok": True, "service": "core", "api_version": "2026-12-22", "capabilities": {
                "schedules": True, "schedules_api_version": "v1", "flexible_schedules": True,
                "context_global": True, "memory_clear": True, "memory_export": True, "memory_import": True, "clear_epoch": True,
                "trust_guardrails": {
                    "api_version": "v1", "base": "/api/trust", "risk_tiers": True, "approvals": True,
                    "hard_caps": True, "audit": True, "undo": True, "scoped_leases": True, "secret_redaction": True,
                    "kill_switch": True, "dry_run": True, "circuit_breakers": True,
                },
                "db_backends": ["durable_object", "d1", "hyperdrive"],
                "database_options": ["hyperdrive_mysql", "d1"], "recommended_database": "hyperdrive_mysql",
                "object_backends": ["local", "r2", "s3", "azure_blob", "gcs", "node"],
                "component_auto_updates": True, "versioned_migrations": True, "crash_recovery_rollback": True,
                "health_recovery": True, "state_sync": True, "storage_policy": True,
                "model_servers": True, "file_servers": True, "workers_ai": True, "in_app_docs": True, "help_assistant": True,
                "ai_model_catalog": True, "model_migration": True, "speed_modes": True, "ai_key_overrides": True,
                "worker_telemetry": True, "capability_routing": True, "browser_control": True,
                "human_takeover": True, "browser_stream": True,
                "multi_tenant_workspaces": True, "project_sharing": True, "system_wide_bots": True,
                "shared_spaces": True, "vibe_bot_activity": True,
                "remote_desktop_control": True, "onepassword_connector": True, "core_secrets_vault": True,
                "remote_credential_fill": True, "remote_webauthn_bridge": True,
                "sso_broker": True,
                "invite_only_signup": False, "invite_codes": False, "waitlist": False, "waitlist_enabled": False,
                "setup_code_required": True,
                "guided_setup": True, "cloudflare_email": True, "multi_provider_email": True,
                "password_reset": True, "email_verification": True, "job_wait": True,
                "unified_intake": True, "dual_scored_queues": True}})

    def test_responses_are_versioned(self):
        for path in ("workers", "browser/sessions"):
            with self.subTest(path):
                found = self.api(path)
                self.assertEqual((found["ok"], found["api_version"]), (True, "2026-12-22"))
                self.assertEqual(self.refused(401, path, token="wrong"),
                                 {"ok": False, "api_version": "2026-12-22", "error": "unauthorized"})
        self.assertEqual(self.refused(404, "browser/sessions/missing"),
                         {"ok": False, "api_version": "2026-12-22", "error": "unknown_session"})
        self.assertEqual(self.refused(400, "browser/sessions", {"bot_id": "../x"}),
                         {"ok": False, "api_version": "2026-12-22", "error": "Invalid request or upstream failure"})
        self.assertNotIn("api_version", self.api("nodes"))


class BrowserSessionTests(ServerTests):
    def setUp(self):
        super().setUp()
        self.join("a")
        self.join("b", "browser", slots=2)

    def create(self, **fields):
        return self.api("browser/sessions", fields)

    def act(self, session, action, **fields):
        return self.api(f"browser/sessions/{session['id']}/action", dict(fields, action=action))

    def test_crud(self):
        made = self.create(bot_id="bot", workspace_id="w", initial_url="https://example.org/",
                           viewport={"width": 800, "height": 600})
        self.assertEqual((made["worker_id"], made["status"], made["controller"]), ("b", "active", "ai"))
        self.assertEqual((made["url"], made["viewport"]), ("https://example.org/", {"width": 800, "height": 600}))
        self.assertNotIn("page", made)
        path = "browser/sessions/" + made["id"]
        self.assertEqual(self.api(path), made)
        [listed] = self.api("browser/sessions?bot_id=bot")["sessions"]
        self.assertEqual(made, dict(listed, ok=True, api_version="2026-12-22"))
        self.assertEqual(self.api("browser/sessions?bot_id=other")["sessions"], [])
        self.assertNotEqual(self.create()["profile_id"], made["profile_id"])
        self.assertEqual(self.api(path, method="DELETE")["status"], "closed")
        self.assertEqual(len(self.api("browser/sessions?status=active")["sessions"]), 1)
        self.assertEqual(self.refused(409, path + "/action", {"action": "reload"})["error"], "session_closed")
        self.assertEqual(self.refused(404, "browser/sessions/missing")["error"], "unknown_session")
        self.refused(401, "browser/sessions", token="wrong")

    def test_placement(self):
        self.assertEqual(self.refused(409, "browser/sessions", {"worker_id": "a"})["error"], "no_capable_worker")
        self.create(worker_id="b")
        self.create()
        self.assertEqual(self.refused(409, "browser/sessions", {})["error"], "no_capable_worker")
        for bad in ({"initial_url": "file:///etc/passwd"}, {"initial_url": "https://user:pass@example.org"},
                    {"viewport": {"width": 0}}, {"bot_id": "../x"}):
            with self.subTest(bad):
                self.refused(400, "browser/sessions", bad)

    def test_every_action(self):
        session = self.create(initial_url="https://one.example/")
        calls = {
            "navigate": {"url": "https://two.example/"}, "click": {"x": 5, "y": 6},
            "type": {"selector": "#user", "text": "hunter2"}, "key": {"key": "Enter"}, "scroll": {"y": 40},
            "screenshot": {}, "dom_snapshot": {}, "back": {}, "forward": {}, "reload": {},
        }
        self.assertEqual(set(calls), set(ACTIONS))
        done = {name: self.act(session, name, **fields) for name, fields in calls.items()}
        self.assertTrue(all(result["ok"] for result in done.values()))
        self.assertEqual(done["navigate"]["session"]["url"], "https://two.example/")
        self.assertEqual(done["scroll"]["result"], {"scroll": [0, 40]})
        self.assertTrue(done["screenshot"]["result"]["screenshot"].startswith("data:image/"))
        self.assertIn('data-selector="#user"', done["dom_snapshot"]["result"]["dom"])
        self.assertEqual(done["back"]["session"]["url"], "https://one.example/")
        self.assertEqual(done["forward"]["session"]["url"], "https://two.example/")
        history = done["reload"]["session"]["actions"]
        self.assertEqual([entry["action"] for entry in history], list(calls))
        self.assertNotIn("hunter2", (self.local.state.root / "browser.json").read_text())
        path = f"browser/sessions/{session['id']}/action"
        for bad in ({"action": "eval"}, {"action": "click"}, {"action": "navigate", "url": "javascript:alert(1)"},
                    {"action": "type"}, {"action": "scroll", "x": "1"}):
            with self.subTest(bad):
                self.refused(400, path, bad)

    def test_control_lock(self):
        session = self.create()
        path = "browser/sessions/" + session["id"]
        human = {"action": "click", "x": 1, "y": 2, "actor": "human"}
        self.assertEqual(self.refused(409, path + "/action", human)["error"], "controlled_by_ai")
        taken = self.api(path + "/control", {"controller": "human", "actor": "sam", "reason": "Sign in"})
        self.assertEqual(taken["controller"], "human")
        self.assertEqual(taken["actions"][-1]["reason"], "Sign in")
        refusal = self.refused(409, path + "/action", {"action": "reload"})
        self.assertEqual((refusal["error"], refusal["controller"]), ("paused_for_human", "human"))
        self.assertEqual(self.api(path + "/action", human)["session"]["actions"][-1]["actor"], "human")
        self.assertEqual(self.refused(409, path + "/control", {"controller": "ai", "actor": "ai"})["error"],
                         "paused_for_human")
        self.assertEqual(self.api(path + "/control", {"controller": "ai"})["controller"], "ai")
        self.assertTrue(self.act(session, "reload")["ok"])
        self.refused(400, path + "/control", {"controller": "robot"})

    def test_actions_need_a_live_worker(self):
        session = self.create()
        later = time.time() + 1000
        with patch("blasto_node.fleet.time.time", return_value=later):
            refusal = self.refused(409, f"browser/sessions/{session['id']}/action", {"action": "reload"})
        self.assertEqual(refusal["error"], "worker_unavailable")

    def test_stream_and_view_token(self):
        session, other = self.create(initial_url="https://example.org/"), self.create()
        path = "browser/sessions/" + session["id"]
        frame = self.api(path + "/stream")
        self.assertEqual((frame["session_id"], frame["url"], frame["controller"]),
                         (session["id"], "https://example.org/", "ai"))
        self.assertTrue(frame["frame"].startswith("data:image/"))
        view = "/stream?view_token=" + frame["view_token"]
        seen = self.api(path + view, token="")
        self.assertEqual(seen["view_token"], frame["view_token"])
        # The token opens one stream and nothing else.
        self.refused(401, path + "/stream", token="")
        self.refused(401, path + view + "0", token="")
        self.refused(401, f"browser/sessions/{other['id']}" + view, token="")
        self.refused(401, path + view.replace("/stream", ""), token="")
        self.refused(401, path + view.replace("stream", "action"), {"action": "reload"}, token="")
        later = time.time() + 301
        with patch("blasto_node.browser.time.time", return_value=later):
            self.refused(401, path + view, token="")

        with self.open(path + "/stream?format=sse") as stream:
            self.assertEqual(stream.headers.get_content_type(), "text/event-stream")
            first = json.loads(stream.readline().removeprefix(b"data: "))
            self.assertEqual(first["status"], "active")
            self.api(path, method="DELETE")
            events = [json.loads(line[6:]) for line in stream if line.startswith(b"data: ")]
        self.assertEqual((events[-1]["status"], events[-1]["frame"]), ("closed", None))


if __name__ == "__main__":
    unittest.main()
