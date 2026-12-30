import contextlib
import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from blasto_node.cli import main
from blasto_node.models import QueueConfig, Task, load_config, load_tasks, parse_tasks
from blasto_node.runner import QueueRunner

EXAMPLES = Path(__file__).parent.parent / "examples"

EDIT = """
import pathlib, sys
pathlib.Path("tracked.txt").write_text("changed\\n")
pathlib.Path("sub").mkdir()
pathlib.Path("sub/new file.txt").write_text(sys.argv[1])
pathlib.Path("blob.bin").write_bytes(bytes(range(256)))
pathlib.Path("debug.log").write_text("ignored")
"""
COMMIT = EDIT + """
import subprocess
subprocess.run(["git", "add", "-A"], check=True)
subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com",
                "-c", "commit.gpgsign=false", "commit", "-qm", "x"], check=True)
"""
QUOTA = "import sys; open('partial.txt', 'w'); sys.exit('usage limit reached')"
ERROR = "import sys; sys.exit('boom')"


def agent(code, **kwargs):
    return {"type": "command", "command": [sys.executable, "-c", code, "{prompt}"], **kwargs}


class RepoTestCase(unittest.TestCase):
    mock_license = True

    def setUp(self):
        if self.mock_license:
            self.enterContext(mock.patch("blasto_node.licensing.LicenseManager.status",
                                         return_value={"valid": True}))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        (self.repo / "tracked.txt").write_text("original\n")
        (self.repo / ".gitignore").write_text("*.log\n")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@example.com",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "init")

    def git(self, *args, cwd=None):
        return subprocess.run(
            ["git", *args], cwd=cwd or self.repo, check=True, capture_output=True, text=True
        ).stdout

    def config(self, providers, **kwargs):
        return {"repo": str(self.repo), "providers": providers, **kwargs}

    def runner(self, providers, quota_gate=None, **kwargs):
        config = QueueConfig.from_dict(self.config(providers, **kwargs))
        return QueueRunner(config, quota_gate=quota_gate)

    def assert_repo_untouched(self):
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(len(self.git("worktree", "list").splitlines()), 1)


