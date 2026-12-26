"""Trust & Guardrails against the authenticated fleet dispatcher and durable state."""

import csv
import io
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from blasto_node.fleet import Fleet
from blasto_node.i18n import CATALOGS
from blasto_node.rbac import Refused
from blasto_node.trust import REGISTRY, Trust


class TrustTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="installation-test",
                                     BLASTO_CONNECTOR_KEY="connector-test"))
        self.fleet = Fleet(self.root)

    def api(self, path, data=None, method=None, status=200, user="alice", token="installation-test", surface=""):
        path = path[1:] if path.startswith("/") else "trust/" + path
        result = self.fleet.handle(method or ("GET" if data is None else "POST"), "/api/" + path,
                                   data or {}, "Bearer " + token, "", user_id=user, surface=surface)
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, (path, body))
        if path.startswith("trust/") and isinstance(body, dict):
            self.assertEqual(body["ok"], status == 200)
            self.assertEqual(body["api_version"], "v1")
        return body

    def test_discovery_auth_and_localization(self):
        meta = self.api("/capabilities")
        self.assertEqual(meta["api_version"], "2026-12-22")
        self.assertEqual(meta["capabilities"]["trust_guardrails"], REGISTRY["capabilities"])
        self.assertTrue(meta["capabilities"]["workers_ai"])
        self.api("caps", token="unrecognized", status=401)
        self.api("/users", dict(id="reader", core_role="viewer", username="reader"), user="owner")
        token = self.api("/users/reader/token", {}, user="owner")["token"]
        with self.assertRaises(Refused):
            self.api("audit", token=token)
        self.api("/preferences", dict(preferred_language="es"))
        self.assertEqual(self.api("evaluate", {}, status=400)["error"], CATALOGS["es"]["trust_invalid_request"])
        for key in CATALOGS["en"]:
            if key.startswith("trust_"):
                self.assertTrue(CATALOGS["es"][key])
                self.assertNotIn("\u2014", CATALOGS["es"][key])

    def test_approval_immutable_binding_and_actor(self):
        action = dict(action="payments.charge", risk_tier="read", payload={"amount": 7})
        result = self.api("evaluate", action)
        self.assertEqual(result["risk_tier"], "high_risk")
        key = result["approval"]["id"]
        self.assertEqual(self.api("approvals?status=pending&risk_tier=high_risk&user=alice")["approvals"],
                         [result["approval"]])
        self.assertFalse(self.api("approvals", user="bob")["approvals"])
        self.api(f"approvals/{key}/approve", {}, user="bob", status=404)
        self.api(f"approvals/{key}/approve", {"surface": "web", "spoken_confirmation": True},
                 status=403, surface="carplay")
        approved = self.api(f"approvals/{key}/approve", dict(actor="bob", reason="reviewed"))["approval"]
        self.assertEqual(approved["actor"], "alice")
        approved_action = dict(action, approval_id=key)
        self.api("actions/commit", dict(approved_action, payload={"amount": 8}), status=409)
        self.assertEqual(self.api("actions/commit", approved_action)["approval"]["status"], "consumed")
        self.api("actions/commit", approved_action, status=409)
        self.api(f"approvals/{key}/deny", {}, status=409)
        unknown = self.api("actions/commit", {"action": "other"}, status=409)
        self.assertEqual(unknown["code"], "approval_required")
        self.api("approvals/" + unknown["approval"]["id"] + "/deny", {"reason": "declined"})
        self.assertEqual(len(self.api("approvals?status=denied")["approvals"]), 1)

    def test_server_bound_carplay(self):
        self.api("/users", dict(id="driver", username="driver", core_role="owner"), user="owner")
        token = self.api("/users/driver/token", {"surface": "carplay"}, user="owner")["token"]
        for action in ("payments.charge", "deploy.prod", "jobs.delete", "unknown"):
            error = self.api("evaluate", dict(action=action, surface="web", carplay_allowed=True,
                             risk_tier="read", spoken_confirmation=True), token=token, status=403)
            self.assertEqual(error["code"], "carplay_forbidden")
        self.api("/connectors/mail/send", {"confirm_send": True}, token=token, status=403)
        row = self.api("evaluate", dict(action="message.send"), token=token)["approval"]
        path = "approvals/" + row["id"] + "/approve"
        self.api(path, {"surface": "web"}, user="driver", status=403)
        self.api(path, dict(spoken_confirmation="true"), token=token, status=400)
        self.api(path, dict(spoken_confirmation=True), token=token)
        self.api("actions/commit", dict(action="message.send", approval_id=row["id"]), token=token)
        self.api("kill-switch/pause", {"scope": "user"}, token=token)
        self.assertTrue(self.api("kill-switch", user="driver")["paused"])
        self.assertFalse(self.api("kill-switch")["paused"])

    def test_windows_thresholds_atomic_reservation_and_freeze(self):
        self.api("caps", dict(scope="bot", bot_id="a", daily={"tokens": 100}), "PUT")
        self.api("caps", dict(scope="tenant", monthly={"spend_usd": 1}), "PUT")
        self.api("caps", dict(scope="user", daily={"outbound_actions": 2}), "PUT")
        for bad in (-1, 0.5, "1", True):
            self.api("usage/record", dict(usage={"tokens": bad}), status=400)
        for amount, expected in [(75, [75]), (15, [75, 90])]:
            result = self.api("usage/record", dict(bot_id="a", usage=dict(tokens=amount)))
            self.assertEqual([a["threshold"] for a in result["alerts"]], expected)
        self.api("usage/check", dict(bot_id="a", usage=dict(tokens=10)))
        result = self.api("usage/record", dict(bot_id="a", usage=dict(tokens=10)))
        self.assertTrue(result["frozen"])
        self.assertFalse(self.api("usage?bot_id=b")["frozen"])
        self.api("evaluate", {"bot_id": "a", "action": "email.read"}, status=429)
        self.api("usage/record", dict(bot_id="b", usage=dict(spend_usd=0.9, outbound_actions=1)))
        self.api("usage/record", dict(usage=dict(spend_usd=0.11, outbound_actions=1)), status=429)
        self.api("usage/record", dict(usage=dict(spend_usd=0.1)))
        self.assertEqual(self.api("/tasks/submit", {"prompt": "run"}, status=429)["code"], "cap_exceeded")
        self.assertFalse(self.api("usage", user="bob")["frozen"])
        self.api("caps", dict(scope="tenant", daily={"tool_calls": 1}), "PUT", user="bob")
        def reserve(_):
            return self.fleet.handle("POST", "/api/trust/usage/record", {"usage": {"tool_calls": 1}},
                                     "Bearer installation-test", "", user_id="bob")
        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(reserve, range(2)))
        self.assertEqual(sorted(r[0] if isinstance(r, tuple) else 200 for r in replies), [200, 429])
        self.assertFalse(Trust(self.fleet.peek(), "alice", 0).usage({})["frozen"])

    def test_dry_run_redaction_audit_export_and_undo(self):
        secrets = ["AKIA1234567890123456", "sk_live_example123", "eyJxyz.abc.signature", "Bearer very-private",
                   "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----"]
        value = dict(password="hide-me", nested=secrets, api_key="secret-key", safe="invoice")
        action = dict(action="payments.charge", payload=value, surface="mobile")
        before = self.fleet.peek()
        preview = self.api("dry-run", action)
        self.assertEqual(preview["decision"], "approval_required")
        self.assertEqual(preview["side_effects"], ["external_action"])
        self.assertEqual(preview["preview"], self.api("redact", {"value": value})["value"])
        self.assertEqual(self.fleet.peek(), before)
        self.api("evaluate", action)
        query = "?q=invoice&actor=alice&tenant=alice&surface=mobile&risk_tier=high_risk&action=payments.charge&limit=1"
        entries = self.api("audit" + query)["entries"]
        self.assertEqual(len(entries), 1)
        self.assertEqual(self.api("audit/export" + query + "&format=json")["entries"], entries)
        csv_text = self.api("audit/export" + query + "&format=csv")
        self.assertEqual(list(csv.DictReader(io.StringIO(csv_text)))[0]["id"], entries[0]["id"])
        for secret in [*secrets, "hide-me", "secret-key"]:
            self.assertNotIn(secret, csv_text + json.dumps([preview, self.fleet.peek()]))
        self.api("audit/" + entries[0]["id"] + "/undo", {}, status=409)
        result = self.api("caps", dict(scope="user", daily={"tokens": 50}), "PUT")
        path = "audit/" + result["audit_id"] + "/undo"
        self.api(path, {}, user="bob", status=404)
        self.assertEqual(self.api(path, {}), self.api(path, {}))
        self.assertFalse(self.api("caps")["policies"])
        self.assertEqual(len(self.api("audit?action=audit.undo")["entries"]), 1)

    def test_task_scoped_lease_at_connector_boundary(self):
        ctx = dict(bot_id="b", task_id="t", scopes=["tasks:read"])
        self.api("leases", dict(ctx, scopes=["*"]), status=400)
        self.api("leases", dict(ctx, ttl_seconds=901), status=400)
        issued = self.api("leases", ctx)
        token = issued["lease_token"]
        verify = dict(ctx, lease_token=token)
        self.api("leases/verify", verify)
        for edit in (dict(bot_id="other"), dict(task_id="other"), dict(scopes=["email:send"])):
            self.api("leases/verify", verify | edit, status=403)
        self.api("leases/verify", verify, status=403, user="bob")
        account = self.api("/connectors/accounts", dict(provider="apple", auth_mode="device_bridge"))["account"]
        self.api("/connectors/apple/device-bridge", {"snapshot": {"reminders": [{"title": "test"}]}})
        self.api("/connectors/tasks?account_id=" + account["id"], token=token)
        self.api("/connectors/mail/send", dict(confirm_send=True), token=token, status=403)
        self.api("audit", token=token, status=401)
        self.api("leases/" + issued["lease"]["id"] + "/revoke", {})
        self.api("leases/verify", verify, status=403)
        self.assertNotIn(token, json.dumps(self.fleet.peek()))
        with patch("blasto_node.fleet.time.time", return_value=100):
            expired = self.api("leases", dict(ctx, ttl_seconds=1))
        self.api("leases/verify", dict(ctx, lease_token=expired["lease_token"]), status=403)

    def test_kill_drains_live_worker_and_breaker_requires_explicit_resume(self):
        context = dict(bot_id="b", task_id="t", store_id="s", org_id="o")
        lease = self.api("leases", dict(context, scopes=["jobs:submit"]))
        self.api("/tasks/submit", dict(context, lease_token=lease["lease_token"], id="t", prompt="work"))
        node = self.api("/nodes/tokens", {})["token"]
        self.api("/nodes/register", dict(node_id="cpu", providers=["codex"]), token=node)
        claim = self.api("/nodes/cpu/claim", {}, token=node)
        self.assertEqual(claim["task"]["task_id"], "t")
        self.assertEqual(self.api("/nodes/secrets", dict(lease_id=claim["lease_id"]), token=node), {"env": {}})
        self.api("evaluate", dict(context, action="payments.charge"))
        signal = dict(bot_id="b", service="shop", signal="invariant")
        rule = self.api("breakers", dict(signal, threshold=2), "PUT")["rule"]
        for source, tripped in (("pulse", False), ("vibe", True), ("pulse", False)):
            self.assertEqual(self.api("breakers/signals", dict(signal, source=source))["tripped"], tripped)
        self.assertEqual(len(self.api("breakers")["alerts"]), 1)
        grouped = dict(signal, bot_id="other", source="pulse")
        self.api("breakers", dict(grouped, threshold=5), "PUT")
        for count in (0, 1001, 1.5, True, "3"):
            self.api("breakers/signals", dict(grouped, count=count), status=400)
        self.assertFalse(self.api("breakers/signals", dict(grouped, count=4))["tripped"])
        self.assertTrue(self.api("breakers/signals", grouped)["tripped"])
        self.assertFalse(self.api("/nodes/cpu/heartbeat", {}, token=node)["lease_ids"])
        self.assertEqual(self.api("/jobs/t")["status"], "stopped")
        self.assertEqual(self.api("approvals?bot=b")["approvals"][0]["status"], "cancelled")
        stop = dict(scope="bot", scope_id="b", reason="resolved")
        self.api("kill-switch/resume", stop, status=409)
        self.api("breakers/" + rule["id"] + "/reset", {"reason": "reviewed"})
        self.api("kill-switch/resume", stop)
        self.api("leases/verify", dict(context, scopes=["jobs:submit"], lease_token=lease["lease_token"]), status=403)
        self.assertFalse(self.api("/nodes/cpu/claim", {}, token=node)["task"])
        for scope, target in (("store", "s"), ("org", "o"), ("tenant", "alice"), ("user", "alice")):
            stop = dict(scope=scope, scope_id=target, reason="checked")
            self.api("kill-switch/pause", stop)
            self.api("evaluate", dict(context, action="email.read"), status=409)
            self.api("evaluate", dict(context, action="email.read"), user="bob")
            self.api("kill-switch/resume", stop)
        self.api("kill-switch/pause", {"scope": "global"}, status=403)
        self.api("kill-switch/pause", {"scope": "global"}, user="owner")
        self.assertTrue(self.api("kill-switch", user="bob")["paused"])

    def test_dispatch_rejects_approval_replay_and_can_undo_queued_jobs(self):
        result = self.api("/tasks/submit", {"id": "work", "prompt": "example"})
        self.assertEqual(result["task_ids"], ["work"])
        queued = next(row for row in self.api("audit?action=jobs.submit")["entries"] if row.get("undo"))
        undo = "audit/" + queued["id"] + "/undo"
        self.assertEqual(self.api(undo, {}), self.api(undo, {}))
        self.assertEqual(self.api("/jobs/work")["status"], "stopped")
        path = "/jobs/work/delete"
        pending = self.api(path, {"risk_tier": "read"}, status=409)["approval"]
        self.api(path, {}, status=409)
        self.api(path, {"extra": "changed"}, status=409)
        self.api("approvals/" + pending["id"] + "/approve", {})
        self.api(path, {"approval_id": pending["id"]})
        self.api(path, {"approval_id": pending["id"]}, status=409)

    def test_live_metering_ignores_repeated_stream_events(self):
        self.api("caps", {"scope": "user", "daily": {"tool_calls": 3}}, "PUT")
        self.api("/tasks/submit", {"id": "t", "prompt": "work"})
        token = self.api("/nodes/tokens", {})["token"]
        self.api("/nodes/register", {"node_id": "cpu", "providers": ["codex"]}, token=token)
        lease = self.api("/nodes/cpu/claim", {}, token=token)["lease_id"]
        event = {"type": "tool_call", "data": {"password": "private-tool-value"}}
        for count in (1, 1, 2):
            body = {"lease_ids": [lease], "streams": {lease: [event] * count}}
            reply = self.api("/nodes/cpu/heartbeat", body, token=token)
            self.assertEqual(reply["lease_ids"], [lease] if count == 1 else [])
        self.assertTrue(self.api("usage")["frozen"])
        calls = self.api("audit?action=tool.call")["entries"]
        self.assertEqual(len(calls), 2)
        self.assertNotIn("private-tool-value", json.dumps(calls))
        self.assertEqual(self.api("/jobs/t")["status"], "stopped")

    def test_legacy_consent_is_audited_and_capped_inference_needs_usage(self):
        self.api("/tasks/submit", {"id": "old", "prompt": "example"})
        self.api("/jobs/old/stop", {})
        self.api("/jobs/old/delete", {})
        approval = self.api("approvals?status=consumed")["approvals"][0]
        self.assertTrue(approval["direct_consent"])
        self.assertEqual(approval["actor"], "alice")
        self.api("caps", {"scope": "user", "daily": {"tokens": 100}}, "PUT")
        self.api("actions/commit", {"action": "model.infer"}, status=429)
        self.api("actions/commit", {"action": "model.infer", "usage": {"tokens": 100}})
        self.assertTrue(self.api("usage")["frozen"])

    def test_model_reservation_and_windowed_errors(self):
        self.api("caps", {"scope": "tenant", "daily": {"tokens": 100}}, "PUT")
        with patch.dict(os.environ, BLASTO_AI_MAX_TOKENS="90"):
            self.fleet.policy_transaction("alice", "worker", lambda p: p.reserve_run({}, "model.infer", {}))
        self.assertEqual(self.api("usage")["alerts"][-1]["threshold"], 90)
        signal = dict(bot_id="b", service="checkout", signal="error", source="pulse")
        self.api("breakers", dict(signal, threshold=2, window_seconds=10), "PUT")
        for at, expected in [(10, False), (20, False), (21, True)]:
            with patch("blasto_node.fleet.time.time", return_value=at):
                self.assertEqual(self.api("breakers/signals", signal)["tripped"], expected)
