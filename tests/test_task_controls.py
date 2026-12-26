"""Pause, resume, stop and delete for single tasks."""

import contextlib
import io
import json
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import test_fleet
from test_daemon import WAIT_S, DaemonTestCase
from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node import JobRecord, Task
from blasto_node.cli import main
from blasto_node.control_plane import ControlPlane
from blasto_node.coordinator import Coordinator
from blasto_node.models import ACTIONS, ProviderResult, transition
from blasto_node.ui import server

STATUSES = ("waiting", "running", "review", "needs_human", "blocked", "paused", "stopped")


class StateTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.local = self.runner({"a": agent(EDIT)})
        self.store = self.local.state

    def test_transitions(self):
        for action, (sources, result) in ACTIONS.items():
            for status in STATUSES:
                with self.subTest(action=action, status=status):
                    self.assertEqual(transition("delete", status), "deleted")
                    if status in sources:
                        self.assertEqual(transition(action, status), result)
                    else:
                        with self.assertRaises(ValueError):
                            transition(action, status)
        with self.assertRaises(ValueError):
            transition("explode", "waiting")

    def test_typescript_has_the_same_transitions(self):
        source = (Path(__file__).parents[1] / "cloudflare/src/fleet.ts").read_text()
        found = re.findall(r'(\w+): \{ from: (\[.*?\]), to: "(\w+)" \}', source)
        self.assertEqual({a: (tuple(json.loads(f)), t) for a, f, t in found}, ACTIONS)

    def test_held_tasks_do_not_run(self):
        task = Task("T", "x")
        for action in ("pause", "stop"):
            self.store.save(JobRecord("T", "S", "x"))
            self.store.control("T", action)
            self.assertEqual(self.local.run([task], execute=True), [])
            self.store.control("T", "resume")
            self.assertEqual(self.local.pending([task]), [task])
        [record] = self.local.run([task], execute=True)
        self.assertEqual(record.status, "review")

    def test_resume_during_http_request_discards_old_attempt(self):
        runner = self.runner({"a": dict(type="openai_compatible", model="demo", cost="free",
                                        options={"base_url": "https://example.test"})})
        task = Task("T", "edit")

        def respond(request, timeout):
            runner.state.control("T", "pause")
            runner.state.control("T", "resume")
            return response("stale")

        def response(text):
            content = json.dumps({"files": {"tracked.txt": text}})
            return io.BytesIO(json.dumps({"choices": [{"message": {"content": content}}]}).encode())

        with patch("urllib.request.urlopen", respond), patch("blasto_node.providers.http.apply_files") as apply:
            [first] = runner.run([task], execute=True)
            apply.assert_not_called()
        self.assertEqual(first.status, "waiting")
        self.assertFalse((runner.state.job_dir("T") / "change.patch").exists())
        with patch("urllib.request.urlopen", return_value=response("fresh")):
            [second] = runner.run([task], execute=True)
        self.assertEqual(second.status, "review")
        self.assertIn("+fresh", Path(second.patch_path).read_text())

    def test_delete_leaves_a_hidden_tombstone(self):
        task = Task("T", "x")
        self.local.run([task], execute=True)
        self.store.control("T", "delete")
        self.assertEqual(self.store.all(), [])
        self.assertEqual([p.name for p in self.store.job_dir("T").iterdir()], ["job.json"])
        self.assertEqual(self.local.run([task], execute=True), [])
        for action in ("resume", "delete"):
            with self.assertRaisesRegex(ValueError, "no recorded job"):
                self.store.control("T", action)
        [record] = self.local.run([Task("T", "a new prompt")], execute=True)
        self.assertEqual(record.status, "review")

    def test_unknown_task_has_no_side_effects(self):
        with self.assertRaises(ValueError):
            self.store.control("nope", "pause")
        self.assertFalse(self.store.root.exists())

    def test_late_result_does_not_undo_a_hold(self):
        for action, status in (("pause", "paused"), ("stop", "stopped")):
            self.store.save(JobRecord(action, "S", "x", status="running"))
            self.store.control(action, action)
            self.store.save(JobRecord(action, "S", "x", status="review"))
            self.assertEqual(self.store.load(action).status, status)

    def test_deleted_plan_keeps_its_tasks(self):
        plan = Task("P", "x", kind="plan")
        self.store.save(JobRecord("P", "S", "x", kind="plan", status="review"))
        (self.store.job_dir("P") / "tasks.json").write_text('[{"id": "child", "prompt": "y"}]')
        self.store.control("P", "delete")
        self.assertEqual([t.id for t in Coordinator(self.local).expand([plan])], ["P", "child"])

    def test_cli(self):
        config = self.tmp / "queue.json"
        config.write_text(json.dumps(self.config({"a": agent(EDIT)})))
        self.store.save(JobRecord("T", "S", "x"))
        for action, code, text in (("pause", 0, "T paused"), ("pause", 2, "cannot pause"),
                                   ("resume", 0, "T waiting"), ("stop", 0, "T stopped"),
                                   ("delete", 0, "T deleted"), ("delete", 2, "no recorded job")):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                self.assertEqual(main([action, "-c", str(config), "T"]), code)
            self.assertIn(text, out.getvalue())


