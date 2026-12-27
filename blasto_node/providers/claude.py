from .base import CodingProvider


class ClaudeProvider(CodingProvider):
    """Wraps `claude -p`."""

    api_key_vars = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")
    option_names = frozenset({"stream_json", "effort", "permission_mode"})
    stdin_prompt = ()

    def build_command(self, prompt: str) -> list[str]:
        config, options = self.config, self.config.options
        cmd = [*(config.command or ["claude"]), "-p"]
        if options.get("stream_json"):
            cmd += ["--output-format", "stream-json", "--verbose"]
        # Headless print mode cannot answer approval prompts, so tools and shell must run unattended.
        cmd += ["--permission-mode", options.get("permission_mode", "bypassPermissions")]
        if config.model:
            cmd += ["--model", config.model]
        if effort := options.get("effort"):
            cmd += ["--effort", effort]
        return [*cmd, *config.extra_args, "--", prompt]
