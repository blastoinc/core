"""Inspect the package version at a GitHub ref and optionally reinstall."""

import json
import os
import re
import subprocess
import sys
import tomllib
import urllib.request
from importlib.metadata import PackageNotFoundError, metadata
from pathlib import Path
from urllib.parse import quote

from . import USER_AGENT, __version__

API = "https://api.github.com"


def repository():
    try:
        urls = metadata("agent-foreman").get_all("Project-URL", [])
        url = next(u.split(", ", 1)[1] for u in urls if u.startswith("Repository, "))
    except (PackageNotFoundError, StopIteration):
        path = Path(__file__).resolve().parents[1] / "pyproject.toml"
        url = tomllib.loads(path.read_text())["project"]["urls"]["Repository"]
    return url.removeprefix("https://github.com/")


def update(repo=None, ref="main", *, check=False, dry_run=False):
    repo = repo or repository()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or not re.fullmatch(r"[\w./-]+", ref):
        raise ValueError("invalid repository or ref")

    def get(path):
        request = urllib.request.Request(f"{API}/repos/{repo}/{path}")
        request.add_header("User-Agent", USER_AGENT)
        token = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN")
        if token and API.startswith("https://"):
            request.add_unredirected_header("Authorization", f"Bearer {token}")
        if path.startswith("contents/"):
            request.add_header("Accept", "application/vnd.github.raw+json")
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.read().decode()

    sha = json.loads(get("commits/" + quote(ref, safe="")))["sha"]
    version = tomllib.loads(get("contents/pyproject.toml?ref=" + sha))["project"]["version"]
    status = "same version" if version == __version__ else "different version"
    print(f"Installed {__version__}, remote {version} ({sha[:12]}, {status})")
    cmd = [sys.executable, "-m", "pip", "install", "--upgrade", f"git+https://github.com/{repo}.git@{ref}"]
    if not check:
        if dry_run:
            print(" ".join(cmd))
        else:
            subprocess.run(cmd, check=True)
