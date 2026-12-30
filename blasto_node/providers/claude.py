import subprocess

from .. import host
from .base import CodingProvider

_LIVE_TEXT = "--include-partial-messages"


class ClaudeProvider(CodingProvider):
    """Wraps `claude -p`."""

    told_time_limit = True
    api_key_vars = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")
    option_names = frozenset({"stream_json", "effort", "permission_mode"})
    stdin_prompt = ()

    def build_command(self, prompt: str) -> list[str]:
        config, options = self.config, self.config.options
        cmd = [*(config.command or ["claude"]), "-p"]
        if options.get("stream_json"):
            cmd += ["--output-format", "stream-json", "--verbose"]
            if self.secrets and self.secrets.live_text and self._knows_live_text():
                cmd.append(_LIVE_TEXT)
        # Headless print mode cannot answer approval prompts, so tools and shell must run unattended.
        cmd += ["--permission-mode", options.get("permission_mode", "bypassPermissions")]
        if config.model:
            cmd += ["--model", config.model]
        if effort := options.get("effort"):
            cmd += ["--effort", effort]
        return [*cmd, *config.extra_args, "--", prompt]

    def _knows_live_text(self):
        """Older versions stop at an unknown option, so look for it in the help first."""
        if self.config.command:  # may not be Claude Code itself, and might start working when asked for help
            return False
        env = self.build_env()
        try:
            return _LIVE_TEXT in subprocess.run(
                [*(host.resolve("claude", env["PATH"]) or ["claude"]), "--help"], env=env, timeout=10,
                stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", errors="replace",
            ).stdout
        except (OSError, subprocess.SubprocessError):
            return False
