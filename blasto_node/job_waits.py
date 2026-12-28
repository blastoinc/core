"""Reads that wait for a job to change. The Worker has the same limits in jobWait in cloudflare/blasto/fleet.blasto."""

import json
import re
import threading
import time
from collections import Counter

from .sources import digest

LONGEST_S, PER_PERSON, TOTAL = 25, 20, 200
UNFINISHED = ("waiting", "running", "paused", "needs_human")
LOOK_S = 0.1


def revised(job):
    """Add the revision, a short text that changes with anything else in the answer."""
    # Every heartbeat renews the lease. That alone is not news for a reader.
    seen = {key: value for key, value in job.items() if key != "lease_expires_at"}
    return dict(job, revision=digest(json.dumps(seen, sort_keys=True))[:20])


def wait_seconds(wait, after, revision, status, mine, total):
    """Return how long a reader waits, or 0 to answer at once."""
    if (not re.fullmatch("[0-9]{1,2}", wait) or not 1 <= int(wait) <= LONGEST_S or not after or after != revision
            or status not in UNFINISHED or mine >= PER_PERSON or total >= TOTAL):
        return 0
    return int(wait)


def _stamp(path):
    try:
        info = path.stat()
    except OSError:
        return None
    return info.st_mtime_ns, info.st_size, info.st_ino


class JobWaits:
    """Every change of a job replaces a file, also when another process made it, so a waiting read looks at those.

    That takes no lock, and the state is read once per change for all readers together.
    """

    def __init__(self, store, partial):
        self.store = store
        self.partial = partial  # Fleet.partial, which only changes together with the state file
        self.held = Counter()
        self._lock = threading.Lock()
        self._read = None, {}

    def _files(self, project, task_id):
        files = [self.store.root / "fleet.json"]
        if project == "default":
            directory = self.store.job_dir(task_id)
            files += [directory / name for name in ("job.json", "events.jsonl", "change.patch", "report.md", "tasks.json")]
        return [_stamp(path) for path in files]

    def _job(self, version, project, task_id):
        """Describe a job in the fleet state, so a change of another job is no reason to read this one again."""
        with self._lock:
            if self._read[0] != version:
                try:
                    self._read = version, json.loads((self.store.root / "fleet.json").read_text())
                except FileNotFoundError:
                    self._read = version, {}
            state = self._read[1]
        job = state.get("queues", {"default": state.get("jobs", {})}).get(project, {}).get(task_id, {})
        review = state.get("reviews", {}).get(project, {}).get(task_id)
        return json.dumps([state.get("config_version"), dict(job, **self.partial(job), lease_expires_at=None), review])

    def answer(self, params, task_id, person, read):
        """`read` checks access and answers. It runs before the wait and again for every later answer."""
        def current():
            answer = read()
            return revised(answer) if isinstance(answer, dict) else answer

        after, wait, project = params.get("after"), params.get("wait"), params.get("project") or "default"
        if not after or not wait:
            return current()
        # Look before the first read, so a change right after it is not missed.
        files, job = self._files(project, task_id), None
        answer = current()
        if not isinstance(answer, dict):
            return answer
        with self._lock:
            seconds = wait_seconds(wait, after, answer["revision"], answer.get("status"),
                                   self.held[person], sum(self.held.values()))
            if not seconds:
                return answer
            self.held[person] += 1
        try:
            deadline = time.monotonic() + seconds
            while isinstance(answer, dict) and answer["revision"] == after and time.monotonic() < deadline:
                time.sleep(max(0, min(LOOK_S, deadline - time.monotonic())))
                now = self._files(project, task_id)
                before, files = (files, job), now
                if now[0] != before[0][0]:
                    job = self._job(now[0], project, task_id)
                if (now[1:], job) != (before[0][1:], before[1]) or time.monotonic() >= deadline:
                    answer = current()
            return answer
        finally:
            with self._lock:
                self.held[person] -= 1
                self.held += Counter()  # forget people without a wait
                if not self.held:
                    self._read = None, {}
