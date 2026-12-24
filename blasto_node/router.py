"""Provider selection: route rules, load balancing, concurrency caps and fallback."""

import os
import subprocess
import threading
import time
from collections import Counter
from collections.abc import Callable, Collection
from dataclasses import dataclass

from . import auto
from .providers.base import execution_env
from .models import ProviderConfig, ProviderResult, QueueConfig, RouteRule, Task

QuotaGate = Callable[[ProviderConfig, Task], bool]

_GATE_TIMEOUT_S = 60


@dataclass(slots=True)
class ProviderState:
    active: int = 0
    assigned: int = 0
    completed: int = 0
    failed: int = 0
    fallbacks: int = 0
    rate_limits: int = 0
    duration: float = 0
    status: str = "ok"  # outcome of the most recent run
    unavailable_until: float = 0.0


def command_gate(command: str | list[str]) -> QuotaGate:
    """Build a quota gate from a command; the provider and task are passed via env."""

    def gate(provider: ProviderConfig, task: Task) -> bool:
        env = execution_env(os.environ)
        env["BLASTO_NODE_SPEED_MODE"] = provider.options.get("speed_mode", "standard")
        for prefix in ("BLASTO_NODE_", "AGENT_FOREMAN_"):
            env[prefix + "PROVIDER"] = provider.name
            env[prefix + "MODEL"] = provider.model or ""
            env[prefix + "TASK_ID"] = task.id
            env[prefix + "STREAM"] = task.stream
        result = subprocess.run(
            command,
            shell=isinstance(command, str),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=_GATE_TIMEOUT_S,
            check=False,
        )
        return result.returncode == 0

    return gate


