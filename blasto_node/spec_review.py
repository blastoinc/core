"""Daily BlastoSpec review task.

A Core scheduled task runs this once a day. It compares each configured
repository checkout with its BlastoSpec and opens a pull request with a drift
report when something is missing. It never merges.

The repository setting is blastospec.enforcement.json, key scheduled_review:
off, warn or required. The default is warn. Environment variable
BLASTOSPEC_SCHEDULED_REVIEW overrides the file on GitHub, Bitbucket and Origin.

Configuration, BLASTOSPEC_REVIEW_REPOS, is a JSON list:
[{"path": "/checkouts/vibe", "repo": "blastoinc/vibe", "provider": "github"}]
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

PROMPT = (
    "Compare this repository's code with its BlastoSpec files. BlastoSpec files "
    "use the .blastospec extension, and older .json spec files still count. "
    "List every API route, CLI command and screen in the code that the spec does "
    "not list, and every endpoint this repo calls that the service serving it "
    "does not list. If anything drifted, update the BlastoSpec and open a pull "
    "request. Do not merge."
)


def enabled(root):
    level = "warn"
    path = Path(root) / "blastospec.enforcement.json"
    if path.exists():
        try:
            level = json.loads(path.read_text()).get("scheduled_review", "warn")
        except ValueError:
            level = "warn"
    return (os.environ.get("BLASTOSPEC_SCHEDULED_REVIEW", "").strip().lower() or level) != "off"


def review(repos=None, dry_run=False):
    repos = repos if repos is not None else json.loads(os.environ.get("BLASTOSPEC_REVIEW_REPOS", "[]"))
    results = []
    for item in repos:
        root = Path(item["path"])
        if not enabled(root):
            results.append({"repo": item.get("repo"), "status": "off"})
            continue
        script = root / "scripts" / "blastospec_review.py"
        if not script.exists():
            results.append({"repo": item.get("repo"), "status": "missing_script"})
            continue
        cmd = [sys.executable, str(script), "--root", str(root)]
        if item.get("repo"):
            cmd += ["--repo", item["repo"]]
        if item.get("provider"):
            cmd += ["--provider", item["provider"]]
        if dry_run:
            cmd.append("--dry-run")
        done = subprocess.run(cmd, text=True, capture_output=True, timeout=300)
        results.append({"repo": item.get("repo"), "status": "reviewed" if done.returncode == 0 else "failed",
                        "output": (done.stdout + done.stderr)[-4000:]})
    return results


def schedule_input(project="default"):
    """Daily Core schedule that asks a worker to review the specs."""
    return {"name": "Daily BlastoSpec review", "project": project,
            "task": {"prompt": PROMPT}, "trigger": {"kind": "daily", "time": "06:00", "timezone": "UTC"}}


def maybe_daily(state_dir, now=None):
    """Run the daily review once per UTC day from the Core scheduler tick.

    Does nothing unless BLASTOSPEC_REVIEW_REPOS lists repository checkouts.
    Runs in the background so the scheduler tick is never blocked.
    """
    import datetime
    import threading
    if not os.environ.get("BLASTOSPEC_REVIEW_REPOS", "").strip():
        return False
    today = datetime.datetime.fromtimestamp(now or time.time(), datetime.timezone.utc).date().isoformat()
    marker = Path(state_dir) / "blastospec-review.day"
    try:
        if marker.read_text().strip() == today:
            return False
    except OSError:
        pass
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(today + "\n")
    threading.Thread(target=review, daemon=True).start()
    return True


if __name__ == "__main__":
    print(json.dumps(review(dry_run="--dry-run" in sys.argv), indent=2))
