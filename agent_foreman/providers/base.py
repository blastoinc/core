"""Provider interface and the shared subprocess runner."""

import os
import re
import shutil
import signal
import subprocess
import threading
import time
from abc import ABC, abstractmethod
from pathlib import Path
from typing import ClassVar

from ..events import current_sink, parse_line
from ..models import ProviderConfig, ProviderResult

PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")
_PRIVATE_ENV = ("FOREMAN_API_TOKEN", "FOREMAN_NODE_TOKEN", "GITHUB_CLIENT_SECRET", "CLOUDFLARE_API_TOKEN")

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


def classify_failure(stdout: str, stderr: str) -> tuple[bool, bool]:
    """Return (quota_exceeded, rate_limited) for the output of a failed run."""
    text = f"{stdout[-_TAIL_CHARS:]}\n{stderr[-_TAIL_CHARS:]}"
    quota = bool(_QUOTA.search(text))
    return quota, not quota and bool(_RATE.search(text))


class CodingProvider(ABC):
    """Runs one coding agent CLI. Subclasses usually only define build_command()."""

    control_token_env = "AGENT_FOREMAN_TOKEN"
    api_key_vars: ClassVar[tuple[str, ...]] = ()  # removed when included_only is set
    option_names: ClassVar[frozenset[str] | None] = None  # None accepts any option

    def __init__(self, config: ProviderConfig) -> None:
        self.config = config
        if self.option_names is not None and (unknown := config.options.keys() - self.option_names):
            raise ValueError(
                f"provider {config.name}: unknown options: {', '.join(sorted(unknown))}"
            )

    @abstractmethod
    def build_command(self, prompt: str) -> list[str]:
        """Return the argv that runs prompt in the current directory."""

    def build_env(self) -> dict[str, str]:
        config = self.config
        env = {**os.environ, **config.env}
        for key in (self.control_token_env, *_PRIVATE_ENV):
            env.pop(key, None)

        # CLIs disagree on proxy variable case, so export both. Explicit config wins.
        sources = [config.env, os.environ] if config.proxy_passthrough else [config.env]
        for name in PROXY_VARS:
            keys = (name, name.lower())
            value = next((src[k] for src in sources for k in keys if k in src), None)
            for key in keys:
                env.pop(key, None)
                if value is not None:
                    env[key] = value

        if config.included_only:
            for key in self.api_key_vars:
                env.pop(key, None)
        return env

    def check_available(self) -> bool:
        return shutil.which(self.build_command("")[0], path=self.build_env().get("PATH")) is not None

    def run_task(self, kind, prompt, cwd, **kwargs):
        return self.run(prompt, cwd, **kwargs)

    classify_failure = staticmethod(classify_failure)

    def run(
        self,
        prompt: str,
        cwd: str | Path,
        timeout: float | None = None,
        cancel: threading.Event | None = None,
        event_sink=None,
    ) -> ProviderResult:
        start = time.monotonic()
        try:
            proc = subprocess.Popen(
                self.build_command(prompt),
                cwd=cwd,
                env={**self.build_env(), "PWD": str(cwd)},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                encoding="utf-8",
                errors="replace",
                start_new_session=True,  # lets us kill the agent's children too
            )
        except OSError as exc:
            return ProviderResult(ok=False, error=f"could not start: {exc}")

        emit = event_sink or current_sink.get()
        output = {"stdout": [], "stderr": []}

        secrets = [v for k, v in os.environ.items() if v and (
            k.endswith("_API_KEY") or k in self.api_key_vars or k in _PRIVATE_ENV
        )]

        def drain(channel):
            with getattr(proc, channel) as pipe:
                for line in pipe:
                    for secret in secrets:
                        line = line.replace(secret, "[redacted]")
                    output[channel].append(line)
                    if emit:
                        text = line.rstrip("\n")
                        if channel == "stdout" and self.config.options.get("stream_json"):
                            for event in parse_line(text):
                                emit(*event)
                        else:
                            emit(channel, text)

        readers = [threading.Thread(target=drain, args=(key,)) for key in output]
        for reader in readers:
            reader.start()
        error = None
        while proc.poll() is None or any(r.is_alive() for r in readers):
            if cancel is not None and cancel.is_set():
                error = "cancelled"
            elif timeout is not None and time.monotonic() - start >= timeout:
                error = f"timed out after {timeout:g}s"
            if error:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
                for reader in readers:
                    reader.join()
                break
            for reader in readers:
                reader.join(0.05)
            if proc.poll() is None and not any(r.is_alive() for r in readers):
                time.sleep(0.01)
        stdout, stderr = ("".join(lines) for lines in output.values())

        ok = error is None and proc.returncode == 0
        quota, rate = (False, False) if ok else self.classify_failure(stdout, stderr)
        if not ok and error is None:
            detail = (stderr.strip() or stdout.strip())[-500:]
            error = f"exit code {proc.returncode}" + (f": {detail}" if detail else "")
        return ProviderResult(
            ok=ok,
            exit_code=proc.returncode,
            stdout=stdout,
            stderr=stderr,
            quota_exceeded=quota,
            rate_limited=rate,
            duration_s=round(time.monotonic() - start, 3),
            error=error,
        )
