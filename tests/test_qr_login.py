import json
import os
import secrets
import tempfile
import time
import unittest
from html.parser import HTMLParser
from unittest.mock import patch
from urllib.request import urlopen

from test_idp import BASE
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.fleet import Denied, Fleet
from blasto_node.qr_svg import svg
from blasto_node.ui import LOGIN, server
from blasto_node import auth, well_known


class FormParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.form = {}
        self.fields = {}
        self.buttons = []

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "form" and fields.get("id") == "account":
            self.form = fields
        if tag == "input" and fields.get("id") in ("username", "password"):
            self.fields[fields["id"]] = fields
        if tag == "button" and fields.get("id") == "submit":
            self.buttons.append(fields)


class QrLoginTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"BLASTO_INVITE_CODES": "TEST", "CORE_API_TOKEN": "offline-test"}, clear=True))
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        self.owner = {"username": "boss", "password": secrets.token_hex()}
        self.call("/auth/setup", {**self.owner, "invite_code": "TEST", "setup_token": "offline-test"})
        login = self.call("/auth/login", self.owner)
        self.cookie = login[2].split(";")[0]

    def call(self, path, data=None, cookie="", method=None, poll=""):
        return self.fleet.handle(method or ("GET" if data is None else "POST"), path, data or {},
                                 "", BASE, cookie, origin=BASE, ip="203.0.113.8", poll_token=poll)

    def test_link_code_is_single_use(self):
        created = self.call("/api/auth/qr/create", {"mode": "link"}, self.cookie)
        self.assertEqual(created[0], 200)
        body = created[1]
        self.assertTrue(body["qrUri"].startswith("blasto://qr-login?v=1&"))
        self.assertIn("mode=link", body["qrUri"])
        self.assertIn("<svg", body["qrSvg"])
        code = body["qrUri"].split("code=")[1]
        redeemed = self.call("/api/auth/qr/redeem", {"code": code})
        self.assertEqual(redeemed[0], 200)
        self.assertEqual(redeemed[1]["coreUrl"], BASE)
        self.assertIn("tokens", redeemed[1])
        again = self.call("/api/auth/qr/redeem", {"code": code})
        self.assertEqual(again[0], 400)

    def test_approve_signs_in_once(self):
        created = self.call("/api/auth/qr/create", {"mode": "approve"})
        self.assertEqual(created[0], 200)
        challenge, poll = created[1]["challengeId"], created[1]["pollToken"]
        pending = self.call("/api/auth/qr/status?challengeId=" + challenge, method="GET", poll=poll)
        self.assertEqual(pending[1]["status"], "pending")
        approved = self.call("/api/auth/qr/approve", {"challengeId": challenge}, self.cookie)
        self.assertEqual(approved[0], 200)
        done = self.call("/api/auth/qr/status?challengeId=" + challenge, method="GET", poll=poll)
        self.assertEqual(done[1]["status"], "approved")
        self.assertTrue(done[2])
        again = self.call("/api/auth/qr/status?challengeId=" + challenge, method="GET", poll=poll)
        self.assertEqual(again[0], 401)

    def bearer(self, path, data, token):
        return self.fleet.handle("POST", path, data, "Bearer " + token, BASE, "", origin=BASE, ip="203.0.113.8")

    def link(self, **who):
        created = self.bearer("/api/auth/qr/create", {"mode": "link"}, who["token"]) if "token" in who else self.call(
            "/api/auth/qr/create", {"mode": "link"}, who["cookie"])
        code = created[1]["qrUri"].split("code=")[1]
        return self.call("/api/auth/qr/redeem", {"code": code, "clientId": "vibe-mobile"})[1]["tokens"]

    def test_tokens_belong_to_the_named_app(self):
        for client, audience in (("quick-desktop", "quick-desktop"), ("", "bots-mobile"), ("other-app", None)):
            created = self.call("/api/auth/qr/create", {"mode": "link"}, self.cookie)
            tokens = self.call("/api/auth/qr/redeem", {
                "code": created[1]["qrUri"].split("code=")[1], "clientId": client})[1]["tokens"]
            found = tokens["accessToken"] and json.loads(auth.decode(tokens["accessToken"].split(".")[1]))["aud"]
            self.assertEqual(found or None, audience)
            self.assertEqual(bool(tokens["refreshToken"]), bool(audience))

    def approve(self, token):
        """Return the answer to an approval and what the waiting browser then sees."""
        created = self.call("/api/auth/qr/create", {"mode": "approve"})[1]
        answer = self.bearer("/api/auth/qr/approve", {"challengeId": created["challengeId"]}, token)
        seen = self.call("/api/auth/qr/status?challengeId=" + created["challengeId"], method="GET", poll=created["pollToken"])
        return answer[0], seen[1]["status"]

    def test_app_token_creates_and_approves(self):
        app = self.link(token=self.link(cookie=self.cookie)["accessToken"])
        self.assertEqual(self.approve(app["accessToken"]), (200, "approved"))
        with self.assertRaises(Denied):
            self.bearer("/api/auth/token", {}, app["accessToken"])
        web = self.bearer("/api/admin/sso/clients", {"client_id": "web-vibe", "app": "vibe", "redirect_uris": [
            "https://vibe.example.org/callback"]}, "offline-test")
        web = self.call("/token", {"client_id": "web-vibe", "client_secret": web["client_secret"],
                                   "grant_type": "password", **self.owner})
        renewed = self.call("/token", {"client_id": "vibe-mobile", "grant_type": "refresh_token",
                                       "refresh_token": app["refreshToken"]})
        self.assertEqual(self.approve(renewed["access_token"]), (200, "approved"))
        for token in (web["access_token"], renewed["id_token"], renewed["refresh_token"], renewed["access_token"] + "x", "a.b.c"):
            self.assertEqual(self.approve(token), (401, "pending"))
            self.assertEqual(self.bearer("/api/auth/qr/create", {"mode": "link"}, token)[0], 401)
        self.call("/revoke", {"token": renewed["access_token"]})
        self.assertEqual(self.approve(renewed["access_token"]), (401, "pending"))

    def test_app_token_follows_user_access(self):
        sam = {"username": "sam", "password": secrets.token_hex()}
        self.bearer("/api/users", {"id": "sam", "email": "sam@example.org", "vibe_role": "developer", **sam}, "offline-test")
        token = self.link(cookie=self.call("/auth/login", sam)[2].split(";")[0])["accessToken"]
        self.assertEqual(self.approve(token), (200, "approved"))
        self.fleet.handle("PUT", "/api/mfa/policy", {"mode": "required"}, "Bearer offline-test", BASE, "", origin=BASE)
        self.assertEqual(self.approve(token), (401, "pending"))
        self.fleet.handle("PUT", "/api/mfa/policy", {"mode": "optional"}, "Bearer offline-test", BASE, "", origin=BASE)
        self.assertEqual(self.approve(token), (200, "approved"))
        with patch("blasto_node.idp.time.time", return_value=time.time() + 301):
            self.assertEqual(self.approve(token), (401, "pending"))
        self.fleet.handle("PATCH", "/api/users/sam", {"active": False}, "Bearer offline-test", BASE, "", origin=BASE)
        self.assertEqual(self.approve(token), (401, "pending"))

    def test_link_requires_session(self):
        denied = self.call("/api/auth/qr/create", {"mode": "link"})
        self.assertEqual(denied[0], 401)


class PasswordManagerTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def test_login_form_and_association_files(self):
        parser = FormParser()
        parser.feed(LOGIN)
        self.assertEqual(parser.form.get("method"), "post")
        self.assertEqual(parser.form.get("action"), "/auth/login")
        self.assertEqual(parser.fields["username"]["name"], "username")
        self.assertEqual(parser.fields["username"]["autocomplete"], "username")
        self.assertEqual(parser.fields["password"]["name"], "password")
        self.assertEqual(parser.fields["password"]["autocomplete"], "current-password")
        self.assertEqual(parser.buttons[0].get("type"), "submit")
        self.assertNotIn("autocomplete", parser.form)
        self.assertIn("qr_sign_in", LOGIN)
        self.assertIn("qr_link_device", LOGIN)
        with urlopen(self.url + "/.well-known/apple-app-site-association", timeout=5) as response:
            apple = json.load(response)
        self.assertEqual(apple["webcredentials"]["apps"], well_known.APPLE_APPS)
        with urlopen(self.url + "/.well-known/assetlinks.json", timeout=5) as response:
            android = json.load(response)
        self.assertEqual([row["target"]["package_name"] for row in android], well_known.ANDROID_PACKAGES)
        self.assertIn("<svg", svg("blasto://qr-login?v=1&core=https://core.example&mode=approve&challenge=abc"))
