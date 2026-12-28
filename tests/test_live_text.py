import json
import os
import shutil
import sys
import time
from unittest import TestCase, skipIf
from unittest.mock import patch

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.cli import build_parser
from blasto_node.connections import SecretStore
from blasto_node.events import Draft
from blasto_node.fleet import WORKER_PAYLOAD_LIMIT, Worker, bound_partials, bound_worker_payload, payload_size, request_json
from blasto_node.providers.base import TaskSecrets
from blasto_node.ui import server


def piece(event, **fields):
    return json.dumps({"type": "stream_event", "event": event, "parent_tool_use_id": None, **fields})


def text(value, **fields):
    return piece({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": value}}, **fields)


def message(value, **fields):
    return json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": value}]}, **fields})


START = piece({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})

# Stands in for Claude Code. It waits for a file before every step, so a test can look in between.
CLI = """#!%s
import json, pathlib, sys, time
here = pathlib.Path(__file__).parent
if "--help" in sys.argv:
    sys.exit(print("--verbose " + ("--include-partial-messages" if (here / "new").exists() else "")))
live = "--include-partial-messages" in sys.argv
if live and not (here / "new").exists():
    sys.exit("error: unknown option '--include-partial-messages'")
(here / "args").write_text(json.dumps(sys.argv))
for number, lines in enumerate(json.loads((here / "steps").read_text())):
    while not (here / str(number)).exists():
        time.sleep(0.01)
    for line in lines:
        if live or '"stream_event"' not in line:
            print(line, flush=True)
""" % sys.executable


class DraftTests(TestCase):
    def draft(self, *lines):
        draft = Draft()
        return [draft.add(line) for line in lines], draft.text

    def test_pieces_of_a_message(self):
        self.assertEqual(self.draft(piece({"type": "message_start", "message": {}}), START, text("Hel"), text("lo ")),
                         ([True] * 4, "Hello "))
        self.assertEqual(self.draft(text("Hello"), message("Hello")), ([True, False], ""))
        self.assertEqual(self.draft(text("One"), START, text("Two")), ([True] * 3, "Two"))

    def test_other_lines(self):
        tool = {"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": "{"}}
        thought = {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "hm"}}
        for line in (piece(tool), piece(thought), piece({"type": "message_stop"}), piece(None), text(5), text(None),
                     text("sub", parent_tool_use_id="t1")):
            with self.subTest(line):
                self.assertEqual(self.draft(text("a "), line), ([True, True], "a "))
        for line in ("plain", '"stream_event"', '["stream_event"]', "{", '{"type":"result","result":"\\"assistant\\""}',
                     message("from a subagent", parent_tool_use_id="t1")):
            with self.subTest(line):
                self.assertEqual(self.draft(text("a "), line), ([True, False], "a "))


class SecretTests(TestCase):
    def written(self, value, env=None, limit=20000):
        """Return everything a reader sees while the value arrives one character at a time."""
        secrets = TaskSecrets(env or {})
        return [secrets.progress(value[:n], limit) for n in range(len(value) + 1)]

    def test_a_secret_split_across_pieces_never_shows(self):
        cases = {
            "known": ("The key is hunter2hunter2 and works. ", {"API_KEY": "hunter2hunter2"}, "hunt"),
            "several words": ("Say correct horse battery staple now. ", {"PASS": "correct horse battery staple"}, "correct"),
            "several lines": ("Key:\nfirst line\nsecond line\nthird done. ", {"PEM": "first line\nsecond line\nthird"}, "first"),
            "pattern": ("Use sk-live-abcdefgh for it. ", {}, "sk-"),
            "field": ("Set password: opensesame there. ", {}, "opens"),
            "quoted": ('Set password = "open sesame please" there. ', {}, "open"),
            "private key": ("-----BEGIN RSA PRIVATE KEY-----\nMIIabc def\nghi\n-----END RSA PRIVATE KEY----- ok. ", {}, "MII"),
        }
        for name, (value, env, start) in cases.items():
            with self.subTest(name):
                seen = self.written(value, env)
                self.assertFalse([part for part in seen if start in part])
                self.assertIn("[REDACTED]", seen[-1])

    def test_the_unfinished_word_waits(self):
        self.assertEqual(self.written("Hi there you"), ["", "", ""] + ["Hi"] * 6 + ["Hi there"] * 4)

    def test_a_long_message_keeps_its_end(self):
        secrets = TaskSecrets({})
        self.assertEqual(secrets.progress("one two three four ", 10), "three four")
        self.assertEqual(secrets.progress("one two three four ", 12), "three four")
        self.assertEqual(len(secrets.progress("x" * 30 + " ", 10)), 10)


