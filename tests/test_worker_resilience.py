"""Worker transport resilience for gateway blocks, oversized streams and checkpoints."""

import json
import shutil
import tempfile
import threading
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from blasto_node.cli import build_parser
from blasto_node.fleet import (
    COMPLETE_PAYLOAD_LIMIT,
    HARD_COMPLETE_LIMIT,
    WORKER_PAYLOAD_LIMIT,
    Worker,
    bound_complete_payload,
    bound_worker_payload,
    payload_size,
    retry_wait,
)
from blasto_node.i18n import t


def http_error(code, body, url="https://example.org/api/nodes/n/heartbeat"):
    raw = body if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode()
    return HTTPError(url, code, "error", {}, BytesIO(raw))


class WorkerResilienceTests(unittest.TestCase):
    def worker(self):
        args = build_parser().parse_args([
            "worker", "--control-plane", "https://example.org", "--token", "node-token",
            "--node-id", "n", "--execute",
        ])
        worker = Worker(args)
        self.addCleanup(lambda: worker.pool and worker.pool.shutdown())
        return worker

    def primed(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(root, ignore_errors=True))
        worker = self.worker()
        worker.version = 1
        worker.capabilities = {}
        worker.quota = {}
        worker.report = lambda runner: {}
        worker.args.execute = False
        worker.runner = SimpleNamespace(
            repo=str(root),
            config=SimpleNamespace(max_jobs=1),
            router=SimpleNamespace(metrics=lambda: {}),
            state=SimpleNamespace(root=root),
        )
        return worker, root

    def test_safety_blocked_is_retried_without_exiting(self):
        worker = self.worker()
        calls = {"n": 0}

        def tick():
            calls["n"] += 1
            if calls["n"] == 1:
                raise http_error(403, {"ok": False, "api_version": "v1", "code": "safety_blocked",
                                       "error": "blocked", "category": "S5"})
            raise SystemExit("continued")

        worker.tick = tick
        with patch("blasto_node.fleet.time.sleep"), self.assertRaises(SystemExit):
            worker.run()
        self.assertEqual(2, calls["n"])
        self.assertEqual(1, worker.transport_failures)

    def test_auth_failures_still_stop_the_worker(self):
        for code, body in ((401, {"error": "unauthorized"}),
                           (403, {"error": "forbidden"}),
                           (403, {"code": "safety_attestation_required"})):
            worker = self.worker()
            worker.tick = lambda code=code, body=body: (_ for _ in ()).throw(http_error(code, body))
            with self.assertRaises(ValueError) as caught:
                worker.run()
            self.assertEqual(t("server_node_rejected"), str(caught.exception))

    def test_api_retries_safety_blocked_and_503(self):
        worker = self.worker()
        attempts = {"n": 0}

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise http_error(403, {"code": "safety_blocked"})
            if attempts["n"] == 2:
                raise http_error(503, {"error": "unavailable"})
            return {"ok": True, "ttl": 90}

        with patch("blasto_node.fleet.request_json", side_effect=fake), patch("blasto_node.fleet.time.sleep"):
            self.assertEqual({"ok": True, "ttl": 90}, worker.api("nodes/n/heartbeat", {"lease_ids": []}))
        self.assertEqual(3, attempts["n"])

    def test_api_does_not_retry_real_token_rejection(self):
        worker = self.worker()
        attempts = {"n": 0}

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            attempts["n"] += 1
            raise http_error(403, {"error": "forbidden"})

        with patch("blasto_node.fleet.request_json", side_effect=fake), patch("blasto_node.fleet.time.sleep"):
            with self.assertRaises(HTTPError) as caught:
                worker.api("nodes/n/heartbeat", {})
        self.assertEqual(403, caught.exception.code)
        self.assertEqual(1, attempts["n"])

    def test_oversized_stream_events_are_trimmed(self):
        huge = "x" * 50_000
        events = [{"timestamp": "t", "type": "stdout", "task_id": "job", "provider": "codex",
                   "summary": huge, "data": {"text": huge}} for _ in range(80)]
        payload = bound_worker_payload({"lease_ids": ["lease"], "streams": {"lease": events}})
        self.assertLessEqual(payload_size(payload), WORKER_PAYLOAD_LIMIT)
        kept = payload["streams"]["lease"]
        self.assertLessEqual(len(kept), 40)
        self.assertTrue(kept)
        self.assertLessEqual(len(kept[-1]["summary"]), 2_000 + len("...[truncated]"))
        complete = bound_complete_payload({
            "status": "review", "lease_id": "lease", "patch": "diff --git a/a b/a\n",
            "report": "r" * 80_000, "events": events, "provider": "codex",
        })
        self.assertLessEqual(payload_size(complete), COMPLETE_PAYLOAD_LIMIT)
        self.assertEqual("review", complete["status"])
        self.assertIn("diff --git", complete["patch"])
        heartbeat_events = bound_worker_payload({"events": events})["events"]
        self.assertEqual(heartbeat_events, complete["events"])

    def test_complete_keeps_the_full_patch_and_serialized_limit(self):
        patch = "diff --git a/file b/file\n" + ("+x\n" * 200_000)
        complete = bound_complete_payload({
            "status": "review", "lease_id": "lease", "patch": patch,
            "events": [{"summary": "done", "type": "result"}], "provider": "codex",
        })
        self.assertEqual(patch, complete["patch"])
        self.assertTrue(complete["patch"].startswith("diff --git"))
        self.assertLessEqual(payload_size(complete), HARD_COMPLETE_LIMIT)
        huge = "diff --git a/file b/file\n" + ("+y\n" * 800_000)
        blocked = bound_complete_payload({
            "status": "review", "lease_id": "lease", "patch": huge, "provider": "codex",
        })
        self.assertEqual("", blocked["patch"])
        self.assertEqual("blocked", blocked["status"])
        self.assertIn("transport limit", blocked["error"])
        self.assertLessEqual(payload_size(blocked), HARD_COMPLETE_LIMIT)

    def test_retry_wait_caps_before_overflow(self):
        delay = retry_wait(1025, base=5.0, cap=30)
        self.assertGreaterEqual(delay, 30)
        self.assertLessEqual(delay, 30 * 1.25)

    def test_api_leaves_http_errors_readable(self):
        worker = self.worker()

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            raise http_error(429, {"error": "rate limited"}, url)

        with patch("blasto_node.fleet.request_json", side_effect=fake), patch("blasto_node.fleet.time.sleep"):
            with self.assertRaises(HTTPError) as caught:
                worker.api("nodes/ai-chat", {"lease_id": "lease"})
        with caught.exception as exc:
            body = exc.read(8192).decode()
        self.assertIn("rate limited", body)

    def test_heartbeat_and_complete_retry_503_with_trimmed_payload(self):
        worker, root = self.primed()
        events_dir = root / "job"
        events_dir.mkdir()
        huge = "y" * 40_000
        (events_dir / "events.jsonl").write_text("".join(
            json.dumps({"timestamp": "t", "type": "stdout", "summary": huge, "data": {"chunk": huge}}) + "\n"
            for _ in range(20)
        ))
        future = Future()
        future.set_result({
            "status": "review",
            "patch": "diff --git a/file b/file\n",
            "events": [{"summary": huge, "data": {"chunk": huge}} for _ in range(20)],
            "report": "done",
        })
        worker.sessions["lease"] = ({"id": "job", "task_id": "job", "prompt": "fix", "git_ref": "abc"}, worker.runner)
        worker.active["lease"] = (future, events_dir, threading.Event())
        sent = []

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            sent.append((url, data))
            if url.endswith("/heartbeat") or url.endswith("/complete"):
                if sum(1 for item, _ in sent if item == url) == 1:
                    raise http_error(503, {"error": "unavailable"}, url)
            if url.endswith("/heartbeat"):
                return {"ok": True, "ttl": 120, "lease_ids": ["lease"], "config_version": 1,
                        "paused": False, "draining": False}
            if "checkpoints" in url:
                return {"ok": True}
            if url.endswith("/complete"):
                return {"ok": True}
            return {"ok": True}

        with patch("blasto_node.fleet.request_json", side_effect=fake), \
                patch("blasto_node.fleet.time.sleep"), \
                patch("blasto_node.fleet.worker_metrics", return_value={"disk_free_pct": 50}):
            worker.tick()
            self.assertNotIn("lease", worker.active)
            self.assertIn("lease", worker.pending_completes)
            worker.pending_completes["lease"]["next_at"] = 0
            worker.tick()
        heartbeats = [data for url, data in sent if url.endswith("/heartbeat")]
        completes = [data for url, data in sent if url.endswith("/complete")]
        self.assertGreaterEqual(len(heartbeats), 2)
        self.assertGreaterEqual(len(completes), 2)
        for body in heartbeats:
            self.assertLessEqual(payload_size(body), WORKER_PAYLOAD_LIMIT)
            if body["lease_ids"]:  # the second tick delivers the result before its heartbeat
                self.assertTrue(body["streams"]["lease"])
        for body in completes:
            self.assertLessEqual(payload_size(body), COMPLETE_PAYLOAD_LIMIT)
            self.assertEqual("review", body["status"])
            self.assertIn("diff --git", body["patch"])
        self.assertNotIn("lease", worker.active)
        self.assertNotIn("lease", worker.pending_completes)

    def test_checkpoint_failures_do_not_starve_heartbeats(self):
        worker, root = self.primed()
        events_dir = root / "job"
        events_dir.mkdir()
        (events_dir / "events.jsonl").write_text("")
        pending = Future()
        worker.sessions["lease"] = ({"id": "job", "task_id": "job", "prompt": "fix", "git_ref": "abc"}, worker.runner)
        worker.active["lease"] = (pending, events_dir, threading.Event())
        stamps = []

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            if url.endswith("/heartbeat"):
                stamps.append(("heartbeat", time.monotonic()))
                return {"ok": True, "ttl": 120, "lease_ids": ["lease"], "config_version": 1,
                        "paused": False, "draining": False}
            if "checkpoints" in url:
                stamps.append(("checkpoint", time.monotonic()))
                raise http_error(503, {"error": "unavailable"}, url)
            return {"task": None}

        started = time.monotonic()
        with patch("blasto_node.fleet.request_json", side_effect=fake), \
                patch("blasto_node.fleet.time.sleep"), \
                patch("blasto_node.fleet.worker_metrics", return_value={"disk_free_pct": 50}):
            worker.tick()
            worker.tick()
        elapsed = time.monotonic() - started
        heartbeats = [stamp for kind, stamp in stamps if kind == "heartbeat"]
        self.assertEqual(2, len(heartbeats))
        self.assertLess(elapsed, 2.0)
        self.assertLess(heartbeats[1] - heartbeats[0], 2.0)
        self.assertIn("lease", worker.active)

    def test_failed_complete_does_not_block_new_job_claims(self):
        worker, root = self.primed()
        worker.args.execute = True
        worker.pool = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(lambda: worker.pool.shutdown())
        events_dir = root / "job"
        events_dir.mkdir()
        (events_dir / "events.jsonl").write_text("")
        future = Future()
        future.set_result({"status": "review", "patch": "diff --git a/file b/file\n", "report": "done"})
        worker.sessions["lease"] = ({"id": "job", "task_id": "job", "prompt": "fix", "git_ref": "abc"}, worker.runner)
        worker.active["lease"] = (future, events_dir, threading.Event())
        claims = []

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            if url.endswith("/heartbeat"):
                leases = ["lease"] if "lease" in worker.pending_completes or "lease" in worker.active else []
                if "next" in worker.active:
                    leases.append("next")
                return {"ok": True, "ttl": 120, "lease_ids": leases or ["lease"], "config_version": 1,
                        "paused": False, "draining": False}
            if "checkpoints" in url:
                return {"ok": True}
            if url.endswith("/complete"):
                raise http_error(503, {"error": "unavailable"}, url)
            if url.endswith("/claim"):
                claims.append(data)
                return {"task": {"id": "next", "task_id": "next", "prompt": "more", "kind": "code"},
                        "lease_id": "next"}
            return {"ok": True}

        worker.job_runner = lambda job: worker.runner
        worker.runner.state = SimpleNamespace(
            root=root,
            job_dir=lambda job_id: events_dir,
        )
        worker.runner.has_git = lambda: False
        worker.runner.resolve_ref = lambda: "abc"
        worker.execute = lambda job, runner, cancel: {"status": "review"}
        with patch("blasto_node.fleet.request_json", side_effect=fake), \
                patch("blasto_node.fleet.time.sleep"), \
                patch("blasto_node.fleet.worker_metrics", return_value={"disk_free_pct": 50}), \
                patch("blasto_node.fleet.StateStore", return_value=SimpleNamespace(
                    root=root, job_dir=lambda job_id: events_dir)):
            worker.tick()
        self.assertNotIn("lease", worker.active)
        self.assertIn("lease", worker.pending_completes)
        self.assertEqual(1, len(claims))
        self.assertIn("next", worker.active)

    def test_rejected_complete_shrinks_payload_and_keeps_polling(self):
        worker, root = self.primed()
        events_dir = root / "job"
        events_dir.mkdir()
        (events_dir / "events.jsonl").write_text("")
        future = Future()
        future.set_result({"status": "review", "patch": "diff --git a/file b/file\n" + ("+x\n" * 20), "report": "done"})
        worker.sessions["lease"] = ({"id": "job", "task_id": "job", "prompt": "fix", "git_ref": "abc"}, worker.runner)
        worker.active["lease"] = (future, events_dir, threading.Event())
        completes = []

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            if url.endswith("/heartbeat"):
                return {"ok": True, "ttl": 120, "lease_ids": ["lease"], "config_version": 1,
                        "paused": False, "draining": False}
            if "checkpoints" in url:
                return {"ok": True}
            if url.endswith("/complete"):
                completes.append(data)
                if len(completes) == 1:
                    raise http_error(400, {"error": "invalid_request"}, url)
                return {"ok": True}
            return {"task": None}

        with patch("blasto_node.fleet.request_json", side_effect=fake), \
                patch("blasto_node.fleet.time.sleep"), \
                patch("blasto_node.fleet.worker_metrics", return_value={"disk_free_pct": 50}):
            worker.tick()
            worker.tick()
        self.assertEqual(2, len(completes))
        self.assertEqual("blocked", completes[1]["status"])
        self.assertEqual("", completes[1]["patch"])
        self.assertNotIn("lease", worker.pending_completes)

    def finished(self, **result):
        worker, root = self.primed()
        (root / "events.jsonl").write_text("")
        future = Future()
        future.set_result(dict(status="review", patch="diff --git a/file b/file\n", report="done", **result))
        worker.sessions["lease"] = ({"id": "job", "task_id": "job", "prompt": "fix", "git_ref": "abc"}, worker.runner)
        worker.active["lease"] = (future, root, threading.Event())
        return worker

    def ticks(self, worker, count, complete, leases=("lease",), heartbeat=None):
        """Run ticks against a fake Core and return the paths and bodies it received."""
        sent = []

        def fake(url, token, data=None, method=None, timeout=15, speed_mode=None):
            sent.append((url.rsplit("/", 1)[1], data))
            if url.endswith("/heartbeat"):
                if heartbeat:
                    heartbeat(url)
                return {"ok": True, "ttl": 120, "lease_ids": list(leases), "config_version": 1,
                        "paused": False, "draining": False}
            if url.endswith("/complete"):
                complete(url)
            return {"ok": True}

        with patch("blasto_node.fleet.request_json", side_effect=fake), patch("blasto_node.fleet.time.sleep"), \
                patch("blasto_node.fleet.worker_metrics", return_value={"disk_free_pct": 50}):
            for _ in range(count):
                for pending in worker.pending_completes.values():
                    pending["next_at"] = 0
                try:
                    worker.tick()
                except HTTPError:
                    pass
        return sent

    def test_a_result_is_delivered_before_and_without_a_working_heartbeat(self):
        def down(url):
            raise http_error(503, {"error": "unavailable"}, url)

        worker = self.finished()
        sent = self.ticks(worker, 1, lambda url: None, heartbeat=down)
        paths = [path for path, _ in sent]
        self.assertLess(paths.index("complete"), paths.index("heartbeat"))
        self.assertEqual((worker.active, worker.pending_completes), ({}, {}))

    def test_a_result_outlasts_a_long_outage_while_core_lists_the_lease(self):
        def down(url):
            raise http_error(503, {"error": "unavailable"}, url)

        worker = self.finished()
        self.ticks(worker, 30, down)
        self.assertIn("lease", worker.pending_completes)
        sent = self.ticks(worker, 1, lambda url: None)
        self.assertEqual([body["patch"] for path, body in sent if path == "complete"], ["diff --git a/file b/file\n"])
        self.assertEqual(worker.pending_completes, {})

    def test_a_result_is_still_offered_after_the_lease_expired_and_a_409_ends_it(self):
        def down(url):
            raise http_error(503, {"error": "unavailable"}, url)

        def moved_on(url):
            raise http_error(409, {"error": "conflict"}, url)

        worker = self.finished()
        self.ticks(worker, 2, down, leases=())
        self.assertIn("lease", worker.pending_completes)
        self.ticks(worker, 1, moved_on, leases=())
        self.assertEqual(worker.pending_completes, {})

        worker = self.finished()
        self.ticks(worker, 1, down, leases=())
        worker.pending_completes["lease"]["lost_at"] -= 901
        self.ticks(worker, 1, down, leases=())
        self.assertEqual(worker.pending_completes, {})

    def test_an_older_core_with_a_license_problem_keeps_the_full_result(self):
        def unpaid(url):
            raise http_error(402, {"code": "LICENSE_UNAVAILABLE"}, url)

        worker = self.finished()
        self.ticks(worker, 20, unpaid)
        payload = worker.pending_completes["lease"]["payload"]
        self.assertEqual((payload["status"], payload["patch"]), ("review", "diff --git a/file b/file\n"))

    def test_a_refused_result_is_dropped_only_after_a_smaller_one_was_refused_too(self):
        def refused(url):
            raise http_error(400, {"error": "invalid"}, url)

        worker = self.finished()
        sent = self.ticks(worker, 12, refused)
        self.assertEqual(sum(path == "complete" for path, _ in sent), 9)
        self.assertEqual(worker.pending_completes, {})

    def test_core_errors_during_setup_wait_instead_of_blocking_the_task(self):
        worker = self.worker()
        cancel = SimpleNamespace(wait=lambda seconds: False)
        answers = [http_error(503, {}), OSError(), http_error(429, {}), {"env": {}}]

        def call():
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        self.assertEqual(worker.patient(call, cancel), {"env": {}})
        for error, stop in ((http_error(403, {"error": "forbidden"}), False), (http_error(503, {}), True)):
            answers[:] = [error]
            with self.assertRaises(HTTPError):
                worker.patient(call, SimpleNamespace(wait=lambda seconds, stop=stop: stop))

    def test_a_failed_run_reports_its_cause_without_private_text(self):
        worker, root = self.primed()
        for error, reason in ((http_error(404, {"error": "private"}), "HTTP 404"), (KeyError("private"), "KeyError")):
            worker._execute = Mock(side_effect=error)
            with self.assertLogs(level="WARNING") as logs:
                result = worker.execute({"id": "job"}, worker.runner, threading.Event())
            self.assertEqual(result, {"status": "blocked", "error": t("worker_run_failed", reason=reason)})
            self.assertNotIn("private", str(logs.output) + result["error"])


if __name__ == "__main__":
    unittest.main()
