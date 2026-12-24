"""Continuous mode: run a queue, stay alive, and roll over when its tasks change."""

import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .coordinator import Coordinator
from .licensing import LicenseManager
from .models import JobRecord, Task, parse_tasks_json
from .providers.base import execution_env
from .runner import GitError, QueueRunner, TaskSchedule
from .sources import SourceCache, digest, display

_TICK_S = 0.2  # how often stop requests and free slots are checked
_HOOK_TIMEOUT_S = 300
_MAX_BACKOFF_S = 300


def license_routes(root, manager=None):
    """Serialize license changes independently of the queue and fleet locks."""
    manager = manager or LicenseManager(root)
    lock = threading.Lock()

    def dispatch(method, path, body):
        with lock:
            match method, path:
                case "CHECK", _:
                    return manager.status(periodic=True)
                case "GET", "/api/license/status":
                    return manager.status()
                case "POST", "/api/license/activate":
                    return manager.activate(body.get("license_key") or body.get("key"))
                case "POST", "/api/license/redeem":
                    return manager.redeem(body.get("code"))
        return None

    return dispatch


class Daemon:
    """Runs queues from a tasks source until told to stop.

    One cycle runs the sync hook, refreshes the base commit, reads the tasks source and
    then launches pending tasks as slots free up, until none is running or can start.
    The active queue lives in <state dir>/daemon.json, so a restart resumes it.
    """

    def __init__(
        self,
        runner: QueueRunner,
        source: str,
        *,
        coordinate: bool = False,
        poll_interval: float | None = None,
        max_cycles: int | None = None,
        pid_file: str | Path | None = None,
        log_file: str | Path | None = None,
    ) -> None:
        self.runner = runner
        self.coordinator = Coordinator(runner) if coordinate else None
        self.config = runner.config
        self.source = source
        self.poll_interval = poll_interval or self.config.poll_interval_s
        self.max_cycles = max_cycles
        self.pid_file = Path(pid_file).expanduser().resolve() if pid_file else None
        self.log_file = Path(log_file).expanduser().resolve() if log_file else None

        self.root = runner.state.root = runner.state.root.resolve()
        if runner.repo.is_relative_to(self.root):
            raise ValueError("config: state_dir must not contain the repository in continuous mode")
        self._meta_path = self.root / "daemon.json"
        self._meta: dict[str, Any] = {}
        self._tasks: list[Task] | None = None  # the active queue
        if self._meta_path.exists():
            self._meta = json.loads(self._meta_path.read_text(encoding="utf-8"))
            if "tasks" in self._meta:
                self._tasks = parse_tasks_json(self._meta["tasks"])

        self._cancel = threading.Event()
        self._signal: str | None = None
        self._failures: Counter[str] = Counter()  # consecutive failures per operation
        self._hold = False
        self._jobs: dict[Future[JobRecord], Task] = {}
        self._pool = ThreadPoolExecutor(max_workers=runner.pool_size + 1)  # +1 to refresh
        self._log = logging.Logger("blasto-node")
        self._last_note = ""

    def preview(self) -> list[tuple[Task, list[str]]]:
        """Plan what run() would launch next, without hooks or other side effects."""
        text, _ = SourceCache(self.runner.state, save=False).read(self.source, parse_tasks_json)
        tasks = parse_tasks_json(text)
        self.runner.check(tasks)
        action = self._next_action(tasks)
        if action == "rollover":
            return self.runner.plan(tasks, fresh=True)
        active = tasks if action == "adopt" else self._tasks or []
        return self.runner.plan(self.coordinator.expand(active) if self.coordinator else active)

    def run(self) -> None:
        """Work until a STOP file, SIGINT, SIGTERM or max_cycles; then stop the agents."""
        handler = self._log_handler()
        self._log.addHandler(handler)
        previous = {}
        if threading.current_thread() is threading.main_thread():
            previous = {s: signal.signal(s, self._on_signal) for s in (signal.SIGINT, signal.SIGTERM)}
        try:
            if self.pid_file:
                self.pid_file.parent.mkdir(parents=True, exist_ok=True)
                self.pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
            self._log.info("watching %s", display(self.source))
            self._loop()
        finally:
            self._cancel.set()
            self._pool.shutdown()
            self._finish_remaining()
            if self.pid_file:
                self.pid_file.unlink(missing_ok=True)
            self._log.info("stopped")
            for signum, old in previous.items():
                signal.signal(signum, old)
            handler.close()

    def _loop(self) -> None:
        cycles = 0
        while not self._stopping():
            finished = False
            try:
                finished = self._cycle()
                self._outcome("cycle", None)
            except Exception as exc:  # only stop requests may end the daemon
                self._outcome("cycle", f"{type(exc).__name__}: {exc}")
            cycles += 1
            if cycles == self.max_cycles:
                self._log.info("reached %d cycle(s)", cycles)
                return
            if not finished:  # after progress, look for the next queue right away
                self._sleep(self._delay())

    def _cycle(self) -> bool:
        """Return whether any task finished (reached review or blocked)."""
        if not self.runner.licensed() or (self.root / "STOP").exists():
            return False
        synced = self._refresh_base()
        self._refresh_tasks()
        if self._tasks is None:
            return False
        active = {task.id for task in self._jobs.values()}
        tasks = self.coordinator.expand(self._tasks) if self.coordinator else self._tasks
        schedule = TaskSchedule(tasks, self.runner.state)
        queue = [task for task in schedule.take_ready() if task.id not in active]
        if not queue and not active:
            if self.coordinator and synced and self._preflight():
                self.coordinator.advance(tasks)
            self._note("queue finished; waiting for new tasks")
            return False
        self.runner.state.enqueue(queue)
        self._hold = not (synced and self._preflight())
        # Keep paused and stopped tasks at hand, so resuming one works while others run.
        queue += [
            task for task in tasks
            if task.id not in active and task not in queue
            and (record := self.runner.state.load(task.id)) and record.status in ("paused", "stopped")
        ]
        finished = self._drain(queue, schedule)
        if self.coordinator and not self._hold and not self._stopping():
            self.coordinator.advance(tasks)
        return finished

    def _drain(self, queue: list[Task], schedule: TaskSchedule) -> bool:
        """Launch tasks as slots free up, until none is running or can start.

        A task that ends without a result is retried at most once per poll interval. Hooks
        and the base are refreshed as often, in the background so launching never pauses.
        """
        finished = False
        retry: list[Task] = []
        refresh: Future[None] | None = None
        next_refresh = time.monotonic() + self._delay()
        while not self._stopping():
            if refresh and refresh.done():
                refresh.result()
                refresh = None
                next_refresh = time.monotonic() + self._delay()
                queue += retry
                retry = []
            elif not refresh and self._jobs and time.monotonic() >= next_refresh:
                refresh = self._pool.submit(self._refresh)
            self._launch(queue)
            running = [*self._jobs, *([refresh] if refresh else [])]
            if not running:
                break
            for future in wait(running, timeout=_TICK_S, return_when=FIRST_COMPLETED).done:
                if future is refresh:
                    continue
                task = self._jobs.pop(future)
                status = self._finish(task, future)
                if status in ("waiting", "paused", "stopped"):
                    retry.append(task)
                    continue
                finished = True
                if status == "review":
                    schedule.succeed(task.id)
            if ready := schedule.take_ready():
                self.runner.state.enqueue(ready)
                queue.extend(ready)
        return finished

    def _launch(self, queue: list[Task]) -> None:
        """Start every task that fits; one with a busy provider or stream holds up no other."""
        for task in list(queue):
            if (self.root / "STOP").exists() or self._hold or len(self._jobs) >= self.config.max_jobs:
                return
            if not self.runner.pending([task]):  # paused, stopped or deleted since it was queued
                continue
            if name := self.runner.router.reserve(task):
                queue.remove(task)
                sha = self._meta["base_sha"]
                future = self._pool.submit(self.runner.run_task, task, sha, self._cancel, name)
                self._jobs[future] = task
                self._note(f"{task.id}: started on {sha[:12]}")

    def _finish(self, task: Task, future: Future[JobRecord]) -> str:
        try:
            record = future.result()
        except Exception as exc:  # e.g. the state directory is not writable
            self._note(f"{task.id}: {type(exc).__name__}: {exc}")
            return "waiting"
        detail = " ".join((record.error or record.patch_path or "no changes").split())[:200]
        self._note(f"{task.id}: {record.status} ({record.provider or '-'}): {detail}")
        return record.status

    def _finish_remaining(self) -> None:
        """Log jobs that finished after a stop request left the drain loop."""
        for future in list(self._jobs):
            if future.done():
                task = self._jobs.pop(future)
                self._finish(task, future)

    def _refresh(self) -> None:
        self._hold = not (self._refresh_base() and self._preflight())

    def _refresh_base(self) -> bool:
        """Run the sync hook and record the commit that new tasks start from."""
        if self.config.sync_command:
            code = self._run_hook(self.config.sync_command)
            self._outcome("sync_command", f"exit code {code}" if isinstance(code, int) and code else code)
            if code != 0:
                return False
        try:
            sha = self.runner.resolve_ref()
        except GitError as exc:
            self._outcome("base ref", exc)
            return False
        self._outcome("base ref", None)
        if sha != self._meta.get("base_sha"):
            self._log.info("base %s is now %s", self.config.ref, sha[:12])
            self._save_meta(base_sha=sha)
        return True

    def _preflight(self) -> bool:
        if not self.config.preflight_command:
            return True
        code = self._run_hook(self.config.preflight_command)
        # An ordinary non-zero exit is an answer ("hold"), not a failure to back off from.
        self._outcome("preflight_command", code if isinstance(code, str) else None)
        if code != 0:
            self._note("preflight_command says hold; launching nothing new")
        return code == 0

    def _run_hook(self, command: str | list[str]) -> int | str:
        """Return the exit code, or a description if the hook did not exit by itself."""
        try:
            proc = subprocess.Popen(
                command,
                shell=isinstance(command, str),
                cwd=self.runner.repo,
                env=execution_env(os.environ, (self.config.control_plane or {}).get("token_env")),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                start_new_session=True,
            )
        except OSError as exc:
            return f"could not start: {exc}"
        deadline = time.monotonic() + _HOOK_TIMEOUT_S
        while True:
            try:
                code = proc.wait(timeout=_TICK_S)
                return code if code >= 0 else f"killed by signal {-code}"
            except subprocess.TimeoutExpired:
                stopping = self._stopping()
                if stopping or time.monotonic() >= deadline:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait()
                    return "interrupted" if stopping else "timed out"

    def _refresh_tasks(self) -> None:
        """Read the tasks source; switch to its content once the active queue is finished."""
        try:
            text, error = SourceCache(self.runner.state).read(self.source, parse_tasks_json)
            tasks = parse_tasks_json(text)
            self.runner.check(tasks)
        except (OSError, ValueError) as exc:
            self._outcome("tasks source", exc)
            return
        self._outcome("tasks source", error and f"{error}; using the cached copy")
        sha256 = digest(text)
        if sha256 == self._meta.get("tasks_sha256"):
            return
        action = self._next_action(tasks)
        if action == "keep":
            self._note("tasks changed; rolling over once the current queue is finished")
            return
        if action == "rollover":
            self._archive()
        self._tasks = tasks
        self._save_meta(tasks_sha256=sha256, tasks=text)
        self._log.info("queue has %d task(s)", len(tasks))

    def _next_action(self, tasks: list[Task]) -> str:
        """Decide what to do with the source's tasks: adopt, keep the old queue or rollover."""
        if self._tasks is None:  # the state is new, or comes from plain `run`
            try:
                self.runner.pending(tasks)
            except ValueError:  # it holds results for other prompts
                return "rollover"
            return "adopt"
        if tasks == self._tasks:
            return "adopt"
        held = {"pr", "needs_human", "running", "waiting", "paused"}
        if any(j.status in held for j in self.runner.state.all()):
            return "keep"
        active = self.coordinator.expand(self._tasks) if self.coordinator else self._tasks
        return "keep" if self.runner.pending(active) else "rollover"

    def _archive(self) -> None:
        """Archive queue data only. Fleet state, vault and locks must remain live."""
        if not (self.root / "jobs").exists():
            return
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        name = ".blasto-node" if self.root.name == ".agent-foreman" else self.root.name
        archive = self.root.with_name(f"{name}-archive-{stamp}")
        archive.mkdir()
        (archive / ".gitignore").write_text("*\n", encoding="utf-8")
        with self.runner.state.lock():
            for path in (self.root / "jobs", self.root / "cooldowns", self._meta_path):
                if path.exists():
                    path.rename(archive / path.name)
        self._log.info("archived the finished queue to %s", archive)

    def _save_meta(self, **changes: str) -> None:
        self._meta |= changes
        self.runner.state.write_json(self._meta_path, self._meta)

    def _delay(self) -> float:
        """Return the poll interval, longer after failures or shorter if a cooldown ends."""
        if failures := max(self._failures.values(), default=0):
            backoff = self.poll_interval * 2 ** min(failures - 1, 16)
            return min(backoff, max(self.poll_interval, _MAX_BACKOFF_S))
        pending = self.runner.pending(self._tasks) if self._tasks else []
        cooldown = min(map(self.runner.router.cooldown, pending), default=0)
        return min(self.poll_interval, cooldown or self.poll_interval)

    def _sleep(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while (left := deadline - time.monotonic()) > 0 and not self._stopping():
            time.sleep(min(left, _TICK_S))

    def _stopping(self) -> bool:
        if not self._cancel.is_set():
            stopped = (self.root / "STOP").exists() and not (self.root / "PAUSED").exists()
            reason = self._signal or (stopped and "STOP file")
            if reason:
                self._log.info("stopping: %s", reason)
                self._cancel.set()
        return self._cancel.is_set()

    def _on_signal(self, signum: int, frame: object) -> None:
        self._signal = signal.Signals(signum).name  # locks are not safe in a handler

    def _outcome(self, operation: str, error: object) -> None:
        """Track consecutive failures, which lengthen the delay before the next try."""
        if not error:
            self._failures[operation] = 0
        elif not self._cancel.is_set():
            self._failures[operation] += 1
            self._log.warning("%s failed, will retry: %s", operation, error)

    def _note(self, message: str) -> None:
        """Log a message unless it only repeats the previous one."""
        if message != self._last_note:
            self._last_note = message
            self._log.info("%s", message)

    def _log_handler(self) -> logging.Handler:
        if self.log_file:
            self.log_file.parent.mkdir(parents=True, exist_ok=True)
            handler: logging.Handler = logging.FileHandler(self.log_file, encoding="utf-8")
        else:
            handler = logging.StreamHandler(sys.stdout)
        formatter = logging.Formatter("%(asctime)sZ %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%S")
        formatter.converter = time.gmtime
        handler.setFormatter(formatter)
        handler.addFilter(self._redact)
        return handler

    def _redact(self, record: logging.LogRecord) -> bool:
        try:
            record.msg = self.runner.local_secrets().clean(record.getMessage())
        except (ValueError, OSError):
            record.msg = "Cannot read secret store, log message withheld"
        record.args = ()
        return True
