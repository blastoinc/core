"""Route coding tasks across agent CLIs and collect reviewable patches."""

__version__ = "0.2.5"
USER_AGENT = f"blasto-node/{__version__}"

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
from .presets import SPEED_MODES, canonical_model, migrate_config, speed_mode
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
    "SPEED_MODES",
    "Task",
    "TaskRouter",
    "ToolchainRegistry",
    "Workspace",
    "WorkspaceManager",
    "canonical_model",
    "discover_toolchains",
    "load_config",
    "load_tasks",
    "migrate_config",
    "parse_tasks",
    "speed_mode",
]
