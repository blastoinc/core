"""Automatic routing: task difficulty and work type, model per capability tier and provider scoring."""

import re
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from .models import ProviderConfig, QueueConfig, Task
from .presets import SPEED_MODES, TIERS, additional_models, default_models, family, speed, speed_mode
from .voice import model_for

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

# Work types. Keep these patterns and the affinity table in sync with cloudflare/src/routing.ts.
_VOICE = re.compile(
    r"\s*(?:(?:start|begin|open|join|continue) (?:a |the )?voice (?:call|chat|conversation|session)"
    r"|(?:talk|speak) (?:to|with) me|(?:say|read) (?:this|that|it) (?:aloud|out loud))\b",
    re.I,
)
_REVIEW = re.compile(
    r"\W*(?:please |can you |could you )?"
    r"(?:review|audit|analy[sz]e|investigate|evaluate|compare|assess|critique|summari[sz]e)\b",
    re.I,
)
_CHAT = re.compile(
    r"\s*(?:hi|hey|hello|thanks|thank you|what|why|how|who|when|where|which|explain|tell me"
    r"|(?:can|could) you (?:explain|tell))\b",
    re.I,
)
_UI = re.compile(
    r"ui|ux|css|scss|tailwind|stylesheets?|layouts?|front-?end|responsive|styling|buttons?|modals?|dialogs?"
    r"|dark mode|themes?|typography|animations?|landing page|wireframes?|mockups?|figma|accessibility|a11y",
    re.I,
)
_BACKEND = re.compile(
    r"apis?|endpoints?|back-?end|databases?|sql|quer(?:y|ies)|schemas?|migrat\w+|servers?|queues?|cach(?:e|es|ing)"
    r"|tests?|pytest|webhooks?|cron|cli|parsers?|algorithms?|concurren\w+|race condition|deadlocks?",
    re.I,
)
_QUICK = ("quick_edit", "chat", "voice")  # served by the fastest models unless difficulty is set
# Worth 40 points of quota, but never a whole capability tier.
_AFFINITY = {"ui_ux": "Claude", "review_analysis": "Claude", "backend_code": "Codex / OpenAI"}
_AFFINITY_BONUS, _VOICE_BONUS = 12, 30


def _matches(pattern: re.Pattern, text: str) -> list[re.Match]:
    return list(re.finditer(rf"\b(?:{pattern.pattern})(?!\w)", text, re.I))


def _rate(task: Task) -> str:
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


def detect_work(task: Task) -> str | None:
    """Return the work type a task states or its prompt shows, or None without any evidence."""
    if task.work_type != "auto":
        return task.work_type
    if _VOICE.match(task.prompt):
        return "voice"
    if task.kind != "code" or _REVIEW.match(task.prompt):
        return "review_analysis"
    rating = _rate(task)
    if rating == "low":
        return "quick_edit"
    if rating == "medium" and len(task.prompt.split()) <= _SHORT_WORDS and _CHAT.match(task.prompt):
        return "chat"
    # As with difficulty, the leading keyword names the work.
    ui, backend = (next((m.start() for m in _matches(p, task.prompt)), None) for p in (_UI, _BACKEND))
    if ui is None and backend is None:
        return None
    return "ui_ux" if backend is None or (ui is not None and ui < backend) else "backend_code"


def classify_work(task: Task) -> str:
    return detect_work(task) or "backend_code"


def classify(task: Task) -> str:
    """Return low, medium or high. An explicit task.difficulty wins over the heuristic."""
    if task.difficulty != "auto":
        return task.difficulty
    return "low" if detect_work(task) in _QUICK else _rate(task)


def pick_tier(models: dict[str, str], difficulty: str) -> str | None:
    """Return the tier to use: the exact one, else the next stronger, else the next weaker."""
    want = TIERS.index(difficulty)
    return next((t for t in (*TIERS[want:], *reversed(TIERS[:want])) if t in models), None)


def tier_models(spec: ProviderConfig) -> dict[str, str]:
    return spec.options.get("tier_models") or default_models(spec)


def offered(spec: ProviderConfig) -> dict[str, list[str]]:
    """Return the models a provider is set up to run, each with the tiers it serves."""
    models: dict[str, list[str]] = {spec.model: []} if spec.model else {}
    tiers = tier_models(spec)
    for tier in TIERS:
        if tier in tiers:
            models.setdefault(tiers[tier], []).append(tier)
    for model in additional_models(spec):
        models.setdefault(model, [])
    return models


