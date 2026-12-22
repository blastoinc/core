import importlib

from ..models import ProviderConfig
from .base import CodingProvider
from .claude import ClaudeProvider
from .codex import CodexProvider
from .command import CommandProvider
from .gemini import GeminiProvider
from .grok import GrokProvider
from .http import ModelServerProvider, OllamaProvider, OpenAICompatibleProvider, OpenRouterProvider, WorkersAIProvider


class ProviderRegistry:
    """Maps provider types to classes; also loads "module.path:ClassName" types."""

    def __init__(self) -> None:
        self._types: dict[str, type[CodingProvider]] = {
            "codex": CodexProvider,
            "claude": ClaudeProvider,
            "grok": GrokProvider,
            "command": CommandProvider,
            "gemini_cli": GeminiProvider,
            "openai_compatible": OpenAICompatibleProvider,
            "openrouter": OpenRouterProvider,
            "ollama": OllamaProvider,
            "workers_ai": WorkersAIProvider,
            "model_server": ModelServerProvider,
        }

    def register(self, type_name: str, cls: type[CodingProvider]) -> None:
        if not (isinstance(cls, type) and issubclass(cls, CodingProvider)):
            raise ValueError(f"{cls!r} is not a CodingProvider subclass")
        self._types[type_name] = cls

    def create(self, config: ProviderConfig) -> CodingProvider:
        if config.type not in self._types:
            self.register(config.type, self._load(config.type))
        return self._types[config.type](config)

    def _load(self, type_name: str) -> type[CodingProvider]:
        module, sep, name = type_name.partition(":")
        if not sep:
            known = ", ".join(sorted(self._types))
            raise ValueError(f"unknown provider type {type_name!r} (known: {known})")
        try:
            return getattr(importlib.import_module(module), name)
        except (ImportError, AttributeError) as exc:
            raise ValueError(f"cannot load provider {type_name!r}: {exc}") from exc
