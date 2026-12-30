from .command import CommandProvider


class GrokProvider(CommandProvider):
    """Grok or any OpenAI-compatible CLI, configured through a command template."""

    told_time_limit = True
    default_command = ["grok", "-p", "{prompt}"]

    def build_command(self, prompt: str) -> list[str]:
        cmd = super().build_command(prompt)
        if self.config.model and not self.uses_model:
            cmd += ["--model", self.config.model]
        return cmd
