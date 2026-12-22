"""Automatic routing: task difficulty, model per capability tier and provider scoring."""

import re
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from .models import ProviderConfig, Task
from .presets import TIERS, default_models

_HIGH = re.compile(
    r"architect\w*|re-?design\w*|rewrite|migrat\w+|concurren\w+|race condition|deadlock\w*|thread[- ]safe\w*"
    r"|securit\w+|vulnerab\w+|encrypt\w+|distributed|scalab\w+|memory leak\w*|root[- ]cause|intermittent\w*"
    r"|multi-?file|multiple (?:files|modules|services)|across (?:the|all|every|multiple|several)\b"
    r"|refactor\w*(?= (?:the )?(?:entire|whole|all|codebase|system|every))",
    re.I,
)
_MEDIUM = re.compile(
    r"implement\w*|feature\w*|endpoint\w*|bug\w*|crash\w*|fail\w*|regression\w*|refactor\w*|integrat\w+|support",
    re.I,
)
_LOW = re.compile(
    r"typos?|spelling|grammar|wording|docs?|document\w*|readme|changelog|comments?|docstrings?"
    r"|renam\w+|re-?format\w*|formatting|lint\w*|whitespace|indentation|one[- ]lin\w+|bump",
    re.I,
)
_SHORT_WORDS, _LONG_WORDS = 80, 400


def _matches(pattern: re.Pattern, text: str) -> list[re.Match]:
    return list(re.finditer(rf"\b(?:{pattern.pattern})(?!\w)", text, re.I))


def classify(task: Task) -> str:
    """Return low, medium or high. An explicit task.difficulty wins over the heuristic."""
    if task.difficulty != "auto":
        return task.difficulty
    words = len(task.prompt.split())
    if task.kind == "plan" or words > _LONG_WORDS:
        return "high"
    low, medium, high = (_matches(p, task.prompt) for p in (_LOW, _MEDIUM, _HIGH))
    # The leading keyword names the work: "Fix typo in security docs" is still a typo.
    first = min((m.start() for m in medium + high), default=len(task.prompt))
    minor = low and low[0].start() < first and len({m[0].lower() for m in high}) < 2
    if minor and words <= _SHORT_WORDS and task.kind == "code":
        return "low"
    return "high" if high else "medium"


def pick_tier(models: dict[str, str], difficulty: str) -> str | None:
    """Return the tier to use: the exact one, else the next stronger, else the next weaker."""
    want = TIERS.index(difficulty)
    return next((t for t in (*TIERS[want:], *reversed(TIERS[:want])) if t in models), None)


def tier_models(spec: ProviderConfig) -> dict[str, str]:
    return spec.options.get("tier_models") or default_models(spec)


def tune(spec: ProviderConfig, difficulty: str) -> ProviderConfig:
    """Return a copy of spec with the model, its cost and effort for a task. The original is shared."""
    models = tier_models(spec)
    options = dict(spec.options)
    if spec.type == "codex":
        options.setdefault("reasoning_effort", difficulty)
    elif spec.type == "claude" and difficulty == "high":
        options.setdefault("effort", "high")
    tier = pick_tier(models, difficulty)
    tuned = replace(spec, options=options)
    return tuned.with_model(models[tier]) if tier else tuned


def select(spec: ProviderConfig, task: Task, difficulty: str) -> ProviderConfig:
    """Return the settings task would run with on spec. A model the task picked is used as it is."""
    return spec if task.model and task.provider == spec.name else tune(spec, difficulty)


@dataclass(slots=True)
class Quota:
    remaining: float | None = None  # percent, None when unknown
    reset_h: float | None = None  # hours until the quota resets


def read_quota(metric: object) -> Quota:
    """Read a provider_metrics entry. Readings from before a reset are out of date."""
    if not isinstance(metric, dict):
        return Quota()
    pct = metric.get("quota_remaining_pct")
    if type(pct) not in (int, float) or pct != pct:
        return Quota()
    try:
        reset = datetime.fromisoformat(metric.get("quota_reset_at"))
    except (TypeError, ValueError):
        return Quota(max(0, min(100, pct)))
    reset = reset.replace(tzinfo=reset.tzinfo or timezone.utc)
    hours = (reset - datetime.now(timezone.utc)).total_seconds() / 3600
    return Quota(max(0, min(100, pct)), hours) if hours > 0 else Quota()


def score(spec: ProviderConfig, difficulty: str, quota: Quota, active: int) -> float:
    """Rate a provider for a task: capability first, then remaining quota and free slots."""
    # A lone model of unknown strength counts as standard, or as basic when it is free or local.
    served = pick_tier(tier_models(spec), difficulty) or ("low" if spec.cost == "free" else "medium")
    gap = TIERS.index(difficulty) - TIERS.index(served)
    fit = -40 * gap if gap > 0 else 10 * gap
    used = 50 if quota.remaining is None else 100 - quota.remaining
    if quota.reset_h is not None:
        used *= min(1, quota.reset_h / 24)  # quota about to reset is cheap to spend
    return fit - 0.3 * used - 20 * active / spec.max_concurrency


@dataclass(slots=True)
class Route:
    """The per-task choice for one provider, applied without touching shared config."""

    difficulty: str
    config: ProviderConfig
    reason: str


def route(spec: ProviderConfig, task: Task, quota: Quota, active: int) -> Route:
    """Choose the model for task on spec and explain the choice."""
    difficulty = classify(task)
    picked = bool(task.model) and task.provider == spec.name
    config = select(spec, task, difficulty)
    left = "quota unknown" if quota.remaining is None else f"{quota.remaining:g}% quota remaining"
    reason = (f"{'picked' if picked else 'auto'}: {difficulty} difficulty -> {spec.name}/{config.model or 'default'} "
              f"({left}, {active}/{spec.max_concurrency} slots)")
    return Route(difficulty, config, reason)
