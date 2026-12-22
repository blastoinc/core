"""Queue execution in isolated git worktrees with persistent JSON state."""

import json
import os
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .models import JobRecord, ProviderResult, QueueConfig, Task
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
        return self.root / "jobs" / task_id

    def load(self, task_id: str) -> JobRecord | None:
        path = self.job_dir(task_id) / "job.json"
        if not path.exists():
            return None
        return JobRecord(**json.loads(path.read_text(encoding="utf-8")))

    def save(self, record: JobRecord) -> None:
        record.updated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        self.write_json(self.job_dir(record.task_id) / "job.json", asdict(record))

    def write_json(self, path: Path, data: dict[str, Any]) -> None:
        """Atomically write a file below the state directory."""
        path.parent.mkdir(parents=True, exist_ok=True)
        ignore = self.root / ".gitignore"
        if not ignore.exists():  # keep the state directory out of the target repo
            ignore.write_text("*\n", encoding="utf-8")
        tmp = path.with_name(f"{path.name}.tmp")
        tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)

    def all(self) -> list[JobRecord]:
        paths = sorted((self.root / "jobs").glob("*/job.json"))
        return [record for path in paths if (record := self.load(path.parent.name))]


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
        self.router = TaskRouter(config, quota_gate)
        self._git_lock = threading.Lock()  # worktree add/remove touch shared metadata

    def pending(self, tasks: list[Task], limit: int | None = None) -> list[Task]:
        """Return tasks still to run: new, waiting, or blocked with an edited prompt."""
        pending = []
        for task in tasks:
            record = self.state.load(task.id)
            changed = record is not None and record.prompt != task.prompt
            if changed and record.status == "review":
                raise ValueError(
                    f"task {task.id} already has a result for a different prompt; "
                    "give the new task its own id or use another state_dir"
                )
            if record is None or record.status == "waiting" or changed:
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
        self, tasks: list[Task], *, execute: bool = False, limit: int | None = None
    ) -> list[JobRecord]:
        """Run pending tasks. Without execute=True, only return the planned records."""
        if not execute:
            return [
                JobRecord(
                    task.id,
                    task.stream,
                    task.prompt,
                    provider=chain[0],
                    model=self.config.providers[chain[0]].model,
                )
                for task, chain in self.plan(tasks, limit)
            ]

        pending = self.pending(tasks, limit)
        sha = self.resolve_ref()
        for task in pending:
            self.state.save(JobRecord(task.id, task.stream, task.prompt))

        cancel = threading.Event()
        with ThreadPoolExecutor(max_workers=self.config.max_jobs) as pool:
            try:
                futures = [pool.submit(self.run_task, t, sha, cancel) for t in pending]
                return [future.result() for future in futures]
            except BaseException:  # e.g. Ctrl-C: stop agents, leave their tasks waiting
                cancel.set()
                raise

    def run_task(
        self, task: Task, sha: str, cancel: threading.Event, reserved: str | None = None
    ) -> JobRecord:
        """Run one task to completion, starting with a provider slot from reserve() if given."""
        record = JobRecord(task.id, task.stream, task.prompt)
        tried: list[str] = []
        try:
            while name := self.router.acquire(task, tried, cancel, reserved):
                reserved = None
                tried.append(name)
                try:
                    result = self._attempt(task, name, sha, record, cancel)
                finally:
                    self.router.release(name, task.stream)
                if result.ok:
                    record.status = "review"
                    record.error = None
                    break
                if cancel.is_set():
                    break
            if record.status != "review":
                self._finish_failed(record, cancel.is_set())
        except Exception as exc:  # git or filesystem failure: isolate it to this task
            record.status = "waiting" if cancel.is_set() else "blocked"
            record.error = f"{type(exc).__name__}: {exc}"
        self.state.save(record)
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
        with self._worktree(sha) as worktree:
            try:
                result = provider.run(
                    task.prompt, worktree, timeout=self.config.timeout_s, cancel=cancel
                )
            except Exception as exc:  # a faulty custom provider should still fall back
                result = ProviderResult(ok=False, error=f"{type(exc).__name__}: {exc}")
            if not cancel.is_set():
                self.router.report(name, result)

            record.provider = name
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
            if result.ok:
                self._capture(worktree, sha, job_dir / "change.patch", record)
        return result

    @contextmanager
    def _worktree(self, sha: str) -> Iterator[Path]:
        with tempfile.TemporaryDirectory(
            prefix="agent-queue-", ignore_cleanup_errors=True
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
