"""AI credentials stay in Core, separate from the task environment."""

import json
import os
import re
from pathlib import Path

_REGISTRY = json.loads(Path(__file__).with_name("ai_keys.json").read_text())
PROVIDERS = _REGISTRY["providers"]
ENV = {spec["env"]: name for name, spec in PROVIDERS.items()}


def provider_id(name):
    normalized = name.lower()
    provider = ENV.get(name.upper()) or _REGISTRY["aliases"].get(normalized, normalized)
    if provider not in PROVIDERS:
        raise ValueError()
    return provider


def target(spec):
    """Bind a credential to an exact preset destination, even for renamed providers."""
    if spec.type not in ("openrouter", "openai_compatible"):
        return None
    default = PROVIDERS["openrouter"] if spec.type == "openrouter" else {}
    base = spec.options.get("base_url", default.get("base_url", ""))
    if not isinstance(base, str):
        return None
    url = base.rstrip("/")
    env = spec.options.get("api_key_env", default.get("env"))
    for name, preset in PROVIDERS.items():
        if spec.type == "openrouter" and name != "openrouter":
            continue
        if env is not None and env != preset["env"]:
            continue
        allowed = preset["base_url"]
        if name == "azure_openai":
            allowed = os.getenv("AZURE_OPENAI_BASE_URL", "").rstrip("/")
            if not re.fullmatch(r"https://[a-zA-Z0-9-]+\.openai\.azure\.com/openai/v1", allowed):
                continue
        if url == allowed:
            return name
    return None


def keys(store, provider, uid, connections):
    """Return the effective private key and the independent deployment fallback."""
    env = PROVIDERS[provider]["env"]
    private = store.user_ai_keys.get(uid, {}).get(provider) or connections.get(env)
    default = store.ai_defaults.get(provider) or os.getenv(env, "").strip()
    return private, default


def route(store, method, scope, name, data, uid, project):
    provider = provider_id(name)
    user = uid if scope == "user" else None
    connections = store.resolve(project, owner_user_id=user, refresh=False) if user is not None else {}
    if method == "PUT":
        value = data.get("api_key")
        if not isinstance(value, str) or not value.isprintable() or not 1 <= len(value.strip()) <= 8192:
            raise ValueError()
        store.set_ai_key(provider, value.strip(), user)
    elif method == "DELETE":
        store.set_ai_key(provider, None, user)
    elif method != "GET":
        return 405, {}, ""
    private, default = keys(store, provider, user, connections)
    value = private or default
    return dict(ok=True, provider=provider, scope=scope, configured=bool(value),
                hint=("****" + (value[-4:] if len(value) >= 6 else "")) if value else None,
                source="user" if private else "global" if default else "none",
                global_configured=bool(default), user_override=bool(private))


def available(store, spec, uid, connections, node, *, bot=False):
    """Older workers may use their own credentials or a project connection only."""
    needed = node.get("requires_env", {}).get(spec.name)
    provider = target(spec)
    if provider:
        private, default = keys(store, provider, uid, connections)
        if private or default:
            if node.get("ai_proxy") is True:
                return True
            if (bot or provider in store.user_ai_keys.get(uid, {})
                    or (not private and provider in store.ai_defaults)):
                return False
    return not needed or (not bot and needed in connections)
