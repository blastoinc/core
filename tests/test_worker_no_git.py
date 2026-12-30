"""Fleet workers whose workspace is empty or not a git repository."""

import copy
import json
import os
import subprocess
import threading
import time
from pathlib import Path
from concurrent.futures import Future
from unittest.mock import patch

from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node.cli import build_parser
from blasto_node.fleet import REPLY_LIMIT, TRUNCATED, Worker, request_json
from blasto_node.i18n import t
from blasto_node.models import ProviderConfig
from blasto_node.providers.codex import CodexProvider
from blasto_node.pulls import sync_clone
from blasto_node.runner import StateStore
from blasto_node.ui import server

LIST = "import os; print('cwd', os.getcwd(), sorted(os.listdir()))"


class WorkerWithoutGitTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin", GH_TOKEN="", GITHUB_TOKEN=""))
        self.base = serve(self, server(self.runner({"fake": agent("pass")}, state_dir=str(self.tmp / "core")),
                                       port=0)) + "/api/"
        self.token = self.api("nodes/tokens", {})["token"]
        self.api("config", {"providers": {"grok": {}}}, method="PUT")
        self.workspace = self.tmp / "workspace"
        self.workspace.mkdir()
        self.enterContext(patch("blasto_node.pulls.ORIGIN", self.tmp.as_uri()))  # stands in for GitHub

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

    def execute(self, worker, env=(), **job):
        """Run a leased job without Core. Each one gets its own state, as in the worker loop."""
        worker.licensed_until = float("inf")
        runner = copy.copy(worker.runner)
        runner.state = StateStore(self.tmp / "leases" / str(time.monotonic_ns()))
        with patch("blasto_node.control_plane.fetch_node_secrets", return_value={"env": dict(env)}):
            return worker.execute({"id": "job", "prompt": "Fix the parser", **job}, runner, threading.Event())

    def remote(self, name="team/demo"):
        """Publish the test repository under this name and return its path."""
        path = self.tmp / (name + ".git")
        self.git("clone", "-q", "--bare", str(self.repo), str(path))
        return path

    def commit(self, remote, text):
        (self.repo / "tracked.txt").write_text(text)
        self.git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", text)
        self.git("push", "-q", str(remote), "HEAD")

    @staticmethod
    def clones(worker):
        return sorted((worker.runner.state.root / "repos").glob("*/*/*"))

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
        for job in ({"work_type": "voice"}, {"work_type": "review_analysis"}, {"bot_id": "helper"}):
            with self.subTest(job):
                result = self.execute(worker, **job)
                self.assertEqual("review", result["status"], result)

    def test_code_chats_return_the_reply(self):
        reply = "It is 3:00 PM. " * 400
        worker = self.worker(f"open('report.md', 'w').write('not this'); print({reply!r})")
        for job in ({"bot_id": "helper"}, {"work_type": "chat"}, {"work_type": "voice"}):
            with self.subTest(job):
                result = self.execute(worker, **job)
                self.assertEqual(("review", reply.strip()), (result["status"], result["report"].strip()), result)
                self.assertNotIn("patch", result)
        self.assertNotIn("report", self.execute(worker, work_type="review_analysis"))

    def test_only_chats_add_a_reply_to_the_patch(self):
        worker = self.worker(EDIT + "print('Done.')", workspace=self.repo)
        for job, reply in (({}, None), ({"work_type": "backend_code"}, None), ({"bot_id": "helper"}, "Done."),
                           ({"work_type": "chat"}, "Done.")):
            with self.subTest(job):
                result = self.execute(worker, **job)
                self.assertIn("tracked.txt", result["patch"])
                self.assertEqual(reply, result["report"].strip() if reply else result.get("report"))

    def test_code_turns_return_the_whole_final_message(self):
        reply = "I moved the parser. " * 250 + "The end."  # 5,000 characters and more
        secret = "hidden-value-123"

        def run(*said, edit=EDIT, **job):
            lines = [json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}})
                     for text in said[:-1]] + [json.dumps({"type": "result", "result": said[-1]})]
            output = self.tmp / "output"  # Windows allows only 32,767 characters on a command line
            output.write_text("\n".join(lines))
            worker = self.worker(edit + f"print(open({str(output)!r}).read())", workspace=self.repo)
            worker.runner.config.providers["grok"].options["stream_json"] = True
            return self.execute(worker, env={"API_TOKEN": secret}, **job)

        for job in ({}, {"work_type": "backend_code"}, {"work_type": "review_analysis"}):
            with self.subTest(job):
                result = run("Looking around", reply, reply, **job)
                self.assertEqual(("review", reply), (result["status"], result["report"]), result)
                self.assertIn("tracked.txt", result["patch"])
        self.assertEqual(reply, run(reply, edit="")["report"])
        self.assertEqual("Use [REDACTED] and [REDACTED]", run(f"Use {secret} and sk-unregistered1")["report"])
        long = run("x" * 40_000)["report"]
        self.assertEqual((REPLY_LIMIT, True), (len(long), long.endswith("x" + TRUNCATED)))
        self.assertEqual("Done.", run("Done.", "")["report"])
        self.assertNotIn("report", run(""))

    def test_job_api_returns_the_whole_reply(self):
        self.remote()
        reply = "I moved the parser. " * 250
        line = json.dumps({"type": "result", "result": reply})
        worker = self.worker(EDIT + f"print({line!r})")
        worker.runner.config.providers["grok"].options["stream_json"] = True
        job, _ = self.run_job(worker, prompt="Fix tests", repo="team/demo")
        self.assertEqual(("review", reply.strip()), (job["status"], job["report"]), job)
        self.assertIn("tracked.txt", job["patch"])
        [said] = [e["summary"] for e in job["events"] if e["type"] == "result" and e["data"]]
        self.assertTrue(said.endswith(TRUNCATED))
        self.assertTrue(job["report"].startswith(said.removesuffix(TRUNCATED)))

    def test_empty_git_directory_is_not_a_checkout(self):
        (self.workspace / ".git").mkdir()
        self.assertEqual("review", self.execute(self.worker(), work_type="chat")["status"])

    def test_code_task_is_blocked_with_clear_error(self):
        job, _ = self.run_job(self.worker(), prompt="Fix the parser")
        self.assertEqual("blocked", job["status"])
        self.assertEqual(t("worker_git_required", path=self.workspace), job["error"])
        self.assertIn("not a git checkout", job["error"])

    def test_repo_job_runs_in_a_clone(self):
        self.remote()
        worker = self.worker(EDIT)
        job, directory = self.run_job(worker, prompt="Fix tests", repo="team/demo")
        self.assertEqual("review", job["status"], job)
        self.assertIn("tracked.txt", job["patch"])
        self.assertEqual(self.git("rev-parse", "HEAD").strip(), json.loads((directory / "job.json").read_text())["base_sha"])
        [clone] = self.clones(worker)
        self.assertEqual(("team", "demo"), clone.parts[-2:])
        self.assertTrue(clone.is_relative_to(self.workspace / ".blasto-node"))
        self.assertEqual([".blasto-node"], os.listdir(self.workspace))
        # Later chat jobs copy the workspace, but never the clones in it.
        self.api("jobs/job/delete", {})
        worker = self.worker()
        _, directory = self.run_job(worker, prompt="Hello", work_type="chat")
        self.assertIn(" []", (directory / "1-grok.log").read_text())

    def test_clone_is_reused_and_follows_the_default_branch(self):
        remote = self.remote()
        worker = self.worker("print(open('tracked.txt').read())")
        read = lambda: self.execute(worker, repo="team/demo", kind="research")["report"].strip()
        self.assertEqual("original", read())
        [clone] = self.clones(worker)
        inode = clone.stat().st_ino
        self.commit(remote, "newer")
        self.assertEqual("newer", read())
        self.git("branch", "-m", "renamed")
        self.commit(remote, "renamed")
        self.git("symbolic-ref", "HEAD", "refs/heads/renamed", cwd=remote)
        self.assertEqual("renamed", read())
        self.assertEqual([(clone, inode)], [(path, path.stat().st_ino) for path in self.clones(worker)])
        self.assertEqual(1, len(self.git("worktree", "list", cwd=clone).splitlines()))

    def test_clones_are_separate_for_tenants(self):
        self.remote()
        worker = self.worker()
        for job in ({}, {"owner_user_id": "alice"}, {"owner_user_id": "bob"}) * 2:
            self.assertEqual("review", self.execute(worker, repo="team/demo", kind="research", **job)["status"])
        self.assertEqual(3, len(self.clones(worker)))

    def test_isolated_jobs_never_share_git_objects(self):
        self.remote()
        # Report whether the output of an earlier job is in the object database, then leave the same output.
        worker = self.worker("""import subprocess
open('output.txt', 'w').write('private output')
blob = subprocess.check_output(['git', 'hash-object', 'output.txt'], text=True).strip()
found = subprocess.run(['git', 'cat-file', '-e', blob], stderr=subprocess.DEVNULL).returncode == 0
open('found.txt', 'w').write(f'found={found}')""")
        isolated = ({"bot_id": "one"}, {"bot_id": "two"}, {"bot_id": "two"}, {"intake_id": "a"}, {"intake_id": "b"},
                    {"owner_user_id": "alice", "bot_id": "one"})
        with patch("blasto_node.fleet.sync_clone", side_effect=sync_clone) as sync:
            for job, found in (({}, False), ({}, True), *((job, False) for job in isolated)):
                with self.subTest(job, found=found):
                    result = self.execute(worker, repo="team/demo", **job)
                    self.assertEqual("review", result["status"], result)
                    self.assertIn(f"+found={found}", result["patch"])
        self.assertEqual(1 + len(isolated), len({call.args[0] for call in sync.call_args_list}))
        # Only the reusable clone is left, also after a failed fetch.
        self.assertEqual("blocked", self.execute(worker, repo="team/gone", bot_id="one")["status"])
        self.assertEqual(1, len(self.clones(worker)))
        self.assertEqual([], list((self.tmp / "leases").glob("*/repos")))

    def test_clone_token_stays_out_of_arguments_files_and_errors(self):
        self.remote()
        lease, host = "lease-token-value", "host-token-value"
        used = []

        def run(args, **kwargs):
            if args[1] in ("fetch", "ls-remote"):
                used.append(kwargs["env"]["CORE_GIT_TOKEN"])
            self.assertNotIn("token-value", str(args))
            return real(args, **kwargs)

        real = subprocess.run
        worker = self.worker()
        with patch.dict(os.environ, GH_TOKEN=host), patch("blasto_node.pulls.subprocess.run", side_effect=run):
            for env, job, expected in (({"GITHUB_TOKEN": lease}, {}, lease), ({}, {}, host),
                                       ({}, {"owner_user_id": "alice"}, ""), ({}, {"bot_id": "helper"}, "")):
                with self.subTest(env=env, job=job):
                    used.clear()
                    self.assertEqual("review", self.execute(worker, env, repo="team/demo", kind="research", **job)["status"])
                    self.assertEqual({expected}, set(used))
            missing = self.execute(worker, {"GITHUB_TOKEN": lease}, repo="team/private")
        self.assertEqual({"status": "blocked", "error": t("worker_clone_failed", repo="team/private",
                                                          error="git fetch failed (exit 128)")}, missing)
        for path in Path(worker.runner.state.root).rglob("*"):
            if path.is_file():
                self.assertNotIn(b"token-value", path.read_bytes(), path)

    def test_an_existing_clone_needs_access(self):
        remote = self.remote()
        worker = self.worker()
        self.assertEqual("review", self.execute(worker, repo="team/demo", kind="research")["status"])
        remote.rename(remote.with_name("gone.git"))
        self.assertEqual("blocked", self.execute(worker, repo="team/demo", kind="research")["status"])

    def test_unused_clones_are_removed(self):
        self.remote()
        self.remote("team/old")
        worker = self.worker()
        for repo in ("team/demo", "team/old"):
            self.execute(worker, repo=repo, kind="research")
        kept, old = self.clones(worker)
        os.utime(old, (time.time() - 90000,) * 2)
        worker.active["busy"] = (Future(), self.tmp / "job", threading.Event())
        worker.sessions["busy"] = ({"id": "busy", "prompt": "x"}, worker.runner)
        with patch.object(worker, "checkpoint"):
            worker.tick()
        self.assertEqual([kept, old], self.clones(worker))  # a running job may use it
        worker.active.clear()
        worker.tick()
        self.assertEqual([kept], self.clones(worker))

    def test_checkout_decides_which_repo_jobs_run_there(self):
        self.remote()
        worker = self.worker(workspace=self.repo, state_dir=str(self.tmp / "state"))
        for origin, repo, status, cloned in (
            (None, "team/demo", "review", 1),  # the container default, a repository without a remote
            ("git@github.com:team/demo.git", "team/demo", "review", 1),
            ("git@github.com:team/other.git", "team/demo", "blocked", 1),
        ):
            with self.subTest(origin=origin):
                if origin:
                    self.git("config", "remote.origin.url", origin)
                result = self.execute(worker, repo=repo, kind="research")
                self.assertEqual(status, result["status"], result)
                self.assertEqual(cloned, len(self.clones(worker)))
        self.assertIn("does not match", result["error"])

    def test_chat_without_a_repo_never_opens_a_pull_request(self):
        worker = self.worker(EDIT, workspace=self.repo, coordinator={"auto_pr": True})
        with patch("blasto_node.fleet.open_pr", return_value={"pr_url": "opened"}) as publish:
            self.execute(worker, {"GITHUB_TOKEN": "x" * 9}, work_type="chat")
            publish.assert_not_called()
            result = self.execute(worker, {"GITHUB_TOKEN": "x" * 9})
        self.assertEqual("opened", result["pr_url"])

    def test_auto_pr_needs_git(self):
        error = t("worker_git_required", path=self.workspace)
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

    def test_codex_skips_its_repository_check_only_without_git(self):
        provider = CodexProvider(ProviderConfig("codex", "codex"))
        self.assertNotIn("--skip-git-repo-check", provider.build_command("hi"))
        provider.git_workspace = False
        self.assertIn("--skip-git-repo-check", provider.build_command("hi"))
