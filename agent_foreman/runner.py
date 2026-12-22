"""Queue execution in isolated git worktrees with persistent JSON state."""

import fcntl
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import events, human, planner
from .models import HELD, JobRecord, ProviderResult, QueueConfig, Task, _check_name, transition
from .providers import ProviderRegistry
from .router import QuotaGate, TaskRouter


class GitError(RuntimeError):
    pass


def _git(cwd: Path, *args: str) -> bytes:
    result = subprocess.run(["git", *args], cwd=cwd, capture_output=True)
    if result.returncode:
        detail = result.stderr.decode(errors="replace").strip()
        raise GitError(f"git {args[0]} failed: {detail}")
    return result.stdout


class StateStore:
    """One directory per job: <root>/jobs/<task id>/job.json plus logs and patch."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def job_dir(self, task_id: str) -> Path:
        _check_name("task id", task_id)
        return self.root / "jobs" / task_id

    def load(self, task_id: str) -> JobRecord | None:
        path = self.job_dir(task_id) / "job.json"
        if not path.exists():
            return None
        return JobRecord(**json.loads(path.read_text(encoding="utf-8")))

    def save(self, record: JobRecord) -> None:
        """Save a record, unless a person paused, stopped or deleted the task meanwhile.

        Their decision wins: record.status is changed to it, and results are not kept
        for a deleted task.
        """
        with self._lock():
            if held := self.held(record):
                record.status, record.error = held, None
                if held == "deleted":
                    self._purge(record.task_id)
                    return
            self._write(record)

    def held(self, record: JobRecord) -> str | None:
        """Return the status a person gave this task, if that keeps it from running."""
        disk = self.load(record.task_id)
        # A task whose prompt was edited is new work, so an old hold does not apply to it.
        if disk and disk.status in HELD and (disk.prompt, disk.kind) == (record.prompt, record.kind):
            return disk.status
        return None

    def control(self, task_id: str, action: str) -> JobRecord:
        """Pause, resume, stop or delete one task, even while another process runs it."""
        missing = f"no recorded job for task {task_id}"
        if self.load(task_id) is None:
            raise ValueError(missing)
        with self._lock():
            record = self.load(task_id)
            if record is None or record.status == "deleted":
                raise ValueError(missing)
            status = transition(action, record.status)
            if status == "deleted":
                record = JobRecord(task_id, record.stream, record.prompt, kind=record.kind)
            record.status, record.error = status, None
            self._write(record)
            if status == "deleted":
                self._purge(task_id)
        return record

    def _write(self, record: JobRecord) -> None:
        record.updated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        self.write_json(self.job_dir(record.task_id) / "job.json", asdict(record))

    def _purge(self, task_id: str) -> None:
        """Remove a deleted task's output, except a plan's tasks, which are jobs of their own."""
        for path in self.job_dir(task_id).iterdir():
            if path.name in ("job.json", "tasks.json"):
                continue
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path, ignore_errors=True)
            else:
                path.unlink(missing_ok=True)

    @contextmanager
    def _lock(self) -> Iterator[None]:
        """Serialize record updates between threads and processes. Not reentrant."""
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / "state.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def write_json(self, path: Path, data: dict[str, Any]) -> None:
        """Atomically write a file below the state directory."""
        path.parent.mkdir(parents=True, exist_ok=True)
        ignore = self.root / ".gitignore"
        if not ignore.exists():  # keep the state directory out of the target repo
            ignore.write_text("*\n", encoding="utf-8")
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)

    def all(self) -> list[JobRecord]:
        paths = sorted((self.root / "jobs").glob("*/job.json"))
        records = [record for path in paths if (record := self.load(path.parent.name))]
        return [record for record in records if record.status != "deleted"]


class _TaskCancel(threading.Event):
    """Set when the whole run is cancelled or when a person holds this one task."""

    _POLL_S = 0.2

    def __init__(self, parent: threading.Event, held: Callable[[], object]) -> None:
        super().__init__()
        self._parent = parent
        self._held = held
        self._next_check = 0.0

    def is_set(self) -> bool:
        if not super().is_set():
            if self._parent.is_set():
                self.set()
            elif time.monotonic() >= self._next_check:
                self._next_check = time.monotonic() + self._POLL_S
                try:
                    if self._held():
                        self.set()
                except (OSError, ValueError):
                    pass  # unreadable state is reported when the record is saved
        return super().is_set()

    def wait(self, timeout: float | None = None) -> bool:
        deadline = None if timeout is None else time.monotonic() + timeout
        while not self.is_set():
            left = self._POLL_S if deadline is None else deadline - time.monotonic()
            if left <= 0:
                return False
            time.sleep(min(left, self._POLL_S))
        return True


class QueueRunner:
    def __init__(
        self,
        config: QueueConfig,
        registry: ProviderRegistry | None = None,
        quota_gate: QuotaGate | None = None,
    ) -> None:
        self.config = config
        self.repo = Path(config.repo).expanduser().resolve()
        self.state = StateStore(self.repo / Path(config.state_dir).expanduser())
        registry = registry or ProviderRegistry()
        self.providers = {n: registry.create(c) for n, c in config.providers.items()}
        if config.control_plane and "token_env" in config.control_plane:
            for provider in self.providers.values():
                provider.control_token_env = config.control_plane["token_env"]
        self.router = TaskRouter(config, quota_gate)
        # A remote cap can grow during a run, up to available provider capacity.
        capacity = sum(p.max_concurrency for p in config.providers.values())
        self.pool_size = max(config.max_jobs, capacity) if config.control_plane else config.max_jobs
        self._git_lock = threading.Lock()  # worktree add/remove touch shared metadata

    def pending(self, tasks: list[Task], limit: int | None = None) -> list[Task]:
        """Return tasks still to run: new, waiting, or with an edited prompt after
        being blocked, stopped or deleted."""
        pending = []
        for task in tasks:
            if any(not (dep := self.state.load(key)) or dep.status != "review" for key in task.depends_on):
                continue
            record = self.state.load(task.id)
            changed = record is not None and (record.prompt, record.kind) != (task.prompt, task.kind)
            if changed and record.status not in ("blocked", "stopped", "deleted"):
                raise ValueError(
                    f"task {task.id} already has a result for a different prompt; "
                    "give the new task its own id or use another state_dir"
                )
            if record is None or record.status in ("waiting", "running") or changed:
                pending.append(task)
        return pending[:limit]

    def plan(self, tasks: list[Task], limit: int | None = None) -> list[tuple[Task, list[str]]]:
        """Preview the provider order for each pending task without side effects."""
        router = TaskRouter(self.config)
        return [(task, router.preview(task)) for task in self.pending(tasks, limit)]

    def resolve_ref(self) -> str:
        """Return the commit SHA that the configured ref points to."""
        sha = _git(self.repo, "rev-parse", "--verify", f"{self.config.ref}^{{commit}}")
        return sha.decode().strip()

    def run(
        self, tasks: list[Task], *, execute: bool = False, limit: int | None = None,
        sha: str | None = None
    ) -> list[JobRecord]:
        """Run pending tasks. Without execute=True, only return the planned records."""
        if not execute:
            return [
                JobRecord(
                    task.id,
                    task.stream,
                    task.prompt,
                    kind=task.kind,
                    provider=chain[0] if chain else None,
                    model=self.config.providers[chain[0]].model if chain else None,
                )
                for task, chain in self.plan(tasks, limit)
            ]

        if (self.state.root / "STOP").exists():
            return []
        pending = self.pending(tasks, limit)
        sha = sha or self.resolve_ref()
        for task in pending:
            if not self.state.load(task.id):
                self.state.save(JobRecord(task.id, task.stream, task.prompt, kind=task.kind))

        cancel = threading.Event()
        with ThreadPoolExecutor(max_workers=self.pool_size) as pool:
            try:
                futures = []
                active = set()
                for task in pending:
                    while len(active) >= self.config.max_jobs:
                        _, active = wait(active, return_when=FIRST_COMPLETED)
                    if (self.state.root / "STOP").exists():
                        break
                    future = pool.submit(self.run_task, task, sha, cancel)
                    futures.append(future)
                    active.add(future)
                return [future.result() for future in futures]
            except BaseException:  # e.g. Ctrl-C: stop agents, leave their tasks waiting
                cancel.set()
                raise

    def run_task(
        self, task: Task, sha: str, cancel: threading.Event, reserved: str | None = None, *, provider: str | None = None
    ) -> JobRecord:
        """Run one task to completion, starting with a provider slot from reserve() if given."""
        record = JobRecord(task.id, task.stream, task.prompt, kind=task.kind, base_sha=sha)
        previous = self.state.load(task.id)
        if previous and previous.prompt == task.prompt:
            record.human_question = previous.human_question
            record.human_answer = previous.human_answer
        cancel = _TaskCancel(cancel, lambda: self.state.held(record))
        tried: list[str] = []
        try:
            while name := self.router.acquire(task, tried, cancel, reserved, provider=provider):
                reserved = None
                tried.append(name)
                try:
                    result = self._attempt(task, name, sha, record, cancel)
                finally:
                    self.router.release(name, task.stream)
                if record.status == "needs_human":
                    break
                if result.ok:
                    record.status = "review"
                    record.error = None
                    break
                if cancel.is_set():
                    break
            if record.status == "waiting":
                self._finish_failed(record, cancel.is_set())
        except Exception as exc:  # git or filesystem failure: isolate it to this task
            record.status = "waiting" if cancel.is_set() else "blocked"
            record.error = f"{type(exc).__name__}: {exc}"
        self.state.save(record)
        if record.status == "deleted":
            return record
        if record.provider:
            emit = events.event_sink(self.state.job_dir(task.id), task.id, record.provider)
            emit("error" if record.error else "result", record.error or record.status)
        if record.status == "needs_human":
            human.notify(self.config.human_notify_command, record)
        return record

    @staticmethod
    def _finish_failed(record: JobRecord, cancelled: bool) -> None:
        """Real errors need a human; running out of capacity only needs another run."""
        if cancelled:
            record.error = "cancelled"
        elif any(a["outcome"] == "error" for a in record.attempts):
            record.status = "blocked"
        elif not record.attempts:
            record.error = "no eligible provider (cooldown or quota gate)"

    def _attempt(
        self, task: Task, name: str, sha: str, record: JobRecord, cancel: threading.Event
    ) -> ProviderResult:
        """Run one provider in a fresh worktree and add the outcome to the record."""
        provider = self.providers[name]
        job_dir = self.state.job_dir(task.id)
        record.provider = name
        record.status = "running"
        self.state.save(record)
        if record.status != "running":  # held just before it started
            record.status = "waiting"
            cancel.set()
            return ProviderResult(ok=False, error="cancelled")
        emit = events.event_sink(job_dir, task.id, name)
        emit("status", "running")
        prompt = task.prompt
        if task.kind == "plan":
            prompt = planner.planning_prompt(prompt)
        elif task.kind == "research":
            prompt += "\nWrite report.md with findings, evidence, risks and recommendations."
        if record.human_answer:
            prompt += f"\nQuestion: {record.human_question['question']}\nAnswer: {record.human_answer['answer']}"
        with self._worktree(sha) as worktree:
            token = events.current_sink.set(emit)
            try:
                result = provider.run_task(
                    task.kind, prompt, worktree, timeout=self.config.timeout_s, cancel=cancel
                )
            except Exception as exc:  # a faulty custom provider should still fall back
                result = ProviderResult(ok=False, error=f"{type(exc).__name__}: {exc}")
            finally:
                events.current_sink.reset(token)
            record.status = "waiting"
            if not cancel.is_set():
                self.router.report(name, result)
                if result.rate_limited or result.quota_exceeded:
                    until = time.time() + self.router.states[name].unavailable_until - time.monotonic()
                    self.state.write_json(self.state.root / "cooldowns" / f"{name}.json", {"until": until})

            record.model = provider.config.model
            record.error = result.error
            record.duration_s = round(record.duration_s + result.duration_s, 3)
            record.attempts.append(
                {
                    "provider": name,
                    "model": provider.config.model,
                    "outcome": result.outcome,
                    "exit_code": result.exit_code,
                    "duration_s": result.duration_s,
                    "error": result.error,
                }
            )
            log = f"{result.stdout}\n--- stderr ---\n{result.stderr}"
            log_path = job_dir / f"{len(record.attempts)}-{name}.log"
            log_path.write_text(log, encoding="utf-8")
            output = result.stdout
            if provider.config.options.get("stream_json"):
                output = events.final_text(output)
            if not cancel.is_set() and (question := human.question(worktree, output)):
                record.status = "needs_human"
                record.human_question = question
                record.human_answer = record.error = None
            elif result.ok:
                if task.kind == "research":
                    src, dst = worktree / "report.md", job_dir / "report.md"
                    if src.is_file() and not src.is_symlink():
                        dst.write_bytes(src.read_bytes())
                    else:
                        dst.write_text(output, encoding="utf-8")
                    record.report_path = str(dst)
                elif task.kind == "plan":
                    planner.write_tasks(output, job_dir / "tasks.json")
                else:
                    self._capture(worktree, sha, job_dir / "change.patch", record)
                    if record.patch_path:
                        emit("diff", "change.patch", {"files": record.changed_files})
            else:
                emit("error", result.error or result.outcome)
        return result

    @contextmanager
    def _worktree(self, sha: str) -> Iterator[Path]:
        with tempfile.TemporaryDirectory(
            prefix="agent-foreman-", ignore_cleanup_errors=True
        ) as tmp:
            path = Path(tmp).resolve() / "worktree"
            try:
                with self._git_lock:
                    _git(self.repo, "worktree", "add", "--detach", str(path), sha)
                yield path
            finally:
                with self._git_lock:
                    subprocess.run(
                        ["git", "worktree", "remove", "--force", str(path)],
                        cwd=self.repo,
                        capture_output=True,
                    )

    @staticmethod
    def _capture(worktree: Path, sha: str, patch_path: Path, record: JobRecord) -> None:
        """Save everything that differs from sha, including commits the agent made."""
        _git(worktree, "add", "--all")
        # Plumbing, so user settings such as diff.noprefix cannot alter the patch.
        diff = ("diff-index", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames")
        names = _git(worktree, *diff, "--name-only", "-z", sha)
        record.changed_files = [os.fsdecode(n) for n in names.split(b"\0") if n]
        if record.changed_files:
            patch_path.write_bytes(_git(worktree, *diff, "--patch", "--binary", sha))
            record.patch_path = str(patch_path)
