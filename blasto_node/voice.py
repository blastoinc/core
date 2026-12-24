"""Voice AI models for downstream apps. Keep in sync with cloudflare/src/voice.ts."""

import re

from .presets import SPEEDS, canonical_model, family, speed

# Suggested defaults. Providers rename these often, so settings can override every field.
PRESETS = [
    {"id": "openai-realtime", "label": "OpenAI Realtime", "provider": "openai", "model": "gpt-realtime",
     "voice": "marin", "realtime": True},
    {"id": "gemini-live", "label": "Gemini Live", "provider": "gemini_api", "model": "gemini-3.1-flash-live-preview",
     "voice": "Puck", "realtime": True},
    {"id": "grok-voice", "label": "Grok Voice", "provider": "xai", "model": "grok-voice-fast-1.0",
     "voice": "Ara", "realtime": True},
]
CONVERSATION = {"enabled": False, "default_voice": None, "realtime": True, "barge_in": True}
_BY_ID = {p["id"]: p for p in PRESETS}
_FIELDS = {"id", "label", "provider", "model", "family", "speed", "voice", "realtime"}
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")


def _text(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 100 and value.isprintable()


def _entry(raw):
    if not isinstance(raw, dict) or raw.keys() - _FIELDS:
        raise ValueError("voice_models: invalid model entry")
    given = {k: v for k, v in raw.items() if v is not None and v != ""}
    key = given.get("id")
    if not isinstance(key, str) or not _NAME.fullmatch(key):
        raise ValueError("voice_models: invalid id")
    # An entry with the ID of a built-in model only needs the fields it changes.
    entry = {"label": key, "voice": None, "realtime": True, **_BY_ID.get(key, {}), **given}
    provider, model = entry.get("provider"), entry.get("model")
    if not isinstance(provider, str) or not _NAME.fullmatch(provider):
        raise ValueError("voice_models: invalid provider")
    if not isinstance(model, str) or len(model) > 200 or not re.fullmatch(r"[^\s-]\S*", model):
        raise ValueError("voice_models: invalid model")
    entry["model"] = model = canonical_model(model, provider)
    entry.setdefault("family", family(model, name=provider))
    entry.setdefault("speed", speed(model))
    if not _text(entry["label"]) or not _text(entry["family"]) or entry["speed"] not in SPEEDS:
        raise ValueError("voice_models: invalid label, family or speed")
    if (entry["voice"] is not None and not _text(entry["voice"])) or type(entry["realtime"]) is not bool:
        raise ValueError("voice_models: invalid voice or realtime")
    return entry


def resolve(config=None):
    """Validate voice settings and fill in every default.

    A models list replaces the built-in one, so entries can be removed as well as added.
    """
    config = {} if config is None else config
    if not isinstance(config, dict) or config.keys() - {"default_model", "conversation_mode", "models"}:
        raise ValueError("voice_models: invalid settings")
    given = config.get("conversation_mode", {})
    if not isinstance(given, dict) or given.keys() - CONVERSATION.keys():
        raise ValueError("voice_models: invalid conversation_mode")
    conversation = {**CONVERSATION, **given}
    if any(type(conversation[k]) is not bool for k in ("enabled", "realtime", "barge_in")):
        raise ValueError("voice_models: conversation_mode flags must be booleans")
    conversation["default_voice"] = conversation["default_voice"] or None
    if conversation["default_voice"] is not None and not _text(conversation["default_voice"]):
        raise ValueError("voice_models: invalid default_voice")
    models = config.get("models", PRESETS)
    if not isinstance(models, list) or not models:
        raise ValueError("voice_models: models must be a non-empty list")
    models = [_entry(m) for m in models]
    by_id = {m["id"]: m for m in models}
    if len(by_id) != len(models):
        raise ValueError("voice_models: duplicate model id")
    default = config.get("default_model") or models[0]["id"]
    if not isinstance(default, str) or default not in by_id:
        raise ValueError("voice_models: default_model is not in models")
    active = by_id[default]
    return {
        "default_model": default,
        "conversation_mode": conversation,
        "models": models,
        "resolved": {
            **{k: active[k] for k in ("id", "provider", "model", "family", "speed")},
            # Voice names belong to one provider, so the model's own voice comes first.
            "voice": active["voice"] or conversation["default_voice"],
            "realtime": active["realtime"] and conversation["realtime"],
        },
    }


def update(config, data):
    """Return the settings to store after a PUT. Omitted keys are kept."""
    merged = {**(config or {}), **{k: v for k, v in data.items() if k not in ("resolved", "project")}}
    resolve(merged)
    return merged


def model_for(config, provider):
    """Return the voice model configured for a provider, the default one first."""
    settings = resolve(config)
    models = sorted(settings["models"], key=lambda m: m["id"] != settings["default_model"])
    return next((m["model"] for m in models if m["provider"] == provider), None)
