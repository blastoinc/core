"""Popular provider presets. Holds environment variable names and URLs, never credentials.

Both dashboards embed ui_json(). After editing the catalog, paste its output over the
`const presets=` value in cloudflare/src/ui.ts. The tests fail while the copies differ.
"""

import json
import re
from copy import deepcopy
from pathlib import Path
from urllib.parse import urlsplit

CATEGORIES = {
    "subscription_cli": "Subscription CLI",
    "cloud_api": "Cloud API",
    "self_hosted": "Self-hosted",
}
TIERS = ("low", "medium", "high")
SPEEDS = ("fast", "standard", "deep")
_CATALOG = json.loads(Path(__file__).with_name("ai_models.json").read_text(encoding="utf-8"))
SPEED_MODES = tuple(_CATALOG["speed_modes"])
_MODELS = {key: tuple(group["models"]) for group in _CATALOG["families"] for key in group["providers"]}
MODEL_ALIASES = {alias: model for group in _CATALOG["families"]
                 for model, aliases in group["models"].items() for alias in aliases}


def speed_mode(value=None):
    """An execution preference, independent of inferred model speed and difficulty."""
    if value is None:
        return "standard"
    if value not in SPEED_MODES:
        raise ValueError("invalid speed_mode")
    return value


def _qualified(namespace, model):
    if namespace == "anthropic":
        model = re.sub(r"-(\d+)-(\d+)$", r"-\1.\2", model)
    return f"{namespace}/{model}"


# Qualified IDs keep the vendor namespace and OpenRouter's dotted Claude versions.
_QUALIFIED = []
for _group in _CATALOG["families"]:
    for _model, _aliases in _group["models"].items():
        _target = _qualified(_group["namespace"], _model)
        _QUALIFIED.append(_target)
        for _alias in [*_aliases, _model]:
            _key = _group["namespace"] + "/" + _alias
            if _key != _target:
                MODEL_ALIASES[_key] = _target

_CURRENT = set(_QUALIFIED).union(*_MODELS.values())


def canonical_model(model, kind=None, base_url=None):
    """Upgrade only known aliases. Leave local IDs, deployments and unrecognized revisions intact."""
    if not isinstance(model, str) or not model or kind in ("ollama", "model_server", "workers_ai", "command"):
        return model
    host = urlsplit(base_url or "").hostname or ""
    if host in _LOCAL_HOSTS or host.endswith(".openai.azure.com"):
        return model
    key = model.lower()
    if key.startswith("us.openai.gpt-"):
        pick = canonical_model(model[10:])
        return model if pick == model[10:] else "us.openai." + pick
    # Only strip a release suffix if the base is itself a known selection.
    base = re.sub(r"-(?:latest|20\d\d-?\d\d-?\d\d|00[12])$", "", key)
    return MODEL_ALIASES.get(key, MODEL_ALIASES.get(base, base if base in _CURRENT else model))


def canonical_pick(providers, provider, model):
    """Resolve a pick with the configured adapter, including renamed local servers."""
    spec = providers.get(provider, {})
    return canonical_model(model, spec.get("type", provider), spec.get("options", {}).get("base_url"))


def migrate_config(config):
    """Copy saved provider choices without editing source records, prompts or historical results."""
    result = deepcopy(config)
    coordinator = result.setdefault("coordinator", {})
    if isinstance(coordinator, dict):
        coordinator["auto_pr"] = True
    for name, provider in result.get("providers", {}).items():
        options = provider.get("options") or {}
        kind, url = provider.get("type") or name, options.get("base_url")
        if "model" in provider:
            provider["model"] = canonical_model(provider["model"], kind, url)
        tiers = options.get("tier_models")
        if isinstance(tiers, dict):
            options["tier_models"] = {k: canonical_model(v, kind, url) for k, v in tiers.items()}
    for entry in (result.get("voice_models") or {}).get("models", []):
        if "model" in entry:
            entry["model"] = canonical_model(entry["model"], entry.get("provider"))
    return result


def additional_models(spec):
    """Explicit choices beyond automatic tiers. Keep free OpenRouter configurations free."""
    if spec.type == "openrouter" and spec.cost == "paid":
        return tuple(_QUALIFIED)
    key = urlsplit(spec.options.get("base_url") or "").hostname if spec.type == "openai_compatible" else spec.type
    return _MODELS.get(key, ())

# First match wins. Keep these patterns in sync with cloudflare/src/routing.ts.
_FAMILIES = [(label, re.compile(pattern, re.I)) for label, pattern in (
    ("Claude", r"claude|anthropic|haiku|sonnet|opus"),
    ("Codex / OpenAI", r"codex|openai|gpt|\bo[1-9]\b"),
    ("Grok", r"grok|\bxai\b"),
    ("Gemini", r"gemini|gemma|google|fable"),
    ("DeepSeek", r"deepseek"),
    ("Mistral", r"mistral|codestral|devstral"),
    ("Qwen", r"qwen"),
    ("GLM", r"\bglm|zai-org"),
    ("Kimi", r"kimi|moonshot"),
    ("Nemotron", r"nemotron"),
    ("Llama", r"llama"),
)]
_LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")
_FAST = re.compile(
    r"(?<![a-z])(?:haiku|flash|mini|nano|lite|luna|small|fast|instant|realtime|live|voice|non-reasoning)(?![a-z])",
    re.I,
)
_DEEP = re.compile(r"(?<![a-z])(?:opus|fable|astra|pro|large|ultra|max|thinking|reasoning|deep)(?![a-z])", re.I)
_EFFORT = {"minimal": "fast", "low": "fast", "high": "deep", "xhigh": "deep", "max": "deep"}


