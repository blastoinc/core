import base64
import io
import json
import os
import re
import tempfile
import time
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from blasto_node import databases, signing
from blasto_node.connections import CATALOG
from blasto_node.connectors import HttpError, Hub, request
from blasto_node.i18n import CATALOGS, t

# The Worker sends the same requests in cloudflare/test/connector_services.test.mjs.
REQUESTS = json.loads(Path(__file__).with_name("connector_requests.json").read_text(encoding="utf8"))
SECRET = "test_token_123"
GOOGLE = dict(BLASTO_PUBLIC_URL="https://core.test", BLASTO_OAUTH_GOOGLE_CLIENT_ID="client",
              BLASTO_OAUTH_GOOGLE_CLIENT_SECRET="test-secret")


class ConnectorServices(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.environment()
        self.calls, self.replies, self.grants = [], [{}], [{}]
        self.hub = Hub(self.root, http=self.http)
        exchange = patch("blasto_node.connectors.exchange", side_effect=self.exchange)
        exchange.start()
        self.addCleanup(exchange.stop)

    def environment(self, **values):
        env = patch.dict(os.environ, dict(values, BLASTO_CONNECTOR_KEY="synthetic"), clear=True)
        env.start()
        self.addCleanup(env.stop)

    @staticmethod
    def next(replies):
        reply = replies.pop(0) if len(replies) > 1 else replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply

    def http(self, method, url, headers, body=None, seen=None):
        """Answer with the next reply, or raise it, and record what was sent."""
        self.calls.append(dict(method=method, url=url, headers=dict(headers), body=body))
        reply = self.next(self.replies)
        if isinstance(reply, tuple):
            reply, seen["session"] = reply
        return reply

    def exchange(self, url, data, **options):
        self.calls.append(dict(method="POST", url=url, grant=dict(data)))
        return self.next(self.grants)

    def answer(self, *replies, grants=({},)):
        self.calls.clear()
        self.replies, self.grants = list(replies), list(grants)

    def api(self, path, data=None, method=None, lang="en"):
        result = self.hub.handle(method or ("GET" if data is None else "POST"), path, dict(data or {}), lang)
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        return code, body

    def saved(self, **account):
        code, body = self.api("accounts", account)
        self.assertEqual(code, 200, (account["provider"], body))
        return body["account"]

    def check(self, account, lang="en"):
        code, body = self.api("accounts/" + account["id"] + "/test", {}, lang=lang)
        self.assertNotRegex(json.dumps(body), "test_(token|app|api|old|new|refresh|secret|pass)")
        return code, body

    def failure(self, account, key, lang="en", **values):
        code, body = self.check(account, lang)
        self.assertEqual((code, body.get("error")), (400, t(key, lang, **values)))

    def test_requests(self):
        for case in REQUESTS:
            with self.subTest(case["name"]):
                account = self.saved(**case["account"])
                self.answer({})
                code, body = self.check(account)
                self.assertEqual((code, body.get("health"), body.get("note")), (200, "ok", None), body)
                self.assertEqual(len(self.calls), 1)
                call = self.calls[0]
                self.assertEqual((call["method"], call["url"]), (case["method"], case["url"]))
                self.assertEqual(call["headers"], {"Content-Type": "application/json", "Accept": "application/json",
                                                   "User-Agent": "Blasto Core", **case["headers"]})
                if "body" in case:
                    self.assertEqual(json.loads(call["body"]), case["body"])

    def test_every_service_has_a_test(self):
        missing = {p for p, item in CATALOG.items() if not item.get("operations", {}).get("profile")}
        # Databases have no web request. See test_databases.py.
        self.assertEqual(missing, {"custom", "apple", "imap_smtp", *databases.CHECKS})

    def test_aws(self):
        # The get-vanilla case of the AWS Signature Version 4 test suite.
        keys = dict(access_key_id="AKIDEXAMPLE", secret_access_key="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY")
        self.assertEqual(
            signing.aws_headers("https://example.amazonaws.com/", "service", "us-east-1", keys,
                                datetime(2015, 8, 30, 12, 36, tzinfo=timezone.utc)),
            {"x-amz-date": "20150830T123600Z", "Authorization":
                "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, "
                "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"})
        keys = dict(access_key_id="AKIDEXAMPLE", secret_access_key="test_secret")
        for extra, host, region, signed in (
            ({}, "sts.amazonaws.com", "us-east-1", "host;x-amz-date"),
            (dict(session_token="test_session", region="eu-west-1"), "sts.amazonaws.com", "us-east-1",
             "host;x-amz-date;x-amz-security-token"),
            (dict(region="cn-north-1"), "sts.cn-north-1.amazonaws.com.cn", "cn-north-1", "host;x-amz-date"),
        ):
            with self.subTest(extra=extra):
                account = self.saved(provider="aws", credentials=keys | extra)
                self.assertEqual(account.get("settings"), {"region": extra["region"]} if "region" in extra else None)
                self.answer({})
                self.assertEqual(self.check(account)[0], 200)
                call = self.calls[0]
                self.assertEqual(call["url"], f"https://{host}/?Action=GetCallerIdentity&Version=2011-06-15")
                self.assertRegex(call["headers"]["Authorization"],
                                 rf"^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\d{{8}}/{region}/sts/aws4_request, "
                                 rf"SignedHeaders={signed}, Signature=[0-9a-f]{{64}}$")
                self.assertEqual(call["headers"].get("x-amz-security-token"), extra.get("session_token"))
        self.answer(HttpError(403))
        self.failure(account, "hub_fail_key")

    def test_azure(self):
        account = self.saved(provider="azure", credentials=dict(
            tenant_id="contoso.onmicrosoft.com", client_id="app-1", client_secret="test_secret"))
        self.assertEqual(account["settings"], dict(tenant_id="contoso.onmicrosoft.com", client_id="app-1"))
        self.assertEqual(account["credential_fields"], ["client_secret"])
        self.answer(dict(access_token=SECRET), dict(value=[dict(id=SECRET)]))
        self.assertEqual(self.check(account)[0], 200)
        self.assertEqual(self.calls[0]["url"], "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token")
        self.assertEqual(parse_qs(self.calls[0]["body"].decode()), dict(
            grant_type=["client_credentials"], client_id=["app-1"], client_secret=["test_secret"],
            scope=["https://management.azure.com/.default"]))
        self.assertEqual(self.calls[1]["headers"]["Authorization"], "Bearer " + SECRET)
        self.answer(HttpError(401))
        self.failure(account, "hub_fail_key")
        self.answer(HttpError(503))
        self.failure(account, "hub_fail_server", status=503)
        self.limited(account)

    def test_client_sign_in(self):
        cases = json.loads(Path(__file__).with_name("connector_sign_ins.json").read_text(encoding="utf8"))
        for case in cases:
            with self.subTest(case["name"]):
                self.calls = []
                account, call = self.saved(**case["account"]), case.get("call")
                self.assertNotIn("test_", json.dumps(account))
                self.answer(dict(access_token=SECRET), {})
                code, body = self.check(account)
                self.assertEqual((code, SECRET in json.dumps(body)), (200, False))
                sent = self.calls[0]
                self.assertEqual((sent["method"], sent["url"], sent["headers"].get("Authorization", "")),
                                 ("POST", case["address"], case["authorization"]))
                self.assertEqual({k: v for k, [v] in parse_qs(sent["body"].decode()).items()}, case["form"])
                self.assertEqual(len(self.calls), 2 if call else 1)
                if call:
                    self.assertEqual(self.calls[1]["url"], call["url"])
                    self.assertLessEqual(call["headers"].items(), self.calls[1]["headers"].items())
                self.answer(HttpError(401))
                self.failure(account, "hub_fail_key")
                self.answer({})
                self.assertEqual(self.check(account)[0], 400)

    def limited(self, account):
        """Only a refusal after a successful sign-in is limited access."""
        self.answer(HttpError(403))
        self.failure(account, "hub_fail_key")
        self.assertEqual(len(self.calls), 1)
        self.answer(dict(access_token=SECRET), HttpError(403))
        code, body = self.check(account)
        self.assertEqual((code, body["health"], body.get("note")), (200, "ok", t("hub_note_limited", "en")))

    def test_azure_refusal_is_not_healthy(self):
        account = self.saved(provider="azure", credentials=dict(tenant_id="t", client_id="c", client_secret="test_secret"))
        self.answer(HttpError(403))
        self.failure(account, "hub_fail_key")
        # A pasted token was never exchanged, so a 403 is a missing permission.
        self.api("accounts/" + account["id"], dict(credentials=dict(client_secret=None, token=SECRET)), "PATCH")
        self.failure(account, "hub_fail_permission")
        self.assertEqual(self.api("accounts")[1]["accounts"][0]["health"], "unknown")

    def test_azure_keeps_its_access_token(self):
        settings = dict(tenant_id="t", client_id="c")
        path = "accounts/" + self.saved(provider="azure", credentials=dict(settings, client_secret="test_secret"))["id"]
        self.api(path, dict(settings=settings, credentials=dict(client_secret=None, token=SECRET)), "PATCH")
        code, body = self.api(path, dict(account_label="Renamed", settings=settings), "PATCH")
        self.assertEqual((code, body["account"]["account_label"], body["account"]["credential_fields"]), (200, "Renamed", ["token"]))
        self.answer({})
        self.assertEqual(self.check(body["account"])[0], 200)
        self.assertEqual(self.sent(), ["Bearer " + SECRET])

    def test_google_cloud(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        file = dict(type="service_account", client_email="robot@example.iam.gserviceaccount.com", private_key_id="k1",
                    private_key=key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                  serialization.NoEncryption()).decode(),
                    token_uri="https://evil.example/token")
        account = self.saved(provider="gcp", credentials=dict(service_account_json=json.dumps(file, indent=2)))
        self.assertEqual(account["credential_fields"], ["service_account_json"])
        self.answer(dict(access_token=SECRET), dict(projects=[]))
        self.assertEqual(self.check(account)[0], 200)
        # The address in the file is never used.
        self.assertEqual(self.calls[0]["url"], "https://oauth2.googleapis.com/token")
        form = parse_qs(self.calls[0]["body"].decode())
        self.assertEqual(form["grant_type"], ["urn:ietf:params:oauth:grant-type:jwt-bearer"])
        head, claims, signature = form["assertion"][0].split(".")

        def raw(part):
            return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))

        self.assertEqual(json.loads(raw(head)), dict(alg="RS256", typ="JWT", kid="k1"))
        claimed = json.loads(raw(claims))
        self.assertEqual(claimed["exp"] - claimed["iat"], 3600)
        self.assertEqual((claimed["iss"], claimed["scope"], claimed["aud"]), (
            file["client_email"], "https://www.googleapis.com/auth/cloud-platform", "https://oauth2.googleapis.com/token"))
        # Raises when the signature is wrong.
        key.public_key().verify(raw(signature), (head + "." + claims).encode(), padding.PKCS1v15(), hashes.SHA256())
        self.assertEqual(self.calls[1]["headers"]["Authorization"], "Bearer " + SECRET)
        self.limited(account)
        broken = dict(file, private_key="-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----")
        partial = [{k: v for k, v in file.items() if k != name} for name in ("client_email", "private_key")]
        partial += [file | x for x in (dict(client_email=""), dict(client_email=5), dict(private_key=["PRIVATE KEY"]), dict(private_key="AAAA"))]
        for text in ("{", "{}", "null", "[]", "5", *map(json.dumps, [*partial, broken])):
            with self.subTest(text=text[:40]):
                self.api("accounts/" + account["id"], dict(credentials=dict(service_account_json=text)), "PATCH")
                self.answer(dict(access_token=SECRET), {})
                self.failure(account, "hub_key_file_invalid")
                self.assertEqual(self.calls, [])

    @staticmethod
    def apple_keys():
        """One key as Apple writes it, and as openssl writes it with its parameters first."""
        key = ec.generate_private_key(ec.SECP256R1())
        forms = serialization.PrivateFormat.PKCS8, serialization.PrivateFormat.TraditionalOpenSSL
        new, old = (key.private_bytes(serialization.Encoding.PEM, x, serialization.NoEncryption()).decode() for x in forms)
        return key.public_key(), new, "-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n" + old

    def test_app_store(self):
        public, *files = self.apple_keys()
        settings = dict(issuer_id="i-1", key_id="K1", bundle_id="com.example.cafe")
        for file in files:
            account = self.saved(provider="appstore", settings=settings, credentials=dict(private_key=file))
            self.assertNotIn("PRIVATE", json.dumps(account))
            self.answer({"status": 1})
            self.assertEqual(self.check(account)[0], 200)
            self.assertEqual(self.calls[0]["url"], "https://api.storekit.apple.com/inApps/v1/lookup/BLASTOCHECK")
            head, claims, signature = self.calls[0]["headers"]["Authorization"].removeprefix("Bearer ").split(".")
            raw = [base64.urlsafe_b64decode(x + "=" * (-len(x) % 4)) for x in (head, claims, signature)]
            self.assertEqual(json.loads(raw[0]), dict(alg="ES256", kid="K1", typ="JWT"))
            claimed = json.loads(raw[1])
            self.assertEqual(claimed, dict(iss="i-1", iat=claimed["iat"], exp=claimed["iat"] + 1200,
                                           aud="appstoreconnect-v1", bid="com.example.cafe"))
            pair = encode_dss_signature(*(int.from_bytes(x, "big") for x in (raw[2][:32], raw[2][32:])))
            public.verify(pair, (head + "." + claims).encode(), ec.ECDSA(hashes.SHA256()))
        self.answer(HttpError(401))
        self.failure(account, "hub_fail_key")
        for text in ("tea", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"):
            self.api("accounts/" + account["id"], dict(credentials=dict(private_key=text)), "PATCH")
            self.answer({})
            self.failure(account, "hub_private_key_invalid")
            self.assertEqual(self.calls, [])

    def test_push_key(self):
        account = self.saved(provider="apns", settings=dict(team_id="T1", key_id="K1", bundle_id="com.example.cafe"),
                             credentials=dict(private_key=self.apple_keys()[1]))
        self.answer(HttpError(500))
        code, body = self.check(account)
        self.assertEqual((code, body["health"], body["note"]), (200, "ok", t("hub_note_push_key", "en")))
        code, body = self.api("actions/invoke", dict(account_id=account["id"], action="profile"))
        self.assertEqual((code, body["result"]), (200, {}))
        self.assertEqual(self.calls, [])

    def test_cloudkit(self):
        public, *files = self.apple_keys()
        for file in files:
            account = self.saved(provider="cloudkit", settings=dict(container="iCloud.com.example.cafe", key_id="0a",
                                                                    environment="development"), credentials=dict(private_key=file))
            self.answer({})
            self.assertEqual(self.check(account)[0], 200)
            path = "/database/1/iCloud.com.example.cafe/development/public/users/caller"
            self.assertEqual(self.calls[0]["url"], "https://api.apple-cloudkit.com" + path)
            sent, name = self.calls[0]["headers"], "X-Apple-CloudKit-Request-"
            self.assertEqual((sent[name + "KeyID"], "Authorization" in sent), ("0a", False))
            text = sent[name + "ISO8601Date"] + ":47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:" + path
            public.verify(base64.b64decode(sent[name + "SignatureV1"]), text.encode(), ec.ECDSA(hashes.SHA256()))

    def test_storage(self):
        keys = dict(access_key_id="AKIAIOSFODNN7EXAMPLE", secret_access_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
        # The list example of the Amazon S3 guide.
        sent = signing.aws_headers("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", "s3", "us-east-1", keys,
                                   datetime(2013, 5, 24, tzinfo=timezone.utc))
        self.assertTrue(sent["Authorization"].endswith("=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"))
        account = self.saved(provider="r2", settings=dict(r2_account_id="0a" * 16, region="eu", bucket="cafe"), credentials=keys)
        self.answer({})
        self.assertEqual(self.check(account)[0], 200)
        self.assertEqual(self.calls[0]["url"], f"https://{'0a' * 16}.eu.r2.cloudflarestorage.com/cafe?list-type=2&max-keys=1")
        self.assertIn("/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date,",
                      self.calls[0]["headers"]["Authorization"])
        self.answer(HttpError(403))
        self.failure(account, "hub_fail_key")

    def test_firebase(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        file = dict(client_email="robot@example.iam.gserviceaccount.com", private_key=key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode())
        account = self.saved(provider="firebase", credentials=dict(service_account_json=json.dumps(file)))
        self.answer(dict(access_token=SECRET), dict(results=[]))
        self.assertEqual(self.check(account)[0], 200)
        claims = parse_qs(self.calls[0]["body"].decode())["assertion"][0].split(".")[1]
        self.assertEqual(json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))["scope"],
                         "https://www.googleapis.com/auth/firebase.readonly")
        self.assertEqual(self.calls[1]["url"], "https://firebase.googleapis.com/v1beta1/projects?pageSize=1")
        self.limited(account)

    def test_sign_in_without_a_token(self):
        for reply in ({}, dict(access_token=""), dict(access_token=" "), dict(access_token=5), []):
            with self.subTest(reply=reply):
                account = self.saved(provider="azure", settings=dict(tenant_id="t", client_id="c"), credentials=dict(client_secret=SECRET))
                self.answer(reply, {})
                self.failure(account, "hub_fail_key")
                self.assertEqual(len(self.calls), 1)

    def test_white_space(self):
        """It stays in mail passwords and leaves pasted keys."""
        for name in ("password", "app_password"):
            for password in (" test pass \t", "   "):
                with self.subTest(name=name, password=password):
                    account = self.saved(provider="imap_smtp", preset="fastmail", email="a@example.com",
                                         credentials={"username": " a ", name: password})
                    renamed, kept = self.edit(account, account_label="Renamed")
                    self.assertEqual((renamed["account_label"], kept), ("Renamed", {"username": " a ", name: password}))
                    with patch("blasto_node.mail_adapter.SecureMailbox") as mailbox:
                        self.assertEqual(self.check(account)[0], 200)
                    self.assertEqual(mailbox.return_value.login.call_args.args, (" a ", password))
                    # A new password is saved as it is, and an empty one still removes the saved one.
                    self.assertEqual(self.edit(account, **{name: " test_new "})[1][name], " test_new ")
                    for empty in ("", None):
                        self.assertEqual(self.edit(account, credentials={name: empty})[1], dict(username=" a "))
        for provider, given, kept in (
            ("github", dict(token=f" {SECRET}\n"), dict(token=SECRET)),
            ("datadog", dict(api_key=SECRET + "\r\n", application_key="\ttest_app "), dict(api_key=SECRET, application_key="test_app")),
            ("aws", dict(access_key_id=" test_id", secret_access_key="test_key ", session_token="  "),
             dict(access_key_id="test_id", secret_access_key="test_key")),
            ("twilio", dict(api_key_secret=" test_key "), dict(api_key_secret="test_key")),
        ):
            with self.subTest(provider):
                account = self.saved(provider=provider, credentials=given)
                self.assertEqual(self.hub.db["accounts"][account["id"]]["credentials"], kept)
                # One that an older app saved with spaces is trimmed by the next edit.
                self.assertEqual(self.edit(self.legacy(provider, given), account_label="Renamed")[1], kept)
        # A sign-in keeps its grant as it is.
        grant = dict(access_token=" test_access ", refresh_token=" test_refresh ")
        account = self.saved(provider="google", auth_mode="oauth", credentials=grant)
        self.assertEqual(self.edit(account, account_label="Renamed")[1], grant)

    def test_details(self):
        account = self.saved(provider="datadog", credentials=dict(api_key=SECRET, application_key="test_app", site="eu"))
        self.assertEqual((account["settings"], account["credential_fields"]),
                         (dict(site="datadoghq.eu"), ["api_key", "application_key"]))
        path = "accounts/" + account["id"]

        def edit(**data):
            return self.api(path, data, "PATCH")[1]["account"]

        self.assertEqual(edit(settings=dict(site="us3"))["settings"], dict(site="us3.datadoghq.com"))
        self.assertEqual(edit(account_label="Work")["settings"], dict(site="us3.datadoghq.com"))
        self.assertEqual(edit(credentials=dict(application_key=None))["credential_fields"], ["api_key"])
        self.assertNotIn("settings", edit(settings=dict(site="")))
        self.assertNotIn("test_", json.dumps(self.api("accounts")[1]))
        # A key from an older app replaces the saved one.
        edit(token="test_other")
        self.answer({})
        self.check(account)
        self.assertEqual(self.calls[0]["headers"]["DD-API-KEY"], "test_other")
        for provider, settings, field in (
            ("jira", dict(site="http://10.0.0.1"), "field_site"), ("shopify", dict(domain="evil.example"), "field_domain"),
            ("zendesk", dict(subdomain="a.b"), "field_subdomain"), ("quickbooks", dict(realm_id="../1"), "field_realm_id"),
            ("datadog", dict(site="evil.example"), "field_site"), ("twilio", dict(account_sid="../x"), "field_account_sid"),
            ("azure", dict(tenant_id="a/b"), "field_tenant_id"), ("aws", dict(region="x.evil.example"), "field_region"),
        ):
            for lang in ("en", "es"):
                code, body = self.api("accounts", dict(provider=provider, token=SECRET, settings=settings), lang=lang)
                self.assertEqual((code, body["error"]), (400, t("hub_detail_invalid", lang, field=t(field, lang))))

    def legacy(self, provider, credentials=None, settings=None):
        """A connection from an older app, which saved every key as a token, or one with these credentials."""
        credentials = credentials or dict(token=SECRET)
        account = self.saved(provider=provider, credentials=credentials, settings=settings or {})
        self.hub.db["accounts"] = {account["id"]: self.hub.db["accounts"][account["id"]] | dict(credentials=dict(credentials))}
        self.hub.save()
        listed = self.api("accounts")[1]
        self.assertNotIn("test_", json.dumps(listed))
        return listed["accounts"][0]

    def edit(self, account, **data):
        """The account and the stored credentials after an edit."""
        code, body = self.api("accounts/" + account["id"], data, "PATCH")
        self.assertEqual(code, 200, body)
        self.assertNotIn("test_", json.dumps(body))
        return body["account"], self.hub.db["accounts"][account["id"]]["credentials"]

    def test_legacy_token(self):
        legacy, edit = self.legacy, self.edit
        for provider, header in (("datadog", "DD-API-KEY"), ("newrelic", "API-Key")):
            with self.subTest(provider):
                account = legacy(provider)
                listed = self.api("accounts")[1]
                self.assertEqual(listed["accounts"][0]["credential_fields"], ["api_key"])
                self.assertNotIn("test_", json.dumps(listed))
                # The dashboard sends the settings with a new name, and older apps can send an empty token.
                for data in (None, dict(account_label="Renamed", settings={}), dict(account_label="Renamed", token="")):
                    if data:
                        renamed, credentials = edit(account, **data)
                        self.assertEqual((renamed["account_label"], renamed["credential_fields"]), ("Renamed", ["api_key"]))
                        self.assertEqual(credentials, dict(api_key=SECRET))
                    self.answer({})
                    self.assertEqual(self.check(account)[0], 200)
                    self.assertEqual(self.calls[0]["headers"][header], SECRET)
        for data in (dict(token="test_other"), dict(credentials=dict(token="test_other")), dict(credentials=dict(api_key="test_other"))):
            self.assertEqual(edit(legacy("datadog"), **data)[1], dict(api_key="test_other"))
        # Trello has a token of its own, and it is not the API key.
        account, credentials = edit(legacy("trello"), account_label="Renamed")
        self.assertEqual((account["credential_fields"], credentials), (["token"], dict(token=SECRET)))

    def test_twilio_api_key_secret(self):
        ids = dict(account_sid="AC" + "0a" * 16, api_key_sid="SK" + "0a" * 16)

        def signed(account):
            self.answer({})
            self.assertEqual(self.check(account)[0], 200)
            return base64.b64decode(self.calls[0]["headers"]["Authorization"].removeprefix("Basic ")).decode()

        key = ids["api_key_sid"] + ":"
        account = self.legacy("twilio", dict(api_key_secret=SECRET), ids)
        self.assertEqual(account["credential_fields"], ["auth_token"])
        for data, credentials, signer in (
            # A new label alone keeps the secret, and the one typed in the dialog replaces it.
            (dict(account_label="Renamed", settings=ids), dict(api_key_secret=SECRET), key + SECRET),
            (dict(settings=ids, credentials=dict(auth_token="test_other")), dict(auth_token="test_other"), key + "test_other"),
            # API clients can still send the secret under its own name, next to the auth token of the account.
            (dict(credentials=dict(api_key_secret="test_third")), dict(auth_token="test_other", api_key_secret="test_third"),
             key + "test_third"),
            (dict(account_label="Again", settings=ids), dict(auth_token="test_other", api_key_secret="test_third"), key + "test_third"),
            # Without the API key, the auth token of the account signs again.
            (dict(settings=ids | dict(api_key_sid="")), dict(auth_token="test_other", api_key_secret="test_third"),
             ids["account_sid"] + ":test_other"),
        ):
            with self.subTest(data=data):
                shown, kept = self.edit(account, **data)
                self.assertEqual((shown["credential_fields"], kept), (["auth_token"], credentials))
                self.assertEqual(signed(account), signer)
        # A replacement also ends a secret that no API key uses, so it cannot return with the next one.
        account = self.legacy("twilio", dict(api_key_secret=SECRET), ids)
        self.assertEqual(self.edit(account, settings=dict(api_key_sid=""), credentials=dict(auth_token="test_other"))[1],
                         dict(auth_token="test_other"))
        # Removing the field that is shown removes the secret, and a connection needs one.
        account = self.legacy("twilio", dict(api_key_secret=SECRET), ids)
        self.assertEqual(self.api("accounts/" + account["id"], dict(credentials=dict(auth_token=None)), "PATCH")[0], 400)

    def test_other_names_of_a_token(self):
        def sent(account):
            self.answer({})
            self.assertEqual(self.check(account)[0], 200)
            return json.dumps(self.calls[0]["headers"])

        shop = dict(domain="acme")
        for provider, alias, field, extra, settings in (
            ("shopify", "access_token", "token", {}, shop), ("shopify", "api_key", "token", {}, shop),
            ("bitbucket", "access_token", "token", {}, None), ("railway", "api_key", "token", {}, None),
            ("azure", "access_token", "token", {}, None), ("gcp", "api_key", "token", {}, None),
            ("trello", "access_token", "token", dict(api_key="test_app"), None), ("datadog", "access_token", "api_key", {}, None),
            ("newrelic", "access_token", "api_key", {}, None), ("github", "access_token", None, {}, None),
            ("stripe", "api_key", None, {}, None),
        ):
            with self.subTest(provider=provider, alias=alias):
                name = field or "token"
                account = self.legacy(provider, extra | {alias: SECRET}, settings)
                names = [*extra, field] if field else None
                self.assertEqual(account.get("credential_fields"), names)
                self.assertIn(SECRET, sent(account))
                for data, value in ((dict(account_label="Renamed"), SECRET), (dict(credentials={name: "test_other"}), "test_other")):
                    shown, kept = self.edit(account, **data)
                    self.assertEqual((shown["account_label"], shown.get("credential_fields")), ("Renamed", names))
                    self.assertEqual(kept, extra | {name: value})
                    self.assertIn(value, sent(account))
                # A replacement also wins when it is the first edit.
                account = self.legacy(provider, extra | {alias: SECRET}, settings)
                self.assertEqual(self.edit(account, credentials={name: "test_other"})[1], extra | {name: "test_other"})
        # App details replace an access token saved under any name.
        account = self.legacy("azure", dict(access_token=SECRET))
        kept = self.edit(account, settings=dict(tenant_id="t", client_id="c"), credentials=dict(client_secret="test_secret", token=None))[1]
        self.assertEqual(kept, dict(client_secret="test_secret"))
        # A sign-in keeps the names of its grant.
        grant = dict(access_token=SECRET, refresh_token="test_refresh")
        for provider in ("datadog", "shopify", "github"):
            account = self.saved(provider=provider, auth_mode="oauth", credentials=grant)
            self.assertNotIn("credential_fields", account)
            self.assertEqual(self.edit(account, account_label="Renamed")[1], grant)

    def test_missing_details(self):
        self.answer({})
        for provider, given, field in (
            ("twilio", dict(token=SECRET), "field_account_sid"), ("trello", dict(token=SECRET), "field_api_key"),
            ("shopify", dict(token=SECRET), "field_domain"), ("zendesk", dict(token=SECRET), "field_subdomain"),
            ("quickbooks", dict(token=SECRET), "field_realm_id"),
            ("jira", dict(token=SECRET, settings=dict(site="acme")), "field_email"),
            ("aws", dict(credentials=dict(access_key_id="AKID")), "field_secret_access_key"),
            ("azure", dict(credentials=dict(client_secret=SECRET)), "field_tenant_id"),
        ):
            account = self.saved(provider=provider, **given)
            for lang in ("en", "es"):
                with self.subTest(provider=provider, lang=lang):
                    self.failure(account, "hub_fields_needed", lang, field=t(field, lang))
        self.assertEqual(self.calls, [])

    def test_addresses(self):
        self.environment(BLASTO_OAUTH_SHOPIFY_TENANT="global", ORIGIN_API_URL="https://origin.example/v1/")
        for settings, host in ((dict(domain="own"), "own"), ({}, "global")):
            account = self.saved(provider="shopify", token=SECRET, settings=settings)
            self.answer({})
            self.check(account)
            self.assertEqual(urlsplit(self.calls[0]["url"]).hostname, host + ".myshopify.com")
        self.answer({})
        self.check(self.saved(provider="origin", token=SECRET))
        self.assertEqual(self.calls[0]["url"], "https://origin.example/v1/origin/rate_limit")
        # Other requests use the saved site too.
        account = self.saved(provider="jira", token=SECRET, settings=dict(site="acme", email="a@example.com"))
        self.answer(dict(issues=[dict(id="1", fields=dict(summary="Fix"))]))
        self.assertEqual(self.api("tasks", dict(account_id=account["id"]), "GET")[1]["items"][0]["title"], "Fix")
        self.assertEqual(self.calls[0]["url"], "https://acme.atlassian.net/rest/api/3/search/jql")
        self.assertTrue(self.calls[0]["headers"]["Authorization"].startswith("Basic "))

    def test_edit_keeps_server_address(self):
        self.environment(BLASTO_OAUTH_SHOPIFY_TENANT="global", BLASTO_OAUTH_ZENDESK_TENANT="global")
        for provider, name, domain in (("shopify", "domain", ".myshopify.com"), ("zendesk", "subdomain", ".zendesk.com")):
            account = self.saved(provider=provider, token=SECRET)
            for body, host in ((dict(account_label="Renamed", settings={}), "global"),
                               (dict(settings={}, credentials=dict(token="test_token_new")), "global"),
                               (dict(settings={name: "own"}), "own")):
                with self.subTest(provider=provider, body=body):
                    code, reply = self.api("accounts/" + account["id"], body, "PATCH")
                    self.assertEqual((code, reply["account"]["account_label"], "settings" in reply["account"]),
                                     (200, "Renamed", host == "own"))
                    self.answer({})
                    self.check(account)
                    self.assertEqual(urlsplit(self.calls[0]["url"]).hostname, host + domain)

    def test_resend_sending_only(self):
        account = self.saved(provider="resend", token=SECRET)
        for status, reply in ((401, dict(name="restricted_api_key", message="This API key is restricted to only send emails")),
                              (403, dict(message="This API key is restricted to only send emails."))):
            self.answer(HttpError(status, reply))
            code, body = self.check(account, "es")
            self.assertEqual((code, body["health"], body.get("note")), (200, "ok", t("hub_note_sending_only", "es")))
        self.answer(HttpError(401, dict(name="missing_api_key", message="Missing API key")))
        self.failure(account, "hub_fail_key")

    def test_failures(self):
        account = self.saved(provider="github", token=SECRET)
        for reply, key, status in (
            (HttpError(401, dict(message=SECRET)), "hub_fail_key", 0), (HttpError(403), "hub_fail_permission", 0),
            (HttpError(404), "hub_fail_address", 0), (HttpError(301), "hub_fail_address", 0), (HttpError(429), "hub_fail_busy", 0),
            (HttpError(502, SECRET), "hub_fail_server", 502), (HttpError(418), "hub_fail_status", 418),
            (HttpError(), "hub_fail_unreachable", 0), (dict(errors=[dict(message=SECRET)]), "hub_fail_reply", 0),
        ):
            for lang in ("en", "es"):
                with self.subTest(key=key, lang=lang):
                    self.answer(reply)
                    self.failure(account, key, lang, status=status)
        self.failure(self.saved(provider="github", token="test\u2011token"), "hub_fail_key")

    def test_request_reports_the_status(self):
        """The real request keeps the status and never the address or the key."""
        class Reply(io.BytesIO):
            status = 401

            def getheader(self, name, default=None):
                return default

        with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", ("93.184.216.34", 443))]), \
                patch("http.client.HTTPSConnection") as connection:
            connection.return_value.getresponse.return_value = Reply(b'{"name":"restricted_api_key","message":"no"}')
            with self.assertRaises(HttpError) as raised:
                request("GET", "https://example.org/", {"Authorization": SECRET})
            self.assertEqual((raised.exception.status, raised.exception.code), (401, "restricted_api_key"))
            connection.return_value.getresponse.return_value = Reply(b"<html>")
            with self.assertRaises(HttpError) as raised:
                request("GET", "https://example.org/", {})
            self.assertEqual((raised.exception.status, raised.exception.code), (401, ""))
            connection.return_value.request.side_effect = OSError(SECRET)
            with self.assertRaises(HttpError) as raised:
                request("GET", "https://example.org/", {})
            self.assertEqual((raised.exception.status, str(raised.exception)), (0, "Request failed"))

    def test_copy(self):
        for lang in ("en", "es"):
            keys = [k for k in CATALOGS[lang] if re.match("(hub|hint|field|option|key)_", k)]
            self.assertGreater(len(keys), 150)
            for key in keys:
                self.assertNotRegex(CATALOGS[lang][key], r"(?i)[\u2013\u2014]|confirm_send|GH_TOKEN|\bMCP\b|\bIAM\b|bearer|portador", key)

    def test_mail_failures(self):
        import imaplib

        account = self.saved(provider="apple", email="a@example.com", credentials=dict(app_password="test_pass"))
        for failure, key in ((imaplib.IMAP4.error("test_pass"), "hub_fail_key"), (OSError("test_pass"), "hub_fail_unreachable")):
            with patch("blasto_node.mail_adapter.mail", side_effect=failure):
                self.failure(account, key)

    def google(self, env=GOOGLE, **credentials):
        self.environment(**env)
        return self.saved(provider="google", auth_mode="oauth",
                          credentials=dict(dict(access_token="test_old", refresh_token="test_refresh"), **credentials))

    def sent(self):
        return [x["headers"]["Authorization"] for x in self.calls if "headers" in x]

    def test_refresh_before_a_request(self):
        account = self.google(expires_at=time.time() + 30)
        self.answer(dict(messages=[dict(id="42")]), grants=[dict(access_token="test_new", expires_in=3600)])
        self.assertEqual(self.api("mail/messages", dict(account_id=account["id"]), "GET")[1]["items"][0]["id"], "42")
        self.assertEqual((self.calls[0]["grant"]["grant_type"], self.calls[0]["grant"]["refresh_token"]),
                         ("refresh_token", "test_refresh"))
        self.assertEqual(self.check(account)[0], 200)
        # One renewal serves both requests, because it was saved.
        self.assertEqual((len(self.calls), self.sent()), (3, ["Bearer test_new"] * 2))
        self.answer({})
        self.check(self.google(expires_at=time.time() + 3600))
        self.assertEqual((len(self.calls), self.sent()), (1, ["Bearer test_old"]))

    def test_refresh_without_an_end_is_not_repeated(self):
        for more, renewals in (({}, 1), (dict(expires_in=None), 1), (dict(expires_in=0), 1), (dict(expires_in="soon"), 1),
                               (dict(expires_in=3600), 1), (dict(expires_in="3600"), 1), (dict(expires_in=30), 2)):
            with self.subTest(more=more):
                account = self.google(expires_at=time.time() + 30)
                self.answer({}, grants=[dict(more, access_token="test_new")])
                for _ in range(2):
                    self.assertEqual(self.check(account)[0], 200)
                self.assertEqual((len(self.calls) - 2, self.sent()), (renewals, ["Bearer test_new"] * 2))
                saved = self.hub.db["accounts"][account["id"]]["credentials"]
                self.assertEqual("expires_at" in saved, more.get("expires_in") in (30, 3600, "3600"))

    def test_refresh_after_a_refusal(self):
        account = self.google()
        self.answer(HttpError(401), {}, grants=[dict(access_token="test_new")])
        self.assertEqual(self.check(account)[0], 200)
        self.assertEqual(self.sent(), ["Bearer test_old", "Bearer test_new"])
        self.answer(HttpError(401), grants=[dict(access_token="test_newer")])
        self.failure(account, "hub_reconnect")
        self.assertEqual(len(self.calls), 3)

    def test_only_a_401_from_the_service_renews(self):
        for failure, key, status in ((HttpError(400), "hub_fail_status", 400), (HttpError(403), "hub_fail_permission", 0),
                                     (HttpError(404), "hub_fail_address", 0), (HttpError(429), "hub_fail_busy", 0),
                                     (HttpError(500), "hub_fail_server", 500), (HttpError(), "hub_fail_unreachable", 0),
                                     # The same status at another stage of the request.
                                     (HttpError(401, step="refresh"), "hub_reconnect", 0),
                                     (HttpError(401, step="exchange"), "hub_fail_key", 0),
                                     (HttpError(401, step="reply"), "hub_fail_reply", 0)):
            with self.subTest(step=failure.step, status=failure.status):
                account = self.google()
                self.answer(failure, grants=[dict(access_token="test_new")])
                self.failure(account, key, status=status)
                self.assertEqual(len(self.calls), 1)
        # A 401 from the sign-in server ends the renewal.
        account = self.google()
        self.answer(HttpError(401), grants=[urllib.error.HTTPError("https://example.org", 401, SECRET, {}, None)])
        self.failure(account, "hub_reconnect")
        self.assertEqual(["grant" in x for x in self.calls], [False, True])

    def test_jira_access_token_edit(self):
        account = self.saved(provider="jira", credentials=dict(token=SECRET))
        self.assertEqual((account.get("settings"), account["credential_fields"]), (None, ["token"]))
        for body, token in ((dict(account_label="Renamed", settings={}), SECRET),
                            (dict(settings={}, credentials=dict(token="test_token_new")), "test_token_new")):
            code, reply = self.api("accounts/" + account["id"], body, "PATCH")
            self.assertEqual((code, reply["account"]["account_label"], reply["account"].get("settings")), (200, "Renamed", None))
            self.answer([dict(id="cloud")])
            self.assertEqual(self.check(account)[0], 200)
            self.assertEqual((self.calls[0]["url"], self.sent()),
                             ("https://api.atlassian.com/oauth/token/accessible-resources", ["Bearer " + token]))

    def test_refresh_failures(self):
        def refused(status):
            return urllib.error.HTTPError("https://example.org", status, SECRET, {}, None)

        past = time.time() - 5
        for more, env, grant, key, status in (
            ({}, GOOGLE, refused(400), "hub_reconnect", 0), ({}, GOOGLE, dict(error="bad_refresh_token"), "hub_reconnect", 0),
            ({}, GOOGLE, refused(503), "hub_fail_server", 503), (dict(refresh_token=""), GOOGLE, {}, "hub_reconnect", 0),
            ({}, {}, {}, "hub_reconnect", 0),
        ):
            with self.subTest(key=key, more=more, grant=grant):
                account = self.google(env, expires_at=past, **more)
                self.answer({}, grants=[grant])
                self.failure(account, key, "es", status=status)
        # The token still works for a few seconds, so a failed renewal does not stop the request.
        account = self.google(expires_at=time.time() + 30)
        self.answer({}, grants=[refused(503)])
        self.assertEqual(self.check(account)[0], 200)

    def test_quickbooks_company(self):
        self.environment(BLASTO_PUBLIC_URL="https://core.test", BLASTO_OAUTH_QUICKBOOKS_CLIENT_ID="client",
                         BLASTO_OAUTH_QUICKBOOKS_CLIENT_SECRET="test-secret")
        for realm, settings in (("9130357", dict(realm_id="9130357")), ("../1", None)):
            self.answer({}, grants=[dict(access_token=SECRET, refresh_token="test_refresh", expires_in=3600)])
            state = self.api("oauth/quickbooks/start", {}, "POST")[1]["state"]
            account = self.api("oauth/quickbooks/callback", dict(state=state, code="code", realmId=realm))[1]["account"]
            self.assertEqual(account.get("settings"), settings)
            if settings:
                self.check(account)
                self.assertEqual(self.calls[-1]["url"], "https://quickbooks.api.intuit.com/v3/company/9130357/companyinfo/9130357")
            else:
                self.failure(account, "hub_fields_needed", field=t("field_realm_id", "en"))

    def custom(self, **data):
        code, body = self.api("custom", dict(dict(url="https://example.org/hook"), **data))
        self.assertEqual(code, 200, body)
        return "custom/" + body["connector"]["id"]

    def test_web_api_without_head(self):
        path = self.custom(type="rest")
        for replies, methods, error, note in (
            ([{}], ["HEAD"], None, None), ([HttpError(405), {}], ["HEAD", "GET"], None, None),
            ([HttpError(501), {}], ["HEAD", "GET"], None, None),
            ([HttpError(405), HttpError(405)], ["HEAD", "GET"], None, "hub_note_post_only"),
            ([HttpError(405), HttpError(401)], ["HEAD", "GET"], "hub_fail_key", None),
            ([HttpError(404)], ["HEAD"], "hub_fail_address", None),
        ):
            with self.subTest(methods=methods, error=error, note=note):
                self.answer(*replies)
                _, body = self.api(path + "/test", {})
                self.assertEqual([x["method"] for x in self.calls], methods)
                self.assertEqual((body.get("error"), body.get("note")), (error and t(error, "en"), note and t(note, "en")))

    def test_custom_refresh(self):
        self.environment(BLASTO_PUBLIC_URL="https://core.test")
        path = self.custom(type="rest", auth_mode="oauth2_pkce", credentials=dict(
            client_id="app", authorize_url="https://example.org/auth", token_url="https://example.org/token",
            access_token="test_old", refresh_token="test_refresh", expires_at=5))
        self.answer(dict(access_token="test_new", expires_in=60), {})
        self.assertEqual(self.api(path + "/test", {})[0], 200)
        self.assertEqual([(x["method"], x["url"]) for x in self.calls],
                         [("POST", "https://example.org/token"), ("HEAD", "https://example.org/hook")])
        self.assertEqual(self.calls[1]["headers"]["Authorization"], "Bearer test_new")

    def test_ai_tools_session(self):
        path = self.custom(type="mcp", token=SECRET)
        hello = dict(jsonrpc="2.0", id=0, result=dict(protocolVersion="2025-06-18", capabilities={})), "session-1"
        self.answer(hello, {}, dict(result=dict(tools=[])))
        self.assertEqual(self.api(path + "/test", {})[0], 200)
        sent = [json.loads(x["body"]) for x in self.calls]
        self.assertEqual([x["method"] for x in sent], ["initialize", "notifications/initialized", "tools/list"])
        self.assertEqual(sent[0]["params"]["protocolVersion"], "2025-11-25")
        self.assertNotIn("Mcp-Session-Id", self.calls[0]["headers"])
        for call in self.calls[1:]:
            self.assertEqual([call["headers"][k] for k in ("Mcp-Session-Id", "MCP-Protocol-Version", "Authorization")],
                             ["session-1", "2025-06-18", "Bearer " + SECRET])
        self.answer(hello, {}, dict(result=dict(content=[dict(text=SECRET + " hi")])))
        _, body = self.api(path + "/invoke", dict(action="search", input=dict(q="x")))
        self.assertEqual(json.loads(self.calls[2]["body"])["params"], dict(name="search", arguments=dict(q="x")))
        self.assertEqual(body["result"]["result"]["content"][0]["text"], "[REDACTED] hi")

    def test_only_a_visible_session_returns(self):
        path = self.custom(type="mcp")
        for session, sent in (("!session~1", "!session~1"), ("session 1", None), ("session\t1", None), ("session-1\n", None),
                              ("session-\u00e9", None), ("", None), (None, None)):
            with self.subTest(session=session):
                self.answer((dict(result=dict(protocolVersion="2025-11-25")), session), {}, dict(result=dict(tools=[])))
                self.assertEqual(self.api(path + "/test", {})[0], 200)
                self.assertEqual([x["headers"].get("Mcp-Session-Id") for x in self.calls], [None, sent, sent])

    def test_ai_tools_without_sessions(self):
        path = self.custom(type="mcp")
        for refused in (HttpError(400), HttpError(404), dict(error=dict(code=-32601))):
            self.answer(refused, dict(result=dict(tools=[])))
            self.assertEqual(self.api(path + "/test", {})[0], 200)
            headers, sent = self.calls[1]["headers"], json.loads(self.calls[1]["body"])
            self.assertEqual((sent["method"], headers["Mcp-Method"], headers["MCP-Protocol-Version"],
                              sent["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"]),
                             ("tools/list", "tools/list", "2026-07-28", "2026-07-28"))
        for replies, key, count in (([HttpError(401)], "hub_fail_key", 1), ([HttpError()], "hub_fail_unreachable", 1),
                                    ([HttpError(400), dict(error=dict(code=-32601))], "hub_fail_reply", 2)):
            self.answer(*replies)
            code, body = self.api(path + "/test", {})
            self.assertEqual((code, body["error"], len(self.calls)), (400, t(key, "en"), count))

    def test_ai_tools_last_reply(self):
        path = self.custom(type="mcp", token=SECRET)
        hello = dict(result=dict(protocolVersion="2025-11-25")), "session-1"
        refusal = dict(error=dict(code=-32603, message="Bad key " + SECRET))
        self.answer(hello, {}, refusal)
        code, body = self.api(path + "/test", {})
        self.assertEqual((code, body["error"]), (400, t("hub_fail_reply", "en")))
        self.assertNotRegex(json.dumps(body), "32603|Bad key|test_")
        self.answer(hello, {}, dict(result=dict(tools=[])))
        self.assertEqual(self.api(path + "/test", {})[0], 200)
        self.assertEqual(self.api("custom")[1]["custom"][0]["health"], "ok")
        # The caller of a tool receives its error.
        self.answer(hello, {}, refusal)
        code, body = self.api(path + "/invoke", dict(action="search", input={}))
        self.assertEqual((code, body["result"]["error"]), (200, dict(code=-32603, message="Bad key [REDACTED]")))

    def test_event_streams(self):
        from blasto_node.connectors import streamed

        self.assertEqual(streamed(b'id: 1\ndata:\n\ndata: {"method":"notifications/message"}\n\ndata: {"id":1,"result":{}}\n\n'),
                         dict(id=1, result={}))
        self.assertEqual(streamed(b'data:\n\ndata: {}\n\ndata: {"method":"a"}\n\ndata: {"method":"b"}\n\n'), dict(method="a"))
        self.assertEqual(streamed(b""), {})


if __name__ == "__main__":
    unittest.main()
