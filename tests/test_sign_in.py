"""A job whose worker is not signed in to the AI provider moves on to another worker."""

import os
from unittest.mock import patch

import test_smart_routing
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.fleet import untouched
from blasto_node.i18n import t
from blasto_node.ui import server


class SignInTests(RepoTestCase):
    api, register = test_smart_routing.SmartFleetTests.api, test_smart_routing.SmartFleetTests.register

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        self.api("config", {"providers": {"claude": {}}}, method="PUT")
        self.tokens = {}

    def worker(self, name):
        self.tokens[name] = self.register(name, max_concurrency=4)

    def ask(self, job):
        self.api("tasks/submit", {"id": job, "prompt": "Hello", "kind": "research", "work_type": "chat"})

    def claim(self, name):
        return self.api(f"nodes/{name}/claim", {}, self.tokens[name])

    def end(self, name, error, *steps):
        """Let a worker claim the next job and end it with this error. Return the job."""
        claimed = self.claim(name)
        events = [{"type": kind, "summary": kind, "data": {}} for kind in (*steps, "message", "result", "error")]
        events.insert(0, {"type": "status", "summary": "running", "data": {}})
        self.api(f"nodes/{name}/complete", {"lease_id": claimed["lease_id"], "status": "blocked",
                                            "provider": "claude", "error": error, "events": events}, self.tokens[name])
        return self.api("jobs/" + claimed["task"]["id"])

    def test_a_job_moves_on_until_no_worker_is_signed_in(self):
        self.worker("one")
        self.worker("two")
        self.ask("a")
        job = self.end("one", t("cli_not_signed_in"))
        self.assertEqual((job["status"], job["error"]), ("waiting", None))
        self.assertIsNone(self.claim("one")["task"])  # yields to the other worker
        job = self.end("two", t("cli_session_expired", "es"))
        self.assertEqual((job["status"], job["error"]), ("blocked", t("cli_session_expired", "es")))

    def test_a_signed_out_worker_yields_new_jobs_and_ends_one_that_nobody_takes(self):
        self.worker("one")
        self.worker("two")
        self.ask("a")
        self.end("one", t("cli_not_signed_in"))
        self.claim("two")
        self.ask("b")
        self.assertIsNone(self.claim("one")["task"])
        with patch("blasto_node.fleet._DEFER_S", 0):  # nobody else took it in time
            job = self.end("one", t("cli_not_signed_in"))
        self.assertEqual((job["task_id"], job["status"]), ("b", "blocked"))

    def test_other_errors_and_a_single_worker_end_the_job(self):
        self.worker("one")
        self.ask("a")
        self.assertEqual(self.end("one", t("cli_not_signed_in"))["status"], "blocked")
        self.worker("two")
        self.ask("b")
        self.assertEqual(self.end("two", t("cli_run_failed"))["status"], "blocked")

    def test_a_job_that_used_a_tool_never_starts_again(self):
        self.worker("one")
        self.worker("two")
        for job, step in (("a", "tool_call"), ("b", "stdout")):  # plain output may hide a tool
            self.ask(job)
            self.assertEqual(self.end("one", t("cli_session_expired"), step)["status"], "blocked")
            self.api("nodes/register", {"node_id": "one", "providers": ["claude"], "max_concurrency": 4}, self.tokens["one"])

    def test_only_a_complete_log_of_steps_proves_that_no_tool_ran(self):
        start, result = {"type": "status", "summary": "running"}, {"type": "result", "summary": "x"}
        self.assertTrue(untouched([start, {"type": "stderr"}, result]))
        for events in (None, [], [start], [result], [start, "x", result], [{"type": "status", "summary": "init"}, result]):
            with self.subTest(events=events):
                self.assertFalse(untouched(events))