class RunningTests(DaemonTestCase):
    """The daemon runs in one thread while another changes job state, like the CLI does."""

    def wait_for(self, condition):
        deadline = time.monotonic() + WAIT_S
        while not condition():
            self.assertLess(time.monotonic(), deadline, "condition never held")
            time.sleep(0.01)

    def background(self, daemon):
        thread = threading.Thread(target=daemon.run)
        thread.start()

        def finish():
            self.state.mkdir(exist_ok=True)
            (self.state / "STOP").touch()
            thread.join(WAIT_S)

        self.addCleanup(finish)

    def test_pause_interrupts_one_task_and_resume_restarts_it(self):
        self.tasks("held", "other")
        release = threading.Event()
        self.addCleanup(release.set)

        def behave(prompt, cwd, cancel):
            if prompt == "other":  # keeps the queue draining throughout
                release.wait(WAIT_S)
            elif self.prompts().count("held") == 1:
                self.assertTrue(cancel.wait(WAIT_S))
                return ProviderResult(ok=False, error="cancelled")

        daemon = self.daemon(behave, max_cycles=None)
        self.background(daemon)
        store = daemon.runner.state
        self.wait_for(lambda: len(self.calls) == 2)
        store.control("held", "pause")
        self.wait_for(lambda: daemon.runner.router.states["a"].active == 1)
        time.sleep(0.3)
        self.assertEqual(self.status(), {"held": "paused", "other": "running"})
        self.assertEqual(self.prompts().count("held"), 1)
        store.control("held", "resume")
        self.wait_for(lambda: self.status().get("held") == "review")
        self.assertEqual(self.status()["other"], "running")
        release.set()
        self.wait_for(lambda: self.status().get("other") == "review")

    def test_delete_running_task(self):
        self.tasks("T")

        def behave(prompt, cwd, cancel):
            self.assertTrue(cancel.wait(WAIT_S))
            return ProviderResult(ok=False, error="cancelled")

        daemon = self.daemon(behave, max_cycles=None)
        self.background(daemon)
        store = daemon.runner.state
        self.wait_for(lambda: len(self.calls) == 1)
        store.control("T", "delete")
        self.wait_for(lambda: daemon.runner.router.states["a"].active == 0)
        self.wait_for(lambda: [p.name for p in store.job_dir("T").iterdir()] == ["job.json"])
        time.sleep(0.2)
        self.assertEqual((len(self.calls), store.all()), (1, []))

    def test_only_paused_tasks_hold_a_rollover(self):
        self.tasks("old")
        daemon = self.daemon()
        daemon._cycle()
        store = daemon.runner.state
        for status, expected in (("paused", "keep"), ("stopped", "rollover")):
            store.save(JobRecord("extra", "S", "x", status=status))
            self.assertEqual(daemon._next_action([Task("new", "y")]), expected)
            store.control("extra", "resume")


class DashboardControlTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    node = test_fleet.FleetTests.node
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def test_local_jobs(self):
        self.local.state.save(JobRecord("T", "S", "x"))
        self.api("jobs/T/pause", {})
        state = self.api("state")
        self.assertEqual((state["jobs"][0]["status"], state["counts"]["paused"]), ("paused", 1))
        self.rejected(400, "jobs/T/pause", {})
        self.rejected(404, "jobs/T/explode", {})
        self.api("jobs/T/resume", {})
        self.assertEqual(self.api("jobs/T")["status"], "waiting")
        self.api("jobs/T/delete", {})
        self.assertEqual(self.api("state")["jobs"], [])
        gone = self.api("jobs/T")
        self.assertEqual((gone["task_id"], gone["status"], gone["deleted"]), ("T", "deleted", True))
        self.api("jobs/T/delete", {})  # repeating a delete is safe

    def test_fleet_jobs(self):
        token = self.node("a")
        self.api("tasks/submit", {"tasks": [{"id": i, "prompt": "x"} for i in ("one", "two")]})

        def claim():
            return self.api("nodes/a/claim", {}, token)

        def leases():
            return self.api("nodes/a/heartbeat", {"lease_ids": []}, token)["lease_ids"]

        self.api("jobs/one/pause", {})
        lease = claim()
        self.assertEqual(lease["task"]["id"], "two")  # the paused task is skipped
        self.assertIsNone(claim()["task"])

        for action, status in (("pause", "paused"), ("stop", "stopped")):
            self.api("jobs/two/" + action, {})
            self.assertEqual(leases(), [])  # tells the worker to kill the agent
            self.rejected(409, "nodes/a/complete", dict(lease_id=lease["lease_id"], status="review"), token)
            self.assertEqual(self.api("jobs/two")["status"], status)
            self.assertIsNone(claim()["task"])
            self.api("jobs/two/resume", {})
            lease = claim()
            self.assertEqual(lease["task"]["id"], "two")

        self.api("jobs/two/delete", {})
        self.assertEqual(leases(), [])
        self.rejected(409, "nodes/a/complete", dict(lease_id=lease["lease_id"], status="review"), token)
        gone = self.api("jobs/two")
        self.assertEqual((gone["status"], gone["cancelled"], gone["previous_status"]), ("deleted", True, "running"))
        self.rejected(400, "jobs/one/pause", {})
        self.api("tasks/submit", {"id": "two", "prompt": "again"})
        self.assertEqual(self.api("jobs/two")["status"], "waiting")
        self.rejected(401, "jobs/one/delete", {}, token)

    def test_restart_after_a_question_drops_the_older_answer(self):
        token = self.node("a")
        self.api("tasks/submit", {"id": "ask", "prompt": "x"})
        for answer in ("first", None):
            lease = self.api("nodes/a/claim", {}, token)
            self.api("nodes/a/complete", dict(lease_id=lease["lease_id"], status="needs_human",
                                              human_question="Which?"), token)
            if answer:
                self.api("jobs/ask/answer", {"answer": answer})
        self.api("jobs/ask/stop", {})
        self.api("jobs/ask/resume", {})
        self.assertNotIn("human_answer", self.api("nodes/a/claim", {}, token)["task"])

    def test_control_plane_commands(self):
        received = []
        replies = [{"tasks": [{"id": "1", "task_id": "T", "action": "pause"},
                              {"id": "2", "task_id": "T", "action": "pause"},
                              {"id": "3", "task_id": "gone", "action": "delete"}]}, {}]

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(replies.pop(0)).encode())

            def log_message(self, *args):
                pass

        url = serve(self, ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        runner = self.runner({"a": agent("pass")}, control_plane=dict(url=url, project="demo"))
        runner.state.save(JobRecord("T", "S", "x"))
        client = ControlPlane(runner)
        self.assertTrue(client.sync())
        self.assertEqual(runner.state.load("T").status, "paused")
        self.assertFalse((runner.state.root / "STOP").exists())  # the queue itself keeps going
        self.assertTrue(client.sync())
        self.assertEqual(received[1]["ack"], ["1", "2", "3"])
