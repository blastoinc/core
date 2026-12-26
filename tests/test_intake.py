"""Exercise admission under the fleet lock and through Core's HTTP handler."""
import base64
import io
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from blasto_node import ui
from blasto_node.connections import SecretStore
from blasto_node.fleet import Fleet, lease_providers

TOKEN = "installation-test"
BUG = dict(title="Unhandled timeout", route="/api/tasks/submit", status_code=500,
           stack_trace="abc", repro_steps=["Submit job twice"])
FEATURE = dict(description="Allow operators to filter job history by task ID", expected_behavior="Find jobs",
               acceptance_criteria=["Only matching jobs"], route="/api/jobs/123")


def attr(key, value):
    return dict(key=key, value=dict(stringValue=value))


class IntakeTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN=TOKEN, BLASTO_INTAKE_DEV="false"))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)

    def api(self, path, data=None, method=None, status=200, user="alice", token=TOKEN, lang="en"):
        url = path if path.startswith("/") else "/api/intake/" + path
        result = self.fleet.handle(method or ("GET" if data is None else "POST"), url, data or {},
                                   "Bearer " + token, "", user_id=user, lang=lang)
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, body)
        return body

    def settings(self, **cfg):
        return self.api("settings", cfg, "PUT")["settings"]

    def test_licenses_and_attestation_apply_to_reads_and_writes(self):
        runner = SimpleNamespace(state=SimpleNamespace(root=self.root), license=Mock())
        runner.license.status.return_value = dict(valid=False, code="LICENSE_SUSPENDED")
        with patch.object(ui, "ThreadingHTTPServer") as factory:
            ui.server(runner)
            handler = factory.call_args.args[1]
        for method in ("GET", "POST"):
            for safety, status in (("true", 403), ("false", 402)):
                with patch.dict(os.environ, BLASTO_CORE_SAFETY_REQUIRED=safety):
                    raw = (f"{method} /api/intake/bugs HTTP/1.0\r\nHost: example.test\r\n"
                           f"Authorization: Bearer {TOKEN}\r\nContent-Length: 0\r\n\r\n").encode()
                    sock = Mock()
                    sock.makefile.return_value = io.BytesIO(raw)
                    handler(sock, ("127.0.0.1", 12), Mock())
                    self.assertIn(f" {status} ".encode(), sock.sendall.call_args_list[0].args[0])
        self.assertFalse((self.root / "fleet.json").exists())

    def test_admin_gate_and_personal_ownership(self):
        self.api("bugs", token="bad", status=401)
        self.api("simulate-error", {}, status=403)
        os.environ["BLASTO_INTAKE_DEV"] = "true"
        self.api("/api/users", dict(id="member", username="member", core_role="member",
                                    projects={"default": "contributor"}), user="owner")
        token = self.api("/api/users/member/token", {}, user="owner")["token"]
        self.api("simulate-error", {}, status=403, token=token)
        item = self.api("bugs", dict(BUG, owner_user_id="bob"), user="bob", token=token)["item"]
        self.assertEqual(item["owner_user_id"], "member")
        self.assertFalse(self.api("bugs", user="bob")["items"])
        self.api("bugs/" + item["id"], {"notes": "edit"}, "PATCH", status=404, user="bob")
        self.settings(mode="pr_only", min_occurrences=1)
        synthetic = self.api("simulate-error", {})["item"]
        self.assertEqual((synthetic["status_code"], synthetic["state"]), (500, "building"))

    def test_telemetry_otlp_and_privacy(self):
        self.settings(mode="pr_only", slow_request_ms=30, cpu_time_ms=20, max_log_lines=2, max_stack_bytes=7)
        resource = dict(attributes=[attr("service.name", "sync")])
        logs = [dict(severityNumber=9, body=dict(stringValue="ok")), dict(severityNumber=17,
                body=dict(stringValue="Bearer abcDEF123 failed"), attributes=[attr("api_key", "dontkeep")])]
        span = dict(name="POST", status=dict(code=2), attributes=[attr("http.route", "/billing"),
                    attr("http.response.status_code", "502")], events=[dict(name="exception", attributes=[
                        attr("exception.type", "Timeout"), attr("exception.stacktrace", "éééé")])])
        items = self.api("telemetry", dict(resourceLogs=[dict(resource=resource, scopeLogs=[dict(logRecords=logs)])],
                         resourceSpans=[dict(resource=resource, scopeSpans=[dict(spans=[span])])]))["items"]
        self.assertEqual(len(items), 2)
        self.assertEqual(items[0]["service"], "sync")
        self.assertEqual((items[1]["exception_class"], items[1]["stack_trace"], items[1]["status_code"]),
                         ("Timeout", "ééé", 502))
        self.assertEqual(items[1]["guardrail_decision"], "min_occurrences")
        for actor in ("actor-one", "actor-two"):
            resource["attributes"] = [attr("service.name", "sync"), attr("user.id", actor), attr("session.id", actor)]
            seen = self.api("telemetry", dict(resourceSpans=[dict(resource=resource, scopeSpans=[dict(spans=[span])])]))
        self.assertEqual(seen["item"]["distinct_sessions"], 2)
        self.assertEqual(seen["item"]["distinct_users"], 2)
        self.assertNotIn("actor-one", (self.root / "fleet.json").read_text())
        events = [dict(message="normal", duration_ms=29), dict(message="slow", duration_ms=30, logs=["x", "y", "z"]),
                  dict(message="busy", cpu_time_ms=20)]
        batch = self.api("telemetry", dict(events=events))["items"]
        self.assertEqual(len(batch), 2)
        self.assertEqual(batch[0]["logs"], "x\ny")
        private = "api_key=private9 password=hide123 a@sample.org 123-45-6789 4111 1111 1111 1111"
        self.api("bugs", dict(BUG, description=private, stack_trace="-----BEGIN PRIVATE KEY-----\nsecrettext"))
        self.assertNotRegex((self.root / "fleet.json").read_text(),
                            "abcDEF123|dontkeep|private9|hide123|sample.org|6789|4111|secrettext")

    def test_attachments_features_and_state(self):
        png = b"\x89PNG\r\n\x1a\n"
        file = dict(name="mock.png", content_type="image/png", base64=base64.b64encode(png).decode())
        body = dict(description="Make it easier", attachments=[file])
        item = self.api("feature-requests", body)["item"]
        self.assertEqual(item["state"], "needs_info")
        self.assertIn("Expected", item["whats_missing"])
        self.assertEqual((self.root / item["attachments"][0]["key"]).read_bytes(), png)
        self.assertEqual(self.api("feature-requests", body)["item"]["demand_count"], 2)
        other = self.api("feature-requests", FEATURE)["item"]
        self.assertEqual((other["spec_module"], other["state"]), ("jobs", "ready"))
        self.assertTrue(item["score"] < other["score"] <= 100)
        conflict = self.api("feature-requests", dict(FEATURE, description="Other", module="email"))["item"]
        self.assertTrue(conflict["spec_conflict"])
        path = "feature-requests/" + other["id"]
        self.api(path, dict(state="bogus"), "PATCH", 400)
        self.api(path, dict(state="approved_for_pr", notes="yes"), "PATCH")
        self.assertEqual(self.api("feature-requests?state=approved_for_pr")["items"][0]["notes"], "yes")
        self.assertEqual(self.api("feature-requests?sort=demand_count")["items"][0]["id"], item["id"])
        for files, code in (([file]*6, 413), ([dict(file, content_type="text/html")], 400),
                            ([dict(file, base64=base64.b64encode(bytes(5242881)).decode())], 413)):
            self.api("feature-requests", dict(FEATURE, attachments=files), status=code)
        self.settings(mode="pr_only")
        self.assertEqual(self.api(path + "/build-pr", {})["item"]["state"], "building")

    def test_encrypted_byok_scoped_to_live_builder(self):
        self.api("settings", dict(min_occurrences=-1), "PUT", 400)
        model = "gpt-6.3-astra"
        provider = dict(type="openai_compatible", model=model, options=dict(
            base_url="https://api.openai.com/v1", api_key_env="OPENAI_API_KEY"))
        self.api("/api/config", dict(providers=dict(openai=provider), allow_paid_fallback=True), "PUT")
        builder = dict(mode="byok", provider="openai", model=model, api_key="sensitive-value")
        self.settings(pr_builder=builder, mode="pr_only", min_occurrences=1)
        self.assertTrue(self.api("settings")["settings"]["pr_builder"]["configured"])
        self.assertFalse(self.api("settings", user="bob")["settings"]["pr_builder"]["configured"])
        item = self.api("bugs", BUG)["item"]
        self.assertNotIn("sensitive-value", str(self.api("settings")))
        for path in self.root.glob("*.json"):
            self.assertNotIn("sensitive-value", path.read_text())
        state = self.fleet.peek()
        job = state["queues"]["default"][item["task_id"]]
        providers = lease_providers(state, SecretStore(self.root), dict(providers=["openai"]), "default", job)
        self.assertEqual(providers["openai"][2], "sensitive-value")

    def test_automatic_and_manual_pr_only(self):
        item = self.api("bugs", dict(BUG, user_id="A", session_id="one"))["item"]
        self.assertEqual(item["guardrail_decision"], "min_occurrences")
        self.settings(mode="pr_only", min_occurrences=2)
        path = "bugs/" + item["id"]
        self.api(path, dict(assignment="eng", triage_notes="ready"), "PATCH")
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda i: self.api("bugs", dict(BUG, user_id="B", session_id="two")), range(2)))
        result, = self.api("bugs?fingerprint=" + item["id"])["items"]
        self.assertEqual((result["occurrences"], result["distinct_users"], result["distinct_sessions"]), (3, 2, 2))
        self.assertTrue(item["severity"] < result["severity"] <= 100)
        self.assertEqual((result["state"], result["assignment"]), ("building", "eng"))
        job, = self.fleet.peek()["queues"]["default"].values()
        self.assertTrue(job["pr_only"])
        self.assertFalse(job["auto_merge"] or job["auto_deploy"])
        self.assertEqual((job["task_id"], job["owner_user_id"]), (result["task_id"], "alice"))
        self.settings(mode="alert_only", max_tasks_per_hour=5)
        self.assertEqual(self.api("settings")["settings"]["mode"], "pr_only")
        feature = self.api("feature-requests", FEATURE)["item"]
        path = "feature-requests/" + feature["id"]
        self.api(path, dict(state="approved_for_pr"), "PATCH")
        self.assertEqual(self.api(path + "/build-pr", {})["item"]["state"], "building")

    def test_limits_and_storm(self):
        for setting in ("max_tasks_per_hour", "max_tasks_per_day", "max_open_autofix_prs", "max_pending_queue_depth",
                        "storm_threshold"):
            self.api("settings", dict(mode="pr_only", min_occurrences=1, **{setting: int(setting == "storm_threshold")}),
                     "PUT", user=setting)
            if setting == "storm_threshold":
                self.api("feature-requests", FEATURE, user=setting)
            res = self.api("bugs", BUG, user=setting, status=429 if setting == "max_pending_queue_depth" else 200)
            self.assertEqual(res["code"] if "code" in res else res["item"]["guardrail_decision"], setting)

    def test_window_and_cooldown(self):
        self.settings(mode="pr_only", min_occurrences=2, window_minutes=1)
        with patch("blasto_node.fleet.time.time", return_value=1700000000):
            self.api("bugs", BUG)
        with patch("blasto_node.fleet.time.time", return_value=1700000061):
            self.assertEqual(self.api("bugs", BUG)["item"]["guardrail_decision"], "min_occurrences")
            task = self.api("bugs", BUG)["item"]
            state = self.fleet.peek()
            state["queues"]["default"][task["task_id"]]["status"] = "blocked"
            (self.root / "fleet.json").write_text(json.dumps(state))
            self.assertEqual(self.api("bugs", BUG)["item"]["guardrail_decision"], "fingerprint_cooldown_hours")

    def test_ai_only_by_explicit_shortlist(self):
        self.settings(mode="pr_only", scoring_mode="shortlist_ai", ai_triage="shortlist_only", ai_triage_daily_cap=1)
        item = self.api("bugs", BUG)["item"]
        self.assertFalse(item["triage_task_id"])
        path = "bugs/" + item["id"]
        result = self.api(path, dict(ai_triage=True), "PATCH")["item"]
        self.assertEqual(self.api("/api/jobs/" + result["triage_task_id"])["kind"], "research")
        self.assertEqual(self.api(path, dict(ai_triage=True), "PATCH", 409)["code"], "ai_triage_daily_cap")

    def test_contract_projection_and_shared_fingerprint(self):
        from blasto_node.intake import RULES
        spec = json.loads((Path(__file__).parents[1] / "spec/service.blastospec").read_text())
        self.assertEqual(RULES["modules"], [
            dict(name=c["id"].split(".")[1], paths=sorted({e["path"] for e in c["endpoints"]}))
            for c in spec["provides"]])
        event = dict(title="Crash", route="/api/tasks/submit", status_code=500, attributes=dict(api_key="omit-this"))
        item = self.api("telemetry", event)["item"]
        self.assertEqual(item["fingerprint"], "a4cc035e796065f5f31f51aa37f175af20d00b58ee2f5eefe0956df8c7c8a31f")
        self.assertEqual(self.api("bugs", event)["item"]["occurrences"], 2)
        self.assertNotIn("omit-this", (self.root / "fleet.json").read_text())
        self.api("telemetry", dict(resourceLogs=5000000), status=400)

    def test_alerts_url_attachments_and_v1_aliases(self):
        alert = dict(source="pagerduty", title="Checkout latency", description="p99 above budget",
                     severity="high", status="firing", summary="Checkout latency", dedup_key="pagerduty:1",
                     service="checkout", stack_trace="timeout")
        item = self.api("alerts", alert)["item"]
        self.assertEqual(item["title"], "Checkout latency")
        self.assertEqual(item["guardrail_decision"], "min_occurrences")
        self.assertTrue(self.api("/v1/intake/alerts", dict(alert, title="Checkout latency 2"))["ok"])
        shot = "https://cdn.example/shot.png"
        feature = self.api("feature-requests", dict(FEATURE, attachments=[shot]))["item"]
        self.assertEqual(feature["attachments"][0]["url"], shot)
        self.assertEqual(feature["attachments"][0]["key"], "")
        linked = self.api("feature-requests", dict(FEATURE, description="Linked mock",
                                                   attachments=[dict(url=shot, name="shot.png")]))["item"]
        self.assertEqual(linked["attachments"][0]["url"], shot)
        bug = self.api("bugs", dict(title="Form crash", attachments=[shot]))["item"]
        self.assertEqual(bug["attachments"][0]["url"], shot)
        self.api("feature-requests", dict(FEATURE, attachments=["javascript:alert(1)"]), status=400)
        self.api("feature-requests", dict(FEATURE, attachments=["https://user:pass@cdn.example/shot.png"]), status=400)
        aliased = self.api("/v1/intake/bugs", dict(title="Alias crash", route="/api/tasks/submit", status_code=500))
        self.assertEqual(aliased["item"]["title"], "Alias crash")
        titled = self.api("/v1/intake/features", dict(title="Filter jobs by owner"))["item"]
        self.assertEqual(titled["description"], "Filter jobs by owner")
        self.assertTrue(self.api("/v1/intake/telemetry", dict(message="slow", duration_ms=5000, status_code=200))["ok"])
        self.assertEqual(self.api("/v1/intake/settings")["settings"]["mode"], "pr_only")
        self.api("/v1/intake/unknown", {}, status=404)

    def test_multipart_and_spanish_projection(self):
        from blasto_node.intake import multipart
        body = multipart("multipart/form-data; boundary=bound",
                         b'--bound\r\nContent-Disposition: form-data; name="description"\r\n\r\nDesign\r\n'
                         b'--bound\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n'
                         b'Content-Type: application/pdf\r\n\r\n%PDF-1.5\r\n--bound--\r\n')
        item = self.api("feature-requests", body, lang="es")["item"]
        self.assertIn("Falta", item["whats_missing"])
        self.assertEqual((self.root / item["attachments"][0]["key"]).read_bytes(), b"%PDF-1.5")
