"""Public metadata for model servers and credential-free backend discovery."""

import json
import re
import urllib.request
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.parse import urlsplit

BACKENDS = ("ollama", "vllm", "llamacpp", "openai_compatible")


def endpoint_url(value):
    if isinstance(value, str) and not re.search(r"[\s\x00-\x1f\x7f\\@?#]", value):
        try:
            url = urlsplit(value)
            if url.scheme in ("https", "http") and url.hostname and url.port != 0:
                return value.rstrip("/")
        except ValueError:
            pass
    raise ValueError("expected HTTP(S) endpoint without credentials, query or fragment")


def model_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9@_][A-Za-z0-9@_+./:-]{0,255}", value) or ".." in value:
        raise ValueError("invalid model ID")
    return value


def model_state(models, active_requests=0):
    if not isinstance(models, list) or type(active_requests) is not int or active_requests < 0:
        raise ValueError("invalid model server state")
    return {"models": [model_id(m) for m in models], "active_requests": active_requests}


def probe_backend(endpoint, backend):
    """Advertise no models while the backend is unreachable or returns invalid data."""
    if backend not in BACKENDS:
        raise ValueError("invalid model server backend")
    base = endpoint_url(endpoint).removesuffix("/v1")
    url = base + ("/api/tags" if backend == "ollama" else "/v1/models")
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            data = json.loads(response.read(2_000_000))
        if backend == "ollama":
            models = [m.get("name") or m["model"] for m in data["models"]]
        else:
            models = [m["id"] for m in data["data"]]
        # The control plane also tracks reservations for APIs without load data.
        return model_state(models, data.get("active_requests", 0))
    except HTTPError as exc:
        exc.close()
    except (OSError, HTTPException, ValueError, TypeError, KeyError, AttributeError):
        pass
    return model_state([])
