import contextlib
import io
import json
import os
import signal
import subprocess
import sys
import threading
import time
import unittest
from collections import Counter
from pathlib import Path

from test_runner import EXAMPLES, RepoTestCase, agent

from blasto_node.cli import main
from blasto_node.daemon import Daemon
from blasto_node.models import ProviderResult, QueueConfig, load_config, load_tasks
from blasto_node.providers import CodingProvider, ProviderRegistry
from blasto_node.runner import QueueRunner

ROOT = Path(__file__).parent.parent
WAIT_S = 20  # upper bound for anything a test waits for


class DaemonTestCase(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.source = self.tmp / "tasks.json"
        self.state = self.repo / ".blasto-node"
        self.log = self.tmp / "daemon.log"
        self.calls = []  # (task prompt, commit) of every attempt

    def tasks(self, *prompts, stream="S"):
        """Write a task list whose ids equal the prompts."""
        self.source.write_text(json.dumps(
            [{"id": p, "stream": stream, "prompt": p} for p in prompts]
        ))

    def daemon(self, behave=None, *, providers=None, quota_gate=None, source=None, **kwargs):
        """Build a daemon whose providers call behave(prompt, cwd, cancel) in-process."""
        options = {k: kwargs.pop(k) for k in ("max_cycles", "pid_file") if k in kwargs}
        calls = self.calls

        class Fake(CodingProvider):
            def build_command(self, prompt):
                return ["true"]

            def run(self, prompt, cwd, timeout=None, cancel=None):
                sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=cwd, check=True,
                                     capture_output=True, text=True).stdout.strip()
                calls.append((prompt, sha))
                (Path(cwd) / "out.txt").write_text(prompt)
                return (behave and behave(prompt, cwd, cancel)) or ProviderResult(ok=True)

        registry = ProviderRegistry()
        registry.register("fake", Fake)
        config = QueueConfig.from_dict(self.config(
            providers or {"a": {"type": "fake", "max_concurrency": 4}},
            **{"poll_interval_s": 0.02, **kwargs},
        ))
        runner = QueueRunner(config, registry, quota_gate)
        return Daemon(runner, str(source or self.source), log_file=self.log,
                      **{"max_cycles": 500, **options})

    def run_until(self, daemon, condition):
        """Run the daemon and stop it with a STOP file once condition() holds."""
        done = threading.Event()
        met = []

        def watch():
            deadline = time.monotonic() + WAIT_S
            while not done.is_set() and time.monotonic() < deadline:
                if condition():
                    met.append(True)
                    break
                time.sleep(0.01)
            self.state.mkdir(exist_ok=True)
            (self.state / "STOP").touch()

        thread = threading.Thread(target=watch)
        thread.start()
        try:
            daemon.run()
        finally:
            done.set()
            thread.join()
            (self.state / "STOP").unlink(missing_ok=True)
        self.assertTrue(met, f"condition never held; log:\n{self.log_text()}")

    def log_text(self):
        try:
            return self.log.read_text()
        except OSError:
            return ""

    def status(self, state=None):
        records = {}
        try:
            for path in (state or self.state).glob("jobs/*/job.json"):
                records[path.parent.name] = json.loads(path.read_text())["status"]
        except (FileNotFoundError, json.JSONDecodeError):
            return {}  # the state dir is being archived or a record is mid-write
        return records

    def archives(self):
        return sorted(self.repo.glob(".blasto-node-archive-*"))

    def prompts(self):
        return [prompt for prompt, _ in self.calls]

    def commit(self, text):
        (self.repo / "tracked.txt").write_text(text)
        self.git("-c", "user.name=t", "-c", "user.email=t@example.com",
                 "-c", "commit.gpgsign=false", "commit", "-qam", text)
        return self.git("rev-parse", "HEAD").strip()


