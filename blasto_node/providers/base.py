"""Provider interface and the shared subprocess runner."""

import contextlib
import logging
import os
import re
import subprocess
import threading
import time
from abc import ABC, abstractmethod
from copy import copy
from pathlib import Path
from typing import ClassVar

from .. import host
from ..connections import make_redactor
from ..context_limit import OPTIONS
from ..environment import is_credential
from ..events import Draft, current_sink, parse_line
from ..i18n import t
from ..job_home import (
    REFRESH_S, codex_access_token, isolated_cli_env, isolated_job_home, keychain_claude_token, write_codex_login,
)
from ..redaction import finished, scrub
from ..models import ProviderConfig, ProviderResult
from ..toolchains import prefer_runtime_path

_LOG = logging.getLogger(__name__)

HEADLESS_SESSION = (
    "This is a non-interactive headless coding session. "
    "Run shell commands, tests, package managers, git and installs without waiting for approval. "
    "If a required runtime or tool is missing, install it. "
    "Prefer an already installed newer runtime such as Node 22 when it is available."
)

PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")

_QUOTA = re.compile(
    r"insufficient[_ ]quota|quota[ _](?:has been )?(?:exceeded|exhausted|reached)"
    r"|exceeded your (?:current |monthly )?quota|usage[ _]limit"
    r"|(?:hit|reached) your (?:[\w-]+ )?limit|(?:hour|daily|weekly|session) limit reached"
    r"|credit balance is too low|out of credits",
    re.IGNORECASE,
)
_RATE = re.compile(
    r"rate[ _-]?limit|too many requests|(?:http|status|code|error)[^a-z]{0,8}\b429\b",
    re.IGNORECASE,
)
# Agents echo their whole session, so only the end of a failed run is evidence.
_TAIL_CHARS = 2000
_AUTH_EXPIRED = re.compile(
    r"OAuth session expired|Failed to authenticate|login_expired|could not be refreshed",
    re.IGNORECASE,
)
_AUTH_MISSING = re.compile(
    r"Not logged in|CODEX_API_KEY|not signed in|please (?:log|sign) in|please run /login",
    re.IGNORECASE,
)
_JSONISH = re.compile(r'^\s*[\[{]|["\']\w+["\']\s*:|[{}\[\]]|","')


def classify_failure(stdout: str, stderr: str) -> tuple[bool, bool]:
    """Return (quota_exceeded, rate_limited) for the output of a failed run."""
    text = f"{stdout[-_TAIL_CHARS:]}\n{stderr[-_TAIL_CHARS:]}"
    quota = bool(_QUOTA.search(text))
    return quota, not quota and bool(_RATE.search(text))


def user_facing_cli_error(stdout: str, stderr: str, exit_code: int | None = None, lang: str | None = None) -> str:
    """Turn a failed CLI run into a short chat-safe error. Full output stays in logs."""
    text = f"{stdout[-_TAIL_CHARS:]}\n{stderr[-_TAIL_CHARS:]}"
    if _AUTH_EXPIRED.search(text):
        return t("cli_session_expired", lang)
    if _AUTH_MISSING.search(text):
        return t("cli_not_signed_in", lang)
    detail = (stderr.strip() or stdout.strip())
    if detail and len(detail) <= 160 and not _JSONISH.search(detail) and "\n" not in detail:
        return detail
    return t("cli_run_failed", lang)


def execution_env(env, control_token_env=None):
    """Never forward vault, browser-session or control-plane credentials to a child."""
    private = {
        "BLASTO_UPDATE_ADAPTERS", "BLASTO_ALERT_HOOK",
        "BLASTO_LICENSE_KEY", "BLASTO_LICENSE_SIGNING_SECRET",
        control_token_env, "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_EMAIL_API_TOKEN", "SESSION_SECRET", "GITHUB_CLIENT_SECRET", "HYPERDRIVE_URL", "MYSQL_URL", "CF_API_TOKEN",
        "GOOGLE_TOKEN", "GMAIL_TOKEN", "MICROSOFT_TOKEN", "APP_PASSWORD", "SMTP_PASSWORD",
    }
    return {k: v for k, v in env.items()
            if k not in private and not is_credential(k) and not k.startswith(("BLASTO_OAUTH_", "FOREMAN_OAUTH_"))}


