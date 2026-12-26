import hashlib
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.fleet import machine_hash, register_payload
from blasto_node.free_premium import free_premium_limit, license_claim, machine_hash_ok
from blasto_node.ui import server


class PolicyTests(unittest.TestCase):
    def test_defaults_and_paid_licenses(self):
        self.assertEqual(free_premium_limit({"plan": "team"}, daily=50, burst=10, concurrent=2), {"allow": True})
        self.assertEqual(free_premium_limit({"plan": "free"}, daily=49, burst=9, concurrent=1), {"allow": True})
        self.assertEqual(free_premium_limit({"plan": "free"}, daily=50)["code"], "FREE_PREMIUM_LIMIT")
        self.assertEqual(free_premium_limit({"plan": "free"}, burst=10)["code"], "FREE_PREMIUM_LIMIT")
        self.assertEqual(free_premium_limit({"plan": "free"}, concurrent=2)["code"], "FREE_PREMIUM_LIMIT")
        limited = {"plan": "team", "entitlements": {"free_premium_caps": {"daily_jobs": 2}}}
        self.assertEqual(free_premium_limit(limited, daily=2)["code"], "FREE_PREMIUM_LIMIT")

    def test_machine_hash_and_claims(self):
        self.assertTrue(machine_hash_ok("a" * 64))
        self.assertFalse(machine_hash_ok("A" * 64))
        self.assertFalse(machine_hash_ok("a" * 63))
        self.assertEqual(license_claim("machine_already_claimed")["code"], "MACHINE_ALREADY_CLAIMED")
        self.assertEqual(license_claim("transfer_cooldown")["code"], "MACHINE_TRANSFER_COOLDOWN")
        self.assertIsNone(license_claim("suspended"))

    def test_local_hash_hides_the_raw_uuid(self):
        digest = machine_hash()
        if digest is None:
            self.skipTest("machine identity is unavailable")
        self.assertTrue(machine_hash_ok(digest))
        self.assertEqual(digest, machine_hash())
        payload = register_payload({"node_id": "local"})
        self.assertEqual(payload["machine_hash"], digest)
        linux = Path("/etc/machine-id")
        if linux.is_file():
            raw = linux.read_text().strip().lower()
            self.assertNotEqual(digest, raw)
            expected = hashlib.sha256(f"blasto-machine-v1:linux:{raw}".encode()).hexdigest()
            self.assertEqual(digest, expected)


class QueueTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def api(self, path, data=None, token="offline-test"):
        body = None if data is None else json.dumps(data).encode()
        req = Request(self.url + "/api/" + path, body,
                      {"Content-Type": "application/json", "Authorization": "Bearer " + token})
        with urlopen(req, timeout=5) as result:
            return json.load(result)

    def test_register_stores_machine_hash(self):
        token = self.api("nodes/tokens", {})["token"]
        digest = "ab" * 32
        self.api("nodes/register", {"node_id": "n1", "providers": ["codex"], "machine_hash": digest}, token)
        workers = self.api("workers")
        node = next(w for w in workers["workers"] if w.get("node_id") == "n1" or w.get("id") == "n1")
        self.assertEqual(node.get("machine_hash"), digest)
        with self.assertRaises(HTTPError) as bad:
            self.api("nodes/register", {"node_id": "n1", "providers": ["codex"], "machine_hash": "nope"}, token)
        self.assertEqual(bad.exception.code, 400)

    def test_free_limit_returns_402(self):
        free = {"valid": True, "plan": "free", "entitlements": {"products": ["core"]}}
        with patch("blasto_node.licensing.LicenseManager.status", return_value=free):
            self.api("tasks/submit", {"id": "j0", "prompt": "work"})
            with patch("blasto_node.fleet.free_premium_limit",
                       return_value={"allow": False, "code": "FREE_PREMIUM_LIMIT"}):
                with self.assertRaises(HTTPError) as blocked:
                    self.api("tasks/submit", {"id": "j1", "prompt": "work"})
                self.assertEqual(blocked.exception.code, 402)
                body = json.load(blocked.exception)
                self.assertEqual(body["code"], "FREE_PREMIUM_LIMIT")
                self.assertEqual(body["error"],
                                 "You reached today's free limit. It resets at midnight UTC. Upgrade to keep going.")

    def test_resume_respects_concurrent_cap(self):
        free = {"valid": True, "plan": "free", "entitlements": {"products": ["core"]}}
        with patch("blasto_node.licensing.LicenseManager.status", return_value=free):
            self.api("tasks/submit", {"id": "a", "prompt": "work"})
            self.api("tasks/submit", {"id": "b", "prompt": "work"})
            self.api("jobs/a/pause", {})
            self.api("tasks/submit", {"id": "c", "prompt": "work"})
            with self.assertRaises(HTTPError) as blocked:
                self.api("jobs/a/resume", {})
            self.assertEqual(blocked.exception.code, 402)
            self.assertEqual(json.load(blocked.exception)["code"], "FREE_PREMIUM_LIMIT")

    def test_answer_respects_concurrent_cap(self):
        free = {"valid": True, "plan": "free", "entitlements": {"products": ["core"]}}
        with patch("blasto_node.licensing.LicenseManager.status", return_value=free):
            token = self.api("nodes/tokens", {})["token"]
            self.api("nodes/register", {"node_id": "n1", "providers": ["codex"]}, token)
            self.api("tasks/submit", {"id": "ask", "prompt": "work"})
            lease = self.api("nodes/n1/claim", {}, token)
            self.api("nodes/n1/complete", dict(lease_id=lease["lease_id"], status="needs_human",
                                               human_question="Which?"), token)
            self.api("tasks/submit", {"id": "b", "prompt": "work"})
            self.api("tasks/submit", {"id": "c", "prompt": "work"})
            with self.assertRaises(HTTPError) as blocked:
                self.api("jobs/ask/answer", {"answer": "blue"})
            self.assertEqual(blocked.exception.code, 402)
            self.assertEqual(json.load(blocked.exception)["code"], "FREE_PREMIUM_LIMIT")
            self.assertEqual(self.api("jobs/ask")["status"], "needs_human")