class PayloadTests(TestCase):
    def test_unfinished_messages_leave_room_for_events(self):
        for count, char in ((1, "x"), (1, "ñ"), (1, "語"), (8, "語")):
            with self.subTest(count=count, char=char):
                bounded = bound_partials({str(n): char * 19000 + "end" for n in range(count)})
                self.assertLess(payload_size(bounded), WORKER_PAYLOAD_LIMIT / 4 + 1000)
                self.assertTrue(all(value.endswith("end") for value in bounded.values()))
        self.assertEqual(bound_partials({"a": "x" * 20000}), {"a": "x" * 20000})

    def test_a_full_heartbeat_gives_up_the_message_before_an_event(self):
        events = [{"type": "message", "summary": str(n), "data": "x" * 3900} for n in range(40)]
        payload = {"streams": {"a": events}, "partials": {"a": "x" * 20000}}
        self.assertEqual(bound_worker_payload(payload), payload)
        payload["streams"]["b"] = events[:17]
        bounded = bound_worker_payload(payload)
        self.assertNotIn("partials", bounded)
        self.assertEqual(bounded["streams"], payload["streams"])


@skipIf(os.name == "nt", "the stand-in for Claude Code is a script")
class LiveTextTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.dir = self.tmp / "cli"
        self.dir.mkdir()
        (self.dir / "claude").write_text(CLI)
        (self.dir / "claude").chmod(0o755)
        (self.dir / "new").touch()
        # Never start a real Claude Code, not even one next to Node.js: leave only the stand-in and git to find.
        os.symlink(shutil.which("git"), self.dir / "git")
        self.enterContext(patch("blasto_node.providers.base.prefer_runtime_path", lambda path, home=None: path))
        self.enterContext(patch.dict(os.environ, {
            "CORE_API_TOKEN": "admin", "GH_TOKEN": "", "GITHUB_TOKEN": "", "FOREMAN_SECRET_KEY": "test-encryption-key",
            "PATH": str(self.dir)}))
        self.base = serve(self, server(self.runner({"fake": agent("pass")}, state_dir=str(self.tmp / "core")), port=0)) + "/api/"
        self.api("config", {"providers": {"claude": {"options": {"stream_json": True}}}}, method="PUT")
        config = self.tmp / "local.json"
        config.write_text(json.dumps({"repo": str(self.repo)}))
        self.worker = Worker(build_parser().parse_args([
            "worker", "--control-plane", "https://example.org", "--token", self.api("nodes/tokens", {})["token"],
            "--local-config", str(config), "--node-id", "node", "--execute"]))
        self.worker.base = self.base
        self.sent = []
        send = self.worker.api

        def spy(path, data=None, **options):
            answer = send(path, data, **options)
            if path.endswith("heartbeat"):
                self.sent.append(data)
                if getattr(self, "old_core", False):
                    del answer["partials"]
            return answer

        self.worker.api = spy
        self.worker.reload()
        self.addCleanup(self.worker.pool.shutdown)
        path = self.worker.runner.providers["claude"].build_env()["PATH"]
        self.assertEqual(shutil.which("claude", path=path), str(self.dir / "claude"))

    def api(self, path, data=None, method=None):
        return request_json(self.base + path, "admin", data, method)

    def start(self, *steps):
        (self.dir / "steps").write_text(json.dumps(steps))
        self.api("tasks/submit", {"id": "job", "prompt": "work", "kind": "research"})
        self.worker.tick()
        self.until(lambda: (self.dir / "args").exists())

    def until(self, check):
        end = time.monotonic() + 10
        while not check():
            self.assertLess(time.monotonic(), end)
            time.sleep(0.01)

    def step(self, number, check):
        """Let the CLI write its next lines, report them and return the job."""
        (self.dir / str(number)).touch()
        self.until(lambda: check(self.worker.sessions[next(iter(self.worker.active))][1].lease_secrets.draft.text))
        self.worker.tick()
        return self.api("jobs/job")

    def finish(self):
        [(future, directory, _)] = self.worker.active.values()
        future.result(timeout=20)
        self.worker.tick()
        return self.api("jobs/job"), directory

    def test_a_reader_follows_the_message(self):
        done = message("Reading the parser now.")
        tool = json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Read", "input": {}}]}})
        result = json.dumps({"type": "result", "result": "All done."})
        self.start([START, text("Reading the "), text("par")], [text("ser now.")], [done, tool, START, text("All ")], [result])
        self.assertEqual(self.step(0, lambda draft: draft.endswith("par"))["partial"], "Reading the")
        self.assertEqual(self.step(1, lambda draft: draft.endswith("now."))["partial"], "Reading the parser")
        job = self.step(2, lambda draft: draft == "All ")
        self.assertEqual(job["partial"], "All")
        self.assertEqual([e["summary"] for e in job["events"] if e["type"] == "message"], ["Reading the parser now."])
        (self.dir / "3").touch()
        job, directory = self.finish()
        self.assertEqual((job["status"], job["report"]), ("review", "All done."))
        self.assertNotIn("partial", job)
        # The last result is the runner's own, for the whole attempt.
        self.assertEqual([e["type"] for e in job["events"] if e["type"] in ("message", "tool_call", "result")],
                         ["message", "tool_call", "result", "result"])
        saved = b"".join(path.read_bytes() for root in (directory, self.tmp / "core") for path in root.rglob("*") if path.is_file())
        self.assertIn(b"All done.", saved)
        self.assertNotIn(b"stream_event", saved)

    def test_a_secret_split_across_pieces_reaches_neither_core_nor_disk(self):
        SecretStore(self.tmp / "core").create({"name": "SERVICE_KEY", "value": "hunter2hunter2"})
        self.start([START, text("The key hunter2")], [text("hunter2 works ")], [message("The key hunter2hunter2 works")])
        self.assertEqual(self.step(0, lambda draft: draft.endswith("hunter2"))["partial"], "The key")
        self.assertEqual(self.step(1, lambda draft: draft.endswith("works "))["partial"], "The key [REDACTED] works")
        (self.dir / "2").touch()
        _, directory = self.finish()
        self.assertNotIn("hunter2", json.dumps(self.sent))
        for path in directory.rglob("*"):
            if path.is_file():
                self.assertNotIn(b"hunter2", path.read_bytes())

    def test_a_failed_run_leaves_no_text(self):
        self.start([START, text("Half a ")], [])
        self.assertEqual(self.step(0, lambda draft: draft == "Half a ")["partial"], "Half a")
        (self.dir / "1").touch()
        job, _ = self.finish()
        self.assertNotIn("partial", job)

    def test_an_older_cli_runs_without_the_option(self):
        (self.dir / "new").unlink()
        self.check_without_live_text()

    def test_an_older_core_gets_no_text(self):
        self.old_core = True
        self.check_without_live_text()

    def check_without_live_text(self):
        self.start([START, text("Hi "), message("Hi there")])
        self.assertNotIn("--include-partial-messages", (self.dir / "args").read_text())
        (self.dir / "0").touch()
        job, _ = self.finish()
        self.assertEqual((job["status"], job["report"]), ("review", "Hi there"))
        self.assertFalse(any("partials" in data for data in self.sent))
