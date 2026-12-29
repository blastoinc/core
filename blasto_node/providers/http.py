"""Chat completions with a bounded worktree snapshot and JSON full-file edits."""

import json
import os
import re
import subprocess
import time
import urllib.request
from abc import abstractmethod
from contextlib import suppress
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

from .. import ai_keys
from ..events import current_sink
from ..i18n import t
from ..model_servers import endpoint_url
from ..models import ProviderResult
from .base import CodingProvider

_EDIT = ('Return only JSON {"files":{"relative/path":"complete new file contents"}}. '
         'Include only changed or new files. Use an empty files object for no changes.')


def snapshot(root):
    files = {}
    remaining = 64000
    for directory, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "node_modules")
        for name in sorted(names):
            path = Path(directory) / name
            if name.startswith((".git", ".env", ".dev.vars")) or name.endswith((".pem", ".key")):
                continue
            if path.is_symlink() or not path.is_file() or path.stat().st_size > min(16000, remaining):
                continue
            try:
                data = path.read_bytes()
                if b"\0" in data:
                    continue
                files[str(path.relative_to(root))] = data.decode()
            except UnicodeDecodeError:
                continue
            remaining -= len(data)
            if not remaining or len(files) >= 100:
                return files
    return files


def apply_files(root, files, emit):
    if not isinstance(files, dict):
        raise ValueError("expected files object")
    edits = {}
    for name, content in files.items():
        path = Path(name)
        if not path.parts or path.is_absolute() or not isinstance(content, str):
            raise ValueError("invalid edit")
        target = root
        for part in path.parts:
            target /= part
            if part == ".." or part.lower() == ".git" or target.is_symlink():
                raise ValueError("unsafe path")
        if target.exists() and (not target.is_file() or target.stat().st_nlink != 1):
            raise ValueError("unsafe target")
        edits[target] = content
    for path, content in edits.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        emit("file_edit", str(path.relative_to(root)))


def retry_delay(value):
    if value:
        try:
            if value.isdecimal():
                return float(int(value))
            return max(0, parsedate_to_datetime(value).timestamp() - time.time())
        except (ValueError, OverflowError, TypeError):
            pass


def failure(code, body, retry=None):
    quota = code in (401, 402, 403) or bool(re.search("insufficient[_ ]credits|quota", body, re.I))
    rate = not quota and (code == 429 or 500 <= code < 600 or retry is not None)
    return ProviderResult(False, error=t("server_chat_error", code=code), quota_exceeded=quota,
                          rate_limited=rate, retry_after_s=retry_delay(retry))


_CHAT_ERRORS = (OSError, HTTPException, ValueError, KeyError, IndexError, TypeError, AttributeError)