def infer_provider(config: QueueConfig, model: str) -> str | None:
    """Return the only provider that offers model and may run it, or None if none or several do."""
    names = [n for n, spec in config.providers.items()
             if (pick := spec.canonical_model(model)) in offered(spec) and config.affords(spec.with_model(pick))]
    return names[0] if len(names) == 1 else None


def model_catalog(config: QueueConfig, connected: set[str], served: set[str] | None = None) -> list[dict]:
    """Describe every configured provider and its models. Keep in sync with cloudflare/src/routing.ts."""
    def metadata(spec, online):
        return {
            "online": online, "status": "online" if online else "offline",
            "speed_mode": speed_mode(spec.options.get("speed_mode")), "speed_modes": list(SPEED_MODES),
        }

    return [{
        "provider": name, "type": spec.type, "connected": name in connected, "default_model": spec.model or None,
        **metadata(spec, name in connected),
        "models": [{
            "model": model, "tiers": tiers,
            **metadata(spec, name in connected and (spec.type != "model_server" or served is None or model in served)),
            "family": family(model, spec.type, name, spec.options.get("base_url", "")),
            "speed": speed(model, spec.options, tier_models(spec)),
            "allowed": config.affords(spec.with_model(model)),
        } for model, tiers in offered(spec).items()],
    } for name, spec in config.providers.items()]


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


def select(spec: ProviderConfig, task: Task, difficulty: str, voice: dict | None = None) -> ProviderConfig:
    """Apply task-specific settings before any automatic tier or voice selection."""
    spec = spec.for_task(task)
    if task.model and task.provider == spec.name:
        return spec
    tuned = tune(spec, difficulty)
    model = model_for(voice, spec.name) if voice and detect_work(task) == "voice" else None
    return tuned.with_model(model) if model else tuned


def affinity(spec: ProviderConfig, work: str | None, difficulty: str, voice: dict | None = None) -> float:
    """Return the bonus for a provider that suits the work. Unclear work favors nobody."""
    if work == "voice":
        return _VOICE_BONUS if voice and model_for(voice, spec.name) else 0
    suits = work in _AFFINITY and describe(tune(spec, difficulty))["family"] == _AFFINITY[work]
    return _AFFINITY_BONUS if suits else 0


def describe(spec: ProviderConfig, task: Task | None = None) -> dict[str, str]:
    """Return what a route resolves to. The model "default" means the CLI chooses it."""
    result = {
        "provider": spec.name,
        "model": spec.model or "default",
        "family": family(spec.model, spec.type, spec.name, spec.options.get("base_url", "")),
        "speed": speed(spec.model, spec.options, tier_models(spec)),
        "speed_mode": speed_mode((task and task.speed_mode) or spec.options.get("speed_mode")),
    }
    return {**result, "work_type": classify_work(task)} if task else result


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


def score(spec: ProviderConfig, difficulty: str, quota: Quota, active: int, bonus: float = 0) -> float:
    """Rate a provider for a task: capability first, then work type, remaining quota and free slots."""
    # A lone model of unknown strength counts as standard, or as basic when it is free or local.
    served = pick_tier(tier_models(spec), difficulty) or ("low" if spec.cost == "free" else "medium")
    gap = TIERS.index(difficulty) - TIERS.index(served)
    fit = -40 * gap if gap > 0 else 10 * gap
    used = 50 if quota.remaining is None else 100 - quota.remaining
    if quota.reset_h is not None:
        used *= min(1, quota.reset_h / 24)  # quota about to reset is cheap to spend
    return fit + bonus - 0.3 * used - 20 * active / spec.max_concurrency


@dataclass(slots=True)
class Route:
    """The per-task choice for one provider, applied without touching shared config."""

    difficulty: str
    config: ProviderConfig
    reason: str


def route(spec: ProviderConfig, task: Task, quota: Quota, active: int, voice: dict | None = None) -> Route:
    """Choose the model for task on spec and explain the choice."""
    difficulty = classify(task)
    picked = bool(task.model) and task.provider == spec.name
    config = select(spec, task, difficulty, voice)
    left = "quota unknown" if quota.remaining is None else f"{quota.remaining:g}% quota remaining"
    reason = (f"{'picked' if picked else 'auto'}: {difficulty} difficulty -> {spec.name}/{config.model or 'default'} "
              f"({left}, {active}/{spec.max_concurrency} slots)")
    return Route(difficulty, config, reason)