class WaveTests(DaemonTestCase):
    def test_unlocks_dependents_while_unrelated_work_is_still_running(self):
        deps = {"last": ["middle", "slow"], "middle": ["first"], "slow": [], "first": []}
        self.source.write_text(json.dumps([
            {"id": name, "prompt": name, "depends_on": ids} for name, ids in deps.items()
        ]))

        def behave(prompt, cwd, cancel):
            at_start[prompt] = self.status(daemon.root)
            if prompt in ("slow", "middle"):
                together.wait(WAIT_S)

        for mode in ("run", "watch"):
            with self.subTest(mode=mode):
                self.calls.clear()
                at_start = {}
                together = threading.Barrier(2)
                daemon = self.daemon(behave, max_cycles=1, max_jobs=2, state_dir=f".{mode}")
                if mode == "run":
                    daemon.runner.run(load_tasks(self.source), execute=True)
                else:
                    daemon.run()
                self.assertCountEqual(self.prompts(), deps)
                self.assertEqual(self.status(daemon.root), dict.fromkeys(deps, "review"))
                for name, ids in deps.items():
                    for dep in ids:
                        self.assertEqual(at_start[name][dep], "review")

    def test_refills_slots_without_waiting_for_a_wave_and_respects_caps(self):
        names = [f"T{i}" for i in range(9)]
        self.tasks("slow", *names)
        lock, others_done, full = threading.Lock(), threading.Event(), threading.Event()
        active, peak, finished = Counter(), Counter(), []

        def behave(prompt, cwd, cancel):
            with lock:
                active["all"] += 1
                peak["all"] = max(peak["all"], active["all"])
                if active["all"] == 3:
                    full.set()
            if prompt == "slow":  # everything else must finish while this still runs
                ok = others_done.wait(WAIT_S)
            else:
                full.wait(WAIT_S)  # A slow machine may take a while to start the third one.
                time.sleep(0.02)
                ok = True
            with lock:
                active["all"] -= 1
                finished.append(prompt)
                if len(finished) == len(names):
                    others_done.set()
            return ProviderResult(ok=ok)

        for caps in ({"max_jobs": 3}, {"max_jobs": 8, "providers": {"a": {"type": "fake", "max_concurrency": 3}}}):
            with self.subTest(caps):
                others_done.clear()
                full.clear()
                finished.clear()
                peak.clear()
                self.daemon(behave, max_cycles=1, state_dir=f".q{len(caps)}", **caps).run()
                self.assertEqual(peak["all"], 3)
                self.assertEqual(finished[-1], "slow")
                self.assertEqual(set(self.status(self.repo / f".q{len(caps)}").values()), {"review"})
        self.assertEqual(len(self.git("worktree", "list").splitlines()), 1)

    def test_stream_caps_do_not_hold_up_other_streams(self):
        self.source.write_text(json.dumps([["A", "a"]] * 6 + [["B", "b"]] * 2))
        lock, active, peak = threading.Lock(), Counter(), Counter()
        together = threading.Barrier(4)  # two of each stream must run at once

        def behave(prompt, cwd, cancel):
            with lock:
                active[prompt] += 1
                peak[prompt] = max(peak[prompt], active[prompt])
                early = self.prompts().count("a") <= 2 or prompt == "b"
            if early:
                together.wait(WAIT_S)
            time.sleep(0.02)
            with lock:
                active[prompt] -= 1

        self.daemon(behave, max_cycles=1, max_jobs=8, stream_concurrency={"A": 2, "B": 2},
                    providers={"a": {"type": "fake", "max_concurrency": 8}}).run()
        self.assertEqual(peak, {"a": 2, "b": 2})
        self.assertEqual(Counter(self.status().values()), {"review": 8})

    def test_plain_run_respects_stream_caps(self):
        self.source.write_text(json.dumps([["A", "a"]] * 5))
        lock, both, active, peak = threading.Lock(), threading.Event(), Counter(), Counter()

        def behave(prompt, cwd, cancel):
            with lock:
                active["a"] += 1
                peak["a"] = max(peak["a"], active["a"])
                if active["a"] == 2:
                    both.set()
            both.wait(WAIT_S)  # A slow machine may take a while to start the second one.
            time.sleep(0.02)
            with lock:
                active["a"] -= 1

        runner = self.daemon(behave, stream_concurrency={"A": 2}).runner
        records = runner.run(load_tasks(self.source), execute=True)
        self.assertEqual({r.status for r in records}, {"review"})
        self.assertEqual(peak["a"], 2)


