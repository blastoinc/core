import json
import tomllib
from pathlib import Path

from .. import host
from .base import CodingProvider


class CodexProvider(CodingProvider):
    """Wraps `codex exec`."""

    told_time_limit = True
    api_key_vars = ("OPENAI_API_KEY", "CODEX_API_KEY")
    option_names = frozenset({"stream_json", "reasoning_effort", "service_tier", "sandbox"})
    stdin_prompt = ("--", "-")

    def build_command(self, prompt: str) -> list[str]:
        config, options = self.config, self.config.options
        cmd = [*(config.command or ["codex"]), "exec"]
        if options.get("stream_json"):
            cmd.append("--json")
        # `codex exec` is read-only by default, which could never produce a patch.
        sandbox = options.get("sandbox", "workspace-write")
        cmd += ["--sandbox", sandbox]
        # Headless exec cannot answer approval prompts for tests, installs or git.
        if sandbox != "read-only" and not any(
            arg == "approval_policy=never" or arg.startswith("approval_policy=")
            for arg in config.extra_args
        ):
            cmd += ["-c", 'approval_policy="never"']
        if not self.git_workspace and "--skip-git-repo-check" not in config.extra_args:
            cmd.append("--skip-git-repo-check")
        if config.model:
            cmd += ["--model", config.model]
        if effort := options.get("reasoning_effort"):
            cmd += ["-c", f"model_reasoning_effort={json.dumps(effort)}"]
        tier = options.get("service_tier")
        if not tier and options.get("speed_mode") in ("fast", "speed"):
            tier = "fast"
        if tier:
            cmd += ["-c", f"service_tier={json.dumps(tier)}"]
        return [*cmd, *config.extra_args, "--", prompt]

    def invocation(self, prompt, env):
        argv, text = super().invocation(prompt, env)
        if text is not None and not self._windows_sandbox_chosen(env):
            # The elevated sandbox needs an administrator to answer a prompt, and nobody is there to do it.
            argv[-len(self.stdin_prompt):-len(self.stdin_prompt)] = ["-c", 'windows.sandbox="unelevated"']
        return argv, text

    def _windows_sandbox_chosen(self, env):
        if any(arg.startswith("windows.sandbox") for arg in self.config.extra_args):
            return True
        home = env.get("CODEX_HOME") or Path(env.get("USERPROFILE") or Path.home()) / ".codex"
        try:
            settings = tomllib.loads((Path(home) / "config.toml").read_text(encoding="utf-8")).get("windows")
        except (OSError, ValueError):
            return False
        return isinstance(settings, dict) and "sandbox" in settings