def workers_ai_url(account_id):
    if not isinstance(account_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", account_id):
        raise ValueError(t("server_account_error"))
    return f"https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions"


def _message(obj, key=None):
    if "error" in obj:
        error = obj["error"]
        code = error.get("code") if isinstance(error, dict) else None
        return failure(int(code) if str(code).isdigit() else 0, str(error))
    msg = obj["choices"][0]["message"]
    reply = msg["content"]
    reasoning = msg.get("reasoning_content") or msg.get("reasoning")
    if not isinstance(reply, str) or (key and (key in reply or key in str(reasoning))):
        raise ValueError("invalid chat response")
    return reply, reasoning


def _post(url, payload, timeout, key=None, headers=None):
    req = urllib.request.Request(url, json.dumps(payload).encode(),
                                 {**(headers or {}), "Content-Type": "application/json"})
    if key:
        req.add_unredirected_header("Authorization", "Bearer " + key)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return _message(json.loads(response.read(4_000_000)), key)


class ChatProvider(CodingProvider):
    option_names = frozenset({"timeout"})

    def __init__(self, config):
        super().__init__(config)
        self.timeout = float(config.options.get("timeout", 120))
        if not 0 < self.timeout < float("inf"):
            raise ValueError(t("server_timeout_error"))

    def build_command(self, prompt):
        raise NotImplementedError("HTTP provider")

    def _speed_headers(self):
        mode = self.config.options.get("speed_mode")
        return {"X-Blasto-Speed-Mode": mode} if mode in ("fast", "speed") else {}

    @abstractmethod
    def _request(self, payload, timeout, cancel):
        """Return (content, reasoning) or a failed ProviderResult."""

    def run_task(self, kind, prompt, cwd, **kwargs):
        return self.run(prompt, cwd, kind=kind, **kwargs)

    def run(self, prompt, cwd, timeout=None, cancel=None, event_sink=None, *, kind="code"):
        start = time.monotonic()
        emit = event_sink or current_sink.get() or (lambda *args: None)
        emit("status", "Requesting chat completion")
        try:
            if not self.check_available():
                raise ValueError("missing model or API key")
            if cancel and cancel.is_set():
                raise ValueError("cancelled")
            result = self._complete(kind, prompt, Path(cwd), timeout, cancel, emit)
        except HTTPError as exc:
            with exc:
                result = failure(exc.code, exc.read(8192).decode(errors="replace"), exc.headers.get("Retry-After"))
        except (*_CHAT_ERRORS, subprocess.SubprocessError):
            result = ProviderResult(False, error="Chat request failed or invalid response/edit")
        result.duration_s = round(time.monotonic() - start, 3)
        emit("result" if result.ok else "error", result.error or "Chat completion received")
        return result

    def _complete(self, kind, prompt, root, timeout, cancel, emit):
        instruction = {"code": _EDIT, "chat": "Reply to the user directly.",
                       "research": "Return the Markdown report directly.",
                       "plan": "Return the requested JSON task array."}.get(kind, "Review the diff.")
        if kind == "review":
            diff = subprocess.check_output(["git", "diff", "--cached"], cwd=root)
            if len(diff) > 64000:
                raise ValueError("diff exceeds review limit")
            context = diff.decode(errors="replace")
        else:
            context = json.dumps(snapshot(root), ensure_ascii=False)
        messages = [{"role": "system", "content": instruction},
                    {"role": "user", "content": prompt + "\nWorktree:\n" + context}]
        payload = {"model": self.config.model, "messages": messages}
        if (self.config.options.get("speed_mode") in ("fast", "speed")
                and urlsplit(self.config.options.get("base_url", "")).hostname == "api.openai.com"):
            payload["service_tier"] = "priority"
        response = self._request(payload, min(timeout or self.timeout, self.timeout), cancel)
        if isinstance(response, ProviderResult):
            return response
        reply, reasoning = response
        if cancel and cancel.is_set():
            raise ValueError("cancelled")
        if reasoning:
            emit("thinking", str(reasoning))
        if kind == "code":
            block = re.fullmatch(r"```(?:json)?\s*(.*?)```", reply.strip(), re.S)
            apply_files(root, json.loads(block[1] if block else reply)["files"], emit)
        elif kind == "research":
            apply_files(root, {"report.md": reply}, emit)
        return ProviderResult(True, stdout=reply)


class OpenAICompatibleProvider(ChatProvider):
    option_names = frozenset({"base_url", "api_key_env", "headers", "timeout"})
    base_url = ""
    key_env = None
    headers = {}

    def __init__(self, config):
        super().__init__(config)
        opts = config.options
        base = opts.get("base_url", self.base_url).rstrip("/")
        parts = urlsplit(base)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None or parts.query or parts.fragment:
            raise ValueError("expected HTTP(S) base_url without credentials")
        if config.type == "ollama" and not base.endswith("/v1"):
            base += "/v1"
        self.url = base + "/chat/completions"
        self.key_env = opts.get("api_key_env", self.key_env)
        if self.key_env is not None and not re.fullmatch(r"[A-Za-z_]\w*", self.key_env):
            raise ValueError("expected environment variable name")
        headers = opts.get("headers", {})
        if not isinstance(headers, dict) or not all(isinstance(v, str) for v in headers.values()):
            raise ValueError("expected a map of HTTP headers")
        self.headers = {**self.headers, **headers, **self._speed_headers()}
        if any(re.search("authorization|api[-_]?key|cookie|token", k, re.I) for k in self.headers):
            raise ValueError("use api_key_env for credentials")

    def _key(self):
        # The Cloudflare preset needs its API token, which is withheld from child processes.
        if self.secrets and self.secrets.isolated:
            return self.secrets.env.get(self.key_env)
        if self.secrets and self.secrets.local_ai_keys and (target := ai_keys.target(self.config)):
            if key := self.secrets.local_ai_keys.get((self.config.name, target)):
                return key
        if self.key_env == "CLOUDFLARE_API_TOKEN":
            env = self.secrets.env if self.secrets else {}
            return env.get(self.key_env) or self.config.env.get(self.key_env) or os.getenv(self.key_env)
        return self.build_env().get(self.key_env) if self.key_env else None

    def _proxied(self):
        return bool(self.secrets and self.secrets.lease_id and self.secrets.ai_api
                    and self.config.name in self.secrets.ai_providers)

    def has_credentials(self):
        return self._proxied() or not self.key_env or bool(self._key())

    def check_available(self):
        return bool(self.config.model and self.has_credentials())

    def _request(self, payload, timeout, cancel):
        if self._proxied():
            request = dict(payload, provider=self.config.name, lease_id=self.secrets.lease_id)
            return _message(self.secrets.ai_api("nodes/ai-chat", request, timeout=timeout))
        key = self._key()
        return _post(self.url, payload, timeout, key, self.headers)


class OpenRouterProvider(OpenAICompatibleProvider):
    base_url = "https://openrouter.ai/api/v1"
    key_env = "OPENROUTER_API_KEY"
    headers = {"HTTP-Referer": "https://blasto.dev/", "X-Title": "Blasto Core"}


class OllamaProvider(OpenAICompatibleProvider):
    base_url = "http://127.0.0.1:11434"


class WorkersAIProvider(ChatProvider):
    api = None

    def check_available(self):
        if self.secrets and self.secrets.isolated:
            return bool(self.config.model and self.api)
        configured = os.getenv("CLOUDFLARE_ACCOUNT_ID") and os.getenv("CLOUDFLARE_API_TOKEN")
        return bool(self.config.model and (self.api or configured))

    def _request(self, payload, timeout, cancel):
        if self.api:
            if self.secrets and self.secrets.lease_id:
                payload = dict(payload, lease_id=self.secrets.lease_id)
            return _message(self.api("nodes/workers-ai", payload, timeout=timeout))
        url = workers_ai_url(os.environ["CLOUDFLARE_ACCOUNT_ID"])
        return _post(url, payload, timeout, os.environ["CLOUDFLARE_API_TOKEN"], self._speed_headers())


class ModelServerProvider(ChatProvider):
    api = None

    def check_available(self):
        return bool(self.config.model and self.api)

    def _request(self, payload, timeout, cancel):
        # Reserve only for the HTTP request. File edits are never retried here.
        last_failure = None
        tried = []
        while not (cancel and cancel.is_set()):
            request = {"model": payload["model"], "exclude": tried.copy(), "timeout": timeout}
            if self.secrets and self.secrets.lease_id:
                request["lease_id"] = self.secrets.lease_id
            route = self.api("nodes/model-route", request)
            server = route["server"]
            if not server:
                if last_failure is not None:
                    return last_failure
                return ProviderResult(False, error=t("server_unavailable"), rate_limited=True, retry_after_s=5)
            failed = False
            try:
                if not server.get("node_id") or server["node_id"] in tried or (cancel and cancel.is_set()):
                    break
                tried.append(server["node_id"])
                failed = True
                base = endpoint_url(server["endpoint_url"]).removesuffix("/v1")
                response = _post(base + "/v1/chat/completions", payload, timeout, headers=self._speed_headers())
                if not isinstance(response, ProviderResult):
                    failed = False
                    return response
                last_failure = response
            except HTTPError as exc:
                with exc:
                    body = exc.read(8192).decode(errors="replace")
                    last_failure = failure(exc.code, body, (exc.headers or {}).get("Retry-After"))
            except _CHAT_ERRORS:
                last_failure = failure(503, "")
            finally:
                # A lost release expires on the control plane.
                with suppress(*_CHAT_ERRORS):
                    self.api("nodes/model-release", {"reservation_id": route["reservation_id"], "failed": failed})
        raise ValueError(t("server_aborted"))