class RecoveryTests(DaemonTestCase):
    def test_rate_limit_cooldown_recovers(self):
        self.tasks("T1", "T2", "T3")

        def behave(prompt, cwd, cancel):
            if len(self.calls) == 1:
                return ProviderResult(ok=False, rate_limited=True, error="429")

        daemon = self.daemon(behave, max_jobs=1, rate_limit_cooldown_s=0.3)
        start = time.monotonic()
        self.run_until(daemon, lambda: list(self.status().values()) == ["review"] * 3)
        self.assertGreaterEqual(time.monotonic() - start, 0.3)
        self.assertEqual(len(self.calls), 4)  # nothing was launched during the cooldown

    def test_sleep_ends_with_the_cooldown(self):
        self.tasks("T1")
        daemon = self.daemon(poll_interval_s=60, rate_limit_cooldown_s=5, max_cycles=1)
        daemon.runner.router.report("a", ProviderResult(ok=False, rate_limited=True))
        daemon.run()
        self.assertEqual((self.calls, self.status()), ([], {"T1": "waiting"}))
        self.assertTrue(0 < daemon._delay() <= 5)

    def test_quota_gate_recovers(self):
        self.tasks("T1")
        answers = []

        def gate(provider, task):
            answers.append(len(answers) >= 3)
            return answers[-1]

        self.run_until(self.daemon(quota_gate=gate), lambda: self.status() == {"T1": "review"})
        self.assertEqual(answers, [False, False, False, True])
        self.assertIn("no eligible provider", self.log.read_text())

    def test_unexpected_errors_do_not_end_the_daemon(self):
        self.tasks("T1")
        daemon = self.daemon()
        broken = iter([RuntimeError("disk"), RuntimeError("disk")])
        cycle = daemon._cycle

        def flaky():
            if error := next(broken, None):
                raise error
            return cycle()

        daemon._cycle = flaky
        self.run_until(daemon, lambda: self.status() == {"T1": "review"})
        self.assertIn("RuntimeError: disk", self.log.read_text())


class HookTests(DaemonTestCase):
    def test_preflight_holds_until_it_passes(self):
        self.tasks("T1")
        flag, polls = self.tmp / "ready", self.tmp / "polls"
        command = f"echo x >> '{polls}'; test -e '{flag}'"

        def ready():
            if polls.exists() and len(polls.read_text().split()) >= 3 and not flag.exists():
                self.assertEqual((self.calls, self.status()), ([], {"T1": "waiting"}))
                flag.touch()
            return self.status() == {"T1": "review"}

        self.run_until(self.daemon(preflight_command=command), ready)
        self.assertIn("hold", self.log.read_text())

    def test_failing_sync_backs_off_then_recovers(self):
        self.tasks("T1")
        count = self.tmp / "count"
        script = (f"import pathlib, sys; p = pathlib.Path({str(count)!r}); "
                  "p.write_text(p.read_text() + 'x' if p.exists() else 'x'); "
                  "sys.exit(len(p.read_text()) < 3)")
        daemon = self.daemon(sync_command=[sys.executable, "-c", script])
        delays, sleep = [], daemon._sleep
        daemon._sleep = lambda seconds: (delays.append(seconds), sleep(seconds))
        self.run_until(daemon, lambda: self.status() == {"T1": "review"})
        self.assertEqual(delays[:2], [0.02, 0.04])
        self.assertEqual(self.log.read_text().count("sync_command failed"), 2)

    def test_backoff_is_capped(self):
        self.tasks()
        daemon = self.daemon()
        daemon._failures["sync_command"] = 10_000
        self.assertEqual(daemon._delay(), 300)

    def test_hooks_that_cannot_run_are_failures(self):
        self.tasks("T1")
        for key in ("sync_command", "preflight_command"):
            with self.subTest(key):
                self.daemon(max_cycles=2, **{key: ["/nonexistent/hook"]}).run()
                self.assertEqual(self.status(), {"T1": "waiting"})
                self.assertEqual(self.log.read_text().count(f"{key} failed"), 2)

    def test_stop_interrupts_a_hanging_hook(self):
        self.tasks("T1")
        started = self.tmp / "started"
        start = time.monotonic()
        self.run_until(self.daemon(sync_command=f"touch '{started}'; sleep 60"), started.exists)
        self.assertLess(time.monotonic() - start, WAIT_S)


