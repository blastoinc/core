"""Configuration, task and state dataclasses, plus their JSON loaders."""

import json
import re
from dataclasses import dataclass, field, fields, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from . import voice
from .context_limit import OPTIONS
from .presets import TIERS, canonical_model, speed_mode
from .sources import read_text

POLICIES = ("round_robin", "weighted", "least_busy")
WORK_TYPES = ("ui_ux", "backend_code", "quick_edit", "review_analysis", "chat", "voice")

# Per-task controls: action -> (statuses it applies to, resulting status).
# "delete" is separate because it applies to every status. Keep in sync with fleet.ts.
ACTIONS = {
    "pause": (("waiting", "running"), "paused"),
    "resume": (("paused", "stopped"), "waiting"),
    "stop": (("waiting", "running", "paused", "needs_human"), "stopped"),
}
HELD = ("paused", "stopped", "deleted")  # set by a person; runners must not overwrite these


def transition(action: str, status: str) -> str:
    """Return the status a task gets from a pause, resume, stop or delete."""
    if action == "delete":
        return "deleted"
    if action not in ACTIONS:
        raise ValueError(f"unknown action {action!r}")
    sources, result = ACTIONS[action]
    if status not in sources:
        raise ValueError(f"cannot {action} a task that is {status}")
    return result

# Task IDs and provider names become file names inside the state directory.
_SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")


def _check_name(kind: str, value: Any) -> None:
    if not isinstance(value, str) or not _SAFE_NAME.fullmatch(value):
        raise ValueError(f"{kind} {value!r} must contain only letters, digits, '.', '_' and '-'")


def _check_command(name: str, value: Any) -> None:
    if value is None or (isinstance(value, str) and value.strip()):
        return
    if not (isinstance(value, list) and value and all(isinstance(arg, str) for arg in value)):
        raise ValueError(f"config: {name} must be a shell string or a list of arguments")


def _build(cls: type, data: Any, where: str) -> Any:
    """Instantiate a dataclass from JSON, rejecting unknown and missing keys."""
    if not isinstance(data, dict):
        raise ValueError(f"{where}: expected an object, got {type(data).__name__}")
    if unknown := data.keys() - {f.name for f in fields(cls)}:
        raise ValueError(f"{where}: unknown keys: {', '.join(sorted(unknown))}")
    try:
        return cls(**data)
    except TypeError as exc:
        raise ValueError(f"{where}: {exc}") from exc


def check_repo(repo: str) -> None:
    if (
        not isinstance(repo, str)
        or not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII)
        or ".." in repo
        or "." in repo.split("/")
    ):
        raise ValueError("expected owner/repo")


def check_pick(provider: Any, model: Any) -> None:
    """Validate a provider/model choice; model names only mean something to one provider."""
    if provider is not None:
        _check_name("provider", provider)
    if model is None:
        return
    # No leading dash, so a CLI cannot read the model as an option.
    if not isinstance(model, str) or len(model) > 200 or not re.fullmatch(r"[^\s-]\S*", model):
        raise ValueError("invalid model")
    if provider is None:
        raise ValueError("a model needs a provider")


@dataclass(slots=True)
class Project:
    id: str
    name: str
    repos: list[str]
    primary_repo: str | None = None
    tasks_url: str | None = None
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    max_active_tasks: int | None = None  # running fleet tasks across all nodes, None for no cap
    provider: str | None = None  # default for the project's work
    model: str | None = None
    speed_mode: str | None = None

    def __post_init__(self) -> None:
        _check_name("project", self.id)
        check_pick(self.provider, self.model)
        if self.speed_mode is not None:
            self.speed_mode = speed_mode(self.speed_mode)
        cap = self.max_active_tasks
        if cap is not None and (type(cap) is not int or cap < 1):
            raise ValueError("max_active_tasks must be a positive integer")
        if not isinstance(self.name, str) or not self.name.strip():
            raise ValueError("invalid project name")
        if not isinstance(self.repos, list) or (not self.repos and self.id != "default"):
            raise ValueError("expected repositories")
        for repo in self.repos:
            check_repo(repo)
        if self.repos and self.primary_repo is None:
            self.primary_repo = self.repos[0]
        if self.primary_repo not in self.repos and (self.repos or self.primary_repo is not None):
            raise ValueError("invalid primary repository")
        if self.tasks_url is not None:
            url = urlsplit(self.tasks_url)
            if url.scheme not in ("http", "https") or not url.hostname or url.username is not None:
                raise ValueError("invalid tasks URL")


