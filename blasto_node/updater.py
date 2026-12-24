"""Compare this installation with GitHub and optionally update it."""

import json
import os
import random
import re
import subprocess
import sys
import threading
import time
import tomllib
import urllib.request
from importlib.metadata import PackageNotFoundError, metadata
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote

from . import USER_AGENT, __version__
from .i18n import t

API = "https://api.github.com"
ROOT = Path(__file__).resolve().parents[1]  # the checkout, or site-packages
RESTART = 75  # returned by the ui command to be replaced by the updated version


def repository():
    for package in ("blasto-node", "agent-foreman"):
        try:
            urls = metadata(package).get_all("Project-URL", [])
            url = next(u.split(", ", 1)[1] for u in urls if u.startswith("Repository, "))
            break
        except (PackageNotFoundError, StopIteration):
            continue
    else:
        url = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["urls"]["Repository"]
    return url.removeprefix("https://github.com/")


def fetch(repo, path):
    request = urllib.request.Request(f"{API}/repos/{repo}/{path}")
    request.add_header("User-Agent", USER_AGENT)
    token = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN")
    if token and API.startswith("https://"):
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    if path.startswith("contents/"):
        request.add_header("Accept", "application/vnd.github.raw+json")
    with urllib.request.urlopen(request, timeout=15) as response:
        return response.read().decode()


def pip_command(repo, ref):
    return [sys.executable, "-m", "pip", "install", "--upgrade", f"git+https://github.com/{repo}.git@{ref}"]


def update(repo=None, ref="main", *, check=False, dry_run=False):
    repo = repo or repository()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or not re.fullmatch(r"[\w./-]+", ref):
        raise ValueError("invalid repository or ref")

    sha = json.loads(fetch(repo, "commits/" + quote(ref, safe="")))["sha"]
    version = tomllib.loads(fetch(repo, "contents/pyproject.toml?ref=" + sha))["project"]["version"]
    status = "same version" if version == __version__ else "different version"
    print(f"Installed {__version__}, remote {version} ({sha[:12]}, {status})")
    cmd = pip_command(repo, ref)
    if not check:
        if dry_run:
            print(" ".join(cmd))
        else:
            subprocess.run(cmd, check=True)


def parse_version(text):
    """Comparable parts of a plain release version like v1.2.3, else None."""
    match = re.fullmatch(r"v?(\d+(?:\.\d+){0,3})", text, re.ASCII)
    if not match:
        return None
    parts = [int(part) for part in match[1].split(".")]
    return parts + [0] * (4 - len(parts))


def latest_release():
    """Compare the running version with the latest GitHub release. Returns (report, tag)."""
    report = dict(current_version=__version__, latest_version=None, update_available=False, release_url=None)
    tag = None
    try:
        repo = repository()
        tag = json.loads(fetch(repo, "releases/latest"))["tag_name"]
        current, latest = parse_version(__version__), parse_version(tag)
        report.update(
            latest_version=tag.removeprefix("v"),
            update_available=bool(current and latest and latest > current),
            release_url=f"https://github.com/{repo}/releases/tag/{quote(tag, safe='')}",
        )
    except HTTPError as exc:
        exc.close()
        if exc.code == 404:
            report["message"] = t("no_releases")
        else:
            report["error"] = t("release_error") + f" (HTTP {exc.code})"
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        report["error"] = t("release_error")
    return report, tag


def restart():
    """Replace this process, keeping its PID, arguments and working directory."""
    sys.stdout.flush()
    sys.stderr.flush()
    os.execv(sys.executable, [sys.executable, *sys.orig_argv[1:]])


class SelfUpdater:
    """Updates the installation behind a running dashboard, then asks it to restart."""

    def __init__(self, path, on_installed):
        self.path = path  # carries the outcome across the restart
        self.on_installed = on_installed
        self.lock = threading.Lock()
        self.cached = None
        self.expires = 0
        self.state = {"state": "idle", "message": ""}
        if path.exists():
            path.unlink()
            self.state = {"state": "succeeded", "message": "now_running", "version": __version__}

    @property
    def method(self):
        return "git" if (ROOT / ".git").exists() else "pip"

    def check(self, refresh=False, lang="en"):
        if refresh or time.monotonic() >= self.expires:
            self.cached = latest_release()
            # Jitter keeps dashboards that started together from checking GitHub together.
            self.expires = time.monotonic() + (60 if "error" in self.cached[0] else 3600) * random.uniform(1, 1.25)
        report = self.cached[0] | {"method": self.method}
        if report.get("message"):
            report["message"] = t("no_releases", lang)
        if report.get("error"):
            report["error"] = report["error"].replace(t("release_error"), t("release_error", lang), 1)
        return report

    def status(self, lang="en"):
        state = self.state
        message = t(state["message"], lang, version=state.get("version")) if state["message"] else ""
        return {"state": state["state"], "message": message, "current_version": __version__}

    def start(self):
        """Begin updating. Returns False if one is running or there is nothing newer."""
        available = self.check(refresh=True)["update_available"]
        tag = self.cached[1]
        with self.lock:
            if not available or self.state["state"] in ("running", "restarting"):
                return False
            self.state = {"state": "running", "message": "installing", "version": tag}
        threading.Thread(target=self.install, args=(tag,), daemon=True).start()
        return True

    def install(self, tag):
        try:
            if self.method == "git":
                cmd = ["git", "-C", str(ROOT), "pull", "--ff-only"]
            else:
                cmd = pip_command(repository(), tag)
            # Output goes to the server log only. It may name private remotes.
            subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, timeout=600,
                           env=os.environ | {"GIT_TERMINAL_PROMPT": "0"})
            if self.method == "git":
                # Pulls only update source; install any newly declared dependencies too.
                subprocess.run([sys.executable, "-m", "pip", "install", str(ROOT)], check=True,
                               stdin=subprocess.DEVNULL, timeout=600)
            # Load the new code in a fresh process before giving up the working one.
            probe = "import blasto_node.cli; print(blasto_node.__version__)"
            version = subprocess.run([sys.executable, "-c", probe], cwd=ROOT, check=True, timeout=60,
                                     stdout=subprocess.PIPE, text=True).stdout.strip()
            if version == __version__:
                self.state = {"state": "failed", "message": "unchanged", "version": version}
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(version)
        except (OSError, ValueError, subprocess.SubprocessError):
            self.state = {"state": "failed", "message": "update_failed"}
            return
        self.state = {"state": "restarting", "message": "installed", "version": version}
        self.on_installed()