def credential_values(env):
    return {v for k, v in env.items() if k.endswith(("_KEY", "_TOKEN", "_PASSWORD", "_SECRET"))}


class TaskSecrets:
    """A single task's credentials, never part of its persisted task or provider config."""

    lease_id = None
    isolated = False
    owner_user_id = "owner"
    host_cli_login = False
    ai_api = None
    ai_providers: tuple[str, ...] = ()
    language = None  # the job owner's saved language
    live_text = False  # Core shows the message in progress

    def __init__(self, env, prompt_snippet="", known=()):
        self.draft = Draft()
        self.local_ai_keys: dict[tuple[str, str], str] = {}
        self.env = dict(env)
        if token := self.env.get("GITHUB_TOKEN"):
            self.env["GH_TOKEN"] = token  # gh prefers this alias over GITHUB_TOKEN
        self.prompt_snippet = prompt_snippet
        from ..connections import NON_SECRET_FIELDS
        sensitive = {v for k, v in self.env.items() if k not in NON_SECRET_FIELDS}
        self.values = set(known) | sensitive | credential_values(os.environ)
        # A PEM file or pretty-printed JSON may arrive over multiple stdout events.
        self.values |= {line for v in self.values if "\n" in v for line in v.splitlines()}
        self.hide()

    def hide(self, *values):
        """Redact the known values, and these too, from everything the task reports."""
        self.values.update(values)
        clean = make_redactor(self.values, keys=False)
        self.clean = lambda value: scrub(clean(value))

    def progress(self, text, limit):
        """Return the end of an unfinished message, with everything that may be the start of a secret left out."""
        text = self.clean(finished(text, self.values))
        # The first word may be cut, so leave it out.
        return text if len(text) <= limit else re.sub(r"^\S*\s", "", text[-limit - 1:])[-limit:]


