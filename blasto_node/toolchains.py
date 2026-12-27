"""Runtime profiles shared with the Cloudflare scheduler."""

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

from . import host
from .models import _check_name

_NODE_VERSION = re.compile(r"v?(\d+)")
_PATH_CACHE = {}
_NODE22_DIRS = (
    "/home/box/node22/bin",
    "/usr/local/node22/bin",
    "/opt/node22/bin",
    "/opt/homebrew/opt/node@22/bin",
    "/usr/local/opt/node@22/bin",
)


class ToolchainRegistry:
    def __init__(self):
        self.profiles = {}
        for profile in json.loads(Path(__file__).with_suffix(".json").read_text()):
            self.register(profile)

    def register(self, profile):
        _check_name("toolchain", profile["id"])
        for key in ("label", "default_image"):
            if not isinstance(profile[key], str) or not profile[key]:
                raise ValueError(key)
        for key in ("binaries", "version_cmd", "capabilities"):
            values = profile[key]
            if not isinstance(values, list) or not all(isinstance(v, str) and v for v in values):
                raise ValueError(key)
        if not profile["binaries"] or not profile["version_cmd"]:
            raise ValueError("missing toolchain commands")
        self.profiles[profile["id"]] = profile

    def fallback_image(self, required):
        for profile in self.profiles.values():
            if required and set(required) <= {profile["id"], *profile["capabilities"]}:
                return profile["default_image"]


registry = ToolchainRegistry()


def _home_dirs():
    homes = []
    if home := os.environ.get("HOME"):
        homes.append(Path(home))
    try:
        import pwd
        homes.append(Path(pwd.getpwuid(os.getuid()).pw_dir))
    except (ImportError, KeyError, AttributeError):
        pass
    seen = []
    for home in homes:
        if home not in seen:
            seen.append(home)
    return seen


def _candidate_node_dirs(path):
    # On Windows these would be folders that any local user can create.
    dirs = [] if host.WINDOWS else [Path(item) for item in _NODE22_DIRS]
    for home in _home_dirs():
        dirs.extend((
            home / "node22" / "bin",
            home / ".local" / "node22" / "bin",
            home / ".volta" / "bin",
        ))
        nvm = home / ".nvm" / "versions" / "node"
        if nvm.is_dir():
            dirs.extend(sorted(nvm.glob("*/bin"), reverse=True))
        fnm = home / ".local" / "share" / "fnm" / "node-versions"
        if fnm.is_dir():
            dirs.extend(sorted(fnm.glob("*/installation/bin"), reverse=True))
    for entry in (path or "").split(os.pathsep):
        if entry:
            dirs.append(Path(entry))
    unique = []
    for directory in dirs:
        text = str(directory)
        if text not in unique:
            unique.append(text)
    return unique


def _node_major(directory):
    node = Path(directory) / ("node.exe" if host.WINDOWS else "node")
    if not node.is_file():
        return None
    try:
        output = subprocess.check_output([str(node), "--version"], stderr=subprocess.STDOUT,
                                         timeout=2, text=True, errors="replace")
    except (OSError, subprocess.SubprocessError):
        return None
    match = _NODE_VERSION.match(output.strip())
    return int(match.group(1)) if match else None


def prefer_runtime_path(path=None, home=None):
    """Put the newest installed Node, preferring 22 or later, at the front of PATH."""
    current = os.environ.get("PATH", "") if path is None else path
    cache_key = (current, home or os.environ.get("HOME", ""))
    if cache_key in _PATH_CACHE:
        return _PATH_CACHE[cache_key]
    best_dir, best_score = None, (-1, -1)
    search = _candidate_node_dirs(current)
    if home:
        search = [str(Path(home) / "node22" / "bin"), *search]
    for directory in search:
        major = _node_major(directory)
        if major is None:
            continue
        score = (1 if major >= 22 else 0, major)
        if score > best_score:
            best_dir, best_score = directory, score
    result = current
    if best_dir:
        parts = [best_dir, *[item for item in current.split(os.pathsep) if item and item != best_dir]]
        result = os.pathsep.join(parts)
    _PATH_CACHE[cache_key] = result
    return result


def _find(binary, path):
    """Return the path of a program. Python for Windows installs python.exe and no python3."""
    names = (binary, "python") if host.WINDOWS and binary == "python3" else (binary,)
    return next(filter(None, (shutil.which(name, path=path) for name in names)), None)


def discover_toolchains(workspace_slots=1, active_workspaces=0, profiles=registry):
    versions = {}
    path = prefer_runtime_path()
    env = dict(os.environ, PATH=path)
    for name, profile in profiles.profiles.items():
        if all(_find(binary, path) for binary in profile["binaries"]):
            try:
                program, *options = profile["version_cmd"]
                output = subprocess.check_output([_find(program, path) or program, *options], stderr=subprocess.STDOUT,
                                                 timeout=5, text=True, errors="replace", env=env)
                if output.strip():
                    versions[name] = output.strip().splitlines()[0]
            except (OSError, subprocess.SubprocessError):
                continue
    return dict(toolchains=list(versions), toolchain_versions=versions,
                workspace_slots=workspace_slots, active_workspaces=active_workspaces)


def advertisement(data):
    result = {}
    if "toolchains" in data:
        if not isinstance(data["toolchains"], list):
            raise ValueError()
        for name in data["toolchains"]:
            _check_name("toolchain", name)
        result["toolchains"] = data["toolchains"]
    if "toolchain_versions" in data:
        versions = data["toolchain_versions"]
        if not isinstance(versions, dict) or not all(isinstance(v, str) for v in versions.values()):
            raise ValueError()
        result["toolchain_versions"] = versions
    for key in ("workspace_slots", "active_workspaces"):
        if key in data:
            if type(data[key]) != int or data[key] < 0:
                raise ValueError()
            result[key] = data[key]
    return result


def matches(worker, required_toolchains):
    available = set(worker.get("toolchains", []))
    available.update(worker.get("capabilities", {}).get("toolchains", {}))
    return (not worker.get("revoked") and worker.get("status", "online") == "online"
            and worker.get("active_workspaces", 0) < worker.get("workspace_slots", worker.get("max_concurrency", 1))
            and set(required_toolchains) <= available)
