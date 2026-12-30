"""Queue execution in isolated git worktrees with persistent JSON state."""

import copy
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
from collections import defaultdict, deque
from collections.abc import Callable, Iterator
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import ai_keys, events, host, human, planner
from .connections import SecretStore
from .licensing import LicenseManager
from .models import HELD, JobRecord, ProviderConfig, ProviderResult, QueueConfig, Task, _check_name, transition, with_additions
from .providers import CodingProvider, ProviderRegistry
from .providers.base import TaskSecrets, credential_values, execution_env
from .providers.http import ChatProvider
from .router import QuotaGate, TaskRouter
from .system_context import record_job


# Windows limits paths to 260 characters unless git is told otherwise.
GIT = ["git", "-c", "core.longpaths=true"] if host.WINDOWS else ["git"]


class GitError(RuntimeError):
    pass


def _git(cwd: Path, *args: str) -> bytes:
    try:
        result = subprocess.run([*GIT, *args], cwd=cwd, env=execution_env(os.environ), capture_output=True)
    except FileNotFoundError as exc:  # git is not installed
        raise GitError(f"git {args[0]} failed: {exc}") from exc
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

    def save(self, record: JobRecord, *, attempt: bool = False) -> None:
        """Save a record, unless a person paused, stopped or deleted the task meanwhile.

        Their decision wins: record.status is changed to it, and results are not kept
        for a deleted task.
        """
        with self.lock():
            disk = self.load(record.task_id)
            if disk and (disk.prompt, disk.kind) == (record.prompt, record.kind):
                if disk.status in HELD or disk.generation != record.generation:
                    record.status, record.error = disk.status, None
                    if disk.status == "deleted":
                        self._purge(record.task_id)
                    return
                if attempt:  # include instructions appended before the task started
                    record.additions = disk.additions
            self._write(record)
            if record.status in ("review", "completed") and (not disk or disk.status != record.status):
                record_job(self.root, record)

    def held(self, record: JobRecord) -> bool:
        disk = self.load(record.task_id)
        return bool(disk and (disk.prompt, disk.kind) == (record.prompt, record.kind)
                    and (disk.status in HELD or disk.generation != record.generation))

    def control(self, task_id: str, action: str) -> JobRecord:
        """Pause, resume, stop or delete one task, even while another process runs it."""
        missing = f"no recorded job for task {task_id}"
        if self.load(task_id) is None:
            raise ValueError(missing)
        with self.lock():
            record = self.load(task_id)
            if record is None or record.status == "deleted":
                raise ValueError(missing)
            status = transition(action, record.status)
            if record.status == "running":
                record.generation += 1  # resume must not revive an in-flight request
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
                host.remove_tree(path)
            else:
                path.unlink(missing_ok=True)

    @contextmanager
    def lock(self) -> Iterator[None]:
        """Serialize record updates between threads and processes. Not reentrant."""
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / "state.lock").open("a") as lock, host.exclusive(lock):
            yield

    def enqueue(self, tasks: list[Task]) -> None:
        """Make newly runnable jobs visible without overwriting prior attempts or answers."""
        for task in tasks:
            if self.load(task.id) is None:
                self.save(JobRecord.from_task(task))

    def write_json(self, path: Path, data: dict[str, Any]) -> None:
        """Atomically write a file below the state directory."""
        path.parent.mkdir(parents=True, exist_ok=True)
        ignore = self.root / ".gitignore"
        if not ignore.exists():  # keep the state directory out of the target repo
            ignore.write_text("*\n", encoding="utf-8")
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        host.replace(tmp, path)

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

    def is_set(self) -> bool:
        if not super().is_set():
            if self._parent.is_set():
                self.set()
            else:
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