class BaseTests(DaemonTestCase):
    def base(self):
        return json.loads((self.state / "daemon.json").read_text())["base_sha"]

    def test_base_refresh_while_running_preserves_finished_jobs(self):
        self.tasks("T1", "T2", "T3")
        first = self.git("rev-parse", "HEAD").strip()
        shas, saved = [], []

        def behave(prompt, cwd, cancel):
            job = self.state / "jobs/T1"
            if prompt == "T2":
                saved.append({p.name: p.read_bytes() for p in job.iterdir()})
                shas.append(self.commit("second"))
                deadline = time.monotonic() + WAIT_S  # the refresh must not need a free slot
                while self.base() != shas[0] and time.monotonic() < deadline:
                    time.sleep(0.01)
            elif prompt == "T3":
                saved.append({p.name: p.read_bytes() for p in job.iterdir()})

        self.daemon(behave, max_jobs=1, max_cycles=1).run()
        self.assertEqual(self.calls, [("T1", first), ("T2", first), ("T3", shas[0])])
        self.assertIn("change.patch", saved[0])
        self.assertEqual(saved[0], saved[1])
        self.assertEqual(self.base(), shas[0])

    def test_sync_runs_before_the_base_is_resolved(self):
        self.tasks("T1")
        upstream = self.tmp / "upstream"
        self.git("clone", "-q", str(self.repo), str(upstream))
        self.git("remote", "add", "origin", str(upstream))
        self.git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                 "commit", "-q", "--allow-empty", "-m", "upstream", cwd=upstream)
        branch = self.git("branch", "--show-current").strip()
        self.daemon(max_cycles=1, sync_command="git fetch -q origin", ref=f"origin/{branch}").run()
        self.assertEqual(self.calls, [("T1", self.git("rev-parse", "HEAD", cwd=upstream).strip())])


class RolloverTests(DaemonTestCase):
    def test_changed_tasks_archive_and_start_the_next_queue(self):
        self.tasks("T1", "bad")
        (self.state / "logs").mkdir(parents=True)
        self.log = self.state / "logs/daemon.log"
        pid_file = self.state / "daemon.pid"

        def behave(prompt, cwd, cancel):
            if prompt == "bad":
                return ProviderResult(ok=False, error="boom")
            if prompt == "T3":
                self.assertEqual(pid_file.read_text().strip(), str(os.getpid()))

        def finished():
            if self.status() == {"T1": "review", "bad": "blocked"}:
                self.tasks("T2", "T3")
            log = self.log_text()
            return (self.status() == {"T2": "review", "T3": "review"}
                    and "T2: review" in log and "T3: review" in log)

        self.run_until(self.daemon(behave, pid_file=pid_file), finished)
        [archive] = self.archives()
        self.assertRegex(archive.name, r"^\.blasto-node-archive-\d{8}T\d+Z$")
        self.assertEqual(self.status(archive), {"T1": "review", "bad": "blocked"})
        self.assertTrue((archive / "jobs/T1/change.patch").exists())
        self.assertIn("T3: review", self.log.read_text())  # the live log was not archived
        self.assertFalse(pid_file.exists())
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_unchanged_tasks_keep_polling(self):
        self.tasks("T1")
        daemon = self.daemon(max_cycles=8)
        cycles, cycle = [], daemon._cycle
        daemon._cycle = lambda: (cycles.append(1), cycle())[1]
        daemon.run()
        self.assertEqual((len(cycles), self.prompts(), self.archives()), (8, ["T1"], []))

        self.source.write_text(json.dumps(json.loads(self.source.read_text()), indent=4))
        self.daemon(max_cycles=2).run()  # a restart with only the formatting changed
        self.assertEqual((self.prompts(), self.archives()), (["T1"], []))

    def test_title_is_visible_during_work_and_does_not_trigger_rollover(self):
        task = {"id": "T1", "prompt": "Fix signup. Cover invalid emails."}
        self.source.write_text(json.dumps([task]))
        running = []

        def inspect(prompt, cwd, cancel):
            running.append(json.loads((self.state / "jobs/T1/job.json").read_text()))

        self.daemon(inspect, max_cycles=1).run()
        self.assertEqual(running[0]["status"], "running")
        self.assertEqual(running[0]["title"], "Fix signup")
        self.source.write_text(json.dumps([dict(task, title="Signup validation")]))
        self.daemon(max_cycles=1).run()
        self.assertEqual((self.prompts(), self.archives()), ([task["prompt"]], []))

    def test_rollover_waits_for_unfinished_tasks_even_after_a_restart(self):
        self.tasks("T1", "T2")
        self.daemon(quota_gate=lambda p, t: t.id == "T1", max_cycles=2).run()
        self.assertEqual(self.status(), {"T1": "review", "T2": "waiting"})
        self.tasks("T3")
        self.daemon(quota_gate=lambda p, t: False, max_cycles=2).run()
        self.assertEqual((self.prompts(), self.archives()), (["T1"], []))
        self.daemon(max_cycles=2).run()
        self.assertEqual(self.prompts(), ["T1", "T2", "T3"])
        self.assertEqual(self.status(self.archives()[0]), {"T1": "review", "T2": "review"})

    def test_broken_tasks_source_is_retried(self):
        self.source.write_text("[")
        polls = []

        def finished():
            polls.append(1)
            if len(polls) == 10:
                self.tasks("T1")
            return self.status() == {"T1": "review"}

        self.run_until(self.daemon(), finished)
        self.assertIn("tasks source failed", self.log.read_text())

    def test_takes_over_results_of_a_plain_run(self):
        self.tasks("T1")
        self.daemon().runner.run(load_tasks(self.source), execute=True)
        self.daemon(max_cycles=1).run()
        self.assertEqual((self.prompts(), self.archives()), (["T1"], []))

    def test_state_dir_containing_the_repo_is_refused(self):
        for state_dir in (".", ".."):
            with self.assertRaisesRegex(ValueError, "state_dir"):
                self.daemon(state_dir=state_dir)


