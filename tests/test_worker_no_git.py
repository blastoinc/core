"""Fleet workers whose workspace is empty or not a git repository."""

import json
import os
import threading
from unittest.mock import patch

from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node.cli import build_parser
from blasto_node.fleet import Worker, request_json
from blasto_node.i18n import t
from blasto_node.models import ProviderConfig
from blasto_node.providers.codex import CodexProvider
from blasto_node.ui import server

LIST = "import os; print('cwd', os.getcwd(), sorted(os.listdir()))"


class WorkerWithoutGitTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin", BLASTO_CORE_SAFETY_REQUIRED="false",
                                     GH_TOKEN="", GITHUB_TOKEN=""))
        self.base = serve(self, server(self.runner({"fake": agent("pass")}, state_dir=str(self.tmp / "core")),
                                       port=0)) + "/api/"
        self.token = self.api("nodes/tokens", {})["token"]
        self.api("config", {"providers": {"grok": {}}}, method="PUT")
        self.workspace = self.tmp / "workspace"
        self.workspace.mkdir()

    def api(self, path, data=None, method=None):
        return request_json(self.base + path, "admin", data, method)

    def worker(self, code=LIST, workspace=None, **local):
        config = self.tmp / "local.json"
        config.write_text(json.dumps({"repo": str(workspace or self.workspace), "providers": {"grok": agent(code)},
                                      **local}))
        worker = Worker(build_parser().parse_args([
            "worker", "--control-plane", "https://example.org", "--token", self.token,
            "--local-config", str(config), "--node-id", "node", "--execute"]))
        worker.base = self.base
        worker.reload()
        self.addCleanup(worker.pool.shutdown)
        return worker

    def run_job(self, worker, **task):
        """Submit, lease, run and report one job through the real worker loop."""
        self.api("tasks/submit", {"id": "job", **task})
        worker.tick()
        [(future, directory, _)] = worker.active.values()
        future.result(timeout=20)
        worker.tick()
        return self.api("jobs/job"), directory

    def execute(self, worker, **job):
        """Run a leased job that Core would not offer to this worker."""
        worker.licensed_until = float("inf")
        with patch("blasto_node.control_plane.fetch_node_secrets", return_value={"env": {}})  # full lease response when with_providers=True:
            return worker.execute({"id": "job", "prompt": "Fix the parser", **job}, worker.runner, threading.Event())

    def test_chat_runs_in_empty_workspace(self):
        worker = self.worker(state_dir=str(self.tmp / "state"))
        with self.assertNoLogs(level="WARNING"):  # checkpoints are saved without a git ref
            job, directory = self.run_job(worker, prompt="Hello there", work_type="chat")
        self.assertEqual("review", job["status"], job)
        self.assertFalse(job.get("patch"))
        log = (directory / "1-grok.log").read_text()
        self.assertIn(" []", log)
        self.assertNotIn(str(self.workspace), log)
        self.assertEqual([], list(self.workspace.iterdir()))

    def test_scratch_has_workspace_files_but_no_state(self):
        (self.workspace / "docs").mkdir()
        (self.workspace / "docs/notes.txt").write_text("notes")
        code = LIST + "; open('docs/notes.txt', 'w').write('changed'); open('report.md', 'w').write('done')"
        job, directory = self.run_job(self.worker(code), prompt="Look into it", kind="research")
        self.assertEqual("review", job["status"], job)
        self.assertEqual("done", job["report"])
        self.assertIn("['docs']", (directory / "1-grok.log").read_text())
        self.assertEqual("notes", (self.workspace / "docs/notes.txt").read_text())
        self.assertFalse((self.workspace / ".git").exists())

    def test_tasks_that_do_not_need_git(self):
        worker = self.worker()
        for job in ({"work_type": "voice"}, {"work_type": "review_analysis"}, {"prompt": "What is a monad?"},
                    {"bot_id": "helper"}):
            with self.subTest(job):
                result = self.execute(worker, **job)
                self.assertEqual("review", result["status"], result)

    def test_empty_git_directory_is_not_a_checkout(self):
        (self.workspace / ".git").mkdir()
        self.assertEqual("review", self.execute(self.worker(), work_type="chat")["status"])

    def test_code_task_is_blocked_with_clear_error(self):
        job, _ = self.run_job(self.worker(), prompt="Fix the parser")
        self.assertEqual("blocked", job["status"])
        self.assertEqual(t("worker_git_required", path=self.workspace), job["error"])
        self.assertIn("not a git checkout", job["error"])

    def test_repo_and_auto_pr_need_git(self):
        error = t("worker_git_required", path=self.workspace)
        self.assertEqual({"status": "blocked", "error": error},
                         self.execute(self.worker(), repo="team/demo", kind="research"))
        worker = self.worker(coordinator={"auto_pr": True})
        self.assertEqual(error, self.execute(worker, prompt="What is a monad?")["error"])
        self.assertEqual("review", self.execute(worker, prompt="Hi", work_type="chat")["status"])

    def test_missing_git_binary(self):
        run = "blasto_node.runner.subprocess.run"
        with patch(run, side_effect=FileNotFoundError(2, "No such file or directory", "git")):
            self.assertEqual("review", self.execute(self.worker(), work_type="chat")["status"])
            result = self.execute(self.worker(workspace=self.repo), work_type="chat")
        self.assertEqual("blocked", result["status"])
        self.assertIn("'git'", result["error"])

    def test_git_checkout_is_unchanged(self):
        worker = self.worker(EDIT, workspace=self.repo)
        job, directory = self.run_job(worker, prompt="Fix tests")
        self.assertEqual("review", job["status"], job)
        self.assertIn("tracked.txt", job["patch"])
        record = json.loads((directory / "job.json").read_text())
        self.assertEqual(self.git("rev-parse", "HEAD").strip(), record["base_sha"])
        self.assert_repo_untouched()

    def test_git_errors_in_a_checkout_are_reported(self):
        result = self.execute(self.worker(workspace=self.repo, ref="missing"), work_type="chat")
        self.assertEqual("blocked", result["status"])
        self.assertIn("git rev-parse failed", result["error"])
        result = self.execute(self.worker(workspace=self.repo), repo="team/demo")  # no origin
        self.assertIn("git remote failed", result["error"])

    def test_codex_skips_its_repository_check_only_without_git(self):
        provider = CodexProvider(ProviderConfig("codex", "codex"))
        self.assertNotIn("--skip-git-repo-check", provider.build_command("hi"))
        provider.git_workspace = False
        self.assertIn("--skip-git-repo-check", provider.build_command("hi"))