class TaskSchedule:
    """Track unmet prerequisites for one pass. Only a successful job releases its children."""

    def __init__(
        self, tasks: list[Task], state: StateStore | None, limit: int | None = None
    ) -> None:
        self._limit = limit
        self._ready: list[Task] = []
        self._children: dict[str, list[Task]] = defaultdict(list)
        self._remaining: dict[str, int] = {}
        ids = {task.id for task in tasks}
        if len(ids) != len(tasks):
            raise ValueError("duplicate task id")
        ids.update(dep for task in tasks for dep in task.depends_on)
        records = {key: state.load(key) for key in ids} if state else {}
        # The coordinator can advance a successful job beyond review between passes.
        succeeded = {
            key for key, job in records.items()
            if job and job.status in ("review", "completed", "validated", "pr", "merged")
        }
        for task in tasks:
            record = records.get(task.id)
            changed = record is not None and (record.prompt, record.kind) != (task.prompt, task.kind)
            if changed and record.status not in ("blocked", "stopped", "deleted"):
                raise ValueError(
                    f"task {task.id} already has a result for a different prompt; "
                    "give the new task its own id or use another state_dir"
                )
            repicked = record and record.status == "blocked" and record.pick != task.pick
            if record and record.status not in ("waiting", "running") and not changed and not repicked:
                continue
            unmet = set(task.depends_on) - succeeded
            if not unmet:
                self._ready.append(task)
            else:
                self._remaining[task.id] = len(unmet)
                for dep in unmet:
                    self._children[dep].append(task)

    def take_ready(self) -> list[Task]:
        """Count tasks against the pass limit only when all their prerequisites are met."""
        ready, self._ready = self._ready, []
        if self._limit is not None:
            ready = ready[:self._limit]
            self._limit -= len(ready)
        return ready

    def succeed(self, task_id: str) -> None:
        for task in self._children.pop(task_id, []):
            self._remaining[task.id] -= 1
            if not self._remaining[task.id]:
                self._ready.append(task)


