"""Route coding tasks across agent CLIs and collect reviewable patches."""

__version__ = "0.2.4"
USER_AGENT = f"agent-foreman/{__version__}"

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
from .toolchains import ToolchainRegistry, discover_toolchains
from .workspaces import Workspace, WorkspaceManager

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
    "ToolchainRegistry",
    "Workspace",
    "WorkspaceManager",
    "discover_toolchains",
    "load_config",
    "load_tasks",
    "parse_tasks",
]
