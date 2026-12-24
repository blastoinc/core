import json
import os
import secrets
import tempfile
import unittest
from io import BytesIO
from unittest.mock import patch
from urllib.parse import urlencode

from test_idp import BASE, callback
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import turnstile
from blasto_node.fleet import Denied, Fleet
from blasto_node.ui import server

KEYS = {"TURNSTILE_SITE_KEY": "site-key", "TURNSTILE_SECRET_KEY": "secret-key"}
TOKEN = "ok-token"


class Reply:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, *args):
        return json.dumps(self.payload).encode()


def siteverify(hostname="core.example.org", action="login", success=True):
    return lambda *args, **kwargs: Reply({"success": success, "hostname": hostname, "action": action})


class TurnstileHelperTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        turnstile._hits.clear()

    def test_mode(self):
        self.assertEqual(turnstile.mode(), "disabled")
        with patch.dict(os.environ, KEYS):
            self.assertEqual(turnstile.mode(), "enabled")
        with patch.dict(os.environ, {"TURNSTILE_SITE_KEY": "site-key"}):
            self.assertEqual(turnstile.mode(), "misconfigured")
        with patch.dict(os.environ, {"TURNSTILE_REQUIRED": "true"}):
            self.assertEqual(turnstile.mode(), "misconfigured")

    def test_disabled_skips_verification(self):
        self.assertIsNone(turnstile.verify_turnstile("", None, "", "login", "core.example.org"))

    def test_enabled_checks_token_hostname_and_action(self):
        with patch.dict(os.environ, KEYS):
            missing = turnstile.verify_turnstile("", None, "1.1.1.1", "login", "core.example.org")
            self.assertEqual(missing[0], 400)
            with patch("urllib.request.urlopen", siteverify()):
                self.assertIsNone(turnstile.verify_turnstile(TOKEN, None, "1.1.1.1", "login", "core.example.org"))
            with patch("urllib.request.urlopen", siteverify(success=False)):
                self.assertEqual(turnstile.verify_turnstile(TOKEN, None, "", "login", "core.example.org")[0], 403)
            with patch("urllib.request.urlopen", siteverify(hostname="other.example.org")):
                self.assertEqual(turnstile.verify_turnstile(TOKEN, None, "", "login", "core.example.org")[0], 403)
            with patch("urllib.request.urlopen", siteverify(action="setup")):
                self.assertEqual(turnstile.verify_turnstile(TOKEN, None, "", "login", "core.example.org")[0], 403)

    def test_partial_config_fails_closed(self):
        with patch.dict(os.environ, {"TURNSTILE_SECRET_KEY": "secret-key"}):
            failed = turnstile.verify_turnstile(TOKEN, None, "", "login", "core.example.org")
            self.assertEqual((failed[0], failed[1]["code"]), (503, "TURNSTILE_MISCONFIGURED"))


class TurnstileFleetTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"BLASTO_INVITE_CODES": "TEST", "CORE_API_TOKEN": "offline-test"}, clear=True))
        turnstile._hits.clear()
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        self.owner = {"username": "boss", "password": secrets.token_hex()}
        self.call("/auth/setup", {**self.owner, "invite_code": "TEST", "setup_token": "offline-test"})

    def call(self, path, data=None, cookie="", method=None, bearer=""):
        return self.fleet.handle(method or ("GET" if data is None else "POST"), path, data or {},
                                 "Bearer " + bearer if bearer else "", BASE, cookie, origin=BASE, ip="203.0.113.8")

    def test_disabled_login_and_recovery_need_no_token(self):
        self.assertEqual(self.call("/auth/login", self.owner)[0], 200)
        self.assertTrue(self.call("/api/auth/forgot-password", {"email": "nobody@example.org"})["ok"])
        self.assertEqual(turnstile.widget("login"), "")
        self.assertNotIn("challenges.cloudflare.com", turnstile.login_csp())

    def test_enabled_login_setup_recovery_and_waitlist(self):
        with patch.dict(os.environ, KEYS), patch("urllib.request.urlopen", siteverify()):
            self.assertEqual(self.call("/auth/login", self.owner)[0], 400)
            self.assertEqual(self.call("/auth/login", {**self.owner, "cf-turnstile-response": TOKEN})[0], 200)
            self.assertEqual(self.call("/api/auth/forgot-password", {"email": "nobody@example.org"})[0], 400)
            with patch("urllib.request.urlopen", siteverify(action="recovery")):
                self.assertTrue(self.call("/api/auth/forgot-password",
                                          {"email": "nobody@example.org", "cf-turnstile-response": TOKEN})["ok"])
            reset = self.call("/api/auth/reset-password", {"token": "x", "password": "changed-password"})
            self.assertEqual(reset[0], 400)
            self.assertNotEqual(reset[1].get("code"), "TURNSTILE_FAILED")
            confirm = self.call("/api/auth/verify-email/confirm", {"token": "x"})
            self.assertEqual(confirm[0], 400)
            self.assertNotEqual(confirm[1].get("code"), "TURNSTILE_FAILED")
            self.assertIn("site-key", turnstile.widget("login"))
            self.assertIn("challenges.cloudflare.com", turnstile.login_csp())
        with patch.dict(os.environ, KEYS), patch("urllib.request.urlopen", siteverify(action="waitlist")):
            blocked = turnstile.guard("/api/v1/waitlist", {}, "203.0.113.8", "core.example.org")
            self.assertEqual(blocked[0], 400)
            self.assertIsNone(turnstile.guard("/api/v1/waitlist", {"cf-turnstile-response": TOKEN},
                                              "203.0.113.8", "core.example.org"))

    def test_enabled_rejects_bad_siteverify(self):
        with patch.dict(os.environ, KEYS):
            with patch("urllib.request.urlopen", siteverify(success=False)):
                self.assertEqual(self.call("/auth/login", {**self.owner, "cf-turnstile-response": TOKEN})[0], 403)
            with patch("urllib.request.urlopen", siteverify(hostname="evil.example.org")):
                self.assertEqual(self.call("/auth/login", {**self.owner, "cf-turnstile-response": TOKEN})[0], 403)
            with patch("urllib.request.urlopen", siteverify(action="waitlist")):
                self.assertEqual(self.call("/auth/login", {**self.owner, "cf-turnstile-response": TOKEN})[0], 403)

    def test_partial_config_and_required_flag_fail_closed(self):
        with patch.dict(os.environ, {"TURNSTILE_SITE_KEY": "site-key"}):
            status, body, _ = self.call("/auth/login", self.owner)
            self.assertEqual((status, body["code"]), (503, "TURNSTILE_MISCONFIGURED"))
        with patch.dict(os.environ, {"TURNSTILE_REQUIRED": "true"}):
            self.assertEqual(self.call("/auth/login", self.owner)[0], 503)

    def test_pkce_and_password_grant(self):
        secret = self.call("/api/admin/sso/clients", {
            "client_id": "vibe", "app": "vibe", "redirect_uris": [callback("vibe")],
            "post_logout_redirect_uris": ["https://vibe.example.org/"],
        }, bearer="offline-test")["client_secret"]
        verifier = secrets.token_urlsafe(32)
        from blasto_node import auth
        query = {"response_type": "code", "client_id": "vibe", "redirect_uri": callback("vibe"), "state": "state-1",
                 "nonce": "nonce-1", "code_challenge": auth.challenge(verifier), "code_challenge_method": "S256"}
        actions = iter(["authorize", "authorize", "login"])

        def opener(*args, **kwargs):
            return Reply({"success": True, "hostname": "core.example.org", "action": next(actions)})

        with patch.dict(os.environ, KEYS), patch("urllib.request.urlopen", opener):
            page = self.call("/authorize?" + urlencode(query))
            self.assertEqual(page[0], 200)
            self.assertIn("cf-turnstile", page[1])
            self.assertEqual(self.call("/authorize", {**query, **self.owner})[0], 400)
            code, url, _ = self.call("/authorize", {**query, **self.owner, "cf-turnstile-response": TOKEN})
            self.assertEqual(code, 302)
            from urllib.parse import parse_qs, urlsplit
            issued = self.call("/token", {"client_id": "vibe", "client_secret": secret, "grant_type": "authorization_code",
                                          "code": parse_qs(urlsplit(url).query)["code"][0], "redirect_uri": callback("vibe"),
                                          "code_verifier": verifier})
            self.assertIn("access_token", issued)
            renewed = self.call("/token", {"client_id": "vibe", "client_secret": secret, "grant_type": "refresh_token",
                                           "refresh_token": issued["refresh_token"]})
            self.assertIn("access_token", renewed)
            denied = self.call("/token", {"client_id": "vibe", "client_secret": secret, "grant_type": "password", **self.owner})
            self.assertEqual(denied[0], 400)
            granted = self.call("/token", {"client_id": "vibe", "client_secret": secret, "grant_type": "password",
                                           **self.owner, "cf-turnstile-response": TOKEN})
            self.assertEqual(granted["user"]["username"], "boss")
            cookie = self.call("/auth/login", {**self.owner, "cf-turnstile-response": TOKEN})[2].split(";")[0]
            self.assertTrue(self.call("/api/auth/me", cookie=cookie)["authenticated"])

    def test_rate_limits_apply_when_turnstile_is_off(self):
        for _ in range(20):
            with self.assertRaises(Denied):
                self.call("/auth/login", {**self.owner, "password": "wrong"})
        status, body, _ = self.call("/auth/login", {**self.owner, "password": "wrong"})
        self.assertEqual((status, body["code"]), (429, "RATE_LIMITED"))
        for _ in range(8):
            self.assertTrue(self.call("/api/auth/forgot-password", {"email": "nobody@example.org"})["ok"])
        self.assertEqual(self.call("/api/auth/forgot-password", {"email": "nobody@example.org"})[0], 429)
        for path in ("/api/auth/reset-password", "/api/auth/verify-email/request", "/api/auth/verify-email/confirm"):
            turnstile._hits.clear()
            for _ in range(10):
                self.call(path, {"email": "nobody@example.org", "token": "x", "password": "changed-password"})
            self.assertEqual(self.call(path, {"email": "nobody@example.org", "token": "x", "password": "changed-password"})[0], 429)
        verifier = secrets.token_urlsafe(32)
        from blasto_node import auth
        query = {"response_type": "code", "client_id": "vibe", "redirect_uri": callback("vibe"), "state": "state-1",
                 "nonce": "nonce-1", "code_challenge": auth.challenge(verifier), "code_challenge_method": "S256",
                 "username": "boss", "password": "wrong"}
        self.call("/api/admin/sso/clients", {
            "client_id": "vibe", "app": "vibe", "redirect_uris": [callback("vibe")],
            "post_logout_redirect_uris": ["https://vibe.example.org/"],
        }, bearer="offline-test")
        for _ in range(20):
            self.assertEqual(self.call("/authorize", query)[0], 401)
        self.assertEqual(self.call("/authorize", query)[0], 429)


class TurnstilePageTests(RepoTestCase):
    def test_login_page_stays_clean_when_disabled(self):
        self.enterContext(patch.dict(os.environ, {"BLASTO_INVITE_CODES": "TEST", "CORE_API_TOKEN": "offline-test"}))
        url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        from urllib.request import urlopen
        with urlopen(url + "/", timeout=5) as response:
            page = response.read().decode()
            self.assertIn('data-turnstile=""', page)
            self.assertNotIn("challenges.cloudflare.com", response.headers.get("Content-Security-Policy", ""))
        with patch.dict(os.environ, KEYS), urlopen(url + "/", timeout=5) as response:
            page = response.read().decode()
            self.assertIn('data-turnstile="site-key"', page)
            self.assertIn("https://challenges.cloudflare.com", response.headers.get("Content-Security-Policy", ""))
            self.assertIn('data-action="login"', page)
