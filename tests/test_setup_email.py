import json
import os
import tempfile
import unittest
from unittest.mock import patch

from blasto_node.email_service import outbox
from blasto_node.fleet import Denied, Fleet


class SetupEmail(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"BLASTO_INVITE_CODES": "TEST"}, clear=True))
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        outbox.clear()
        self.addCleanup(outbox.clear)
        self.email = {"email": "owner@example.org"}
        self.credentials = dict(username="admin", password="initial", **self.email)
        self.cookie = self.call("/auth/setup", dict(self.credentials, invite_code="TEST"))[2].split(";")[0]

    def call(self, path, data=None, cookie="", method=None):
        base = "https://core.example.org"
        return self.fleet.handle(method or ("GET" if data is None else "POST"), path, data or {},
                                 "", base, cookie, origin=base)

    def test_codes(self):
        self.assertEqual([m["kind"] for m in outbox], ["welcome_signup", "email_verification"])
        code = {"token": outbox[-1]["text"].split()[-1]}
        verify = "/api/auth/verify-email/confirm"
        self.assertTrue(self.call(verify, code)["ok"])
        self.assertEqual(self.call(verify, code)[0], 400)
        self.assertTrue(self.call("/api/email/status", cookie=self.cookie)["verified"])
        forgot = "/api/auth/forgot-password"
        unknown, known = self.call(forgot, {"email": "unknown@example.org"}), self.call(forgot, self.email)
        self.assertEqual(unknown, known)
        self.assertTrue(known["ok"])
        self.assertIn("mail_configured", known)
        self.assertTrue(known["recovery_email_set"])
        self.call(forgot, self.email)
        self.assertEqual(len(outbox), 3)
        reset = "/api/auth/reset-password"
        data = dict(token=outbox[-1]["text"].split()[-1], password="changed")
        state = (self.fleet.root / "fleet.json").read_text()
        self.assertNotIn(data["token"], state)
        token = json.loads(state)["owner"]["password_reset"]
        self.assertEqual(token["expires"] - token["issued"], 1800)
        with patch("time.time", return_value=token["expires"]):
            self.assertEqual(self.call(reset, data)[0], 400)
        self.assertTrue(self.call(reset, data)["ok"])
        self.assertEqual(outbox[-1]["kind"], "security_alert")
        bare = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        bare.handle("POST", "/auth/setup", dict(username="admin", password="initial", invite_code="TEST"),
                    "", "https://core.example.org", origin="https://core.example.org")
        missing = bare.handle("POST", forgot, {"email": "owner@example.org"}, "", "https://core.example.org",
                              origin="https://core.example.org")
        self.assertFalse(missing["recovery_email_set"])
        self.assertEqual(self.call(reset, data)[0], 400)
        with self.assertRaises(Denied):
            self.call("/api/email/status", cookie=self.cookie)
        self.assertEqual(self.call("/auth/login", dict(self.credentials, password="changed"))[0], 200)

    def test_session_alias(self):
        self.assertTrue(self.cookie.startswith("blasto_core="))
        previous = self.cookie.replace("blasto_core=", "foreman=")
        self.assertTrue(self.call("/api/auth/me", cookie=previous)["authenticated"])
        with self.assertRaises(Denied):
            self.call("/api/auth/me", cookie=previous + "; blasto_core=invalid")

    def test_settings(self):
        with self.assertRaises(Denied):
            self.call("/api/email/test", {})
        guide = "/api/setup/walkthrough"
        result = self.call(guide, cookie=self.cookie)
        self.assertEqual([s["status"] for s in result["steps"]],
                         ["complete", "complete", "pending", "pending", "optional", "optional"])
        self.call(guide + "/progress", dict(dismissed=True, client="bots-app"), self.cookie)
        result = self.call(guide, cookie=self.cookie)
        self.assertTrue(result["progress"]["dismissed"])
        self.assertEqual(result["steps"][-1]["status"], "complete")
        for client in ("bots-mobile", "vibe-mobile", "vibe-app"):
            result = self.call(guide + "/progress", dict(client=client), self.cookie)
            self.assertIn(client, result["progress"]["clients"])
        path = "/api/notifications/email/preferences"
        self.call(path, dict(activity=False, security=False), self.cookie, "PUT")
        prefs = self.call(path, cookie=self.cookie)
        self.assertFalse(prefs["activity"])
        self.assertNotIn("security", prefs)
        for event in ("space_invite", "milestone", "2fa_enabled"):
            self.call("/api/email/event", dict(event=event), self.cookie)
        self.assertEqual(self.call("/api/email/test", {}, self.cookie)["mode"], "outbox")
        self.assertEqual([m["kind"] for m in list(outbox)[2:]], ["invite", "security_alert", "notification"])
        for m in outbox:
            self.assertIn("Blasto", m["html"])
            self.assertIn("Blasto", m["text"])

    def test_rest_delivery(self):
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="account", CLOUDFLARE_EMAIL_API_TOKEN="test-token",
                        EMAIL_FROM="sender@example.org", EMAIL_FROM_NAME="Blasto Core", EMAIL_REPLY_TO="help@example.org"), \
                patch("urllib.request.build_opener") as opener:
            post = opener.return_value.open
            post.return_value.__enter__.return_value.read.return_value = b'{"success":true}'
            self.assertEqual(self.call("/api/email/test", {}, self.cookie), {"ok": True, "mode": "cloudflare"})
            request = post.call_args.args[0]
            self.assertEqual(request.full_url, "https://api.cloudflare.com/client/v4/accounts/account/email/sending/send")
            self.assertEqual(request.get_header("Authorization"), "Bearer test-token")
            payload = json.loads(request.data)
            self.assertEqual(payload["from"], {"address": "sender@example.org", "name": "Blasto Core"})
            self.assertEqual(payload["reply_to"], "help@example.org")
            self.assertTrue(payload["html"] and payload["text"])
            self.assertEqual(self.call("/api/setup/walkthrough", cookie=self.cookie)["steps"][2]["status"], "complete")

    def test_local_notification_and_provider_isolation(self):
        from types import SimpleNamespace
        from blasto_node.email_service import local_update
        from blasto_node.providers.base import execution_env

        local_update(self.fleet.root, SimpleNamespace(task_id="T1", status="needs_human"))
        self.assertIn("T1", outbox[-1]["text"])
        self.assertNotIn("CLOUDFLARE_EMAIL_API_TOKEN", execution_env({"CLOUDFLARE_EMAIL_API_TOKEN": "private"}))
        self.assertNotIn("APP_PASSWORD", execution_env({"APP_PASSWORD": "private"}))

    def test_provider_config_encryption_and_redaction(self):
        secret = "app-password-secret"
        saved = self.call("/api/email/config", dict(provider="apple", username="owner@icloud.com",
                         **{"from": "owner@icloud.com"}, password=secret), self.cookie, "PUT")
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["mode"], "apple")
        self.assertTrue(saved["config"]["has_password"])
        self.assertNotIn(secret, json.dumps(saved))
        raw = (self.fleet.root / "fleet.json").read_text()
        self.assertNotIn(secret, raw)
        self.assertIn("sealed", json.loads(raw)["email_provider"])
        status = self.call("/api/email/status", cookie=self.cookie)
        self.assertEqual(status["mode"], "apple")
        self.assertTrue(status["configured"])
        self.assertEqual(status["provider"], "apple")
        self.assertNotIn(secret, json.dumps(status))
        self.assertNotIn("password", status["config"])
        config = self.call("/api/email/config", cookie=self.cookie)
        self.assertEqual(config["providers"], ["cloudflare", "gmail", "microsoft", "apple", "smtp"])
        self.assertNotIn(secret, json.dumps(config))

    def test_provider_selection_and_sending(self):
        self.call("/api/email/config", dict(provider="gmail", token="gmail-token", transport="api",
                  **{"from": "owner@example.org"}), self.cookie, "PUT")
        with patch("urllib.request.build_opener") as opener:
            post = opener.return_value.open
            post.return_value.__enter__.return_value.read.return_value = b"{}"
            self.assertEqual(self.call("/api/email/test", {}, self.cookie), {"ok": True, "mode": "gmail"})
            request = post.call_args.args[0]
            self.assertEqual(request.full_url, "https://www.googleapis.com/gmail/v1/users/me/messages/send")
            self.assertEqual(request.get_header("Authorization"), "Bearer gmail-token")
            self.assertIn("raw", json.loads(request.data))
        self.call("/api/email/config", dict(provider="microsoft", token="graph-token", transport="graph",
                  **{"from": "owner@example.org"}), self.cookie, "PUT")
        with patch("urllib.request.build_opener") as opener:
            post = opener.return_value.open
            post.return_value.__enter__.return_value.read.return_value = b""
            self.assertEqual(self.call("/api/email/test", {}, self.cookie)["mode"], "microsoft")
            request = post.call_args.args[0]
            self.assertEqual(request.full_url, "https://graph.microsoft.com/v1.0/me/sendMail")
            self.assertEqual(json.loads(request.data)["message"]["toRecipients"][0]["emailAddress"]["address"],
                             "owner@example.org")
        self.call("/api/email/config", dict(provider="smtp", smtp_host="smtp.example.org", smtp_port=587,
                  username="owner@example.org", password="smtp-secret", **{"from": "owner@example.org"}),
                  self.cookie, "PUT")
        with patch("blasto_node.email_service.smtp_deliver", return_value=True) as smtp:
            self.assertEqual(self.call("/api/email/test", {}, self.cookie), {"ok": True, "mode": "smtp"})
            self.assertEqual(smtp.call_args.args[0]["smtp_host"], "smtp.example.org")
            self.assertEqual(smtp.call_args.args[0]["password"], "smtp-secret")
        self.call("/api/email/config", dict(provider="apple", username="owner@icloud.com",
                  password="icloud-secret", **{"from": "owner@icloud.com"}), self.cookie, "PUT")
        with patch("blasto_node.email_service.smtp_deliver", return_value=True) as smtp:
            self.assertEqual(self.call("/api/email/test", {}, self.cookie)["mode"], "apple")
            self.assertEqual(smtp.call_args.args[0]["provider"], "apple")
        self.assertEqual(self.call("/api/setup/walkthrough", cookie=self.cookie)["steps"][2]["title"], "Email delivery")
