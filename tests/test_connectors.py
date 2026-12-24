import hashlib
import hmac
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from blasto_node.auth import challenge
from blasto_node.connections import CATALOG
from blasto_node.connectors import validate_url, verify_webhook
from blasto_node.fleet import Fleet


class Connectors(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root = Path(t.name)
        self.fleet = Fleet(self.root)
        env = patch.dict(
            os.environ,
            dict(
                CORE_API_TOKEN="admin",
                BLASTO_PUBLIC_URL="https://core.blasto.dev",
                BLASTO_OAUTH_GOOGLE_CLIENT_ID="app",
                BLASTO_OAUTH_GOOGLE_CLIENT_SECRET="confidential-test",
                BLASTO_ALLOW_LOCAL_CONNECTORS="0",
            ),
            clear=True,
        )
        env.start()
        self.addCleanup(env.stop)
        http = patch(
            "blasto_node.connectors.request",
            return_value=dict(id="42", access_token="private-test"),
        )
        self.http = http.start()
        self.addCleanup(http.stop)

    def api(self, path, data=None, m=None, status=200):
        result = self.fleet.handle(
            m or ("POST" if data is not None else "GET"),
            "/api/connectors/" + path,
            data or {},
            "Bearer admin",
            "https://core.blasto.dev",
        )
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, path)
        self.assertEqual(body["api_version"], "2026-12-22")
        self.assertIn("capabilities", body)
        self.assertNotRegex(
            json.dumps(body), "private-test|refresh-test|confidential-test"
        )
        return body

    def test_registry(self):
        providers = self.api("providers")["providers"]
        self.assertEqual(len(providers), len(CATALOG))
        for (
            p
        ) in "jira sentry datadog pagerduty stripe discord supabase cloudflare azure google microsoft microsoft_teams github".split():
            self.assertTrue(CATALOG[p]["oauth"]["pkce"])
            self.assertEqual(CATALOG[p]["auth_modes"], ["oauth", "api_key"])

    def test_oauth(self):
        for mode in ["broker", "direct"]:
            os.environ["BLASTO_OAUTH_MODE"] = mode
            start = self.api("oauth/google/start", {})
            u = urlsplit(start["authorize_url"])
            self.assertEqual(
                u.hostname,
                "oauth.blasto.dev" if mode == "broker" else "accounts.google.com",
            )
            params = parse_qs(u.query)
            cb = dict(code="returned", state=start["state"])
            with patch(
                "blasto_node.connectors.exchange",
                return_value=dict(
                    access_token="private-test", refresh_token="refresh-test"
                ),
            ) as send:
                account = self.api("oauth/google/callback", cb)["account"]
                grant = send.call_args.args[1]
                self.assertEqual(
                    challenge(grant["code_verifier"]), params["code_challenge"][0]
                )
                self.assertEqual(
                    grant["redirect_uri"],
                    (
                        "https://oauth.blasto.dev/callback/google"
                        if mode == "broker"
                        else "https://core.blasto.dev/api/connectors/oauth/google/callback"
                    ),
                )
                self.api("oauth/google/callback", cb, status=400)
            start = self.api("oauth/google/start", {})
            cancelled = self.fleet.handle(
                "GET",
                "/api/connectors/oauth/google/callback?error=access_denied&state=" + start["state"],
                {},
                "Bearer admin",
                "https://core.blasto.dev",
            )
            self.assertEqual(cancelled[0], 302)
            self.assertEqual(cancelled[1], "/?oauth=connect#settings")
                self.api("oauth/google/refresh", dict(account_id=account["id"]))
                self.assertEqual(
                    send.call_args.args[1]["refresh_token"], "refresh-test"
                )
                self.api("oauth/google/revoke", dict(account_id=account["id"]))
                self.assertEqual(self.api("accounts")["accounts"], [])

    def account(self, p):
        return self.api("accounts", dict(provider=p, token="private-test"))["account"][
            "id"
        ]

    def test_operations(self):
        id = self.account("microsoft")
        other = self.account("microsoft")
        self.assertNotEqual(id, other)
        self.assertNotIn(b"private-test", (self.root / "connectors.enc").read_bytes())
        self.api("accounts/" + id, dict(account_label="Work"), "PATCH")
        self.api("accounts/" + id + "/test", {})
        for path in [
            "mail/messages",
            "mail/messages/42",
            "calendar/events",
            "calendar/calendars",
            "files",
            "files/42",
            "contacts",
            "tasks",
        ]:
            self.api(path + "?account_id=" + id + "&list_id=abc")
        mail = dict(account_id=id, to=["reader@example.org"], subject="Test", body="Hi")
        count = self.http.call_count
        for flag in (False, 1, "true"):
            self.api("mail/send", dict(mail, confirm_send=flag), status=400)
        self.assertEqual(count, self.http.call_count)
        self.api("mail/drafts", mail)
        self.api("mail/send", dict(mail, confirm_send=True))
        self.api(
            "calendar/events",
            dict(account_id=id, title="Call", start="2026-12-22T08:00:00Z"),
        )
        self.api("calendar/events", dict(account_id=id, title="Call", id="42"), "PATCH")
        self.api("tasks", dict(account_id=id, title="Call", list_id="abc"))
        self.api(
            "actions/invoke", dict(account_id=self.account("github"), action="repos")
        )
        self.api("accounts/" + id, m="DELETE")

    def test_device_bridge(self):
        self.api("apple/device-bridge")
        self.api(
            "apple/device-bridge",
            dict(snapshot=dict(reminders=[dict(title="Write")], notes=[])),
        )
        id = self.api("accounts", dict(provider="apple", auth_mode="device_bridge"))[
            "account"
        ]["id"]
        self.assertEqual(
            self.api("tasks?account_id=" + id)["items"][0]["title"], "Write"
        )

    def test_custom(self):
        for kind in ("rest", "mcp", "webhook"):
            c = self.api(
                "custom",
                dict(
                    type=kind,
                    url="https://example.org",
                    hmac_secret="private-test",
                    actions={"list": dict(method="GET", path="/items")},
                ),
            )["connector"]
            path = "custom/" + c["id"]
            self.api(path + "/test", {})
            self.api(path + "/invoke", dict(action="list", payload={"a": 1}))
            self.api(path, dict(url="http://localhost"), "PATCH", 400)
            self.api(path, m="DELETE")
        self.api("custom", dict(type="mail_dav", imap="127.0.0.1:993"), status=400)
        c = self.api(
            "custom",
            dict(
                type="mail_dav", caldav="https://example.org", password="private-test"
            ),
        )["connector"]
        self.api("custom/" + c["id"] + "/test", {})
        self.assertEqual(self.http.call_args.args[0], "PROPFIND")
        sig = "sha256=" + hmac.new(b"key", b"body", hashlib.sha256).hexdigest()
        self.assertTrue(verify_webhook("key", b"body", sig))
        self.assertFalse(verify_webhook("key", b"other", sig))
        for host in [
            "127.1",
            "127.0.0.2",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "localhost",
            "10.1.1.1",
            "172.16.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "[fe80::1]",
            "metadata.google.internal",
            "2130706433",
        ]:
            with self.assertRaises(ValueError):
                validate_url("https://" + host)
        with self.assertRaises(ValueError):
            validate_url("file:///etc")

    def test_custom_pkce(self):
        c = self.api(
            "custom",
            dict(
                type="rest",
                base_url="https://example.org",
                auth_mode="oauth2_pkce",
                credentials=dict(
                    authorize_url="https://auth.example.org/authorize",
                    token_url="https://auth.example.org/token",
                    client_id="example",
                    client_secret="confidential-test",
                ),
            ),
        )["connector"]
        grant = self.api("oauth/custom/start", dict(account_id=c["id"]))
        self.api("oauth/custom/callback", dict(state=grant["state"], code="code"))
        self.assertIn(b"code_verifier=", self.http.call_args.args[3])
        self.api("custom/" + c["id"] + "/invoke", {})
        self.assertEqual(
            self.http.call_args.args[2]["Authorization"], "Bearer private-test"
        )

    def test_legacy_broker_and_discovery(self):
        os.environ["BLASTO_OAUTH_MODE"] = "broker"

        def call(path, method):
            return self.fleet.handle(
                method,
                "/api/connections/" + path,
                {},
                "Bearer admin",
                "https://core.blasto.dev",
            )

        self.assertEqual(
            call("providers", "GET")["providers"], self.api("providers")["providers"]
        )
        start = call("oauth/google/start", "POST")[1]
        self.assertEqual(urlsplit(start["url"]).hostname, "oauth.blasto.dev")
        self.assertIn("code_challenge=", start["url"])

    def test_mail_presets_and_credentials(self):
        with patch("blasto_node.mail_adapter.SecureMailbox") as mailbox:
            c = self.api(
                "accounts",
                dict(
                    provider="imap_smtp",
                    preset="fastmail",
                    app_password="private-test",
                    email="reader@example.org",
                ),
            )["account"]
            self.api("accounts/" + c["id"] + "/test", {})
            self.assertEqual(mailbox.call_args.args, ("imap.fastmail.com", 993))
        self.api(
            "accounts",
            dict(provider="imap_smtp", preset="proton_bridge", password="private-test"),
            status=400,
        )