class QueueRunner:
    def __init__(
        self,
        config: QueueConfig,
        registry: ProviderRegistry | None = None,
        quota_gate: QuotaGate | None = None,
    ) -> None:
        self.config = config
        self.repo = Path(config.repo).expanduser().resolve()
        root = self.repo / Path(config.state_dir).expanduser()
        legacy = self.repo / ".agent-foreman"
        if root == self.repo / ".blasto-node" and not root.exists() and legacy.is_dir():
            root = legacy
        self.state_root = root  # stays put when a lease gets its own state directory
        self.state = StateStore(root)
        self.license = LicenseManager(self.state.root)
        self.licensed = lambda: self.license.status(periodic=True)["valid"]
        self._registry = registry or ProviderRegistry()
        self.providers = {n: self._create(c) for n, c in config.providers.items()}
        self.router = TaskRouter(config, quota_gate)
        # A remote cap can grow during a run, up to available provider capacity.
        capacity = sum(p.max_concurrency for p in config.providers.values())
        self.pool_size = max(config.max_jobs, capacity) if config.control_plane else config.max_jobs
        self._git_lock = threading.Lock()  # worktree add/remove touch shared metadata

    def _create(self, config: ProviderConfig) -> CodingProvider:
        provider = self._registry.create(config)
        plane = self.config.control_plane
        if plane and "token_env" in plane:
            provider.control_token_env = plane["token_env"]
        return provider

    def _provider(self, name: str, task: Task) -> CodingProvider:
        config = self.config.resolve(name, task)
        if config is self.config.providers[name]:
            return self.providers[name]
        if config.type in ("workers_ai", "model_server"):
            provider = copy.copy(self.providers[name])  # retain the authenticated fleet client
            provider.config = config
            return provider
        return self._create(config)

    def task_secrets(self, env, prompt_snippet, known) -> TaskSecrets:
        values = set(known)
        for provider in self.config.providers.values():
            values.update(credential_values(provider.env))
        token_name = (self.config.control_plane or {}).get("token_env")
        if token_name and token_name in os.environ:
            values.add(os.environ[token_name])
        return TaskSecrets(env, prompt_snippet, values)

    def local_secrets(self) -> TaskSecrets:
        """A local or heartbeat-only queue has no fleet lease and uses its own vault."""
        project = (self.config.control_plane or {}).get("project", "default")
        store = SecretStore(self.state.root)
        snippet = store.context(project, selected=True)["prompt_snippet"]
        credentials = self.task_secrets(store.resolve(project), snippet, store.values())
        for spec in self.config.providers.values():
            if target := ai_keys.target(spec):
                private, default = ai_keys.keys(store, target, "owner", credentials.env)
                if key := private or spec.env.get(ai_keys.PROVIDERS[target]["env"]) or default:
                    credentials.local_ai_keys[spec.name, target] = key
        return credentials

    def check(self, tasks: list[Task]) -> None:
        """Validate picks and normalize local task files before planning or scheduling."""
        for task in tasks:
            if task.provider and task.provider not in self.config.providers:
                raise ValueError(f"task {task.id}: unknown provider {task.provider}")
            if task.provider and task.model:
                task.model = self.config.providers[task.provider].canonical_model(task.model)

    def pending(self, tasks: list[Task], limit: int | None = None) -> list[Task]:
        """Return only tasks that can start now."""
        return TaskSchedule(tasks, self.state, limit).take_ready()

    def plan(
        self, tasks: list[Task], limit: int | None = None, *, fresh: bool = False
    ) -> list[tuple[Task, list[str]]]:
        """Preview reachable tasks in dependency order, assuming their prerequisites succeed."""
        self.check(tasks)
        router = TaskRouter(self.config)
        schedule = TaskSchedule(tasks, None if fresh else self.state, limit)
        plan = []
        while ready := schedule.take_ready():
            for task in ready:
                plan.append((task, router.preview(task)))
                schedule.succeed(task.id)
        return plan

    def has_git(self) -> bool:
        """Return whether the workspace is a git checkout, even one that git cannot read."""
        try:
            _git(self.repo, "rev-parse", "--git-dir")
            return True
        except GitError:
            # An empty .git directory is not a repository. Linked worktrees use a .git file.
            markers = [path / ".git" for path in (self.repo, *self.repo.parents)]
            return any(m.is_file() or (m / "HEAD").is_file() for m in markers)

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
            return [self._planned(task, chain) for task, chain in self.plan(tasks, limit)]

        self.check(tasks)
        stop = self.state.root / "STOP"
        if stop.exists() or not self.licensed():
            return []
        schedule = TaskSchedule(tasks, self.state, limit)
        sha = sha or self.resolve_ref()
        queue: deque[Task] = deque()
        cancel = threading.Event()
        with ThreadPoolExecutor(max_workers=self.pool_size) as pool:
            try:
                futures = []
                active = set()
                while True:
                    ready = schedule.take_ready()
                    self.state.enqueue(ready)
                    queue.extend(ready)
                    while queue and len(active) < self.config.max_jobs and not stop.exists():
                        future = pool.submit(self.run_task, queue.popleft(), sha, cancel)
                        futures.append(future)
                        active.add(future)
                    if not active:
                        break
                    if len(active) == 1:
                        done, active = active, set()
                    else:
                        done, active = wait(active, return_when=FIRST_COMPLETED)
                    for future in done:
                        record = future.result()
                        if record.status == "review":
                            schedule.succeed(record.task_id)
                return [future.result() for future in futures]
            except BaseException:  # e.g. Ctrl-C: stop agents, leave their tasks waiting
                cancel.set()
                raise

    def _planned(self, task: Task, chain: list[str]) -> JobRecord:
        if not chain:
            return JobRecord.from_task(task, pick=task.pick)
        model = self.config.resolve(chain[0], task).model
        record = JobRecord.from_task(task, provider=chain[0], model=model, pick=task.pick)
        if route := self.router.route(task, chain[0]):
            record.model, record.difficulty = route.config.model, route.difficulty
            record.routing_reason = route.reason
        record.resolved = self.router.resolve(chain[0], task)
        return record

    def run_task(
        self, task: Task, sha: str | None, cancel: threading.Event, reserved: str | None = None,
        *, secrets: TaskSecrets | None = None,
    ) -> JobRecord:
        """Run one task to completion, starting with a provider slot from reserve() if given.

        Without a sha, the task runs in a scratch copy of a workspace that has no git.
        """
        record = JobRecord.from_task(task, base_sha=sha, pick=task.pick)
        previous = self.state.load(task.id)
        if previous and previous.prompt == task.prompt:
            record.generation = previous.generation
            record.human_question = previous.human_question
            record.human_answer = previous.human_answer
        cancel = _TaskCancel(cancel, lambda: self.state.held(record) or not self.licensed())
        tried: list[str] = []
        try:
            while name := self.router.acquire(task, tried, cancel, reserved):
                reserved = None
                tried.append(name)
                try:
                    secrets = secrets or self.local_secrets()
                    result = self._attempt(task, name, sha, record, cancel, secrets)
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
            record.error = (secrets or TaskSecrets({})).clean(f"{type(exc).__name__}: {exc}")
        self.state.save(record, attempt=True)
        if record.status == "deleted":
            return record
        if record.provider:
            emit = events.event_sink(self.state.job_dir(task.id), task.id, record.provider, secrets.values)
            emit("error" if record.error else "result", record.error or record.status)
        if record.status == "needs_human":
            human.notify(self.config.human_notify_command, record, self.state.root)
        if record.status in ("needs_human", "review", "blocked"):
            from .email_service import local_update
            local_update(self.state.root, record)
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

    def run_provider(self, provider, kind, prompt, worktree, emit, secrets, cancel=None):
        """Apply the same execution and output controls to workers and reviewers."""
        if not self.licensed():
            return ProviderResult(ok=False, error="LICENSE_SUSPENDED")
        if cancel is None:
            cancel = _TaskCancel(threading.Event(), lambda: not self.licensed())
        provider = provider.with_secrets(secrets)
        available = secrets.env.keys() & provider.build_env().keys()
        if available:
            # A subscription-only CLI can intentionally strip its own paid API key.
            snippet = secrets.prompt_snippet if available == secrets.env.keys() else ""
            prompt += "\n\n" + (snippet or "Available environment variables (never print values): "
                               + ", ".join(sorted(available)))
        token = events.current_sink.set(emit)
        try:
            result = provider.run_task(kind, prompt, worktree, timeout=self.config.timeout_s, cancel=cancel)
        except Exception as exc:  # a faulty custom provider should still fall back
            result = ProviderResult(ok=False, error=f"{type(exc).__name__}: {exc}")
        finally:
            events.current_sink.reset(token)
        result.stdout = secrets.clean(result.stdout)
        result.stderr = secrets.clean(result.stderr)
        result.error = secrets.clean(result.error)
        return result

    def _attempt(
        self, task: Task, name: str, sha: str | None, record: JobRecord, cancel: threading.Event, secrets: TaskSecrets
    ) -> ProviderResult:
        """Run one provider in a fresh worktree and add the outcome to the record."""
        route = self.router.route(task, name)
        if route and not self.config.affords(route.config):  # the choice changed since the slot was taken
            return ProviderResult(ok=False, error="selected model needs allow_paid_fallback")
        provider = self._provider(name, task)
        job_dir = self.state.job_dir(task.id)
        record.provider = name
        record.resolved = self.router.resolve(name, task)
        if route:
            provider = copy.copy(provider)  # concurrent jobs share the original
            provider.config = route.config
            record.model, record.difficulty = route.config.model, route.difficulty
            record.routing_reason = route.reason
        record.status = "running"
        self.state.save(record, attempt=True)
        if record.status != "running":  # held just before it started
            record.status = "waiting"
            cancel.set()
            return ProviderResult(ok=False, error="cancelled")
        from .fleet import REPLY_LIMIT, Fleet, bound_text
        from .trust import Reject
        # Leased runs are charged and audited in the control plane under the live owner.
        fleet = None if secrets.lease_id else Fleet(self.state.root)
        job = {"task_id": task.id}
        if fleet:
            try:
                fleet.policy_transaction("owner", "worker", lambda p: p.reserve_run(
                    job, "jobs.run", {"prompt": secrets.clean(task.prompt), "provider": name}))
            except Reject as exc:
                record.status, record.error = "blocked", exc.code
                cancel.set()
                return ProviderResult(ok=False, error=exc.code)
        sink = events.event_sink(job_dir, task.id, name, secrets.values)

        def emit(kind, summary, data=None):
            sink(kind, summary, data)
            if fleet and kind == "tool_call":
                event = dict(type=kind, data=secrets.clean(data), summary=secrets.clean(summary))
                if fleet.policy_transaction("owner", "worker", lambda p: p.report_tools(job, [event])):
                    cancel.set()

        emit("status", "running")
        if route:
            emit("status", route.reason)
        prompt = with_additions(task.prompt, record.additions)
        chat = bool(task.bot_id) or task.kind == "chat" or task.work_type == "chat"
        talk = task.work_type in ("chat", "voice")
        turn = task.kind == "code" and (chat or talk)  # the reply is the result, with or without a patch
        # HTTP providers answer code tasks with file edits in JSON, which is no reply to a person.
        asked = "chat" if turn and (talk or not sha) else task.kind
        if task.kind == "plan":
            prompt = planner.planning_prompt(prompt)
        elif task.kind == "research" and not chat:
            prompt += "\nWrite report.md with findings, evidence, risks and recommendations."
        if record.human_answer:
            prompt += f"\nQuestion: {record.human_question['question']}\nAnswer: {record.human_answer['answer']}"
        if sha and asked == "code" and provider.told_time_limit:
            prompt += (f"\nThis run is stopped after {round(self.config.timeout_s / 60, 1):g} minutes. Leave time to finish. If you were "
                       "asked to push or to open a pull request, do that before a slow check, not after it. "
                       "Run slow checks in parts, and say which ones did not finish.")
        if not sha:
            provider = copy.copy(provider)
            provider.git_workspace = False
        with self._worktree(sha) if sha else self._scratch() as worktree:
            result = self.run_provider(provider, asked, prompt, worktree, emit, secrets, cancel)
            if fleet:
                fleet.policy_transaction("owner", "worker", lambda p: p.audit(
                    "jobs.run", result.outcome, job, outputs={"stdout": result.stdout, "error": result.error}))
            record.status = "waiting"
            if cancel.is_set():
                return ProviderResult(ok=False, error="cancelled")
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
                    "family": record.resolved["family"],
                    "speed": record.resolved["speed"],
                    "speed_mode": record.resolved["speed_mode"],
                    "outcome": result.outcome,
                    "exit_code": result.exit_code,
                    "duration_s": result.duration_s,
                    "error": result.error,
                    **({"difficulty": route.difficulty, "routing_reason": route.reason} if route else {}),
                }
            )
            log = f"{result.stdout}\n--- stderr ---\n{result.stderr}"
            log_path = job_dir / f"{len(record.attempts)}-{name}.log"
            log_path.write_text(log, encoding="utf-8")
            output = result.stdout
            if provider.config.options.get("stream_json"):
                output = secrets.clean(events.final_text(output))
            if not cancel.is_set() and (question := human.question(worktree, output)):
                record.status = "needs_human"
                record.human_question = secrets.clean(question)
                record.human_answer = record.error = None
            elif result.ok:
                if turn and (asked == "chat" or not isinstance(provider, ChatProvider)):
                    (job_dir / "report.md").write_text(output, encoding="utf-8")
                    record.report_path = str(job_dir / "report.md")
                elif task.kind == "code" and not turn and provider.config.options.get("stream_json"):
                    # The output of other agents is a log. Events hold only the start of a long reply.
                    if reply := secrets.clean(events.final_message(result.stdout)).strip():
                        (job_dir / "report.md").write_text(bound_text(reply, REPLY_LIMIT), encoding="utf-8")
                        record.report_path = str(job_dir / "report.md")
                if task.kind == "research":
                    src, dst = worktree / "report.md", job_dir / "report.md"
                    if not chat and src.is_file() and not src.is_symlink():
                        dst.write_text(secrets.clean(src.read_text(encoding="utf-8", errors="replace")), encoding="utf-8")
                    else:
                        dst.write_text(output, encoding="utf-8")
                    record.report_path = str(dst)
                elif task.kind == "plan":
                    self.check(planner.write_tasks(output, job_dir / "tasks.json"))
                elif sha:
                    if not self._capture(worktree, sha, job_dir / "change.patch", record, secrets):
                        (job_dir / "change.patch").unlink(missing_ok=True)  # an earlier attempt may have left one
                        record.changed_files, record.patch_path = [], None
                    if record.patch_path:
                        emit("diff", "change.patch", {"files": record.changed_files})
            else:
                emit("error", result.error or result.outcome)
                if result.timed_out and sha and task.kind == "code":
                    self._keep_unfinished(worktree, sha, job_dir / "change.patch", record, secrets)
        return result

    def _keep_unfinished(self, worktree, sha, patch_path, record, secrets):
        """Save what a stopped agent changed. The task stays failed, and its next run can go on from there."""
        try:
            lock = worktree / os.fsdecode(_git(worktree, "rev-parse", "--git-path", "index.lock")).strip()
            lock.unlink(missing_ok=True)  # git was stopped with the agent, and nobody else uses this worktree
            self._capture(worktree, sha, patch_path, record, secrets)
        except (OSError, ValueError, GitError) as exc:
            logging.warning("Could not save the unfinished changes of %s: %s", record.task_id, secrets.clean(str(exc)))

    @contextmanager
    def _worktree(self, sha: str) -> Iterator[Path]:
        with tempfile.TemporaryDirectory(
            prefix="blasto-node-", ignore_cleanup_errors=True
        ) as tmp:
            path = Path(tmp).resolve() / "worktree"
            try:
                with self._git_lock:
                    _git(self.repo, "worktree", "add", "--detach", str(path), sha)
                self.active_tree = path
                yield path
            finally:
                self.active_tree = None
                with self._git_lock:
                    subprocess.run(
                        [*GIT, "worktree", "remove", "--force", str(path)],
                        cwd=self.repo,
                        env=execution_env(os.environ),
                        capture_output=True,
                    )

    @contextmanager
    def _scratch(self) -> Iterator[Path]:
        """Copy a workspace without git to a temporary directory, leaving out Blasto's own state."""
        with tempfile.TemporaryDirectory(prefix="blasto-node-", ignore_cleanup_errors=True) as tmp:
            skip = {self.state_root, Path(tmp).resolve()}
            path = Path(tmp).resolve() / "workspace"
            shutil.copytree(self.repo, path, symlinks=True,
                            ignore=lambda folder, names: [n for n in names if Path(folder, n) in skip])
            yield path

    @staticmethod
    def _capture(worktree: Path, sha: str, patch_path: Path, record: JobRecord, secrets: TaskSecrets) -> bool:
        """Save everything that differs from sha, including commits the agent made. Return whether anything does."""
        _git(worktree, "add", "--all")
        # Plumbing, so user settings such as diff.noprefix cannot alter the patch.
        diff = ("diff-index", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames")
        names = _git(worktree, *diff, "--name-only", "-z", sha)
        if names:
            patch = _git(worktree, *diff, "--patch", "--binary", sha)
            # Never silently change a patch, especially one destined for a PR.
            if any(v.encode() in patch or v.encode() in names for v in secrets.values if len(v) >= 6):
                raise ValueError("patch contains a known secret")
            record.changed_files = [os.fsdecode(n) for n in names.split(b"\0") if n]
            patch_path.write_bytes(patch)
            record.patch_path = str(patch_path)
        return bool(names)
