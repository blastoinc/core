import re
from typing import ClassVar

from ..models import ProviderConfig
from .base import CodingProvider


class CommandProvider(CodingProvider):
    """Runs a CLI template containing {prompt} and optionally {model} and {speed_mode}."""

    option_names = frozenset()
    default_command: ClassVar[list[str] | None] = None

    def __init__(self, config: ProviderConfig) -> None:
        super().__init__(config)
        self.template = config.command or self.default_command or []
        if not any("{prompt}" in arg for arg in self.template):
            raise ValueError(f"provider {config.name}: command must contain '{{prompt}}'")
        if self.uses_model and not config.model:
            raise ValueError(f"provider {config.name}: command uses '{{model}}' but no model is set")

    @property
    def uses_model(self) -> bool:
        return any("{model}" in arg for arg in self.template)

    def build_command(self, prompt: str) -> list[str]:
        # One pass, so placeholders inside the prompt itself stay untouched.
        values = {"{prompt}": prompt, "{model}": self.config.model or "",
                  "{speed_mode}": self.config.options.get("speed_mode", "standard")}
        cmd = [re.sub(r"\{(?:prompt|model|speed_mode)\}", lambda m: values[m[0]], a) for a in self.template]
        return [*cmd, *self.config.extra_args]