class StopTests(DaemonTestCase):
    def test_stop_file_leaves_running_tasks_waiting(self):
        self.tasks("T1", "T2", "T3")

        def behave(prompt, cwd, cancel):
            self.assertTrue(cancel.wait(WAIT_S))
            return ProviderResult(ok=False, error="cancelled")

        pid_file = self.tmp / "run/daemon.pid"
        self.run_until(self.daemon(behave, max_jobs=2, pid_file=pid_file),
                       lambda: len(self.calls) == 2 and pid_file.exists())
        self.assertEqual(self.status(), dict.fromkeys(["T1", "T2", "T3"], "waiting"))
        self.assertFalse(pid_file.exists())
        self.assertIn("STOP file", self.log.read_text())
        self.assert_repo_untouched()

    def test_stop_still_logs_jobs_that_already_finished(self):
        self.tasks("T2", "T3")
        release_t3 = threading.Event()

        def behave(prompt, cwd, cancel):
            if prompt == "T3":
                self.assertTrue(release_t3.wait(WAIT_S))

        daemon = self.daemon(behave, max_jobs=2)
        finish = daemon._finish

        def finish_then_stop(task, future):
            status = finish(task, future)
            if task.id == "T2":
                release_t3.set()
                deadline = time.monotonic() + WAIT_S
                while self.status().get("T3") != "review" and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.state.mkdir(exist_ok=True)
                (self.state / "STOP").touch()
            return status

        daemon._finish = finish_then_stop
        daemon.run()
        self.assertEqual(self.status(), {"T2": "review", "T3": "review"})
        log = self.log.read_text()
        self.assertIn("T2: review", log)
        self.assertIn("T3: review", log)

    def test_existing_stop_file_prevents_a_start(self):
        self.tasks("T1")
        self.state.mkdir()
        (self.state / "STOP").touch()
        self.daemon().run()
        self.assertEqual((self.calls, self.status()), ([], {}))

    def test_signals_stop_agents_and_exit_cleanly(self):
        self.tasks("T1")
        started, pid_file = self.tmp / "agent.pid", self.tmp / "daemon.pid"
        code = (f"import os, pathlib, time; p = pathlib.Path({str(started)!r}); "
                "p.with_suffix('.tmp').write_text(str(os.getpid())); "
                "p.with_suffix('.tmp').rename(p); time.sleep(60)")
        config = self.tmp / "queue.json"
        config.write_text(json.dumps(self.config({"a": agent(code)}, poll_interval_s=0.05)))
        for signum, command in ((signal.SIGTERM, ["watch"]), (signal.SIGINT, ["run", "--continuous"])):
            with self.subTest(signum):
                proc = subprocess.Popen(
                    [sys.executable, "-c",
                     "from unittest.mock import patch; from blasto_node.cli import main\n"
                     "with patch('blasto_node.licensing.LicenseManager.status', return_value={'valid': True}):\n"
                     "    raise SystemExit(main())",
                     *command, "--execute", "-c", str(config),
                     "-t", str(self.source), "--pid-file", str(pid_file)],
                    cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                )
                self.addCleanup(proc.kill)
                deadline = time.monotonic() + WAIT_S
                while not started.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertEqual(int(pid_file.read_text()), proc.pid)
                proc.send_signal(signum)
                output, _ = proc.communicate(timeout=WAIT_S)
                self.assertEqual(proc.returncode, 0, output)
                self.assertIn(f"stopping: {signum.name}", output)
                self.assertEqual(self.status(), {"T1": "waiting"})
                self.assertFalse(pid_file.exists())
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(started.read_text()), 0)
                started.unlink()
        self.assert_repo_untouched()


