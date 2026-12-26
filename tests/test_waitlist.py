import json
import os
import unittest
from http.client import HTTPConnection
from unittest.mock import patch
from urllib.parse import urlsplit

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import email_service, waitlist
from blasto_node.ui import server


class WaitlistUnitTests(unittest.TestCase):
    def entry(self, request_id, email, created):
        return dict(id=request_id, name="Ana", email=email, company="", use_case="", language="en",
                    source="core", status="pending", created_at=created, updated_at=created)

    def test_record_list_and_pagination(self):
        state = {}
        waitlist.record(state, dict(name="Ana", email="ana@example.org", language="es"), "a")
        waitlist.record(state, dict(name="Bea", email="bea@example.org"), "b")
        waitlist.record(state, dict(name="Cy", email="cy@example.org"), "c")
        state["waitlist"][0]["created_at"] = "2026-01-01T00:00:00Z"
        state["waitlist"][1]["created_at"] = "2026-01-02T00:00:00Z"
        state["waitlist"][2]["created_at"] = "2026-01-03T00:00:00Z"
        listed = waitlist.listing(state)
        self.assertEqual([row["id"] for row in listed["requests"]], ["c", "b", "a"])
        self.assertEqual(listed["total"], 3)
        self.assertEqual(listed["page"], 1)
        self.assertFalse(listed["has_next"])
        page = waitlist.listing(state, "page=2&limit=2")
        self.assertEqual([row["id"] for row in page["requests"]], ["a"])
        self.assertEqual(page["total"], 3)
        self.assertEqual(page["page"], 2)
        self.assertEqual(page["page_size"], 2)
        self.assertEqual(page["total_pages"], 2)
        self.assertTrue(page["has_prev"])
        self.assertFalse(page["has_next"])
        with self.assertRaises(ValueError):
            waitlist.listing(state, "page=nope")

    def test_approve_skips_email_when_unconfigured(self):
        state = {}
        waitlist.record(state, dict(name="Ana", email="ana@example.org"), "a")
        email_service.outbox.clear()
        result = waitlist.approve(state, "a", "https://core.example/")
        self.assertEqual(result["email"], "skipped")
        self.assertEqual(result["request"]["status"], "approved")
        self.assertFalse(any(item.get("kind") == "waitlist_approved" for item in email_service.outbox))
        again = waitlist.approve(state, "a", "https://core.example/")
        self.assertTrue(again["already_approved"])
        self.assertEqual(again["email"], "skipped")

    def test_approve_sends_email_when_configured(self):
        state = {}
        waitlist.record(state, dict(name="Ana", email="ana@example.org", language="es"), "a")
        sent = []

        def deliver(to, kind, message, current=None):
            sent.append((to, kind, message))
            return True

        with patch.object(email_service, "configured", return_value=True), \
                patch.object(email_service, "send", side_effect=deliver):
            result = waitlist.approve(state, "a", "https://core.example")
        self.assertEqual(result["email"], "sent")
        self.assertEqual(sent[0][0], "ana@example.org")
        self.assertEqual(sent[0][1], "waitlist_approved")
        self.assertIn("https://core.example/", sent[0][2])
        self.assertIn("Ana", sent[0][2])

    def test_approve_reports_email_error_without_undoing(self):
        state = {}
        waitlist.record(state, dict(name="Ana", email="ana@example.org"), "a")
        with patch.object(email_service, "configured", return_value=True), \
                patch.object(email_service, "send", side_effect=OSError("down")):
            result = waitlist.approve(state, "a", "https://core.example/")
        self.assertEqual(result["email"], "error")
        self.assertEqual(state["waitlist"][0]["status"], "approved")

    def test_delete_any_status_and_unknown(self):
        state = {"waitlist": [
            self.entry("a", "ana@example.org", "2026-01-01T00:00:00Z"),
            dict(self.entry("b", "bea@example.org", "2026-01-02T00:00:00Z"), status="approved"),
            self.entry("c", "cy@example.org", "2026-01-03T00:00:00Z"),
        ]}
        for key in ("a", "b"):
            self.assertEqual(waitlist.route(state, "DELETE", "/api/waitlist/" + key, "", {}, ""), dict(ok=True, id=key))
        for key in ("a", "missing", "bulk-approve", "c/approve", ""):
            self.assertEqual(waitlist.route(state, "DELETE", "/api/waitlist/" + key, "", {}, "")[0], 404)
        self.assertEqual([row["id"] for row in state["waitlist"]], ["c"])

    def test_bulk_approve_summary(self):
        state = {"waitlist": [
            self.entry("a", "ana@example.org", "2026-01-01T00:00:00Z"),
            self.entry("b", "bea@example.org", "2026-01-02T00:00:00Z"),
            dict(self.entry("c", "cy@example.org", "2026-01-03T00:00:00Z"), status="approved"),
        ]}
        with patch.object(email_service, "configured", return_value=True), \
                patch.object(email_service, "send", return_value=True):
            result = waitlist.bulk(state, {"ids": ["a", "c", "missing", "a"]}, "https://core.example/")
        self.assertEqual(result["approved"], ["a"])
        self.assertEqual(result["already_approved"], ["c"])
        self.assertEqual(result["skipped"], ["c"])
        self.assertEqual(result["failed"], ["missing"])
        self.assertEqual(result["emails_sent"], 1)
        self.assertEqual(result["email_errors"], 0)
        self.assertEqual(waitlist.bulk(state, {"ids": []}, "https://core.example/")[0], 400)


class WaitlistHttpTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def request(self, path, data=None, token="offline-test", status=200, origin=None, method=None):
        conn = HTTPConnection(urlsplit(self.url).netloc, timeout=5)
        self.addCleanup(conn.close)
        headers = {"Origin": origin or self.url, "Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        conn.request(method or ("POST" if data is not None else "GET"), path,
                     json.dumps(data) if data is not None else None, headers)
        response = conn.getresponse()
        body = response.read().decode()
        self.assertEqual(response.status, status, path + " " + body)
        return json.loads(body) if body else {}

    def join(self, request_id, email, name="Ana"):
        payload = dict(ok=True, api_version="1", data=dict(request=dict(id=request_id, status="pending")))
        with patch.dict(os.environ, BLASTO_ADMIN_URL="https://admin.test"), \
                patch("blasto_node.signup.exchange", return_value=payload):
            self.request("/api/waitlist", dict(name=name, email=email, language="en", source="core"), token="")

    def test_owner_review_email_bulk_and_pages(self):
        self.request("/api/waitlist", token="", status=401)
        self.join("a", "ana@example.org")
        self.join("b", "bea@example.org", "Bea")
        self.join("c", "cy@example.org", "Cy")
        listed = self.request("/api/waitlist")
        self.assertEqual(listed["total"], 3)
        self.assertEqual({row["id"] for row in listed["requests"]}, {"a", "b", "c"})
        page = self.request("/api/waitlist?page=1&limit=2")
        self.assertEqual(len(page["requests"]), 2)
        self.assertEqual(page["page_size"], 2)
        self.assertEqual(page["total_pages"], 2)
        self.assertTrue(page["has_next"])
        skipped = self.request("/api/waitlist/a/approve", {})
        self.assertEqual(skipped["email"], "skipped")
        self.assertEqual(skipped["request"]["status"], "approved")
        sent = []

        def deliver(to, kind, message, current=None):
            sent.append(to)
            return True

        with patch("blasto_node.email_service.configured", return_value=True), \
                patch("blasto_node.email_service.send", side_effect=deliver):
            bulk = self.request("/api/waitlist/bulk-approve", {"ids": ["b", "a", "missing"]})
        self.assertEqual(bulk["approved"], ["b"])
        self.assertEqual(bulk["already_approved"], ["a"])
        self.assertEqual(bulk["failed"], ["missing"])
        self.assertEqual(bulk["emails_sent"], 1)
        self.assertEqual(sent, ["bea@example.org"])
        approved = self.request("/api/waitlist?status=approved")
        self.assertEqual({row["id"] for row in approved["requests"]}, {"a", "b"})

    def test_owner_only_delete_is_audited(self):
        self.join("a", "ana@example.org")
        self.request("/api/users", dict(id="sam", username="sam", core_role="admin"))
        token = self.request("/api/users/sam/token", {})["token"]
        self.request("/api/waitlist/a", token="", status=401, method="DELETE")
        self.request("/api/waitlist/a", token=token, status=403, method="DELETE")
        self.assertEqual(self.request("/api/waitlist")["total"], 1)
        self.request("/api/waitlist/missing", status=404, method="DELETE")
        self.assertEqual(self.request("/api/waitlist/a", method="DELETE"), dict(ok=True, id="a"))
        self.assertEqual(self.request("/api/waitlist")["total"], 0)
        self.request("/api/waitlist/a", status=404, method="DELETE")
        entries = self.request("/api/trust/audit?action=data.delete")["entries"]
        self.assertTrue(any(row["decision"] == "allow" and (row["inputs"] or {}).get("path") == "/api/waitlist/a"
                            for row in entries))
        self.assertNotIn("ana@example.org", json.dumps(entries))

    def test_a_join_fails_when_the_only_copy_cannot_be_saved(self):
        with patch.dict(os.environ, ADMIN_API_URL="", BLASTO_ADMIN_URL=""), \
                patch("blasto_node.fleet.Fleet.record_waitlist", side_effect=OSError("disk")):
            body = self.request("/api/v1/waitlist", dict(name="Ana", email="ana@example.org"), token="", status=503)
        self.assertEqual(body["error"], "WAITLIST_UNAVAILABLE")

    def test_public_join_still_works_if_local_record_fails(self):
        payload = dict(ok=True, api_version="1", data=dict(request=dict(id="z", status="pending")))
        with patch.dict(os.environ, BLASTO_ADMIN_URL="https://admin.test"), \
                patch("blasto_node.signup.exchange", return_value=payload), \
                patch("blasto_node.fleet.Fleet.record_waitlist", side_effect=OSError("disk")):
            body = self.request("/api/v1/waitlist", dict(name="Ana", email="ana@example.org"), token="")
        self.assertEqual(body, payload)
