import json
import os
import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.job_waits import PER_PERSON, TOTAL, JobWaits, wait_seconds
from blasto_node.models import JobRecord
from blasto_node.ui import server


def event(summary):
    return dict(timestamp="2026-12-26T00:00:00+00:00", provider="codex", type="message", summary=summary, data={})


class RuleTests(TestCase):
    def test_the_same_answers_as_the_worker(self):
        """Replay the tests of jobWait in cloudflare/blasto/main.blasto."""
        source = (Path(__file__).parent.parent / "cloudflare/blasto/main.blasto").read_text()
        cases = re.findall(r'^test\(jobWait\((".*")\) === (\d+)\);$', source, re.M)
        self.assertGreater(len(cases), 20)
        for text, expected in cases:
            facts = {key[1:]: int(value[1:]) if value[0] == "i" else value.partition(":")[2]
                     for key, value in json.loads(json.loads(text)).items() if key}
            with self.subTest(facts):
                got = wait_seconds(facts.get("wait", ""), facts.get("after", ""), facts.get("revision", ""),
                                   facts.get("status"), facts.get("mine", PER_PERSON), facts.get("total", TOTAL))
                self.assertEqual(got * 1000, int(expected))


class JobWaitTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        made = []
        with patch("blasto_node.ui.JobWaits", side_effect=lambda *args: made.append(JobWaits(*args)) or made[0]):
            self.url = serve(self, server(self.local, port=0))
        self.waits = made[0]

    def api(self, path, data=None, token="offline-test", user=None, method=None):
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token}
        if user:
            headers["X-Blasto-User-Id"] = user
        body = None if data is None else json.dumps(data).encode()
        with urlopen(Request(self.url + "/api/" + path, body, headers, method=method), timeout=30) as result:
            return json.load(result)

    def worker(self, name="one"):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": name, "providers": ["codex"], "max_concurrency": 1}, token)
        return lambda action, data=None: self.api(f"nodes/{name}/{action}", data or {}, token)

    def until(self, check):
        end = time.monotonic() + 5
        while not check():
            self.assertLess(time.monotonic(), end)
            time.sleep(0.01)

    def during(self, task_id, change, **identity):
        """Hold a read, apply a change and return the answer."""
        revision = self.api("jobs/" + task_id, **identity)["revision"]
        with ThreadPoolExecutor(1) as pool:
            held = pool.submit(self.api, f"jobs/{task_id}?wait=20&after={revision}", **identity)
            self.until(lambda: self.waits.held)
            time.sleep(0.15)
            self.assertFalse(held.done(), "Core answered before the change")
            start = time.monotonic()
            change()
            job = held.result()
        self.assertLess(time.monotonic() - start, 5, "answered with the change, not at the end of the wait")
        self.assertNotEqual(job["revision"], revision)
        self.assertEqual(self.waits.held, Counter())
        return job

    def test_the_revision_follows_what_a_reader_sees_and_nothing_else(self):
        one, seen = self.worker(), []

        def look():
            first, second = self.api("jobs/job"), self.api("jobs/job")
            self.assertRegex(first["revision"], "^[0-9a-f]{20}$")
            self.assertEqual(first["revision"], second["revision"])
            seen.append(first["revision"])
            return first

        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        look()
        lease = one("claim")["lease_id"]
        claimed = look()
        beat = lambda *names: one("heartbeat", {"lease_ids": [lease], "streams": {lease: [event(n) for n in names]}})
        beat("a")
        look()
        time.sleep(0.02)
        beat("a")
        renewed = self.api("jobs/job")
        self.assertGreater(renewed["lease_expires_at"], claimed["lease_expires_at"])
        self.assertEqual(renewed["revision"], seen[-1], "a renewed lease is not a change")
        beat("a", "b")
        look()
        one("complete", {"lease_id": lease, "status": "review", "report": "done"})
        look()
        self.assertEqual(len(set(seen)), 5)
        self.assertNotIn("revision", self.api("state")["jobs"][0])
        self.assertIs(self.api("capabilities")["capabilities"]["job_wait"], True)

    def test_a_held_read_answers_with_every_kind_of_change(self):
        one, during = self.worker(), self.during
        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        self.api("tasks/submit", {"id": "other", "prompt": "wait"})
        self.assertEqual(during("job", lambda: self.api("jobs/job/append", {"text": "more"}))["additions"][0]["text"], "more")
        lease = []
        claim = lambda: lease.append(one("claim")["lease_id"])
        self.assertEqual(during("job", claim)["status"], "running")
        beat = lambda *names: one("heartbeat", {
            "lease_ids": lease[-1:], "streams": {lease[-1]: [event(n) for n in names]}})
        self.assertEqual(during("job", lambda: beat("hello"))["events"][0]["summary"], "hello")

        def noise():
            """None of these changes the job, so only the last one may end the wait."""
            beat("hello")
            one("claim")
            self.api("jobs/other/append", {"text": "not this job"})
            time.sleep(0.3)
            self.assertEqual(self.waits.held, Counter(owner=1))
            beat("hello", "again")

        self.assertEqual(len(during("job", noise)["events"]), 2)
        asked = {"question": "Which?", "asked_at": "2026-12-26T00:00:00+00:00"}
        finish = lambda **result: one("complete", dict(result, lease_id=lease[-1]))
        self.assertEqual(during("job", lambda: finish(status="needs_human", human_question=asked))["status"], "needs_human")
        self.assertEqual(during("job", lambda: self.api("jobs/job/answer", {"answer": "This"}))["status"], "waiting")
        self.assertEqual(during("job", lambda: self.api("jobs/job/pause", {}))["status"], "paused")
        self.assertEqual(during("job", lambda: self.api("jobs/job/resume", {}))["status"], "waiting")
        claim()
        self.assertEqual(during("job", lambda: finish(status="review", report="done"))["report"], "done")
        self.assertEqual(during("other", lambda: self.api("jobs/other/stop", {}))["status"], "stopped")
        self.api("tasks/submit", {"id": "gone", "prompt": "work"})
        self.assertEqual(during("gone", lambda: self.api("jobs/gone/delete", {}))["status"], "deleted")

    def test_a_job_on_this_machine_ends_the_wait_too(self):
        store = self.local.state
        record = JobRecord("mine", "core", "work", status="running")
        store.save(record)
        path = store.job_dir("mine") / "events.jsonl"
        self.assertEqual(self.during("mine", lambda: path.write_text(json.dumps(event("hi")) + "\n"))["events"][0]["summary"], "hi")

        def stop():
            record.status = "stopped"
            store.save(record)

        self.assertEqual(self.during("mine", stop)["status"], "stopped")

    def test_without_a_reason_to_wait_core_answers_at_once(self):
        one = self.worker()
        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        revision = self.api("jobs/job")["revision"]
        for query in ("after=" + revision, "wait=20", "wait=20&after=old", "wait=0&after=" + revision,
                      "wait=26&after=" + revision, "wait=1.5&after=" + revision, "wait=x&after=" + revision):
            with self.subTest(query):
                start = time.monotonic()
                self.assertEqual(self.api("jobs/job?" + query)["revision"], revision)
                self.assertLess(time.monotonic() - start, 0.9)
        one("complete", {"lease_id": one("claim")["lease_id"], "status": "review", "report": "done"})
        start = time.monotonic()
        self.api("jobs/job?wait=20&after=" + self.api("jobs/job")["revision"])
        with self.assertRaises(HTTPError) as caught:
            self.api("jobs/none?wait=20&after=x")
        self.assertEqual(caught.exception.code, 404)
        self.assertLess(time.monotonic() - start, 5)

    def test_a_quiet_job_is_answered_when_the_time_is_over(self):
        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        revision = self.api("jobs/job")["revision"]
        start = time.monotonic()
        self.assertEqual(self.api("jobs/job?wait=1&after=" + revision)["revision"], revision)
        self.assertGreaterEqual(time.monotonic() - start, 0.99)

    def test_access_counts_before_the_wait_and_again_for_the_answer(self):
        self.api("users", {"id": "sam", "username": "sam", "projects": {"default": "contributor"}})
        token = self.api("users/sam/token", {})["token"]
        self.api("tasks/submit", {"id": "job", "prompt": "sam only"}, token)
        revision = self.api("jobs/job", token=token)["revision"]
        with self.assertRaises(HTTPError) as caught:
            self.api("jobs/job?wait=20&after=" + revision, user="eve")
        self.assertEqual(caught.exception.code, 404)

        def change():
            self.api("users/sam", {"active": False}, method="PATCH")
            self.api("jobs/job/append", {"text": "sam also"}, user="sam")

        with self.assertRaises(HTTPError) as caught:
            self.during("job", change, token=token)
        self.assertEqual(caught.exception.code, 401)
        self.assertNotRegex(caught.exception.read().decode(), "sam (only|also)")
        self.assertEqual(self.waits.held, Counter())

    def test_a_held_read_leaves_the_fleet_lock_free(self):
        self.api("tasks/submit", {"id": "job", "prompt": "work"})

        def change():
            start = time.monotonic()
            self.api("tasks/submit", {"id": "next", "prompt": "work"})
            self.assertLess(time.monotonic() - start, 2)
            self.api("jobs/job/stop", {})

        self.during("job", change)

    def test_one_person_can_hold_20_reads_and_does_not_take_them_from_others(self):
        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        self.api("tasks/submit", {"id": "sams", "prompt": "work"}, user="sam")
        mine, theirs = self.api("jobs/job")["revision"], self.api("jobs/sams", user="sam")["revision"]
        with ThreadPoolExecutor(21) as pool:
            held = [pool.submit(self.api, "jobs/job?wait=20&after=" + mine) for _ in range(20)]
            self.until(lambda: self.waits.held["owner"] == 20)
            start = time.monotonic()
            self.assertEqual(self.api("jobs/job?wait=20&after=" + mine)["revision"], mine)
            self.assertLess(time.monotonic() - start, 2)
            held.append(pool.submit(self.api, "jobs/sams?wait=20&after=" + theirs, user="sam"))
            self.until(lambda: self.waits.held["sam"] == 1)
            self.api("jobs/job/stop", {})
            self.api("jobs/sams/stop", {}, user="sam")
            self.assertEqual({job.result()["status"] for job in held}, {"stopped"})
        self.assertEqual(self.waits.held, Counter())

    def test_a_reader_sees_the_message_while_it_is_being_written(self):
        one, two = self.worker(), self.worker("two")
        self.api("tasks/submit", {"id": "job", "prompt": "work"})
        self.api("tasks/submit", {"id": "other", "prompt": "work"})
        lease, other = one("claim")["lease_id"], two("claim")["lease_id"]

        def beat(partial=None, *events, lid=lease):
            return one("heartbeat", {"lease_ids": [lease], "streams": {lease: [event(e) for e in events]},
                                     **({"partials": {lid: partial}} if partial is not None else {})})

        self.assertIs(beat()["partials"], True)
        self.assertNotIn("partial", self.api("jobs/job"))
        self.assertEqual(self.during("job", lambda: beat("Reading the"))["partial"], "Reading the")
        self.assertEqual(self.during("job", lambda: beat("Reading the parser"))["partial"], "Reading the parser")
        self.assertFalse(any("partial" in job for job in self.api("state")["jobs"]))
        for path in self.local.state.root.rglob("*"):
            if path.is_file():
                self.assertNotIn(b"Reading the parser", path.read_bytes(), "only kept in memory")

        whole = self.during("job", lambda: beat(None, "Reading the parser now."))
        self.assertNotIn("partial", whole)
        self.assertEqual(whole["events"][-1]["summary"], "Reading the parser now.")

        beat("x" * 20000 + "the end")
        long = self.api("jobs/job")["partial"]
        self.assertEqual((len(long), long[-8:]), (20000, "xthe end"))
        beat("use token=abc123 and sk-live-12345678 here")
        self.assertEqual(self.api("jobs/job")["partial"], "use [REDACTED] and [REDACTED] here")
        for wrong in ("", 5, {"a": 1}):
            beat(wrong)
            self.assertNotIn("partial", self.api("jobs/job"))
        self.assertIs(one("heartbeat", {"lease_ids": [lease], "partials": ["wrong"]})["ok"], True)
        beat("not mine", lid=other)
        self.assertNotIn("partial", self.api("jobs/other"), "a worker only reports its own leases")

        beat("Almost")
        with self.assertRaises(HTTPError) as caught:
            self.api("jobs/job", user="eve")
        self.assertEqual(caught.exception.code, 404)
        done = self.during("job", lambda: one("complete", {"lease_id": lease, "status": "review", "report": "done"}))
        self.assertEqual((done["status"], done.get("partial")), ("review", None))
