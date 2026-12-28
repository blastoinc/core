"""Publish a fleet patch from an isolated clone."""

import os
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlencode

from . import host
from .i18n import t
from .models import check_repo
from .providers.base import execution_env
from .runner import GitError, _git

API = "https://api.github.com"
ORIGIN = "https://github.com"
# Blasto Vibe adds file contents, other repositories and earlier messages to a request for the agent only. See
# ai/attachments.mjs and blasto/chat.blasto there. Everything from the first of them on stays out of GitHub.
AGENT_ONLY = re.compile(r"\n\n(?:\[(?:Attached files|More repositories of this session): "
                        r"|\[Contents of the attached files\]\n|This continues an earlier session\. )")
MAX_SUMMARY, MAX_REQUEST, MAX_FILES = 6000, 3000, 50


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


def git_env(root):
    """Return an environment for git that reads the token from CORE_GIT_TOKEN, never from a URL or file."""
    askpass = root / "askpass"
    askpass.write_text("""#!/bin/sh
case "$1" in
  Username*) echo x-access-token ;;
  Password*) printf '%s\\n' "${CORE_GIT_TOKEN:-$FOREMAN_GIT_TOKEN}" ;;
  *) exit 1 ;;
esac
""", newline="\n")
    askpass.chmod(0o700)
    # Ignore URL rewrites, credential helpers, hooks and tracing from the host.
    env = {k: v for k, v in execution_env(os.environ).items()
           if not k.startswith("GIT_") and k not in ("GH_TOKEN", "GITHUB_TOKEN")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0",
               GIT_ASKPASS=str(askpass), LC_ALL="C")
    if host.WINDOWS:
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="core.longpaths", GIT_CONFIG_VALUE_0="true")
    return env


def sync_clone(path, repo, token):
    """Create or refresh a clone of a GitHub repository. Its HEAD follows the default branch.

    This always contacts GitHub, so a job cannot use an earlier clone that its own token cannot read.
    """
    check_repo(repo)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        env = git_env(Path(tmp)) | {"CORE_GIT_TOKEN": token or ""}

        def git(*args):
            try:
                result = subprocess.run(["git", *args], cwd=path, env=env, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=600)
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise GitError(f"git {args[0]} failed: {type(exc).__name__}") from None
            if result.returncode:
                raise GitError(f"git {args[0]} failed (exit {result.returncode})")
            return result.stdout.decode()

        git("init", "--quiet")
        if host.WINDOWS:  # for the git commands of agents in worktrees of this clone
            git("config", "core.longpaths", "true")
            git("config", "core.autocrlf", "false")
        git("config", "remote.origin.url", f"{ORIGIN}/{repo}.git")
        # Local branches too, so that a ref such as main is as fresh as origin/main.
        git("fetch", "--quiet", "--prune", "--update-head-ok", "origin",
            "+refs/heads/*:refs/remotes/origin/*", "+refs/heads/*:refs/heads/*")
        head = re.match(r"ref: (refs/heads/\S+)\tHEAD", git("ls-remote", "--symref", "origin", "HEAD"))
        if head:
            git("symbolic-ref", "HEAD", head[1])
    os.utime(path)  # the worker removes clones that go unused


def publish(checkout, repo, sha, patch, task_id, title, token, root):
    env = git_env(root)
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
    stem = "blasto/" + re.sub(r"[^a-zA-Z0-9_-]", "-", task_id[:24])
    git("checkout", "-B", stem, sha)
    git("apply", "--index", "-", data=patch)
    marker = f"Blasto-Task: {task_id}"
    git("config", "user.name", "Blasto")
    git("config", "user.email", "blastoinc@users.noreply.github.com")
    git("commit", "-m", title, "-m", marker)
    env["CORE_GIT_TOKEN"] = token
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
    raise PublishError("No available Blasto branch")


def clip(text, limit):
    """Shorten text for GitHub. Keep its code blocks closed and do not notify the people it names."""
    text = text.strip()
    if len(text) > limit:
        text = text[:limit].rstrip() + "…"
    text = re.sub(r"(?<![\w`])@(?=\w)", "@\u200b", text)
    return text + "\n```" if text.count("```") % 2 else text


def pr_body(job, record, events, numstat, credentials):
    """Describe a task's PR: the agent's own summary, the request, the changed files and the task."""
    lang = credentials.language
    # Only agents with structured output report a final message. The runner's own events carry no data.
    said = [e["summary"] for e in events
            if e["type"] in ("message", "result") and e["provider"] == record.provider and e["data"]]
    # The request of an intake job is a customer's report.
    request = "" if job.get("intake_id") else AGENT_ONLY.split(job["prompt"], maxsplit=1)[0]
    parts = []
    if said and (summary := clip(credentials.clean(said[-1]), MAX_SUMMARY)):
        parts += ["## " + t("pr_summary", lang), summary]
    if request := clip(credentials.clean(request), MAX_REQUEST):
        parts += ["## " + t("pr_request", lang), "\n".join("> " + line for line in request.splitlines())]
    rows = [row.split("\t", 2) for row in numstat.decode(errors="replace").split("\0") if row]
    files = []
    for added, removed, name in rows[:MAX_FILES]:
        size = t("pr_binary", lang) if added == "-" else f"+{added} -{removed}"
        files.append("- `" + re.sub(r"[`\x00-\x1f]", " ", name) + f"` ({size})")
    if len(rows) > MAX_FILES:
        files.append("- " + t("pr_more_files", lang, count=len(rows) - MAX_FILES))
    parts += ["## " + t("pr_files", lang, count=len(rows)), "\n".join(files), "---"]
    agent = ", ".join(filter(None, (record.provider, record.model)))
    parts.append(t("pr_task", lang, id=job["id"]) + (" · " + t("pr_agent", lang, agent=agent) if agent else ""))
    return "\n\n".join(parts)


def open_pr(runner, task, sha, patch, token, request_json, body):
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
            "title": title, "body": body, "head": branch,
            "base": runner.config.coordinator.base_branch, "draft": False,
        })
    return {"branch": branch, "pr_url": check_pr_url(pr["html_url"])}