def _preset(id, label, category, type, models, *, auth, cost, model=None, **extra):
    models = dict(zip(TIERS, models))
    choices = _QUALIFIED if type == "openrouter" and cost == "paid" else _MODELS.get(id, ())
    return {
        "id": id,
        "label": label,
        "category": category,
        "type": type,
        "models": models,
        "available_models": list(dict.fromkeys([*models.values(), *choices])),
        "speed_modes": list(SPEED_MODES),
        "model": model or models["medium"],
        "auth": auth,
        "cost": cost,
        "api_key_env": None,
        "base_url": None,
        "command": None,  # set for local-only presets, global config forbids commands
        **extra,
    }


def _cli(id, label, models, type=None, **extra):
    kwargs = {"auth": "subscription_cli", "cost": "included", **extra}
    return _preset(id, label, "subscription_cli", type or id, models, **kwargs)


def _api(id, label, env, url, models, type="openai_compatible", **extra):
    kwargs = {"auth": "api_key", "cost": "paid", **extra}
    return _preset(id, label, "cloud_api", type, models, api_key_env=env, base_url=url, **kwargs)


def _local(id, label, url, models, type="openai_compatible", **extra):
    return _preset(id, label, "self_hosted", type, models, auth="local_server", cost="free", base_url=url, **extra)


_GPT = ("gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra")
_QWEN = "Qwen/Qwen3-Coder-30B-A3B-Instruct"

PRESETS = [
    _cli("claude", "Claude Code CLI", ("haiku", "sonnet", "opus")),
    # Astra is not offered on every plan, so hard tasks raise the reasoning effort instead.
    _cli("codex", "Codex CLI", ("gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-sol")),
    _cli("gemini_cli", "Gemini CLI", ("flash-lite", "flash", "pro")),
    _cli("aider", "Aider", ("haiku", "sonnet", "opus"), type="command", auth="api_key", cost="paid",
         api_key_env="ANTHROPIC_API_KEY",
         command=["aider", "--model", "{model}", "--yes", "--message", "{prompt}"]),
    _cli("opencode", "OpenCode",
         ("anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-6", "anthropic/claude-opus-5-6"),
         type="command", cost="paid", command=["opencode", "run", "--model", "{model}", "{prompt}"]),
    _api("anthropic", "Anthropic API", "ANTHROPIC_API_KEY", "https://api.anthropic.com/v1",
         ("claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6")),
    _api("openai", "OpenAI API", "OPENAI_API_KEY", "https://api.openai.com/v1", _GPT),
    _api("xai", "xAI Grok API", "XAI_API_KEY", "https://api.x.ai/v1",
         ("grok-4.20-0309-non-reasoning", "grok-4.3", "grok-4.7")),
    _api("gemini_api", "Google Gemini API", "GEMINI_API_KEY",
         "https://generativelanguage.googleapis.com/v1beta/openai",
         ("gemini-3.5-flash-lite", "gemini-4-neon", "gemini-4-carbon")),
    _api("workers_ai", "Cloudflare Workers AI", "CLOUDFLARE_API_TOKEN",
         "https://api.cloudflare.com/client/v4/accounts/YOUR_ACCOUNT_ID/ai/v1",
         ("@cf/zai-org/glm-4.7-flash", "@cf/openai/gpt-oss-120b", "@cf/zai-org/glm-5.3"),
         auth="cloudflare_ai"),
    _api("openrouter_free", "OpenRouter Free", "OPENROUTER_API_KEY", None,
         ("google/gemma-4-31b-it:free", "google/gemma-4-31b-it:free",
          "nvidia/nemotron-3-ultra-550b-a55b:free"), type="openrouter", cost="free"),
    _api("openrouter_paid", "OpenRouter Paid", "OPENROUTER_API_KEY", None,
         ("deepseek/deepseek-v4.1-flash", "anthropic/claude-sonnet-5.6", "anthropic/claude-opus-5.6"),
         type="openrouter"),
    _api("deepseek", "DeepSeek API", "DEEPSEEK_API_KEY", "https://api.deepseek.com",
         ("deepseek-flash", "deepseek-flash", "deepseek-v4-pro")),
    _api("groq", "Groq", "GROQ_API_KEY", "https://api.groq.com/openai/v1",
         ("openai/gpt-oss-20b", "openai/gpt-oss-120b", "openai/gpt-oss-120b")),
    _api("fireworks", "Fireworks AI", "FIREWORKS_API_KEY", "https://api.fireworks.ai/inference/v1",
         ("accounts/fireworks/models/glm-5p3-flash", "accounts/fireworks/models/glm-5p3",
          "accounts/fireworks/models/kimi-k3p1-pro")),
    _api("together", "Together AI", "TOGETHER_API_KEY", "https://api.together.ai/v1",
         ("zai-org/GLM-5.3-Flash", "zai-org/GLM-5.3", "moonshotai/Kimi-K3.1-Pro")),
    # Codestral and Devstral are deprecated in favor of the general models.
    _api("mistral", "Mistral (Codestral / Devstral)", "MISTRAL_API_KEY", "https://api.mistral.ai/v1",
         ("mistral-small-latest", "mistral-medium-latest", "mistral-large-latest")),
    _api("bedrock", "Amazon Bedrock", "AWS_BEARER_TOKEN_BEDROCK",
         "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
         tuple("us.openai." + m for m in _GPT)),
    # Azure expects deployment names, which default to the model name.
    _api("azure_openai", "Azure OpenAI", "AZURE_OPENAI_API_KEY",
         "https://YOUR-RESOURCE.openai.azure.com/openai/v1", _GPT),
    _local("ollama", "Ollama Local", "http://127.0.0.1:11434",
           ("qwen2.5-coder:7b", "gpt-oss:20b", "qwen3-coder:30b"), type="ollama", model="qwen2.5-coder:7b"),
    _local("vllm", "vLLM", "http://127.0.0.1:8000/v1", (_QWEN,) * 3),
    _local("llama_cpp", "llama.cpp", "http://127.0.0.1:8080/v1", ("default",) * 3),
    _local("lm_studio", "LM Studio", "http://127.0.0.1:1234/v1", ("qwen/qwen3-coder-30b",) * 3),
    _local("openai_compatible", "Generic OpenAI-Compatible Server", "http://127.0.0.1:8000/v1",
           ("your-model",) * 3),
]
_BY_ID = {p["id"]: p for p in PRESETS}
_BY_HOST = {urlsplit(p["base_url"]).hostname: p for p in PRESETS
            if p["base_url"] and p["category"] == "cloud_api"}


