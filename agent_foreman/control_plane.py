"""Optional execution-worker sync. Network delays stay off provider threads."""

import json
import logging
import os
import threading
import time
import urllib.request
from contextlib import contextmanager
from socket import gethostname
from urllib.parse import urlsplit

from . import USER_AGENT
from .connections import redact
from .events import event_sink
from .human import answer, append, now
from .sources import digest
from .ui import artifacts, control, snapshot


def fetch_node_secrets(api, job):
    """Resolve credentials against the claim, never a worker-supplied project."""
    lease = {"task_id": job["id"], "lease_id": job["lease_id"]}
    return api("nodes/secrets", lease)["env"]


class ControlPlane:
    def __init__(self, runner):
        self.runner = runner
        config = runner.config.control_plane
        self.url = config["url"].rstrip("/") + "/api/sync/heartbeat"
        parts = urlsplit(self.url)
        if parts.scheme != "https" and not (
            parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError("control plane requires HTTPS")
        self.project = config["project"]
        self.token_env = config.get("token_env", "AGENT_FOREMAN_TOKEN")
        self.worker = config.get("worker") or digest(f"{gethostname()}:{runner.state.root}")[:16]
        self.offsets = {}
        self.ack = []
        self.retry_at = self.failures = 0

    def batch(self):
        events, offsets = [], {}
        state = snapshot(self.runner)
        for job in state["jobs"]:
            directory = self.runner.state.job_dir(job["task_id"])
            job.update(artifacts(directory, limit=32000))
            for key in ("patch_path", "report_path"):
                job.pop(key, None)
            path = directory / "events.jsonl"
            if path.exists():
                with path.open("rb") as log:
                    key = (job["task_id"], os.fstat(log.fileno()).st_ino)
                    log.seek(self.offsets.get(key, 0))
                    while len(events) < 100 and (line := log.readline()).endswith(b"\n"):
                        events.append(json.loads(line))
                        offsets[key] = log.tell()
        secrets = self.runner.local_secrets()
        return dict(project=self.project, worker=self.worker, heartbeat=now(),
                    state=secrets.clean(state), events=redact(events, secrets.values), ack=self.ack), offsets

    def sync(self):
        if time.monotonic() < self.retry_at:
            return False
        try:
            payload, offsets = self.batch()
            req = urllib.request.Request(self.url, json.dumps(payload).encode(),
                                         {"Content-Type": "application/json", "User-Agent": USER_AGENT})
            if token := os.getenv(self.token_env):
                req.add_unredirected_header("Authorization", f"Bearer {token}")
            with urllib.request.urlopen(req, timeout=5) as response:
                result = json.load(response)
            self.ack = []
            for item in result.get("answers", []):
                job = self.runner.state.load(item["task_id"])
                if job and job.status == "needs_human" and (
                    not item.get("asked_at") or item["asked_at"] == job.human_question["asked_at"]
                ):
                    answer(self.runner.state, item["task_id"], item["answer"])
                if "id" in item:
                    self.ack.append(item["id"])
            for item in result.get("appends", []):
                task_id = item["task_id"]
                try:
                    append(self.runner.state, task_id, item["text"], item["id"])
                except ValueError as exc:  # it started before the text arrived; show that
                    directory = self.runner.state.job_dir(task_id)
                    if directory.is_dir():
                        event_sink(directory, task_id, None, self.runner.local_secrets().values)(
                            "error", f"Instructions not added, {exc}: {item['text']}"
                        )
                self.ack.append(item["id"])
            for command in result.get("commands", []):
                control(self.runner, command["action"], command.get("max_jobs"))
                if "id" in command:
                    self.ack.append(command["id"])
            for item in result.get("tasks", []):
                try:
                    self.runner.state.control(item["task_id"], item["action"])
                except ValueError as exc:  # e.g. it finished first, or this is a redelivery
                    logging.warning("Ignored task command: %s", exc)
                if "id" in item:
                    self.ack.append(item["id"])
            self.offsets.update(offsets)
            self.failures = 0
            return True
        except Exception:  # malformed responses and transport errors must never stop workers
            logging.warning("Control plane sync failed, backing off")
            self.failures += 1
            self.retry_at = time.monotonic() + min(300, 2 ** min(self.failures, 9))
            return False


@contextmanager
def syncing(runner):
    if not runner.config.control_plane:
        yield
        return
    client = ControlPlane(runner)
    stop = threading.Event()

    def loop():
        while not stop.wait(1):
            client.sync()

    client.sync()
    thread = threading.Thread(target=loop, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=6)
        if not thread.is_alive():
            client.sync()


def remote_worker():
    """Explicit, foreground control of a single operator-selected session."""
    import argparse
    from urllib.parse import urlencode
    from .fleet import request_json
    from .remote_worker import Display
    from .secrets_vault import unseal

    parser = argparse.ArgumentParser(description="Blasto remote display")
    parser.add_argument("url")
    parser.add_argument("session")
    parser.add_argument("--worker", default="default")
    parser.add_argument("--workspace", default="default")
    parser.add_argument("--desktop", action="store_true", help="Allow control of the local desktop")
    args = parser.parse_args()
    parts = urlsplit(args.url)
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1")):
        parser.error("HTTPS required")
    if not args.session.replace("-", "").isalnum():
        parser.error("Invalid session")
    base = args.url.rstrip("/") + "/api/remote-sessions/" + args.session
    token = os.environ["FOREMAN_API_TOKEN"]

    def call(route="", body=None):
        url = base + route + "?" + urlencode({"workspace": args.workspace})
        return request_json(url, token, body, "GET" if body is None else "POST")

    display = Display(args.desktop)
    try:
        while True:
            start = time.monotonic()
            session = call()["session"]
            if session["worker"] != args.worker:
                parser.error("Session assigned to a different worker")
            display.select(session)
            if session.get("display_pending"):
                for command in call("/pending", {"worker": args.worker, "display_only": True})["commands"]:
                    if command["type"] == "fill":
                        if command["expires_at"] > time.time() * 1000:
                            values = unseal(os.environ["BLASTO_WORKER_KEY"], command["sealed"], args.session)
                            display.fill(command, values)
                    elif command["type"] != "webauthn":
                        display.input(command)
            if windows := display.changed_windows():
                call("/windows", windows)
            call("/frame", display.frame(session))
            time.sleep(max(0, 1 / session["fps"] - (time.monotonic() - start)))
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        if getattr(exc, "code", None) != 404:
            raise SystemExit("Remote display stopped. Check permissions, session and worker configuration.") from None
    finally:
        display.close()


if __name__ == "__main__":
    remote_worker()
