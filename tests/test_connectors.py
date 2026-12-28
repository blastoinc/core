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
from blasto_node.connectors import replied, validate_url, verify_webhook
from blasto_node.fleet import Fleet
from blasto_node.i18n import t as translate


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

    def test_client_key(self):
        """TikTok calls the client ID a client key."""
        env = dict(BLASTO_OAUTH_MODE="direct", BLASTO_OAUTH_TIKTOK_CLIENT_ID="key", BLASTO_OAUTH_TIKTOK_CLIENT_SECRET="confidential-test")
        with patch.dict(os.environ, env):
            start = self.api("oauth/tiktok/start", {})
            params = parse_qs(urlsplit(start["authorize_url"]).query)
            self.assertEqual((params["client_key"], params.get("client_id")), (["key"], None))
            with patch("blasto_node.connectors.exchange", return_value=dict(
                    access_token="private-test", refresh_token="refresh-test")) as send:
                account = self.api("oauth/tiktok/callback", dict(code="returned", state=start["state"]))["account"]
                self.api("oauth/tiktok/refresh", dict(account_id=account["id"]))
            for call, kind in zip(send.call_args_list, ("authorization_code", "refresh_token"), strict=True):
                form = call.args[1]
                self.assertEqual((form["grant_type"], form["client_key"], form["client_secret"], "client_id" in form),
                                 (kind, "key", "confidential-test", False))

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
                self.api("oauth/google/refresh", dict(account_id=account["id"]))
                self.assertEqual(
                    send.call_args.args[1]["refresh_token"], "refresh-test"
                )
                self.api("oauth/google/revoke", dict(account_id=account["id"]))
                self.assertEqual(self.api("accounts")["accounts"], [])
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
            # A browser goes back to the dashboard, whether the sign-in worked or its state was already used.
            state = self.api("oauth/google/start", {})["state"]
            with patch("blasto_node.connectors.exchange", return_value=dict(access_token="private-test")):
                for location in ("/?oauth=connected#settings", "/?oauth=connect#settings"):
                    returned = self.fleet.handle(
                        "GET",
                        "/api/connectors/oauth/google/callback?code=returned&state=" + state,
                        {},
                        "Bearer admin",
                        "https://core.blasto.dev",
                    )
                    self.assertEqual(returned, (302, location, ""))
                    accounts = self.api("accounts")["accounts"]
                    self.assertEqual(len(accounts), 1)
            self.api("accounts/" + accounts[0]["id"], m="DELETE")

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

    def cloudflare(self, replies, token="cfut_test_token_123", **fields):
        """Save a connection, test it against scripted replies and return the paths Core asked for."""
        base = "https://api.cloudflare.com/client/v4/"
        paths = []

        def send(method, url, headers, body=None):
            self.assertEqual((method, body), ("GET", None))
            self.assertEqual(headers["Authorization"], "Bearer " + token)
            self.assertTrue(url.startswith(base))
            paths.append(url.removeprefix(base))
            reply = replies.get(paths[-1])
            if reply is None:
                raise ValueError()  # What request() does with a 4xx.
            return reply

        saved = self.api("accounts", dict(provider="cloudflare", token=token, **fields))["account"]
        with patch("blasto_node.connectors.request", side_effect=send):
            code, body, _ = self.check_account(saved["id"])
        self.assertNotIn(token, json.dumps(body))
        return code, body, paths, saved

    def check_account(self, ident):
        result = self.fleet.handle(
            "POST", "/api/connectors/accounts/" + ident + "/test", {}, "Bearer admin", "https://core.blasto.dev"
        )
        return result if isinstance(result, tuple) else (200, result, "")

    def test_cloudflare_tokens(self):
        account = "023e105f4ecef8ad9ca31a8372d0c353"
        verify = f"accounts/{account}/tokens/verify"

        def ok(result):
            return dict(success=True, errors=[], messages=[], result=result)

        active, owned = ok(dict(status="active")), "cfat_test_token_123"
        denied = dict(success=False, errors=[dict(code=1000, message="Invalid API Token")], result=None)
        for replies, token, fields, asked in (
            ({"user/tokens/verify": active}, "cfut_test_token_123", {}, ["user/tokens/verify"]),
            ({"accounts": ok([dict(id=account)])}, "legacy_test_token", {}, ["user/tokens/verify", "accounts"]),
            ({verify: active}, owned, dict(account_id=account), [verify]),
            ({verify: active}, owned, dict(CLOUDFLARE_ACCOUNT_ID=f" {account} "), [verify]),
            ({verify: active}, owned, dict(credentials=dict(account_id=account)), [verify]),
            ({f"accounts/{account}": ok(dict(id=account))}, owned, dict(account_id=account),
             [verify, f"accounts/{account}"]),
            ({verify: denied, "user/tokens/verify": active}, "cfut_test_token_123", dict(account_id=account),
             [verify, f"accounts/{account}", "user/tokens/verify"]),
            ({"accounts": ok([dict(id=account)])}, owned, {}, ["accounts"]),
        ):
            with self.subTest(asked=asked, fields=fields):
                code, body, paths, saved = self.cloudflare(replies, token, **fields)
                self.assertEqual((code, paths), (200, asked))
                self.assertEqual(body["account"]["health"], "ok")
                self.assertEqual(saved.get("provider_account_id"), account if fields else None)
        for replies, token, fields, key in (
            ({}, owned, {}, "hub_account_id_needed"),
            ({"accounts": ok([])}, owned, {}, "hub_account_id_needed"),
            ({}, "cfut_test_token_123", {}, "hub_cloudflare_rejected"),
            ({"user/tokens/verify": denied, "accounts": denied}, "cfut_test_token_123", {}, "hub_cloudflare_rejected"),
            ({"user/tokens/verify": dict(active, success=False)}, "cfut_test_token_123", {}, "hub_cloudflare_rejected"),
            ({verify: ok(dict(status="disabled")), f"accounts/{account}": ok({})}, owned, dict(account_id=account),
             "hub_cloudflare_rejected"),
        ):
            with self.subTest(key=key, replies=replies):
                code, body, paths, _ = self.cloudflare(replies, token, **fields)
                self.assertEqual((code, body["error"]), (400, translate(key, "en")))
                self.assertNotIn("Invalid API Token", json.dumps(body))

    def test_cloudflare_account_id(self):
        account = "023e105f4ecef8ad9ca31a8372d0c353"
        token = "cfat_test_token_123"
        for value in ("../../user", account[:-1], account + "0", "g" + account[1:], account + "/..", 42):
            body = self.api("accounts", dict(provider="cloudflare", token=token, account_id=value), status=400)
            self.assertEqual(body["error"], translate("hub_account_id_invalid", "en"))
        self.assertEqual(self.api("accounts")["accounts"], [])
        # An account ID is not a credential on its own.
        self.api("accounts", dict(provider="cloudflare", credentials=dict(account_id=account)), status=400)
        ident = self.api("accounts", dict(provider="cloudflare", token=token))["account"]["id"]
        row = self.api("accounts/" + ident, dict(account_id=account), "PATCH")["account"]
        self.assertEqual(row["provider_account_id"], account)
        row = self.api("accounts/" + ident, dict(account_label="Work"), "PATCH")["account"]
        self.assertEqual((row["account_label"], row["provider_account_id"]), ("Work", account))
        for body in (dict(account_id=""), *(dict(credentials=dict(account_id=x)) for x in ("", " ", None))):
            self.api("accounts/" + ident, dict(account_id=account), "PATCH")
            row = self.api("accounts/" + ident, body, "PATCH")["account"]
            self.assertNotIn("provider_account_id", row)
        # The list action still works with the empty error list that Cloudflare always sends.
        self.http.return_value = dict(success=True, errors=[], result=[dict(id=account)])
        self.api("actions/invoke", dict(account_id=ident, action="profile"))
        for reply in (dict(success=True, errors=[dict(message="No access")]), dict(success=False, errors=[])):
            self.http.return_value = reply
            self.api("actions/invoke", dict(account_id=ident, action="profile"), status=400)

    def test_provider_errors(self):
        for reply in ({}, dict(errors=[]), dict(errors={}), dict(errors=None), dict(errors=""), dict(ok=True),
                      dict(success=True, errors=[]), dict(success=False)):
            self.assertTrue(replied(reply, "github"), reply)
        for reply in (dict(ok=False), dict(errors=[dict(message="No")]), dict(errors="Invalid API key"),
                      dict(errors=dict(base=["No"])), dict(success=False, errors=[])):
            self.assertFalse(replied(reply, "github"), reply)
        self.assertFalse(replied(dict(success=False), "cloudflare"))

    def test_categories(self):
        body = self.api("providers")
        groups = {}
        for p in body["providers"]:
            groups.setdefault(p["category"], set()).add(p["provider"])
        self.assertEqual(set(groups), {
            "Hosting & Cloud", "Code & Ops", "Email & Calendar", "Chat & Messaging", "Projects & Docs",
            "Business & Billing", "AI & Voice", "Files & Design", "Custom"})
        self.assertEqual(set(body["categories"]), set(groups))
        self.assertLessEqual({"cloudflare", "vercel"}, groups["Hosting & Cloud"])
        self.assertLessEqual({"github", "gitlab", "bitbucket", "codemagic", "sentry", "datadog", "pagerduty",
                              "newrelic"}, groups["Code & Ops"])
        legacy = self.fleet.handle("GET", "/api/connections/catalog", {}, "Bearer admin", "https://core.blasto.dev")
        for item in legacy["catalog"]:
            self.assertIn(item["provider"], groups[item["category"]])
        self.assertEqual(
            self.api("accounts", dict(provider="vercel", token="private-test"))["account"]["category"],
            "Hosting & Cloud")
