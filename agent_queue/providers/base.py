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

from ..models import ProviderConfig, ProviderResult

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


def classify_failure(stdout: str, stderr: str) -> tuple[bool, bool]:
    """Return (quota_exceeded, rate_limited) for the output of a failed run."""
    text = f"{stdout[-_TAIL_CHARS:]}\n{stderr[-_TAIL_CHARS:]}"
    quota = bool(_QUOTA.search(text))
    return quota, not quota and bool(_RATE.search(text))


class CodingProvider(ABC):
    """Runs one coding agent CLI. Subclasses usually only define build_command()."""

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

    def run(
        self,
        prompt: str,
        cwd: str | Path,
        timeout: float | None = None,
        cancel: threading.Event | None = None,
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

        error = None
        while True:
            try:
                stdout, stderr = proc.communicate(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                if cancel is not None and cancel.is_set():
                    error = "cancelled"
                elif timeout is not None and time.monotonic() - start >= timeout:
                    error = f"timed out after {timeout:g}s"
                if error:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    stdout, stderr = proc.communicate()
                    break

        ok = error is None and proc.returncode == 0
        quota, rate = (False, False) if ok else classify_failure(stdout, stderr)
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
