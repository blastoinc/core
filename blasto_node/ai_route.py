"""Answer AI requests from Blasto Pulse and Blasto Command Center.

Keep in sync with cloudflare/blasto/ai_route.blasto and cloudflare/src/ai_route.ts.
"""

import json
import logging
import re
import time
from pathlib import Path

from .i18n import t
from .presets import PRESETS

PATH = "/api/v1/ai/route"
PINNED = "astra-6.3-ultra"  # The name Command Center gives the model it requires.
_PROMPTS = json.loads(Path(__file__).with_name("ai_route.json").read_text())
_MODELS = {preset["id"]: list(preset["models"].values()) for preset in PRESETS}
_FAILURES = {503: ("AI_NOT_CONFIGURED", "ai_not_configured"), 502: ("AI_UNAVAILABLE", "ai_unavailable"),
             429: ("AI_BUSY", "ai_busy")}
_SCORES = ("pain_severity", "frequency", "willingness_to_pay", "market_gap", "build_feasibility")


def plan(body, service, app=None):
    """Return how to answer a request, or the status that refuses it. An app may only ask for its own task."""
    if not isinstance(body, dict):
        return 400
    task = body.get("task")
    if task not in _PROMPTS:
        return 400
    if not service and task.split(".")[0] != app:
        return 403
    if body.get("api_version") != "1" or body.get("locale") not in ("en", "es"):
        return 400
    if len(json.dumps(body, ensure_ascii=False, separators=(",", ":"))) > 400_000:
        return 413
    if task == "pulse.research":
        tier = {"fast": 0, "auto": 1, "reasoning": 2}.get(body.get("model") if isinstance(body.get("model"), str) else "")
        if tier is None or not isinstance(body.get("input"), dict):
            return 400
        return dict(tier=tier, providers=("openai", "anthropic"), max_tokens=16_000,
                    effort="medium" if tier else "low", timeout=90)
    limit, prompt = body.get("max_output_tokens"), body.get("prompt")
    if (body.get("model_id") != PINNED or not isinstance(prompt, str) or not prompt.strip()
            or type(limit) is not int or not 1 <= limit <= 4096):
        return 400
    # Reasoning tokens count toward the provider's limit, so they get room of their own.
    return dict(tier=2, providers=("openai",), max_tokens=limit + 1024, effort="low", timeout=15)


def messages(body):
    """Return the system prompt, then the request as data."""
    system = _PROMPTS[body["task"]].replace("{{language}}", "Spanish (formal usted)" if body["locale"] == "es" else "English")
    if body["task"] == "pulse.research":
        content = {"input": body["input"], "public_evidence": body.get("public_evidence") or []}
    else:
        system = system.replace("{{words}}", str(max(20, body["max_output_tokens"] // 2)))
        content = {key: body.get(key) for key in ("prefix", "context", "prompt")}
    return [{"role": "system", "content": system},
            {"role": "user", "content": json.dumps(content, ensure_ascii=False, separators=(",", ":"))}]


def _filled(value, limit=8000):
    return isinstance(value, str) and 0 < len(value.strip()) <= limit


def _opportunity(item):
    if not isinstance(item, dict) or not _filled(item.get("title"), 300) or not _filled(item.get("problem")):
        return None
    names = ("title", "kind", "solution", "problem", "target_customer", "tags", "evidence", "mvp_scope", "architecture", "score")
    item = {name: item[name] for name in names if item.get(name) is not None}
    if not all(_filled(item[name]) for name in ("target_customer", "architecture", "solution") if name in item):
        return None
    if item.get("kind") not in (None, "feature", "system"):
        return None
    for name in ("tags", "evidence", "mvp_scope"):
        rows = item.get(name, [])
        if not isinstance(rows, list) or len(rows) > 40 or not all(isinstance(row, str) and row for row in rows):
            return None
    if item.get("mvp_scope") == []:
        return None
    score = item.get("score")
    if score is not None and not (isinstance(score, dict) and all(
            type(score.get(name)) is int and 0 <= score[name] <= 100 for name in _SCORES)):
        return None
    return item


def reply(task, content):
    """Return the checked parts of a model's reply, or None when it cannot be used."""
    try:
        data = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip()))
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    if task == "pulse.research":
        rows = data.get("opportunities")
        found = [item for row in (rows if isinstance(rows, list) else []) if (item := _opportunity(row))][:5]
        return {"opportunities": found} if found else None
    if not _filled(data.get("text")):
        return None
    tool = data.get("tool")
    if tool is None:
        return {"text": data["text"]}
    if (not isinstance(tool, dict) or not _filled(tool.get("kind")) or not _filled(tool.get("action"))
            or not isinstance(tool.get("id"), (str, type(None))) or not isinstance(tool.get("input"), (dict, type(None)))):
        return None
    return {"text": data["text"], "tool": {name: tool[name] for name in ("kind", "action", "id", "input")
                                           if tool.get(name) is not None}}


def model(provider, tier):
    return _MODELS[provider][tier]


def refusal(status, lang):
    code, key = ("FORBIDDEN", "rejected") if status == 403 else ("INVALID_REQUEST", "invalid_request")
    return status, dict(ok=False, api_version="1", code=code, error=t(key, lang)), ""


def failure(status, lang):
    status = status if status in (503, 429) else 502
    code, key = _FAILURES[status]
    return status, dict(ok=False, api_version="1", code=code, error=t(key, lang)), ""


def run(body, steps, targets, call, lang):
    """Ask each provider in turn within one time limit. call returns the message and usage, or a status."""
    deadline, status, prompt = time.monotonic() + steps["timeout"], 502, messages(body)
    for provider, url, key in targets:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        payload = dict(model=model(provider, steps["tier"]), messages=prompt, max_completion_tokens=steps["max_tokens"])
        if provider == "openai":
            payload.update(reasoning_effort=steps["effort"], response_format={"type": "json_object"})
        content, usage = call(url, key, payload, remaining)
        if isinstance(content, str) and (found := reply(body["task"], content)):
            usage = usage if isinstance(usage, dict) else {}
            return dict(ok=True, api_version="1", task=body["task"], provider=provider, model=payload["model"],
                        **({"model_id": body["model_id"]} if body.get("model_id") else {}), **found,
                        input_tokens=usage.get("prompt_tokens") or 0,
                        cached_tokens=(usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0,
                        output_tokens=usage.get("completion_tokens") or 0)
        status = content if isinstance(content, int) else 502
        # The log names the provider and status only, never the request, the reply or the key.
        logging.getLogger(__name__).warning("ai route failed %s %s %s", body["task"], provider, status)
    return failure(429 if status == 429 else 502, lang)