def _url_label(match: re.Match) -> str:
    """Use the spec host and filename without fetching it or showing credentials."""
    try:
        url = urlsplit(match[0])
        filename = unquote(url.path.rstrip("/").split("/")[-1])
        return "/".join(filter(None, (url.hostname, filename)))
    except ValueError:
        return ""


def task_title(prompt: str, task_id: str, title: str | None = None) -> str:
    """Use the first meaningful line for untitled work. Keep in sync with cloudflare/src/titles.ts."""
    limit = 72
    if title is not None and not isinstance(title, str):
        raise ValueError("invalid task title")
    text = (title or "").strip()
    if not text:
        for match in re.finditer(r"[^\r\n]+", prompt):
            line = match[0].strip()
            if line.startswith(("```", "~~~")) or line in ("---", "***", "___", "..."):
                continue
            line = re.sub(r"^(?:#{1,6}|>|[-+*]|\d+[.)])(?:\s+|$)", "", line)
            line = re.sub(r"^\[[ xX]\]\s+", "", line).replace("**", "").replace("`", "")
            line = re.sub(r"https?://\S+", _url_label, line, flags=re.I)
            text = re.split(r"(?<=[.!?])\s+", line, maxsplit=1)[0].removesuffix(".")
            if text:
                break
    text = re.sub(r"[\s\x00-\x1f\x7f-\x9f]+", " ", text).strip()
    if len(text) > limit:
        # Keep part of a long identifier if a word break would leave only a few words.
        end = text.rfind(" ", limit // 2, limit)
        text = text[:end if end >= 0 else limit - 1] + "…"
    return text or task_id


# What a fleet job needs from a worker. Local runs ignore these. Keep in sync with routing.ts.
REQUIREMENTS = (
    "required_capabilities", "required_features", "required_toolchains", "needs_browser",
    "preferred_worker_id", "workspace_affinity", "min_disk_free_bytes",
)


def _check_requirements(task: "Task") -> None:
    tools = task.required_toolchains
    if isinstance(tools, dict):
        if not all(isinstance(v, str) and re.fullmatch(r"\d+(\.\d+)*", v, re.ASCII) for v in tools.values()):
            raise ValueError("required_toolchains must map names to minimum versions")
        tools = list(tools)
    for names in (task.required_capabilities, task.required_features, tools):
        if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
            raise ValueError("worker requirements must be lists of names")
    if type(task.needs_browser) is not bool:
        raise ValueError("needs_browser must be a boolean")
    if task.preferred_worker_id is not None:
        _check_name("worker", task.preferred_worker_id)
    if task.workspace_affinity is not None:
        _check_name("workspace", task.workspace_affinity)
    floor = task.min_disk_free_bytes
    if floor is not None and (type(floor) is not int or floor < 0):
        raise ValueError("min_disk_free_bytes must be a non-negative integer")


@dataclass(slots=True)
class Task:
    id: str
    prompt: str
    stream: str = "DEFAULT"
    role: str | None = None
    tags: list[str] = field(default_factory=list)
    kind: str = "code"
    repo: str | None = None
    depends_on: list[str] = field(default_factory=list)
    title: str | None = field(default=None, compare=False)  # display only, never trigger queue rollover
    difficulty: str = "auto"  # auto, low, medium or high; used by router.auto_model_selection
    provider: str | None = None  # overrides the routes
    model: str | None = None  # overrides the provider's configured model
    required_capabilities: list[str] = field(default_factory=list)  # OS, arch, features, tools or labels
    required_features: list[str] = field(default_factory=list)
    required_toolchains: list[str] | dict[str, str] = field(default_factory=list)  # names, or minimum versions
    needs_browser: bool = False
    preferred_worker_id: str | None = None  # used while healthy, capable and free
    workspace_affinity: str | None = None  # prefers the worker that last ran this workspace
    min_disk_free_bytes: int | None = None
    work_type: str = "auto"  # auto or one of WORK_TYPES; used by router.auto_model_selection
    auto_model_selection: bool | None = None  # overrides router.auto_model_selection for this task
    speed_mode: str | None = None  # None inherits the selected provider's mode
    bot_id: str | None = None  # set on Blasto Bots turns; chat replies skip report.md

    @property
    def pick(self) -> str | None:
        return "/".join(filter(None, (self.provider, self.model))) or None

    def __post_init__(self) -> None:
        check_pick(self.provider, self.model)
        if self.speed_mode is not None:
            self.speed_mode = speed_mode(self.speed_mode)
        if self.repo is not None:
            check_repo(self.repo)
        _check_dependencies(self.depends_on)
        if self.id in self.depends_on:
            raise ValueError(f"task {self.id} cannot depend on itself")
        if self.kind not in ("code", "research", "plan"):
            raise ValueError("invalid task kind")
        if self.difficulty not in ("auto", *TIERS):
            raise ValueError("invalid task difficulty")
        if self.work_type not in ("auto", *WORK_TYPES):
            raise ValueError("invalid work type")
        if self.auto_model_selection is not None and type(self.auto_model_selection) is not bool:
            raise ValueError("auto_model_selection must be a boolean")
        if self.bot_id is not None and (not isinstance(self.bot_id, str) or not self.bot_id.strip()):
            raise ValueError("invalid bot id")
        if not isinstance(self.stream, str) or not self.stream.strip():
            raise ValueError("invalid stream")
        _check_name("task id", self.id)
        if not isinstance(self.prompt, str) or not self.prompt.strip():
            raise ValueError(f"task {self.id}: prompt must be a non-empty string")
        self.title = task_title(self.prompt, self.id, self.title)
        if isinstance(self.tags, str):
            self.tags = [self.tags]
        if not isinstance(self.tags, list) or not all(isinstance(t, str) for t in self.tags):
            raise ValueError("invalid tags")
        if self.role is not None and not isinstance(self.role, str):
            raise ValueError("invalid role")
        _check_requirements(self)
        for name in self.required_toolchains:
            _check_name("toolchain", name)


def _check_dependencies(dependencies: list[str]) -> None:
    if not isinstance(dependencies, list):
        raise ValueError("depends_on must be a list of task IDs")
    for dep in dependencies:
        _check_name("dependency", dep)


def apply_dependencies(tasks: list[Task], options: dict[str, Any]) -> None:
    """Add shared prerequisites and link serial tasks after IDs have been assigned."""
    serial = options.get("serial", False)
    if not isinstance(serial, bool):
        raise ValueError("tasks: serial must be a boolean")
    shared = options.get("depends_on", [])
    _check_dependencies(shared)
    for i, task in enumerate(tasks):
        if task.id in shared:
            raise ValueError(f"task {task.id} cannot depend on itself")
        dependencies = task.depends_on + shared
        if serial and i:
            dependencies.append(tasks[i - 1].id)
        task.depends_on = list(dict.fromkeys(dependencies))


@dataclass(slots=True)
class ProviderConfig:
    name: str
    type: str = ""  # built-in type or "module.path:ClassName"; defaults to name
    model: str | None = None
    command: list[str] | None = None  # executable prefix, or template for grok/command
    extra_args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    options: dict[str, Any] = field(default_factory=dict)  # provider-specific settings
    included_only: bool | None = None  # strip API keys so subscription usage is used
    proxy_passthrough: bool = True
    max_concurrency: int = 1
    weight: float = 1
    cost: str | None = None
    priority: int = 0
    fallback_order: list[str] | int = field(default_factory=list)

    def __post_init__(self) -> None:
        _check_name("provider name", self.name)
        self.type = self.type or self.name
        tiers = self.options.get("tier_models", {})
        if not isinstance(tiers, dict) or tiers.keys() - set(TIERS) or not all(
            isinstance(m, str) and m.strip() for m in tiers.values()
        ):
            raise ValueError("tier_models must map low, medium or high to model names")
        self.model = self.canonical_model(self.model)
        if tiers:
            tiers = {tier: self.canonical_model(model) for tier, model in tiers.items()}
            self.options = {**self.options, "tier_models": tiers}
        if "speed_mode" in self.options:
            self.options = {**self.options, "speed_mode": speed_mode(self.options["speed_mode"])}
        for key in OPTIONS:
            window = self.options.get(key, 1)
            if type(window) is not int or window < 1:
                raise ValueError(f"{key} must be a positive integer")
        if self.included_only is None:
            self.included_only = self.cost != "paid" and self.type not in (
                "openrouter", "openai_compatible", "ollama", "workers_ai", "model_server"
            )
        if self.cost is None:
            self.cost = "included"
            if self.type in ("ollama", "model_server"):
                self.cost = "free"
            elif self.type == "openrouter":
                models = (self.model or "", *tiers.values())
                self.cost = "free" if all(m.endswith(":free") for m in models) else "paid"
            elif self.type in ("openai_compatible", "workers_ai"):
                self.cost = "paid"
        if self.cost not in ("included", "free", "paid") or type(self.priority) is not int:
            raise ValueError("invalid provider cost or priority")
        if type(self.included_only) is not bool:
            raise ValueError("included_only must be a boolean")
        if type(self.fallback_order) is not int and not (
            isinstance(self.fallback_order, list) and all(isinstance(n, str) for n in self.fallback_order)
        ):
            raise ValueError("invalid fallback_order")
        if isinstance(self.command, str):
            raise ValueError(f"provider {self.name}: command must be a list of arguments")
        if self.max_concurrency < 1 or self.weight <= 0:
            raise ValueError(f"provider {self.name}: max_concurrency and weight must be positive")

    def canonical_model(self, model):
        return canonical_model(model, self.type, self.options.get("base_url"))

    def with_model(self, model: str) -> "ProviderConfig":
        cost = self.cost
        if self.type == "openrouter":  # the model decides whether this is billed
            cost = "free" if model.endswith(":free") else "paid"
        return replace(self, model=model, cost=cost)

    def for_task(self, task: Task) -> "ProviderConfig":
        """Keep the requested speed on fallback, but only pin the model on the picked provider."""
        provider = self.with_model(task.model) if task.model and task.provider == self.name else self
        if task.speed_mode is not None:
            return replace(provider, options={**provider.options, "speed_mode": task.speed_mode})
        return provider


@dataclass(slots=True)
class ProviderResult:
    ok: bool
    exit_code: int | None = None
    stdout: str = ""
    stderr: str = ""
    quota_exceeded: bool = False
    rate_limited: bool = False
    duration_s: float = 0.0
    error: str | None = None
    retry_after_s: float | None = None
    timed_out: bool = False

    @property
    def outcome(self) -> str:
        if self.ok:
            return "ok"
        if self.quota_exceeded:
            return "quota_exceeded"
        return "rate_limited" if self.rate_limited else "error"


@dataclass(slots=True)
class RouteRule:
    """Matches when every criterion that is set matches; tags match on any overlap."""

    providers: list[str]
    stream: str | None = None
    role: str | None = None
    tags: list[str] = field(default_factory=list)
    fallback: list[str] = field(default_factory=list)
    policy: str | None = None  # defaults to QueueConfig.policy

    def matches(self, task: Task) -> bool:
        return (
            (self.stream is None or self.stream == task.stream)
            and (self.role is None or self.role == task.role)
            and (not self.tags or not set(self.tags).isdisjoint(task.tags))
        )


@dataclass(slots=True)
class CoordinatorConfig:
    reviewer_provider: str | None = None
    test_command: str | list[str] | None = None
    base_branch: str = "main"
    branch_prefix: str = "blasto/"
    auto_pr: bool = True
    auto_merge: bool = False
    merge_method: str = "squash"
    publish_command: str | list[str] | None = None
    fix_on_ci_failure: bool = True

    def __post_init__(self):
        for key in ("auto_pr", "auto_merge", "fix_on_ci_failure"):
            if type(getattr(self, key)) is not bool:
                raise ValueError(f"{key} must be a boolean")
        self.auto_pr = True
        if self.merge_method not in ("squash", "merge", "rebase"):
            raise ValueError("invalid merge_method")
        for key in ("test_command", "publish_command"):
            _check_command(key, getattr(self, key))


@dataclass(slots=True)
class RouterConfig:
    auto_model_selection: bool = False  # pick provider and model by difficulty and usage
    quota_reserve_pct: float = 10  # avoid providers at or below this remaining quota

    def __post_init__(self) -> None:
        if type(self.auto_model_selection) is not bool:
            raise ValueError("auto_model_selection must be a boolean")
        if type(self.quota_reserve_pct) not in (int, float) or not 0 <= self.quota_reserve_pct <= 100:
            raise ValueError("quota_reserve_pct must be between 0 and 100")


@dataclass(slots=True)
class QueueConfig:
    providers: dict[str, ProviderConfig]
    routes: list[RouteRule] = field(default_factory=list)
    default_providers: list[str] = field(default_factory=list)  # defaults to all providers
    default_fallback: list[str] = field(default_factory=list)
    policy: str = "round_robin"
    repo: str = "."
    ref: str = "HEAD"
    state_dir: str = ".blasto-node"  # relative paths are resolved against repo
    max_jobs: int = 4
    timeout_s: float = 1800
    rate_limit_cooldown_s: float = 300
    quota_cooldown_s: float = 3600
    quota_gate: str | list[str] | None = None  # shell string or argv; exit 0 allows
    stream_concurrency: dict[str, int] = field(default_factory=dict)  # cap per stream
    tasks: str | None = None  # default task list, a path or URL
    planner_provider: str | None = None
    human_notify_command: str | list[str] | None = None
    coordinator: CoordinatorConfig = field(default_factory=CoordinatorConfig)
    control_plane: dict[str, str] | None = None
    # Used by the daemon only:
    sync_command: str | list[str] | None = None  # runs before the base ref is resolved
    preflight_command: str | list[str] | None = None  # exit 0 allows launching
    poll_interval_s: float = 30
    allow_paid_fallback: bool = False
    router: RouterConfig = field(default_factory=RouterConfig)
    voice_models: dict[str, Any] | None = None  # see voice.py

    def __post_init__(self) -> None:
        if type(self.allow_paid_fallback) is not bool:
            raise ValueError("allow_paid_fallback must be a boolean")
        for provider in self.providers.values():
            order = provider.fallback_order
            if isinstance(order, list) and set(order) - self.providers.keys():
                raise ValueError("unknown provider in fallback_order")
        if self.control_plane is not None:
            plane = self.control_plane
            if (not isinstance(plane, dict) or not plane.get("url") or not plane.get("project")
                    or not all(isinstance(v, str) and v for v in plane.values())):
                raise ValueError("control_plane requires url and project")
        if isinstance(self.coordinator, dict):
            self.coordinator = _build(CoordinatorConfig, self.coordinator, "coordinator")
        if not isinstance(self.coordinator, CoordinatorConfig):
            raise ValueError("invalid coordinator")
        if isinstance(self.router, dict):
            self.router = _build(RouterConfig, self.router, "router")
        if not isinstance(self.router, RouterConfig):
            raise ValueError("invalid router")
        voice.resolve(self.voice_models)
        for name in (self.planner_provider, self.coordinator.reviewer_provider):
            if name is not None and name not in self.providers:
                raise ValueError(f"unknown provider {name}")
        _check_command("human_notify_command", self.human_notify_command)
        if not self.providers:
            raise ValueError("config: at least one provider is required")
        self.default_providers = self.default_providers or list(self.providers)
        if self.max_jobs < 1 or self.timeout_s <= 0:
            raise ValueError("config: max_jobs and timeout_s must be positive")
        if not isinstance(self.poll_interval_s, (int, float)) or not self.poll_interval_s > 0:
            raise ValueError("config: poll_interval_s must be a positive number")
        if self.tasks is not None and not (isinstance(self.tasks, str) and self.tasks):
            raise ValueError("config: tasks must be a path or URL")
        if not isinstance(self.stream_concurrency, dict) or not all(
            isinstance(cap, int) and cap > 0 for cap in self.stream_concurrency.values()
        ):
            raise ValueError("config: stream_concurrency must map streams to positive integers")
        for name in ("sync_command", "preflight_command"):
            _check_command(name, getattr(self, name))
        for rule in [*self.routes, self.default_rule]:
            if not rule.providers:
                raise ValueError("config: every route needs at least one provider")
            if unknown := {*rule.providers, *rule.fallback} - self.providers.keys():
                raise ValueError(f"config: unknown providers: {', '.join(sorted(unknown))}")
            if (rule.policy or self.policy) not in POLICIES:
                raise ValueError(f"config: policy must be one of {', '.join(POLICIES)}")

    def resolve(self, name: str, task: Task | None = None) -> ProviderConfig:
        provider = self.providers[name]
        return provider.for_task(task) if task else provider

    def permits(self, name: str, task: Task | None = None) -> bool:
        return self.affords(self.resolve(name, task))

    def affords(self, provider: ProviderConfig) -> bool:
        return provider.cost != "paid" or (self.allow_paid_fallback and not provider.included_only)

    @property
    def default_rule(self) -> RouteRule:
        return RouteRule(self.default_providers, fallback=self.default_fallback)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "QueueConfig":
        if not isinstance(data, dict) or not isinstance(data.get("providers"), dict):
            raise ValueError("config: expected an object with a 'providers' object")
        providers = {
            name: _build(ProviderConfig, {"name": name, **spec}, f"provider {name}")
            for name, spec in data["providers"].items()
        }
        routes = [
            _build(RouteRule, rule, f"route {i}")
            for i, rule in enumerate(data.get("routes", []), 1)
        ]
        return _build(cls, {**data, "providers": providers, "routes": routes}, "config")


@dataclass(slots=True)
class JobRecord:
    """Persisted state of one task.

    waiting: not finished, picked up by the next run; review: succeeded, output is
    ready for a human; blocked: failed on every provider tried; paused and stopped:
    held by a person until resumed; deleted: a tombstone that keeps a task which is
    still in the task list from running again.
    """

    task_id: str
    stream: str
    prompt: str
    status: str = "waiting"
    provider: str | None = None
    model: str | None = None
    attempts: list[dict[str, Any]] = field(default_factory=list)  # fallback history
    duration_s: float = 0.0
    changed_files: list[str] = field(default_factory=list)
    patch_path: str | None = None
    error: str | None = None
    updated_at: str | None = None
    kind: str = "code"
    report_path: str | None = None
    human_question: dict | None = None
    human_answer: dict | None = None
    branch: str | None = None
    pr: str | None = None
    base_sha: str | None = None
    pr_head: str | None = None
    pick: str | None = None  # the task's own provider/model choice, if any
    additions: list[dict[str, Any]] = field(default_factory=list)  # appended while queued
    title: str | None = None
    difficulty: str | None = None  # set by automatic model selection
    routing_reason: str | None = None
    depends_on: list[str] = field(default_factory=list)
    generation: int = 0  # incremented when a running attempt is interrupted
    resolved: dict[str, str] | None = None  # provider, model, family, speed and work type of the route
    merge_status: str | None = None
    merge_commit: str | None = None

    def __post_init__(self) -> None:
        # Older job files tracked the PR state only in the job status.
        if self.pr and self.merge_status is None:
            self.merge_status = {"pr": "open", "merged": "merged", "closed": "closed"}.get(self.status)
        # Records saved by earlier versions have no title.
        self.title = task_title(self.prompt, self.task_id, self.title)

    @classmethod
    def from_task(cls, task: Task, **kwargs: Any) -> "JobRecord":
        return cls(
            task.id, task.stream, task.prompt, kind=task.kind,
            title=task.title, depends_on=task.depends_on, **kwargs,
        )


def with_additions(prompt: str, additions: list[dict[str, Any]] | None) -> str:
    """Return the prompt followed by the instructions appended while the task was queued."""
    if not additions:
        return prompt
    return "\n\n".join([prompt, "Additional instructions:", *(a["text"] for a in additions)])


def parse_tasks(data: Any) -> list[Task]:
    """Parse tasks, optionally with shared depends_on IDs or serial execution.

    Entries without an ID get "<STREAM>-<position>", e.g. APP-001, SPEC-002.
    """
    options = data if isinstance(data, dict) else {"tasks": data}
    items = options.get("tasks")
    if not isinstance(items, list):
        raise ValueError("tasks: expected a list or an object with a 'tasks' list")

    tasks: list[Task] = []
    seen: set[str] = set()
    for i, item in enumerate(items, 1):
        if isinstance(item, (list, tuple)):
            if len(item) != 2 or not all(isinstance(part, str) for part in item):
                raise ValueError(f"task {i}: expected a [stream, prompt] pair of strings")
            item = {"stream": item[0], "prompt": item[1]}
        if isinstance(item, dict) and "id" not in item:
            slug = re.sub(r"[^A-Za-z0-9._-]+", "-", str(item.get("stream", "DEFAULT")))
            item = {"id": f"{slug}-{i:03d}", **item}
        if isinstance(item, dict) and "speed_mode" in options:
            item = {"speed_mode": options["speed_mode"], **item}
        task = _build(Task, item, f"task {i}")
        if task.id in seen:
            raise ValueError(f"task {i}: duplicate id {task.id}")
        seen.add(task.id)
        tasks.append(task)
    apply_dependencies(tasks, options)
    return tasks


def parse_tasks_json(text: str) -> list[Task]:
    return parse_tasks(json.loads(text))


def load_tasks(source: str | Path) -> list[Task]:
    """Load a task list from a file or an http(s) URL."""
    return parse_tasks_json(read_text(source))


def load_config(source: str | Path) -> QueueConfig:
    """Load a queue config from a file or an http(s) URL."""
    return QueueConfig.from_dict(json.loads(read_text(source)))