class CliTests(DaemonTestCase):
    def cli(self, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = main(args)
        return code, output.getvalue()

    def write_config(self, **kwargs):
        path = self.tmp / "queue.json"
        marker = self.tmp / "hook"
        hook = f"touch '{marker}'"
        path.write_text(json.dumps(self.config(
            {"a": agent("open('new', 'w')")}, sync_command=hook, preflight_command=hook,
            quota_gate=hook, tasks=str(self.source), **kwargs,
        )))
        return str(path), marker

    def test_dry_run_has_no_side_effects(self):
        self.tasks("T1")
        config, marker = self.write_config()
        pid_file, log_file = self.tmp / "p", self.tmp / "l"
        for command in (["watch"], ["run", "--continuous"]):
            code, output = self.cli(*command, "-c", config, "--pid-file", str(pid_file),
                                    "--log-file", str(log_file))
            self.assertEqual(code, 0, output)
            self.assertIn("T1", output)
            self.assertIn("Dry run", output)
            for path in (marker, pid_file, log_file, self.state):
                self.assertFalse(path.exists(), path)

    def test_execute_then_preview_of_the_next_queue(self):
        self.tasks("T1")
        config, marker = self.write_config()
        code, output = self.cli("watch", "-c", config, "--execute", "--max-cycles", "2",
                                "--poll-interval", "0.02", "--jobs", "1")
        self.assertEqual(code, 0, output)
        self.assertIn("reached 2 cycle(s)", output)
        self.assertTrue(marker.exists())
        self.assertEqual(self.status(), {"T1": "review"})
        self.assertNotIn("T1", self.cli("watch", "-c", config)[1])

        self.source.write_text(json.dumps([{"id": "T1", "prompt": "changed"}]))
        self.assertIn("changed", self.cli("watch", "-c", config)[1])
        self.assertEqual(self.archives(), [])

    def test_option_conflicts(self):
        self.tasks("T1")
        config, _ = self.write_config()
        self.assertEqual(self.cli("run", "-c", config, "--continuous", "--limit", "1")[0], 2)
        self.assertEqual(self.cli("run", "-c", config, "--max-cycles", "1")[0], 2)

    def test_config_validation(self):
        for key, value in (
            ("poll_interval_s", 0), ("poll_interval_s", "5"), ("sync_command", []),
            ("sync_command", " "), ("preflight_command", [1]), ("preflight_command", 5),
            ("tasks", ""), ("tasks", []), ("stream_concurrency", {"A": 0}),
            ("stream_concurrency", {"A": "4"}), ("stream_concurrency", 4),
        ):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, key):
                QueueConfig.from_dict({"providers": {"a": {}}, key: value})

    def test_codex_only_example(self):
        path = EXAMPLES / "blasto-codex-only.json"
        config = load_config(path)
        [codex] = config.providers.values()
        self.assertEqual((codex.model, codex.options), ("gpt-6.3-astra", {"reasoning_effort": "ultra"}))
        self.assertTrue(codex.included_only)
        self.assertEqual((config.max_jobs, codex.max_concurrency), (12, 12))
        self.assertEqual(config.stream_concurrency, {"BLASTO": 4, "SPEC": 4, "AI": 4})
        code, output = self.cli("watch", "-c", str(path), "--repo", str(self.repo),
                                "-t", str(EXAMPLES / "blasto-tasks.json"))
        self.assertEqual(code, 0, output)
        self.assertRegex(output, r"BLASTO-001 +BLASTO +codex")
        self.assertFalse(self.state.exists())


if __name__ == "__main__":
    unittest.main()
