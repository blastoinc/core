"""Route coding tasks across agent CLIs and collect reviewable patches."""

from .daemon import Daemon
from .models import (
    JobRecord,
    ProviderConfig,
    ProviderResult,
    QueueConfig,
    RouteRule,
    Task,
    load_config,
    load_tasks,
    parse_tasks,
)
from .providers import CodingProvider, ProviderRegistry
from .router import TaskRouter
from .runner import QueueRunner

__version__ = "0.1.0"

__all__ = [
    "CodingProvider",
    "Daemon",
    "JobRecord",
    "ProviderConfig",
    "ProviderRegistry",
    "ProviderResult",
    "QueueConfig",
    "QueueRunner",
    "RouteRule",
    "Task",
    "TaskRouter",
    "load_config",
    "load_tasks",
    "parse_tasks",
]