class CodingProvider(ABC):
    """Runs one coding agent CLI. Subclasses usually only define build_command()."""

    control_token_env = "BLASTO_NODE_TOKEN"
    api_key_vars: ClassVar[tuple[str, ...]] = ()  # removed when included_only is set
    option_names: ClassVar[frozenset[str] | None] = None  # None accepts any option
    stdin_prompt: ClassVar[tuple[str, ...] | None] = None  # replaces "-- prompt" when the CLI reads it from stdin
    secrets: TaskSecrets | None = None
    told_time_limit = False  # True for coding agents. Other programs get the task alone.
    git_workspace = True  # False when the task runs in a plain directory

    def __init__(self, config: ProviderConfig) -> None:
        self.config = config
        if self.option_names is not None and (
            unknown := config.options.keys() - self.option_names - {"tier_models", "speed_mode", *OPTIONS}
        ):
            raise ValueError(
                f"provider {config.name}: unknown options: {', '.join(sorted(unknown))}"
            )

    @abstractmethod
    def build_command(self, prompt: str) -> list[str]:
        """Return the argv that runs prompt in the current directory."""

    def with_secrets(self, secrets: TaskSecrets):
        """Keep concurrent leases isolated even when they use the same provider."""
        provider = copy(self)
        provider.secrets = secrets
        return provider

    def build_env(self) -> dict[str, str]:
        config = self.config
        explicit = {**config.env, **(self.secrets.env if self.secrets else {})}
        inherited = os.environ
        if self.secrets and self.secrets.isolated:
            from ..workspaces import sanitize_env

            inherited = sanitize_env(os.environ)
            explicit = self.secrets.env
        env = {**inherited, **explicit}
        # CLIs disagree on proxy variable case, so export both. Explicit config wins.
        sources = [explicit, inherited] if config.proxy_passthrough else [explicit]
        for name in PROXY_VARS:
            keys = (name, name.lower())
            value = next((src[k] for src in sources for k in keys if k in src), None)
            for key in keys:
                env.pop(key, None)
                if value is not None and (key == name or not host.WINDOWS):  # Windows names have no case
                    env[key] = value

        if config.included_only:
            for key in self.api_key_vars:
                env.pop(key, None)
        env["BLASTO_NODE_SPEED_MODE"] = config.options.get("speed_mode", "standard")
        env["PATH"] = prefer_runtime_path(env.get("PATH", os.defpath), env.get("HOME"))
        return execution_env(env, self.control_token_env)

    def check_available(self) -> bool:
        return host.resolve(self.build_command("")[0], self.build_env().get("PATH")) is not None

    def invocation(self, prompt, env):
        """Return the argv and the text for stdin.

        Windows caps a command line at 32,767 characters and any program may read it, so a CLI that can
        read the prompt from stdin gets it there.
        """
        argv = self.build_command(prompt)
        if not host.WINDOWS:
            return argv, None
        program = host.resolve(argv[0], env.get("PATH"))
        if program is None:
            raise FileNotFoundError(f"{argv[0]} is not installed or cannot start without a command shell")
        if self.stdin_prompt is None or argv[-2:] != ["--", prompt]:
            return [*program, *argv[1:]], None
        return [*program, *argv[1:-2], *self.stdin_prompt], prompt

    def run_task(self, kind, prompt, cwd, **kwargs):
        return self.run(prompt, cwd, **kwargs)

    def headless_prompt(self, prompt):
        text = prompt or ""
        if HEADLESS_SESSION in text:
            return text
        return (text + "\n\n" + HEADLESS_SESSION).strip()

    classify_failure = staticmethod(classify_failure)

    def run(
        self,
        prompt: str,
        cwd: str | Path,
        timeout: float | None = None,
        cancel: threading.Event | None = None,
        event_sink=None,
    ) -> ProviderResult:
        env = self.build_env()
        if self.config.type in ("claude", "codex"):
            prompt = self.headless_prompt(prompt)
        if self.secrets and self.secrets.isolated:
            allow_host_login = (
                self.secrets.host_cli_login and self.secrets.owner_user_id == "owner"
            )
            with isolated_job_home(
                self.secrets.lease_id,
                provider=self.config.type,
                allow_host_login=allow_host_login,
            ) as home:
                borrowed, renew = None, None
                if allow_host_login and self.config.type == "claude":
                    renew = self._use_host_claude_login(env, home)
                elif allow_host_login and self.config.type == "codex":
                    borrowed = self._use_host_codex_login(env, home)
                env.update(isolated_cli_env(home))
                try:
                    result = self._run(prompt, cwd, timeout, cancel, event_sink, env)
                    if renew and self._refused_sign_in(result) and (token := renew()):
                        env["CLAUDE_CODE_OAUTH_TOKEN"] = token
                        result = self._run(prompt, cwd, timeout, cancel, event_sink, env)
                    return result
                finally:
                    if borrowed:  # never saved on the host, which keeps the complete login
                        borrowed.unlink(missing_ok=True)
        return self._run(prompt, cwd, timeout, cancel, event_sink, env)

    def _use_host_claude_login(self, env, home):
        """Sign in to Claude with the worker's token, or on macOS with the login in the Keychain.

        For a login from the Keychain, return a function that gets another token after a refusal.
        """
        if any(env.get(key) for key in ("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")):
            return None
        host_env = {**env, "PWD": str(home)}  # still has the host's HOME

        def refresh():
            # Any request makes Claude Code renew an expired login.
            subprocess.run(
                [*(self.config.command or ["claude"]), "-p", "--model", "haiku", "--tools", "", "--", "Reply with OK."],
                cwd=home, env=host_env, timeout=REFRESH_S,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )

        def borrow(refused=None):
            token = keychain_claude_token(refresh, refused)
            if token:
                self.secrets.hide(token)
            return token

        own = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN")
        if own:
            self.secrets.hide(own)
        token = own or borrow()
        if not token:
            return None
        env["CLAUDE_CODE_OAUTH_TOKEN"] = token
        return None if own else lambda: borrow(token)

    def _refused_sign_in(self, result):
        """Tell whether the provider refused the login before the agent used a tool, so that nothing runs twice."""
        return (not result.ok and self.config.options.get("stream_json") and '"tool_use"' not in result.stdout
                and _AUTH_EXPIRED.search(result.stdout[-_TAIL_CHARS:]) is not None)

    def _use_host_codex_login(self, env, home):
        """Sign in to Codex when the host has no login file to copy. Return the file that must not be saved back."""
        if (home / ".codex" / "auth.json").exists():
            return None
        argv = self.config.command or ["codex"]
        program = host.resolve(argv[0], env.get("PATH"))
        token = program and codex_access_token([*program, *argv[1:]], home, env)
        if not token:
            return None
        self.secrets.hide(token)
        return write_codex_login(home, token)

    def _run(self, prompt, cwd, timeout, cancel, event_sink, env):
        start = time.monotonic()
        try:
            argv, text = self.invocation(prompt, env)
            proc = host.start(  # so that kill() reaches the agent's children too
                argv,
                cwd=cwd,
                env={**env, "PWD": str(cwd)},
                stdin=subprocess.DEVNULL if text is None else subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                encoding="utf-8",
                errors="replace",
            )
        except OSError as exc:
            return ProviderResult(ok=False, error=f"could not start: {exc}")

        emit = event_sink or current_sink.get()
        output = {"stdout": [], "stderr": []}

        secrets = self.secrets or TaskSecrets({}, known=credential_values(self.config.env))

        def drain(channel):
            events = channel == "stdout" and self.config.options.get("stream_json")
            with getattr(proc, channel) as pipe:
                for line in pipe:
                    # A message leaves the draft and becomes an event at once.
                    with secrets.draft.lock if events else contextlib.nullcontext():
                        if events and secrets.draft.add(line):
                            continue
                        line = secrets.clean(line)
                        output[channel].append(line)
                        if emit:
                            text = line.rstrip("\n")
                            if events:
                                for event in parse_line(text):
                                    emit(*event)
                            else:
                                emit(channel, text)

        readers = [threading.Thread(target=drain, args=(key,)) for key in output]
        for reader in readers:
            reader.start()
        if text is not None:
            def feed():
                with contextlib.suppress(OSError), proc.stdin.buffer as pipe:  # the CLI may exit without reading it
                    pipe.write(text.encode("utf-8", "replace"))

            threading.Thread(target=feed, daemon=True).start()
        error, timed_out = None, False
        while proc.poll() is None or any(r.is_alive() for r in readers):
            if cancel is not None and cancel.is_set():
                error = "cancelled"
            elif timeout is not None and time.monotonic() - start >= timeout:
                error, timed_out = f"timed out after {timeout:g}s", True
            if error:
                host.kill(proc)
                proc.wait()
                for reader in readers:
                    reader.join()
                break
            for reader in readers:
                reader.join(0.05)
            if proc.poll() is None and not any(r.is_alive() for r in readers):
                time.sleep(0.01)
        host.finish(proc)
        secrets.draft.text = ""  # a stopped run leaves its message unfinished
        stdout, stderr = ("".join(lines) for lines in output.values())

        ok = error is None and proc.returncode == 0
        quota, rate = (False, False) if ok else self.classify_failure(stdout, stderr)
        if not ok and error is None:
            _LOG.warning(
                "CLI provider exited %s\nstdout:\n%s\nstderr:\n%s",
                proc.returncode, stdout, stderr,
            )
            error = user_facing_cli_error(stdout, stderr, proc.returncode, secrets.language)
        return ProviderResult(
            ok=ok,
            exit_code=proc.returncode,
            stdout=stdout,
            stderr=stderr,
            quota_exceeded=quota,
            rate_limited=rate,
            duration_s=round(time.monotonic() - start, 3),
            error=error,
            timed_out=timed_out,
        )