class RunnerTests(RepoTestCase):
    def test_preview_follows_dependencies_and_skips_unreachable_tasks(self):
        runner = self.runner({"a": agent("")})
        tasks = [
            Task("last", "last", depends_on=["first"]),
            Task("cycle-a", "a", depends_on=["cycle-b"]),
            Task("cycle-b", "b", depends_on=["cycle-a"]),
            Task("missing", "missing", depends_on=["external"]),
            Task("first", "first"),
        ]
        self.assertEqual(runner.pending(tasks), [tasks[-1]])
        self.assertEqual([job.task_id for job in runner.run(tasks, limit=1)], ["first"])
        first, last = runner.run(tasks)
        self.assertEqual((first.task_id, last.task_id, last.depends_on), ("first", "last", ["first"]))
        self.assertFalse(runner.state.root.exists())
        self.assertEqual([job.task_id for job in runner.run(tasks, execute=True)], ["first", "last"])
        self.assertEqual(runner.state.load("last").depends_on, ["first"])
    def test_agents_are_told_the_time_limit(self):
        code = "import sys; print(sys.argv, sys.stdin.read())"
        for type, kind, told in (("claude", "code", True), ("codex", "code", True), ("gemini_cli", "code", True),
                                 ("grok", "code", True), ("claude", "research", False), ("command", "code", False)):
            with self.subTest(type=type, kind=kind):
                extra = ["{prompt}"] if type in ("command", "grok") else []
                runner = self.runner({"a": {"type": type, "command": [sys.executable, "-c", code, *extra]}}, timeout_s=90)
                id = type + "-" + kind
                [job] = runner.run([Task(id, "Fix it.", kind=kind)], execute=True)
                log = (runner.state.job_dir(id) / "1-a.log").read_text()
                self.assertEqual((job.status, job.prompt), ("review", "Fix it."))
                self.assertIn("Fix it.", log)
                self.assertEqual("This run is stopped after 1.5 minutes." in log, told)

    def test_a_timeout_keeps_the_unfinished_changes(self):
        lock = "; import subprocess, time; subprocess.run(['git', 'add', 'tracked.txt']); " \
               "open(subprocess.check_output(['git', 'rev-parse', '--git-path', 'index.lock'], text=True).strip(), 'w'); time.sleep(60)"
        runner = self.runner({"a": agent(EDIT.strip() + lock)}, timeout_s=2)
        [job] = runner.run([Task("T", "slow")], execute=True)
        self.assertEqual((job.status, job.error), ("blocked", "timed out after 2s"))
        self.assertEqual(job.changed_files, ["blob.bin", "sub/new file.txt", "tracked.txt"])
        self.assertIn("+changed", Path(job.patch_path).read_text())
        self.git("apply", "--check", job.patch_path)
        self.assert_repo_untouched()
        # Other failures save nothing, and a finished run without changes drops the old patch.
        [failed] = self.runner({"a": agent(QUOTA.replace("usage limit reached", "boom"))}).run([Task("F", "x")], execute=True)
        self.assertEqual((failed.status, failed.patch_path), ("blocked", None))
        runner = self.runner({"a": agent("")})
        done = runner.run_task(Task("T", "slow"), runner.resolve_ref(), threading.Event())
        self.assertEqual((done.status, done.patch_path), ("review", None))
        self.assertFalse((runner.state.job_dir("T") / "change.patch").exists())

    def test_a_failed_fallback_keeps_the_unfinished_changes(self):
        for name, fallback, status in (("empty", "import time; time.sleep(60)", "blocked"), ("done", "", "review")):
            with self.subTest(name):
                runner = self.runner({"a": agent(EDIT.strip() + "; import time; time.sleep(60)"), "b": agent(fallback)}, timeout_s=2)
                [job] = runner.run([Task(name, "slow")], execute=True)
                self.assertEqual((job.status, [a["provider"] for a in job.attempts]), (status, ["a", "b"]))
                self.assertEqual(bool(job.patch_path), status == "blocked")
                self.assertEqual((runner.state.job_dir(name) / "change.patch").exists(), status == "blocked")

    def test_a_timeout_never_saves_a_known_secret(self):
        runner = self.runner({"a": agent("import os, time; open('k', 'w').write(os.environ['SAMPLE_KEY']); time.sleep(60)")}, timeout_s=2)
        secrets = runner.task_secrets({"SAMPLE_KEY": "sample-value-123"}, None, [])
        with self.assertLogs(level="WARNING") as logs:
            job = runner.run_task(Task("T", "x"), runner.resolve_ref(), threading.Event(), secrets=secrets)
        self.assertEqual((job.status, job.error, job.patch_path), ("blocked", "timed out after 2s", None))
        self.assertNotIn("sample-value-123", "".join(logs.output))

    def test_titles_survive_execution_and_legacy_records_load_without_writes(self):
        runner = self.runner({"a": agent(EDIT)})
        task = Task("T", "Use the original prompt.", title="Add export filters")
        self.assertEqual(runner.run([task])[0].title, task.title)
        [job] = runner.run([task], execute=True)
        self.assertEqual(runner.state.load("T").title, "Add export filters")
        self.assertIn(task.prompt, Path(job.patch_path).read_text())
        self.assertFalse(runner.pending([Task("T", task.prompt, title="Another label")]))

        path = runner.state.job_dir("T") / "job.json"
        old = json.loads(path.read_text())
        del old["title"]
        old["status"] = "running"
        path.write_text(json.dumps(old))
        self.assertEqual(runner.state.load("T").title, "Use the original prompt")
        self.assertEqual(json.loads(path.read_text()), old)

    def test_patch_has_modified_and_untracked_files(self):
        for name, code in (("uncommitted", EDIT), ("committed", COMMIT)):
            with self.subTest(name):
                task = Task(name, "hello")
                [record] = self.runner({"a": agent(code, model="m")}).run([task], execute=True)
                self.assertEqual((record.status, record.error), ("review", None))
                self.assertEqual((record.provider, record.model), ("a", "m"))
                self.assertEqual(
                    record.changed_files, ["blob.bin", "sub/new file.txt", "tracked.txt"]
                )
                self.assert_repo_untouched()

                clone = self.tmp / name
                self.git("clone", "-q", str(self.repo), str(clone))
                self.git("apply", record.patch_path, cwd=clone)
                self.assertEqual((clone / "tracked.txt").read_text(), "changed\n")
                self.assertEqual((clone / "sub/new file.txt").read_text(), "hello")
                self.assertEqual((clone / "blob.bin").read_bytes(), bytes(range(256)))

    def test_patch_ignores_user_diff_settings(self):
        self.git("config", "diff.noprefix", "true")
        self.git("config", "color.ui", "always")
        [record] = self.runner({"a": agent(EDIT)}).run([Task("T", "x")], execute=True)
        self.assertIn("--- a/tracked.txt\n+++ b/tracked.txt", Path(record.patch_path).read_text())

    def test_fallback_uses_clean_worktree_and_records_history(self):
        runner = self.runner(
            {"a": agent(QUOTA), "b": agent(EDIT)},
            default_providers=["a"],
            default_fallback=["b"],
        )
        first, second = runner.run([Task("T-1", "x"), Task("T-2", "x")], execute=True)
        outcomes = [(a["provider"], a["outcome"]) for a in first.attempts + second.attempts]
        self.assertIn(("a", "quota_exceeded"), outcomes)
        for record in (first, second):
            self.assertEqual((record.status, record.provider), ("review", "b"))
            self.assertNotIn("partial.txt", record.changed_files)
            self.assertEqual(runner.state.load(record.task_id), record)
        self.assert_repo_untouched()

    def test_waiting_when_out_of_capacity_then_resumed(self):
        [record] = self.runner({"a": agent(QUOTA)}).run([Task("T", "x")], execute=True)
        self.assertEqual(record.status, "waiting")
        self.assertIn("usage limit", record.error)

        denied = self.runner({"a": agent(EDIT)}, quota_gate=lambda p, t: False)
        [record] = denied.run([Task("T", "x")], execute=True)
        self.assertEqual((record.status, record.attempts), ("waiting", []))

        runner = self.runner({"a": agent(EDIT)})
        [record] = runner.run([Task("T", "x")], execute=True)
        self.assertEqual(record.status, "review")
        self.assertEqual(runner.run([Task("T", "x")], execute=True), [])

    def test_limit_counts_newly_ready_tasks_and_resumes_the_chain(self):
        runner = self.runner({"a": agent("")})
        tasks = [
            Task("last", "last", depends_on=["middle"]),
            Task("middle", "middle", depends_on=["first"]),
            Task("first", "first"),
        ]
        batch = runner.run(tasks, execute=True, limit=2)
        self.assertCountEqual([job.task_id for job in batch], ["first", "middle"])
        [last] = runner.run(tasks, execute=True)
        self.assertEqual((last.task_id, last.status), ("last", "review"))

    def test_failed_or_waiting_prerequisites_do_not_unlock_dependents(self):
        attempts = []

        def gate(provider, task):
            attempts.append(task.id)
            return task.id != "wait" or attempts.count("wait") > 1

        runner = self.runner({"a": agent("import sys; sys.exit(sys.argv[1] == 'bad')")},
                             quota_gate=gate, max_jobs=1)
        tasks = [
            Task("wait", "wait"), Task("bad", "bad"), Task("ok", "ok"),
            Task("after-wait", "later", depends_on=["ok", "wait"]),
            Task("after-bad", "later", depends_on=["ok", "bad"]),
        ]
        records = runner.run(tasks, execute=True)
        self.assertCountEqual(attempts, ["wait", "bad", "ok"])
        self.assertEqual({r.task_id: r.status for r in records},
                         {"wait": "waiting", "bad": "blocked", "ok": "review"})
        resumed = runner.run(tasks, execute=True)
        self.assertCountEqual([r.task_id for r in resumed], ["wait", "after-wait"])

    def test_blocked_until_prompt_changes(self):
        runner = self.runner({"a": agent(ERROR), "b": agent(QUOTA)})
        [record] = runner.run([Task("T", "x")], execute=True)
        self.assertEqual((record.status, len(record.attempts)), ("blocked", 2))
        self.assertEqual(runner.pending([Task("T", "x")]), [])
        self.assertEqual(len(runner.pending([Task("T", "better")])), 1)
        self.assert_repo_untouched()

    def test_finished_result_is_not_overwritten(self):
        runner = self.runner({"a": agent(EDIT)})
        runner.run([Task("T", "x")], execute=True)
        with self.assertRaisesRegex(ValueError, "already has a result"):
            runner.run([Task("T", "different")], execute=True)

    def test_success_without_changes(self):
        [record] = self.runner({"a": agent("print('answer')")}).run([Task("T", "x")], execute=True)
        self.assertEqual((record.status, record.changed_files), ("review", []))
        self.assertIsNone(record.patch_path)
        log = self.repo / ".blasto-node/jobs/T/1-a.log"
        self.assertIn("answer", log.read_text())

    def test_faults_are_isolated_to_their_task(self):
        code = "import os, sys; sys.argv[1] == 'bad' and os.remove('.git')"
        runner = self.runner({"a": agent(code)})
        bad, good = runner.run([Task("BAD", "bad"), Task("GOOD", "good")], execute=True)
        self.assertEqual((bad.status, good.status), ("blocked", "review"))
        self.assertIn("GitError", bad.error)
        self.assertEqual(runner.router.states["a"].active, 0)

    def test_provider_exception_falls_back(self):
        runner = self.runner({"a": agent(""), "b": agent(EDIT)})
        with mock.patch.object(runner.providers["a"], "run", side_effect=KeyError("bug")):
            [record] = runner.run([Task("T", "x")], execute=True)
        self.assertEqual((record.status, record.provider), ("review", "b"))

    def test_dry_run_has_no_side_effects(self):
        gate = mock.Mock()
        runner = self.runner({"a": agent(EDIT, model="m")}, quota_gate=gate)
        with mock.patch("subprocess.Popen", side_effect=AssertionError("started a process")):
            [record] = runner.run([Task("T", "x")])
        self.assertEqual((record.status, record.provider, record.model), ("waiting", "a", "m"))
        gate.assert_not_called()
        self.assertFalse((self.repo / ".blasto-node").exists())

    def test_concurrency_limits(self):
        cases = [(4, 2, 2), (2, 4, 2), (4, 4, 4)]  # max_jobs, provider cap, expected peak
        for i, (jobs, cap, expected) in enumerate(cases):
            with self.subTest(jobs=jobs, cap=cap):
                runner = self.runner({"a": agent("", max_concurrency=cap)}, max_jobs=jobs)
                provider, lock = runner.providers["a"], threading.Lock()
                original, active, peak = provider.run, 0, 0
                # Only trips if exactly the expected number of runs overlap.
                barrier = threading.Barrier(expected)

                def run(*args, **kwargs):
                    nonlocal active, peak
                    with lock:
                        active += 1
                        peak = max(peak, active)
                    barrier.wait(timeout=20)
                    with lock:
                        active -= 1
                    return original(*args, **kwargs)

                tasks = [Task(f"C{i}-{n}", "x") for n in range(expected * 2)]
                with mock.patch.object(provider, "run", run):
                    records = runner.run(tasks, execute=True)
                self.assertEqual({r.status for r in records}, {"review"})
                self.assertEqual(peak, expected)

    def test_interrupt_leaves_tasks_waiting(self):
        runner = self.runner({"a": agent("import time; time.sleep(60)")})
        with mock.patch("blasto_node.runner.ThreadPoolExecutor.submit") as submit:
            real = threading.Thread

            def interrupted(fn, task, sha, cancel):
                thread = real(target=fn, args=(task, sha, cancel))
                thread.start()
                self.addCleanup(thread.join)
                future = mock.Mock()
                future.result.side_effect = KeyboardInterrupt
                self.thread = thread
                return future

            submit.side_effect = interrupted
            with self.assertRaises(KeyboardInterrupt):
                runner.run([Task("T", "x")], execute=True)
        self.thread.join(timeout=20)
        self.assertFalse(self.thread.is_alive())
        self.assertEqual(runner.state.load("T").status, "waiting")
        self.assert_repo_untouched()