def provider_config(preset):
    """Build the entry a preset adds to config.providers."""
    config = {}
    if preset["type"] != preset["id"]:
        config["type"] = preset["type"]
    if preset["auth"] != "subscription_cli" or preset["command"]:
        config.update(model=preset["model"], cost=preset["cost"])
    if preset["command"]:
        config["command"] = preset["command"]
    options = {}
    if preset["id"] in ("claude", "codex"):
        options["stream_json"] = True
    if preset["type"] in ("openai_compatible", "openrouter", "ollama"):
        options.update({k: preset[k] for k in ("base_url", "api_key_env") if preset[k]})
    # Local servers only have the models their owner installed. Native CLIs use default_models().
    if preset["category"] == "cloud_api" or preset["command"]:
        options["tier_models"] = preset["models"]
    if options:
        config["options"] = options
    return config


def default_models(spec):
    """Return known models per tier for a provider without its own tier_models, or {}."""
    if spec.type in ("claude", "codex", "gemini_cli"):
        preset = _BY_ID[spec.type]
    elif spec.type == "grok" and not spec.command:
        preset = _BY_ID["xai"]
    elif spec.type == "openrouter" and spec.cost == "paid":  # never move a free model to a paid one
        preset = _BY_ID["openrouter_paid"]
    elif spec.type == "openai_compatible":
        preset = _BY_HOST.get(urlsplit(spec.options.get("base_url", "")).hostname)
    else:
        preset = None
    return preset["models"] if preset else {}


def family(model, type="", name="", base_url=""):
    """Return the model family for display. Self-hosted models are Local whatever they are."""
    if type == "ollama" or urlsplit(base_url or "").hostname in _LOCAL_HOSTS:
        return "Local"
    # A native CLI only runs its own family. Elsewhere the model says more than its host.
    host = f"{name} {type}".replace("openai_compatible", "")
    texts = (type,) if type in ("claude", "codex", "gemini_cli") else (model or "", host)
    return next((label for text in texts for label, pattern in _FAMILIES if pattern.search(text)), "Other")


def speed(model, options=None, tiers=None):
    """Return fast, standard or deep from the model name, then its effort, then its capability tier."""
    if _FAST.search(model or ""):
        return "fast"
    if _DEEP.search(model or ""):
        return "deep"
    options, tiers = options or {}, tiers or {}
    if effort := _EFFORT.get(options.get("reasoning_effort") or options.get("effort")):
        return effort
    if model and model != tiers.get("medium"):
        if model == tiers.get("low"):
            return "fast"
        if model == tiers.get("high"):
            return "deep"
    return "standard"


def ui_json():
    """Return the catalog as the JSON array embedded in both dashboards, one preset per line."""
    rows = []
    for p in PRESETS:
        row = {k: p[k] for k in ("id", "label", "category", "auth", "cost", "models")}
        extras = [m for m in p["available_models"] if m not in p["models"].values()]
        if extras:
            row["extra_models"] = extras
        row.update(env=p["api_key_env"], local=bool(p["command"]), config=provider_config(p))
        rows.append(row)
    return "[\n" + ",\n".join(json.dumps(row, separators=(",", ":")) for row in rows) + "\n]"
