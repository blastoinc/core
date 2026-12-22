import contextlib
import io
import json
import os
import urllib.request
from pathlib import Path
from unittest.mock import patch

from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman import JobRecord, load_config
from agent_foreman.cli import main
from agent_foreman.ui import server

FAKE = """
import sys
if sys.argv[1].startswith("Return only a JSON array"):
    print('[{"id":"planned","prompt":"inspect","kind":"research"}]')
else:
    print("done")
"""


class StandaloneTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(contextlib.chdir(self.repo))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(patch.dict(os.environ, BLASTO_INVITE_CODES="TEST", FOREMAN_API_TOKEN=""))
        self.config_path = Path("agent-foreman.json")
        self.cfg = self.config({"fake": agent(FAKE)})
        self.config_path.write_text(json.dumps(self.cfg))
        Path("tasks.json").write_text('[{"id":"T","prompt":"inspect","kind":"research"}]')

    def test_init(self):
        self.config_path.unlink()
        self.assertEqual(main(["init"]), 0)
        self.assertIsNone(load_config(self.config_path).control_plane)
        self.assertIn("inspect", Path("tasks.json").read_text())
        self.config_path.write_text("keep")
        Path("tasks.json").unlink()
        self.assertEqual(main(["init"]), 0)
        self.assertEqual(self.config_path.read_text(), "keep")
        self.assertTrue(json.loads(Path("tasks.json").read_text()))

    def test_local_workflows(self):
        with patch("agent_foreman.control_plane.ControlPlane") as client:
            self.workflows()
            client.assert_not_called()

    def test_connected_workflows(self):
        self.cfg["control_plane"] = {"url": "https://example.invalid", "project": "demo"}
        self.config_path.write_text(json.dumps(self.cfg))
        with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(b"{}")) as send:
            self.workflows()
        self.assertGreaterEqual(send.call_count, 5)
        jobs = json.loads(send.call_args.args[0].data)["state"]["jobs"]
        self.assertTrue(any(j["task_id"] == "Q" and j["human_answer"] for j in jobs))

    def workflows(self):
        Path("spec.md").write_text("inspect")
        for args in (["providers"], ["plan"], ["plan-specs", "spec.md", "--execute", "--out", "plan.json"],
                     ["run", "--execute"], ["status"], ["coordinate", "plan.json", "--execute"],
                     ["watch", "--execute", "--max-cycles", "1"]):
            self.assertEqual(main(args), 0, args)
        state = self.runner(self.cfg["providers"]).state
        self.assertEqual(state.load("planned").status, "review")
        self.assertEqual(state.load("T").status, "review")
        state.save(JobRecord("Q", "S", "ask", status="needs_human", human_question={"question": "?"}))
        self.assertEqual(main(["answer", "Q", "yes"]), 0)
        self.assertEqual(state.load("Q").human_answer["answer"], "yes")

    def test_ui(self):
        def local(runner, host, port):
            httpd = server(runner, host, port)
            url = serve(self, httpd)

            def inspect():
                setup = urllib.request.Request(url + "/auth/setup", json.dumps(dict(invite_code="TEST", username="me", password="test")).encode(),
                                               {"Content-Type": "application/json", "Origin": url})
                with urllib.request.urlopen(setup, timeout=3) as response:
                    cookie = response.headers["Set-Cookie"].split(";")[0]
                request = urllib.request.Request(url + "/api/state", headers={"Cookie": cookie})
                with urllib.request.urlopen(request, timeout=3) as response:
                    self.assertIn("fake", json.load(response)["provider_metrics"])

            httpd.serve_forever = inspect
            return httpd

        with patch("agent_foreman.cli.ui.server", local):
            self.assertEqual(main(["ui", "--port", "0"]), 0)

    def test_update(self):
        with patch("agent_foreman.updater.urllib.request.urlopen", side_effect=[
            io.BytesIO(b'{"sha":"abc"}'), io.BytesIO(b'[project]\nversion="0.2.1"')
        ]):
            self.assertEqual(main(["update", "--check"]), 0)

    def test_down_control_plane_and_url_override(self):
        self.cfg["control_plane"] = {"url": "https://old.invalid", "project": "demo"}
        self.config_path.write_text(json.dumps(self.cfg))
        with patch("urllib.request.urlopen", side_effect=OSError("offline")) as send, self.assertLogs():
            self.assertEqual(main(["run", "--execute", "--control-plane", "https://new.invalid"]), 0)
        request = send.call_args.args[0]
        self.assertEqual(request.full_url, "https://new.invalid/api/sync/heartbeat")
        self.assertEqual(json.loads(request.data)["project"], "demo")
        self.assertEqual(self.runner(self.cfg["providers"]).state.load("T").status, "review")
