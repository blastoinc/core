"""Publish a fleet patch from an isolated clone."""

import os
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlencode

from .models import check_repo
from .providers.base import execution_env
from .runner import _git

API = "https://api.github.com"
ORIGIN = "https://github.com"


class PublishError(Exception):
    pass


def check_pr_url(url):
    if not re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9][0-9]*", url, re.ASCII):
        raise ValueError("invalid GitHub PR URL")
    return url


def github_repo(checkout):
    origin = _git(checkout, "remote", "get-url", "origin").decode().strip().removesuffix(".git")
    match = re.fullmatch(r"(?:(?:https?|ssh|git)://)?(?:[^/@]+@)?github\.com[:/]([\w.-]+/[\w.-]+)", origin)
    return match[1] if match else None


def publish(checkout, repo, sha, patch, task_id, title, token, root):
    askpass = root / "askpass"
    askpass.write_text("""#!/bin/sh
case "$1" in
  Username*) echo x-access-token ;;
  Password*) printf '%s\\n' "$FOREMAN_GIT_TOKEN" ;;
  *) exit 1 ;;
esac
""")
    askpass.chmod(0o700)
    # Ignore URL rewrites, credential helpers, hooks and tracing from the host.
    env = {k: v for k, v in execution_env(os.environ).items()
           if not k.startswith("GIT_") and k not in ("GH_TOKEN", "GITHUB_TOKEN")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0",
               GIT_ASKPASS=str(askpass), LC_ALL="C")
    tree = root / "tree"

    def git(*args, data=None):
        result = subprocess.run(["git", *args], cwd=root if args[0] == "clone" else tree,
                                env=env, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=90)
        if result.returncode:
            raise PublishError(f"git {args[0]} failed (exit {result.returncode})")
        return result.stdout.decode().strip()

    git("clone", "--no-checkout", "--no-hardlinks", str(checkout), str(tree))
    git("remote", "set-url", "origin", f"{ORIGIN}/{repo}.git")
    stem = "foreman/" + re.sub(r"[^a-zA-Z0-9_-]", "-", task_id[:24])
    git("checkout", "-B", stem, sha)
    git("apply", "--index", "-", data=patch)
    marker = f"Foreman-Task: {task_id}"
    git("config", "user.name", "Agent Foreman")
    git("config", "user.email", "agent-foreman@users.noreply.github.com")
    git("commit", "-m", title, "-m", marker)
    env["FOREMAN_GIT_TOKEN"] = token
    for n in range(1, 101):
        branch = stem if n == 1 else f"{stem}-{n}"
        ref = "refs/heads/" + branch
        if git("ls-remote", "--heads", "origin", ref):
            git("fetch", "--no-tags", "origin", ref)
            # Reuse only an identical task commit. Never replace a remote tip.
            fmt = "--format=%P%n%T%n%B"
            if git("log", "-1", fmt, "FETCH_HEAD") == git("log", "-1", fmt, "HEAD"):
                return branch
            continue
        if branch != stem:
            git("branch", "-m", branch)
        git("push", f"--force-with-lease={ref}:", "origin", f"{ref}:{ref}")
        return branch
    raise PublishError("No available Foreman branch")


def open_pr(runner, task, sha, patch, token, request_json):
    repo = task.repo or github_repo(runner.repo)
    check_repo(repo)
    title = task.prompt.strip().splitlines()[0].strip()[:200]
    with tempfile.TemporaryDirectory() as tmp:
        branch = publish(runner.repo, repo, sha, patch, task.id, title, token, Path(tmp))
    url = f"{API}/repos/{repo}/pulls"
    query = urlencode({"head": repo.split("/")[0] + ":" + branch, "state": "open"})
    pulls = request_json(url + "?" + query, token)
    if pulls:
        pr = pulls[0]
    else:
        pr = request_json(url, token, {
            "title": title, "body": f"Agent Foreman task {task.id}", "head": branch,
            "base": runner.config.coordinator.base_branch, "draft": False,
        })
    return {"branch": branch, "pr_url": check_pr_url(pr["html_url"])}