class TaskLoadingTests(unittest.TestCase):
    def test_serial_tasks_keep_explicit_and_shared_dependencies(self):
        items = [
            ["API", "one"],
            {"id": "two", "prompt": "two", "depends_on": ["extra", "API-001"]},
            {"prompt": "three"},
        ]
        tasks = parse_tasks({"serial": True, "depends_on": ["shared"], "tasks": items})
        self.assertEqual([task.depends_on for task in tasks],
                         [["shared"], ["extra", "API-001", "shared"], ["shared", "two"]])
        self.assertEqual([task.depends_on for task in parse_tasks(items)], [[], ["extra", "API-001"], []])
    def test_automatic_titles(self):
        tasks = parse_tasks([
            ["DOCS", "\n## Update  `README.md`\nInclude setup instructions."],
            {"prompt": "- [ ] **Fix pagination**. Run the tests.", "kind": "plan"},
            {"prompt": "Which clients use CSV? Cite evidence.", "kind": "research", "title": "  "},
            {"prompt": "https://user:password@example.org/specs/CSV%20export.md?key=secret#details"},
            {"prompt": "prompt", "title": "  User\n  title "},
            {"id": "fallback", "prompt": "---"},
        ])
        self.assertEqual([t.title for t in tasks], [
            "Update README.md", "Fix pagination", "Which clients use CSV?",
            "example.org/CSV export.md", "User title", "fallback",
        ])
        self.assertEqual(Task("long", "word " * 30).title, "word " * 13 + "word…")
        self.assertEqual(Task("unicode", "🚀" * 100).title, "🚀" * 71 + "…")
        self.assertEqual(Task("file", "Fix " + "a" * 100).title, "Fix " + "a" * 67 + "…")

    def test_mixed_formats(self):
        tasks = parse_tasks([
            ["BLASTO", "one"],
            ["SPEC", "two"],
            {"id": "X", "prompt": "three", "role": "r", "tags": ["t"]},
            {"stream": "AI", "prompt": "four"},
        ])
        self.assertEqual([t.id for t in tasks], ["BLASTO-001", "SPEC-002", "X", "AI-004"])
        self.assertEqual(tasks[0], Task("BLASTO-001", "one", "BLASTO"))
        self.assertEqual(tasks[2], Task("X", "three", role="r", tags=["t"]))
        self.assertEqual(parse_tasks({"tasks": [["A", "x"]]})[0].id, "A-001")

    def test_invalid(self):
        for bad in (
            "x", {"task": []}, ["x"], [["A"]], [["A", 1]], [{"id": "A"}],
            [{"prompt": "x", "extra": 1}], [{"id": "../x", "prompt": "x"}],
            [{"prompt": "x", "title": 1}],
            [{"id": "A", "prompt": " "}], [{"id": "A", "prompt": "x"}] * 2,
            {"serial": "true", "tasks": [["A", "x"]]},
            {"depends_on": ["A-001"], "tasks": [["A", "x"]]},
            {"depends_on": "A", "tasks": [["A", "x"]]},
        ):
            with self.subTest(bad), self.assertRaises(ValueError):
                parse_tasks(bad)

    def test_examples(self):
        runner = QueueRunner(load_config(EXAMPLES / "blasto-queue.json"))
        tasks = load_tasks(EXAMPLES / "blasto-tasks.json")
        chains = {task.id: runner.router.preview(task) for task in tasks}
        self.assertEqual(chains["BLASTO-001"], ["claude", "codex", "grok"])
        self.assertEqual(chains["SPEC-002"], ["claude", "codex", "grok"])
        self.assertEqual(chains["AI-003"], ["codex", "grok", "claude"])


class CliTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.config_path = self.tmp / "queue.json"
        self.tasks_path = self.tmp / "tasks.json"
        self.config_path.write_text(json.dumps(self.config({"a": agent(EDIT)})))
        self.tasks_path.write_text(json.dumps([["BLASTO", "one"], ["SPEC", "two"]]))

    def cli(self, command, *args):
        argv = [command, "--config", str(self.config_path), *args]
        if command in ("plan", "run"):
            argv += ["--tasks", str(self.tasks_path)]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(argv)
        return code, out.getvalue() + err.getvalue()

    def test_plan_and_dry_run(self):
        for command in ("plan", "run"):
            code, output = self.cli(command)
            self.assertEqual(code, 0)
            self.assertIn("BLASTO-001", output)
            self.assertIn("SPEC-002", output)
        self.assertIn("Dry run", output)
        self.assertFalse((self.repo / ".blasto-node").exists())

    def test_serial_plan_and_run(self):
        self.tasks_path.write_text(json.dumps({
            "serial": True, "tasks": [["APP", "one"], ["APP", "two"], ["APP", "three"]],
        }))
        code, output = self.cli("plan")
        self.assertEqual(code, 0, output)
        self.assertRegex(output, r"APP-003 +APP +a +APP-002 +three")
        code, output = self.cli("run", "--execute", "--jobs", "3")
        self.assertEqual(code, 0, output)
        self.assertEqual(output.count("review"), 3)

    def test_execute_and_status(self):
        self.tasks_path.write_text(json.dumps([["BLASTO", "# Fix checkout\nKeep details."], ["SPEC", "two"]]))
        self.assertIn("Fix checkout", self.cli("plan")[1])
        code, output = self.cli("run", "--execute", "--limit", "1", "--jobs", "1", "--timeout", "60")
        self.assertEqual(code, 0, output)
        self.assertIn("Fix checkout", output)
        code, output = self.cli("status")
        self.assertEqual(code, 0)
        self.assertIn("Fix checkout", output)
        self.assertRegex(output, r"BLASTO-001 +review +a")
        self.assertNotIn("SPEC-002", output)
        self.assertNotIn("BLASTO-001", self.cli("plan")[1])

    def test_failed_run_exit_code(self):
        self.config_path.write_text(json.dumps(self.config({"a": agent(ERROR)})))
        code, output = self.cli("run", "--execute")
        self.assertEqual(code, 1)
        self.assertIn("blocked", output)

    def test_providers(self):
        code, output = self.cli("providers")
        self.assertEqual(code, 0)
        self.assertRegex(output, r"a +command +default +1 +yes")

    def test_configuration_errors(self):
        self.config_path.write_text("{")
        code, output = self.cli("plan")
        self.assertEqual(code, 2)
        self.assertIn("Blasto: error:", output)


if __name__ == "__main__":
    unittest.main()
