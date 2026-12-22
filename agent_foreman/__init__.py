"""Route coding tasks across agent CLIs and collect reviewable patches."""

from .daemon import Daemon
from .models import (
    CoordinatorConfig,
    JobRecord,
    Project,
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

__version__ = "0.2.2"

__all__ = [
    "CodingProvider",
    "CoordinatorConfig",
    "Daemon",
    "JobRecord",
    "Project",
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
