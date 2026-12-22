"""Runtime profiles shared with the Cloudflare scheduler."""

import json
import shutil
import subprocess
from pathlib import Path

from .models import _check_name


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


def discover_toolchains(workspace_slots=1, active_workspaces=0, profiles=registry):
    versions = {}
    for name, profile in profiles.profiles.items():
        if all(shutil.which(binary) for binary in profile["binaries"]):
            try:
                output = subprocess.check_output(profile["version_cmd"], stderr=subprocess.STDOUT,
                                                 timeout=5, text=True, errors="replace")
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