class TaskRouter:
    """Thread-safe provider selection for a queue.

    A route's pool is load balanced; its fallback list is tried in order only once
    no pool member is eligible. Busy providers are waited for, not skipped.
    With router.auto_model_selection, or the same setting on a task, the pool and fallback list
    compete on score instead.
    """

    def __init__(self, config: QueueConfig, quota_gate: QuotaGate | None = None) -> None:
        self.config = config
        self.states = {name: ProviderState() for name in config.providers}
        if quota_gate is None and config.quota_gate:
            quota_gate = command_gate(config.quota_gate)
        self._gate = quota_gate
        self.quota: dict[str, dict] = {}  # provider_metrics readings, supplied by fleet workers
        self._cond = threading.Condition()
        self._streams: Counter[str] = Counter()  # running tasks per stream
        self._last: dict[tuple[str, ...], str] = {}  # round_robin position per pool
        self._credit: dict[tuple[str, ...], dict[str, float]] = {}  # weighted state per pool

    def match(self, task: Task) -> RouteRule:
        if task.provider:
            return RouteRule([task.provider])
        if task.kind == "plan" and self.config.planner_provider:
            return RouteRule([self.config.planner_provider])
        return next((r for r in self.config.routes if r.matches(task)), self.config.default_rule)

    def automatic(self, task: Task) -> bool:
        """Tell whether the model is selected automatically. The task's own setting wins."""
        own = task.auto_model_selection
        return self.config.router.auto_model_selection if own is None else own

    def effective(self, name: str, task: Task, difficulty: str | None = None) -> ProviderConfig:
        """Return the settings task would run with, including an automatically selected model's cost."""
        if not self.automatic(task):
            return self.config.resolve(name, task)
        return auto.select(self.config.providers[name], task, difficulty or auto.classify(task), self.config.voice_models)

    def resolve(self, name: str, task: Task) -> dict[str, str]:
        """Return the provider, model, family, speed and work type of a route, automatic or not."""
        return auto.describe(self.effective(name, task), task)

    def permits(self, name: str, task: Task) -> bool:
        return self.config.affords(self.effective(name, task))

    def _tiers(self, rule, task):
        providers = self.config.providers
        if task.provider and task.provider not in providers:
            return []
        fallback = list(rule.fallback)
        for name in rule.providers:
            order = providers[name].fallback_order
            if isinstance(order, list):
                fallback.extend(order)
        difficulty = auto.classify(task) if self.automatic(task) else None
        groups = {}
        for i, name in enumerate(dict.fromkeys([*rule.providers, *fallback])):
            spec = self.effective(name, task, difficulty)
            paid = spec.cost == "paid"
            if not self.config.affords(spec):
                continue
            rank = spec.fallback_order if isinstance(spec.fallback_order, int) else 0
            secondary = name not in rule.providers
            key = (paid, secondary, spec.priority, rank, i if secondary else 0)
            groups.setdefault(key, []).append(name)
        return [groups[k] for k in sorted(groups)]

    def _order(self, rule: RouteRule, task: Task) -> list[list[str]]:
        """Return the groups to try in turn, regrouped by quota when selection is automatic."""
        tiers = self._tiers(rule, task)
        # A picked provider goes first, whatever its fallbacks would score.
        if not self.automatic(task) or task.provider:
            return tiers
        difficulty, work = auto.classify(task), auto.detect_work(task)
        groups: dict[tuple[bool, bool], list[str]] = {}
        for name in (n for tier in tiers for n in tier):
            left = auto.read_quota(self.quota.get(name)).remaining
            low = left is not None and left <= self.config.router.quota_reserve_pct
            paid = self.effective(name, task, difficulty).cost == "paid"
            groups.setdefault((low, paid), []).append(name)
        return [sorted(groups[k], key=lambda n: self._rank(n, difficulty, work)) for k in sorted(groups)]

    def _rank(self, name: str, difficulty: str, work: str | None) -> tuple:
        """Sort key for automatic selection, best first."""
        spec, state = self.config.providers[name], self.states[name]
        bonus = auto.affinity(spec, work, difficulty, self.config.voice_models)
        score = auto.score(spec, difficulty, auto.read_quota(self.quota.get(name)), state.active, bonus)
        return -round(score, 3), spec.priority, state.assigned / spec.weight

    def route(self, task: Task, name: str) -> auto.Route | None:
        """Return the model and reason for running task on name, or None in manual mode."""
        if not self.automatic(task):
            return None
        with self._cond:
            active = self.states[name].active
        quota = auto.read_quota(self.quota.get(name))
        return auto.route(self.config.providers[name], task, quota, active, self.config.voice_models)

    def preview(self, task: Task) -> list[str]:
        """Return the expected provider order, ignoring caps, cooldowns and the gate."""
        rule = self.match(task)
        with self._cond:
            tiers = self._order(rule, task)
            if not tiers:
                return []
            first = self._choose(rule, tiers[0], tiers[0], self.automatic(task))
        return [first, *(n for tier in tiers for n in tier if n != first)]

    def acquire(
        self,
        task: Task,
        exclude: Collection[str] = (),
        cancel: threading.Event | None = None,
        reserved: str | None = None,
    ) -> str | None:
        """Reserve a slot on the next eligible provider, waiting while it is busy.

        Returns None when no provider is eligible or cancel is set. Every returned
        name must be passed to release(), with the task's stream if streams are capped.
        A slot already taken with reserve() is tried first.
        """
        rule = self.match(task)
        skip = set(exclude)
        name = reserved
        while True:
            with self._cond:
                while name is None:
                    if cancel is not None and cancel.is_set():
                        return None
                    tier = self._eligible_tier(rule, task, skip)
                    if not tier:
                        return None
                    name = self._take(rule, tier, task)
                    if name is None:
                        self._cond.wait(timeout=0.2)
            # The gate may be slow, so it runs outside the lock on the reserved slot.
            if self._allowed(name, task):
                if exclude:
                    with self._cond:
                        self.states[name].fallbacks += 1
                return name
            self.release(name, task.stream)
            skip.add(name)
            name = None

    def reserve(self, task: Task) -> str | None:
        """Take a slot that is free right now, without waiting or asking the gate."""
        rule = self.match(task)
        with self._cond:
            return self._take(rule, self._eligible_tier(rule, task, set()), task)

    def cooldown(self, task: Task) -> float:
        """Return the seconds until some provider for task is out of cooldown."""
        rule = self.match(task)
        with self._cond:
            names = [p for tier in self._tiers(rule, task) for p in tier]
            until = min((self.states[p].unavailable_until for p in names), default=0)
        return max(0.0, until - time.monotonic())

    def release(self, name: str, stream: str | None = None) -> None:
        with self._cond:
            if self.states[name].active < 1:
                raise RuntimeError(f"provider {name} released more often than acquired")
            self.states[name].active -= 1
            if stream is not None:
                self._streams[stream] -= 1
            self._cond.notify_all()

    def report(self, name: str, result: ProviderResult) -> None:
        """Record a run's outcome; quota and rate-limit failures start a cooldown."""
        cooldown = {
            "quota_exceeded": self.config.quota_cooldown_s,
            "rate_limited": self.config.rate_limit_cooldown_s,
        }.get(result.outcome)
        with self._cond:
            state = self.states[name]
            state.status = result.outcome
            state.completed += int(result.ok)
            state.failed += int(not result.ok)
            state.rate_limits += int(result.rate_limited or result.quota_exceeded)
            state.duration += result.duration_s
            if cooldown is not None:
                delay = cooldown if result.retry_after_s is None else result.retry_after_s
                state.unavailable_until = max(state.unavailable_until, time.monotonic() + delay)
            self._cond.notify_all()

    def _eligible_tier(self, rule: RouteRule, task: Task, skip: set[str]) -> list[str]:
        now = time.monotonic()
        for tier in self._order(rule, task):
            if names := [p for p in tier if p not in skip and self.states[p].unavailable_until <= now]:
                return names
        return []

    def _take(self, rule: RouteRule, tier: list[str], task: Task) -> str | None:
        stream = task.stream
        cap = self.config.stream_concurrency.get(stream)
        free = [p for p in tier if self._has_slot(p)]
        if not free or (cap is not None and self._streams[stream] >= cap):
            return None
        name = self._choose(rule, tier, free, self.automatic(task))
        self.states[name].active += 1
        self._streams[stream] += 1
        return name

    def _has_slot(self, name: str) -> bool:
        return self.states[name].active < self.config.providers[name].max_concurrency

    def _allowed(self, name: str, task: Task) -> bool:
        if self._gate is None:
            return True
        try:
            route = self.route(task, name)
            return bool(self._gate(route.config if route else self.config.resolve(name, task), task))
        except Exception:  # noqa: BLE001 - custom gates must fail closed
            return False

    def _choose(self, rule: RouteRule, tier: list[str], free: list[str], automatic: bool) -> str:
        """Apply the balancing policy to the free members of a tier."""
        pool = tuple(rule.providers)
        policy = rule.policy or self.config.policy
        if automatic:  # tiers are already sorted best first
            name = free[0]
        elif tier[0] not in pool:  # a single fallback provider, nothing to balance
            name = free[0]
        elif policy == "round_robin":
            start = pool.index(self._last[pool]) + 1 if pool in self._last else 0
            name = next(p for p in pool[start:] + pool[:start] if p in free)
            self._last[pool] = name
        elif policy == "weighted":  # smooth weighted round robin
            credit = self._credit.setdefault(pool, dict.fromkeys(pool, 0.0))
            weights = {p: self.config.providers[p].weight for p in free}
            for p, weight in weights.items():
                credit[p] += weight
            name = max(free, key=credit.__getitem__)
            credit[name] -= sum(weights.values())
        else:  # least_busy, ties broken by fewest assignments so far
            name = min(free, key=lambda p: (self.states[p].active, self.states[p].assigned))
        self.states[name].assigned += 1
        return name

    def metrics(self):
        with self._cond:
            return {
                n: {
                    "active_jobs": s.active,
                    "cost": self.config.providers[n].cost,
                    "max_concurrency": self.config.providers[n].max_concurrency,
                    "policy": self.config.policy,
                    "weight": self.config.providers[n].weight,
                    "completed": s.completed,
                    "failed": s.failed,
                    "fallbacks": s.fallbacks,
                    "rate_limits": s.rate_limits,
                    "avg_duration_s": round(s.duration / max(1, s.completed + s.failed), 2),
                    "cooldown_remaining_s": max(0, s.unavailable_until - time.monotonic()),
                    "quota_remaining_pct": None,
                    "quota_reset_at": None,
                }
                for n, s in self.states.items()
            }
