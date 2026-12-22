"""Credentials at the subprocess, event stream, and leased HTTP provider boundaries."""

import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman import Daemon, Task
from agent_foreman.cli import build_parser
from agent_foreman.connections import SecretStore
from agent_foreman.control_plane import ControlPlane
from agent_foreman.events import current_sink, recent
from agent_foreman.fleet import Worker, request_json
from agent_foreman.providers.base import TaskSecrets
from agent_foreman.ui import server


class WorkerSecretsTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_SECRET_KEY="test-encryption-key", GH_TOKEN="machine-token",
                                     FOREMAN_OAUTH_GITHUB_CLIENT_SECRET="test-oauth-key", SESSION_SECRET="session-key",
                                     FOREMAN_WORKER_TOKEN="worker-token", FOREMAN_API_TOKEN="test-admin"))
        os.environ.pop("DEPLOY_VALUE", None)

    def test_local_environment_prompt_and_captured_output(self):
        runner = self.runner({"cli": agent("""
import json, os, pathlib, sys
v = os.environ["DEPLOY_VALUE"]
assert os.environ["GH_TOKEN"] == os.environ["GITHUB_TOKEN"] == "github-account-token"
assert not any(k in os.environ for k in ("HIDDEN", "FOREMAN_SECRET_KEY", "FOREMAN_OAUTH_GITHUB_CLIENT_SECRET",
                                         "SESSION_SECRET", "FOREMAN_API_TOKEN", "FOREMAN_WORKER_TOKEN"))
assert "DEPLOY_VALUE" in sys.argv[1] and "Work" in sys.argv[1]
assert v not in sys.argv[1] and "HIDDEN" not in sys.argv[1]
print("stdout", v)
print(json.dumps({"data": v}), file=sys.stderr)
pathlib.Path("report.md").write_text("report " + v)
""")}, control_plane={"project": "demo", "url": "https://example.org"})
        store = SecretStore(runner.state.root)
        store.create({"name": "DEPLOY_VALUE", "value": 'alpha-value\n"beta-value"', "projects": ["demo"]})
        store.create({"provider": "github", "account_label": "Work", "env": {"GITHUB_TOKEN": "github-account-token"}})
        store.create({"name": "HIDDEN", "value": "other-value", "projects": ["default"]})
        [job] = runner.run([Task("deploy", "Research", kind="research")], execute=True)
        self.assertEqual(job.status, "review", job.error)
        self.assertEqual(job.prompt, "Research")
        directory = runner.state.job_dir(job.task_id)
        self.assertIn("stdout", {e["type"] for e in recent(directory)})
        self.assertIn("stderr", {e["type"] for e in recent(directory)})
        for name in ("report.md", "1-cli.log", "events.jsonl"):
            output = (directory / name).read_text()
            self.assertIn("[REDACTED]", output)
            self.assertNotIn("alpha-value", output)
            self.assertNotIn("beta-value", output)
        self.assertNotIn("alpha-value", repr(ControlPlane(runner).batch()))
        self.assertNotIn("DEPLOY_VALUE", os.environ)
        self.assertEqual(os.environ["GH_TOKEN"], "machine-token")
        self.assertEqual(runner.providers["cli"].config.env, {})

    def test_provider_events_errors_and_unsafe_patch(self):
        runner = self.runner({"cli": agent('import os; open("leak", "w").write(os.environ["DEPLOY_VALUE"])')})
        secret = "confidential-value"
        SecretStore(runner.state.root).create({"name": "DEPLOY_VALUE", "value": secret})

        def faulty(*args, **kwargs):
            current_sink.get()("tool_call", secret, {"nested": [{secret: secret}]})
            raise ValueError(secret)

        with patch.object(runner.providers["cli"], "run", side_effect=faulty):
            [job] = runner.run([Task("fault", "test")], execute=True)
        self.assertEqual(job.status, "blocked")
        self.assertIn("[REDACTED]", job.error)
        [job] = runner.run([Task("leak", "test")], execute=True)
        self.assertEqual(job.status, "blocked")
        self.assertIn("patch contains", job.error)
        for path in (runner.state.root / "jobs").rglob("*"):
            if path.is_file():
                self.assertNotIn(secret, path.read_text())

    def test_concurrent_attempts_keep_environments_isolated(self):
        runner = self.runner({"cli": agent("""
import os, sys, time
time.sleep(.05)
assert os.environ["DEPLOY_VALUE"] == "private-" + sys.argv[1].splitlines()[0]
""", max_concurrency=2)})
        sha = runner.resolve_ref()
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(runner.run_task, Task(key, key), sha, threading.Event(),
                                secrets=TaskSecrets({"DEPLOY_VALUE": "private-" + key}))
                    for key in ("one", "two")]
            for future in jobs:
                self.assertEqual(future.result(timeout=5).status, "review")
        self.assertNotIn("DEPLOY_VALUE", os.environ)
        self.assertNotIn("DEPLOY_VALUE", runner.providers["cli"].build_env())

    def test_rollover_keeps_vault_and_fleet_live(self):
        runner = self.runner({"cli": agent("pass")})
        root = runner.state.root
        SecretStore(root).create({"name": "DEPLOY_VALUE", "value": "machine-value"})
        (root / "fleet.json").write_text("{}")
        runner.state.enqueue([Task("old", "go")])
        Daemon(runner, "tasks.json")._archive()
        self.assertEqual(SecretStore(root).resolve(), {"DEPLOY_VALUE": "machine-value"})
        self.assertTrue((root / "fleet.json").exists())
        [archive] = self.repo.glob(".agent-foreman-archive-*")
        self.assertFalse((archive / "secrets.json").exists())

    def test_http_provider_can_claim_only_after_vault_key_is_available(self):
        os.environ.pop("OPENROUTER_API_KEY", None)
        local = self.runner({"fake": agent("pass")})
        base = serve(self, server(local, port=0))

        def admin(path, data, method=None):
            return request_json(base + "/api/" + path, "test-admin", data, method)

        admin("config", {"providers": {"openrouter": {"model": "test:free"}}}, "PUT")
        token = admin("nodes/tokens", {})["token"]
        config = self.tmp / "worker.json"
        config.write_text(json.dumps({"repo": str(self.repo), "state_dir": "worker"}))
        args = build_parser().parse_args(["worker", "--control-plane", "https://example.org",
                                          "--token", token, "--local-config", str(config), "--node-id", "node"])
        worker = Worker(args)
        worker.base = base + "/api/"
        worker.reload()
        self.addCleanup(worker.pool.shutdown)
        admin("tasks/submit", {"spec": "Build it"})
        self.assertIsNone(worker.api("nodes/node/claim", {})["task"])
        key = "openrouter-example-token"
        admin("connections", {"provider": "openrouter", "account_label": "Dev", "env": {"OPENROUTER_API_KEY": key}})
        task = worker.api("nodes/node/claim", {})["task"]
        self.assertNotIn(key, json.dumps(task))
        with patch("agent_foreman.providers.http.urllib.request.urlopen") as chat:
            response = chat.return_value.__enter__.return_value
            response.read.return_value = json.dumps({"choices": [{"message": {"content": '{"files":{}}'}}]})
            worker.licensed_until = float("inf")  # Direct execution skips the Core heartbeat.
            result = worker.execute(task, worker.runner, threading.Event())
            request = chat.call_args.args[0]
        self.assertEqual(result["status"], "review")
        self.assertEqual(request.get_header("Authorization"), "Bearer " + key)
        self.assertIn(b"Dev", request.data)
        self.assertIn(b"OPENROUTER_API_KEY", request.data)
        self.assertNotIn(key, repr((request.data, result)))
