import base64
import json
import os
import queue
import re
import secrets
import tempfile
import time
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import access, auth, idp, mfa, rbac, sso
from blasto_node.fleet import Denied, Fleet
from blasto_node.ui import server

BASE = "https://core.example.org"
LOOPBACK = "http://127.0.0.1:*/auth/callback"
NATIVE = {  # client ID: app and redirect URIs
    "vibe-desktop": ("vibe", [LOOPBACK, "blasto-vibe://auth/callback"]),
    "vibe-mobile": ("vibe", ["blasto-vibe://auth/callback"]),
    "bots-desktop": ("bots", [LOOPBACK, "blasto-bots://auth/callback"]),
    "bots-mobile": ("bots", ["blasto-bots://auth/callback"]),
    "pulse-desktop": ("pulse", [LOOPBACK, "blasto-pulse://auth/callback"]),
    "pulse-mobile": ("pulse", ["blasto-pulse://auth/callback"]),
    "command-center-desktop": ("command_center", [LOOPBACK]),
    "command-center-mobile": ("command_center", ["blasto-command-center://auth/callback"]),
    "quick-desktop": ("core", [LOOPBACK]),
    "node-desktop": ("core", ["blasto-node://auth/callback"]),
}
EVENT = "http://schemas.openid.net/event/backchannel-logout"


def callback(app):
    return f"https://{app}.example.org/auth/callback"


def claims(token):
    return json.loads(auth.decode(token.split(".")[1]))


def person(**fields):
    return {"id": "a", "email": None, "username": "a", "display_name": None, "core_role": "member", "vibe_role": "none",
            "projects": {}, "active": True, "created_at": None, "updated_at": None, "mfa": [], **fields}


class AppAccessTests(unittest.TestCase):
    def test_resolution(self):
        none = {"allowed": False, "role": "none", "permissions": [], "scopes": {}}
        self.assertEqual(rbac.app_access(None, "vibe"), none)
        self.assertEqual(rbac.app_access(person(core_role="owner", active=False), "vibe"), none)
        owner = person(core_role="owner", apps={
            "admin": {"role": "none", "deny": ["admin:admin"]}, "pulse": {"role": "none"},
            "bots": {"role": "viewer", "deny": ["bots:admin"]}})
        for app in ("core", "vibe", "command_center", "admin"):
            top = next(iter(rbac.APP_ROLES[app].values()))
            self.assertEqual(rbac.app_access(owner, app)["permissions"], list(top))
        self.assertFalse(rbac.app_access(owner, "pulse")["allowed"])
        self.assertEqual(rbac.app_access(owner, "bots")["permissions"], ["bots:read", "bots:chat", "bots:manage"])
        self.assertFalse(rbac.app_access(person(core_role="admin"), "admin")["allowed"])
        filled = rbac.fill_owner_apps(person(core_role="owner", apps={"core": {"role": "owner"}, "pulse": {"role": "none"}}))
        self.assertEqual({app: filled["apps"][app]["role"] for app in rbac.OWNER_APP_ROLES},
                         {**rbac.OWNER_APP_ROLES, "pulse": "none"})
        self.assertTrue(filled["apps"]["admin"]["derived"])
        self.assertNotIn("derived", filled["apps"]["pulse"])
        custom = person(apps={"kiosk": {"role": "none", "allow": ["kiosk:open"], "scopes": {"store": 1}}})
        self.assertEqual(rbac.app_access(custom, "kiosk"),
                         {"allowed": True, "role": "none", "permissions": ["kiosk:open"], "scopes": {"store": 1}})

    def test_role_sync(self):
        users = {}

        def save(**data):
            return rbac.save_user(users, "a", data, {}, "now")

        self.assertEqual(save(username="a", vibe_role="viewer")["apps"]["vibe"]["role"], "viewer")
        self.assertEqual(save(apps={"vibe": {"role": "developer"}})["vibe_role"], "developer")
        self.assertEqual(save(core_role="viewer")["apps"]["core"]["role"], "viewer")
        self.assertEqual(save(apps=users["a"]["apps"], vibe_role="admin")["apps"]["vibe"]["role"], "admin")
        for apps in ({"Bad App": {"role": "none"}}, {"pulse": {"role": "king"}}, {"pulse": {"role": "viewer", "x": 1}},
                     {"pulse": {"role": "viewer", "allow": ["a b"]}}, []):
            with self.subTest(apps=apps), self.assertRaises(ValueError):
                save(apps=apps)


class AuthenticateTests(unittest.TestCase):
    def test_owner_names(self):
        owner, sam, off = "owner-password", "sam-password", "off-password"
        state = {
            "owner": {"username": "Boss", "email": "Recovery@example.org", **auth.credentials(owner)},
            "users": {
                "owner": {"id": "owner", "email": "SignIn@example.org"},
                # Listed first and holding the owner's address, so only the tie rule picks the owner.
                "sam": person(id="sam", username="sam", email="signin@example.org", **auth.credentials(sam)),
                "off": person(id="off", username="off", email="off@example.org", active=False, **auth.credentials(off)),
            },
        }
        state["users"] = dict(reversed(state["users"].items()))
        for login, password, expected in (
            ("boss", owner, "owner"), ("recovery@example.org", owner, "owner"), (" SIGNIN@example.org ", owner, "owner"),
            ("boss", "wrong", None), ("recovery@example.org", "wrong", None), ("signin@example.org", "wrong", None),
            ("signin@example.org", sam, None), ("sam", sam, "sam"), ("sam", owner, None),
            ("off@example.org", off, None), ("stranger@example.org", owner, None),
        ):
            with self.subTest(login=login, password=password):
                self.assertEqual((auth.authenticate(state, login, password) or {}).get("id"), expected)
        with patch("blasto_node.auth.password_hash", wraps=auth.password_hash) as hashed:
            for login in ("signin@example.org", "stranger@example.org"):
                auth.authenticate(state, login, "wrong")
        self.assertEqual(hashed.call_count, 2)
        for email in (None, ""):  # an owner record without an email adds no name
            state["users"]["owner"]["email"] = email
            self.assertEqual(auth.authenticate(state, "signin@example.org", sam)["id"], "sam")
            self.assertIsNone(auth.authenticate(state, "signin@example.org", owner))


class IdentityProviderTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"BLASTO_INVITE_CODES": "TEST", "CORE_API_TOKEN": "offline-test"}, clear=True))
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        self.ended = queue.Queue()
        self.enterContext(patch("blasto_node.idp.notify_logout", side_effect=lambda s, base, ended: self.ended.put(ended)))
        self.owner = {"username": "boss", "password": secrets.token_hex()}
        self.sam = {"username": "sam", "password": secrets.token_hex()}
        self.call("/auth/setup", {**self.owner, "invite_code": "TEST", "setup_token": "offline-test"})
        self.api("users", {"id": "sam", "email": "sam@example.org", "vibe_role": "developer", **self.sam})
        self.secrets = {app: self.api("admin/sso/clients", {
            "client_id": app, "app": app, "redirect_uris": [callback(app)],
            "post_logout_redirect_uris": [f"https://{app}.example.org/"],
        })["client_secret"] for app in ("vibe", "pulse", "admin")}

    def call(self, path, data=None, cookie="", method=None, bearer="", origin=BASE):
        return self.fleet.handle(method or ("GET" if data is None else "POST"), path, data or {},
                                 "Bearer " + bearer if bearer else "", BASE, cookie, origin=origin)

    def api(self, path, data=None, method=None):
        return self.call("/api/" + path, data, method=method, bearer="offline-test")

    def login(self, who):
        return self.call("/auth/login", who)[2].split(";")[0]

    def authorize(self, app, cookie="", **extra):
        self.verifier = secrets.token_urlsafe(32)
        self.query = {"response_type": "code", "client_id": app, "redirect_uri": callback(app), "state": "state-1",
                      "nonce": "nonce-1", "code_challenge": auth.challenge(self.verifier), "code_challenge_method": "S256",
                      **extra}
        return self.call("/authorize?" + urlencode(self.query), cookie=cookie)

    def token(self, app, **fields):
        return self.call("/token", {"client_id": app, "client_secret": self.secrets[app], **fields})

    def introspect(self, app, token):
        return self.call("/introspect", {"client_id": app, "client_secret": self.secrets[app], "token": token})

    def exchange(self, app, url):
        return self.token(app, grant_type="authorization_code", code=parse_qs(urlsplit(url).query)["code"][0],
                          redirect_uri=callback(app), code_verifier=self.verifier)

    def enter(self, app, cookie):
        return self.exchange(app, self.authorize(app, cookie)[1])

    def error(self, answer):
        self.assertEqual(answer[0], 302)
        return parse_qs(urlsplit(answer[1]).query)["error"][0]

    def test_discovery(self):
        found = self.call(idp.CONFIGURATION)
        self.assertEqual((found["issuer"], found["jwks_uri"]), (BASE, BASE + "/.well-known/jwks.json"))
        keys = self.call(idp.JWKS)["keys"]
        self.assertEqual(sorted(keys[0]), ["alg", "e", "kid", "kty", "n", "use"])
        self.assertEqual(self.call(idp.JWKS)["keys"], keys)

    def test_code_flow(self):
        code, page, _ = self.authorize("vibe")
        self.assertEqual(code, 200)
        self.assertIsInstance(page, idp.Page)
        self.assertEqual(self.error(self.authorize("vibe", prompt="none")), "login_required")
        form = {**self.query, **self.sam}
        form.pop("prompt")
        failed = self.call("/authorize", {**form, "password": "wrong"})
        self.assertEqual(failed[0], 401)
        self.assertIn('id="loginError"', str(failed[1]))
        self.assertIn('role="alert"', str(failed[1]))
        self.assertIn('aria-live="assertive"', str(failed[1]))
        self.assertIn("login-error", str(failed[1]))
        self.assertEqual(self.call("/authorize", form, origin="https://other.example.org")[0], 403)
        code, url, cookies = self.call("/authorize", {**form, "username": "SAM@example.org"})
        self.assertEqual(code, 302)
        self.assertRegex(cookies[0], r"^blasto_core=[\w-]+\.\d+\.[0-9a-f]+;")
        issued = self.exchange("vibe", url)
        found = claims(issued["id_token"])
        self.assertEqual({k: found[k] for k in ("iss", "sub", "aud", "nonce", "app_role", "apps")}, {
            "iss": BASE, "sub": "sam", "aud": "vibe", "nonce": "nonce-1", "app_role": "developer",
            "apps": {"core": "member", "vibe": "developer"}})
        self.assertEqual(self.exchange("vibe", url)[0], 400)  # single use
        self.assertEqual(self.call("/userinfo", bearer=issued["access_token"])["app_role"], "developer")
        self.assertEqual(self.call("/userinfo", bearer=issued["id_token"])[0], 401)
        self.assertEqual(self.token("pulse", grant_type="refresh_token", refresh_token=issued["refresh_token"])[0], 400)
        renewed = self.token("vibe", grant_type="refresh_token", refresh_token=issued["refresh_token"])
        self.assertEqual(claims(renewed["id_token"])["sid"], found["sid"])
        self.assertEqual(self.token("vibe", grant_type="refresh_token", refresh_token=issued["refresh_token"])[0], 400)

    def test_vibe_coding_acts_as_the_signed_in_person(self):
        self.api("users/sam", {"projects": {"default": "contributor"}}, "PATCH")
        cookie = self.login(self.sam)
        sid = claims(self.enter("vibe", cookie)["access_token"])["sid"]

        def ask(path, data=None, method=None, app="vibe", secret=None, session=sid):
            basic = base64.b64encode(f"{app}:{self.secrets.get(app, '') if secret is None else secret}".encode()).decode()
            return self.fleet.handle(method or ("GET" if data is None else "POST"), "/api/" + path, data or {},
                                     "Basic " + basic, BASE, user_id="owner", app_session=session)

        self.call("/api/profile/chat", {"chat_send_mode": "steer"}, cookie, "PUT")
        self.assertEqual(ask("profile/chat")["chat_send_mode"], "steer")
        self.assertEqual([row["id"] for row in ask("projects")["projects"]], ["default"])
        self.assertEqual(ask("connections"), {"connections": []})
        [job] = ask("tasks/submit", {"prompt": "Say hello"})["task_ids"]
        self.assertEqual(ask("jobs/" + job)["task_id"], job)
        self.assertTrue(ask("v1/schedules")["ok"])
        for path, data in (("projects", {"id": "site", "name": "Site"}), ("nodes/tokens", {})):
            with self.subTest(path=path), self.assertRaises(rbac.Refused):
                ask(path, data)
        for path in ("secrets", "users", "auth/me", "config", "admin/sso", "projects/shared"):
            with self.subTest(path=path), self.assertRaises(Denied):
                ask(path)
        self.assertEqual(ask("connections/providers")[0], 401)
        for weak in ({"secret": "wrong"}, {"app": "vibe-desktop"}, {"app": "pulse"}, {"session": ""}, {"session": "unknown"}):
            with self.subTest(weak=weak), self.assertRaises(Denied):
                ask("projects", **weak)
        self.api("users/sam", {"vibe_role": "none"}, "PATCH")
        self.assertRaises(Denied, ask, "projects")
        self.api("users/sam", {"vibe_role": "developer"}, "PATCH")
        ask("projects")
        self.call("/auth/logout", {}, cookie)
        self.assertRaises(Denied, ask, "projects")

    def test_vibe_routes_match_the_worker(self):
        text = (Path(__file__).parents[1] / "cloudflare/blasto/auth.blasto").read_text()
        body = text.split("export function vibeRoutes(): string {")[1].split("}")[0]
        routes = "".join(re.findall(r'"([^"]*)"', body)).split("|")
        self.assertEqual([route.replace("*", "[^/]+").replace(" ", " /api/") for route in routes],
                         [route.pattern for route in idp._VIBE_ROUTES])

    def seven_days(self, cookies):
        """Check the one Core cookie of an answer. Its signed expiry, attributes and age must agree."""
        found = [value for value in ([cookies] if isinstance(cookies, str) else cookies) if value.startswith("blasto_core=")]
        self.assertEqual(len(found), 1)
        pair, *attributes = found[0].split("; ")
        self.assertEqual(attributes, ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=604800"])
        self.assertAlmostEqual(int(pair.split(".")[1]), time.time() + 604800, delta=30)
        return pair

    def test_opening_an_app_renews_the_core_cookie(self):
        first = self.call("/auth/login", self.sam)[2]
        self.assertTrue(first.endswith("; Max-Age=86400"))
        # Silent and interactive redirects both carry the cookie, and it still belongs to the same session.
        code, url, cookies = self.authorize("vibe", first.split(";")[0], prompt="none")
        self.assertEqual(code, 302)
        renewed = self.seven_days(cookies)
        sid = renewed.split(".")[0]
        self.assertEqual(sid, first.split(".")[0])
        self.assertTrue(self.call("/api/auth/me", cookie=renewed)["authenticated"])
        self.assertAlmostEqual(self.api("admin/sso/sessions")["sessions"][0]["expires"], time.time() + 604800, delta=30)
        # An app's server redeems codes and refresh tokens. It never receives the Core cookie.
        issued = self.exchange("vibe", url)
        self.assertIsInstance(issued, dict)
        self.seven_days(self.authorize("vibe", renewed)[2])
        form = {k: v for k, v in self.query.items() if k != "prompt"}
        self.seven_days(self.call("/authorize", {**form, **self.sam})[2])  # replaces the one-day cookie

        def refresh(token, cookie):
            return self.call("/token", {"client_id": "vibe", "client_secret": self.secrets["vibe"],
                                        "grant_type": "refresh_token", "refresh_token": token}, cookie)

        other = refresh(issued["refresh_token"], self.login(self.sam))  # another session's browser
        self.assertIsInstance(other, dict)
        code, tokens, cookie = refresh(other["refresh_token"], renewed)
        self.assertEqual((code, tokens["token_type"]), (200, "Bearer"))
        self.assertEqual(self.seven_days(cookie).split(".")[0], sid)
        self.assertIsInstance(self.token("vibe", grant_type="password", **self.sam), dict)
        # Signing in again keeps the session, so its cookie is not cut back to one day.
        again = self.call("/auth/login", self.sam, renewed)[2]
        self.assertAlmostEqual(int(again.rpartition("=")[2]), 604800, delta=30)

    def test_refused_requests_do_not_renew_the_core_cookie(self):
        cookie = self.login(self.sam)
        for extra in ({}, {"prompt": "none"}, {"response_type": "token"}):
            self.assertFalse(self.authorize("pulse", cookie, **extra)[2])
        self.call("/auth/logout", {}, cookie)
        ended = self.authorize("vibe", cookie, prompt="none")
        self.assertEqual(self.error(ended), "login_required")
        self.assertFalse(ended[2])

    def test_a_broker_session_keeps_its_own_cookie(self):
        s = {"owner": {"key": "00" * 32}}
        found, cookie = auth.start_session(s, "owner", ["fed"], None, "parent")
        self.assertEqual((cookie, auth.extend_session(s, found["sid"], True)), ("", ""))

    def test_blasto_node_gets_a_cookie_after_a_broker_sign_in(self):
        s = {"owner": {"key": "00" * 32}, "sso_sessions": {"parent": {"expires": time.time() + 60}}}
        browser = auth.start_session(s, "owner", ["fed"], None, "parent")[0]
        code, _, cookie = idp._node_session(SimpleNamespace(s=s), browser["sid"])
        app = cookie[0].split(";")[0]
        self.assertEqual((code, auth.cookie_session(s, app)["user_id"]), (200, "owner"))
        s["sso_sessions"].clear()
        self.assertIsNone(auth.cookie_session(s, app))

    def test_refused_requests(self):
        cookie = self.login(self.sam)
        for extra in ({"redirect_uri": "https://evil.example.org/auth/callback"}, {"client_id": "nobody"}, {"state": ""}):
            self.assertEqual(self.authorize("vibe", cookie, **extra)[0], 400)
        self.assertEqual(self.error(self.authorize("vibe", cookie, code_challenge_method="plain")), "invalid_request")
        url = self.authorize("vibe", cookie)[1]
        good, self.verifier = self.verifier, secrets.token_urlsafe(32)
        self.assertEqual(self.exchange("vibe", url)[0], 400)
        self.verifier = good
        self.assertEqual(self.exchange("vibe", url)[0], 400)  # the failed attempt spent it
        patterns = ["http://127.0.0.1:*/auth/callback"]
        self.assertTrue(idp.registered(patterns, "http://127.0.0.1:45678/auth/callback"))
        for uri in (patterns[0], "http://127.0.0.1:99999/auth/callback", "http://127.0.0.1.evil.test:1/auth/callback",
                    "http://127.0.0.1:1/auth/callback/x", "http://127.0.0.1:1/auth/callback\n", None):
            self.assertFalse(idp.registered(patterns, uri), uri)

    def test_roles_by_app(self):
        cookie = self.login(self.sam)
        issued = self.enter("vibe", cookie)
        for app in ("pulse", "admin"):
            self.assertEqual(self.authorize(app, cookie)[0], 403)
            self.assertEqual(self.error(self.authorize(app, cookie, prompt="none")), "access_denied")
            self.assertEqual(self.introspect(app, issued["access_token"]), {"active": False})
        self.assertIn("access_token", self.enter("admin", self.login(self.owner)))
        owner = self.api("users/owner")
        self.assertEqual({app: owner["apps"][app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        me = self.call("/api/auth/me", cookie=self.login(self.owner))
        self.assertEqual(me["user"]["apps"], rbac.OWNER_APP_ROLES)
        secret = self.api("admin/sso/clients", {
            "client_id": "command-center", "app": "command_center",
            "redirect_uris": [callback("command-center")],
        })["client_secret"]
        self.secrets["command-center"] = secret
        boss = self.login(self.owner)
        stored = self.fleet.peek()["users"]["owner"]["apps"]
        self.assertEqual({app: stored[app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        opened = self.authorize("command-center", boss)
        self.assertEqual(opened[0], 302)
        center = self.token("command-center", grant_type="authorization_code",
                            code=parse_qs(urlsplit(opened[1]).query)["code"][0],
                            redirect_uri=callback("command-center"), code_verifier=self.verifier)
        self.assertEqual(claims(center["id_token"])["app_role"], "owner")
        self.api("users", {"id": "ann", "username": "ann", "core_role": "admin"})
        ann = self.api("users/ann/token", {})["token"]
        with self.assertRaises(rbac.Refused):
            self.call("/api/users/sam", {"apps": {"admin": {"role": "operator"}}}, method="PATCH", bearer=ann)
        self.call("/api/users/sam", {"apps": {"pulse": {"role": "analyst"}}}, method="PATCH", bearer=ann)
        self.assertEqual(self.introspect("pulse", self.enter("pulse", cookie)["access_token"])["app_role"], "analyst")
        self.api("users/sam", {"vibe_role": "none"}, "PATCH")
        self.assertEqual(self.introspect("vibe", issued["access_token"]), {"active": False})
        self.assertTrue(self.api("rbac/check", {"user_id": "sam", "app": "pulse", "permission": "pulse:research"})["allowed"])
        self.assertEqual(list(self.api("rbac/roles")["apps"]), list(rbac.APP_ROLES))

    def test_existing_owner_apps_are_backfilled(self):
        path = self.fleet.root / "fleet.json"
        state = json.loads(path.read_text())
        state["users"]["owner"]["apps"] = {
            "core": {"role": "owner"}, "vibe": {"role": "admin"}, "pulse": {"role": "admin"},
        }
        path.write_text(json.dumps(state))
        cookie = self.login(self.owner)
        stored = self.fleet.peek()["users"]["owner"]["apps"]
        self.assertEqual({app: stored[app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        me = self.call("/api/auth/me", cookie=cookie)
        self.assertEqual(me["user"]["apps"], rbac.OWNER_APP_ROLES)
        self.api("admin/sso/clients", {
            "client_id": "command-center", "app": "command_center",
            "redirect_uris": [callback("command-center")],
        })
        self.assertEqual(self.authorize("command-center", cookie)[0], 302)

    def test_demoting_a_secondary_owner_revokes_derived_apps(self):
        pat = {"username": "pat", "password": secrets.token_hex()}
        self.api("users", {"id": "pat", "core_role": "owner", **pat})
        stored = self.fleet.peek()["users"]["pat"]["apps"]
        self.assertEqual({app: stored[app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        self.assertTrue(all(stored[app].get("derived") for app in ("admin", "command_center", "bots", "pulse")))
        cookie = self.login(pat)
        self.assertIn("access_token", self.enter("admin", cookie))
        self.api("users/pat", {"core_role": "viewer"}, "PATCH")
        after = self.api("users/pat")
        for app in ("admin", "command_center", "bots", "pulse"):
            self.assertNotIn(app, after["apps"])
            self.assertFalse(rbac.app_access(after, app)["allowed"])
            self.assertFalse(self.api("rbac/check", {"user_id": "pat", "app": app,
                                                    "permission": next(iter(rbac.APP_ROLES[app].values()))[0]})["allowed"])
        self.assertEqual(self.authorize("admin", self.login(pat))[0], 403)
        self.assertEqual(self.api("users/pat")["core_role"], "viewer")
        self.api("users", {"id": "kim", "username": "kim", "core_role": "owner"})
        self.api("users/kim", {"apps": {"admin": {"role": "admin"}}}, "PATCH")
        self.assertNotIn("derived", self.api("users/kim")["apps"]["admin"])
        self.api("users/kim", {"core_role": "viewer"}, "PATCH")
        self.assertEqual(self.api("users/kim")["apps"]["admin"]["role"], "admin")
        self.assertTrue(self.api("rbac/check", {"user_id": "kim", "app": "admin", "permission": "admin:admin"})["allowed"])
        self.assertFalse(self.api("rbac/check", {"user_id": "kim", "app": "bots", "permission": "bots:read"})["allowed"])

    def test_global_sign_out(self):
        def enter():
            cookie = self.login(self.owner)
            return cookie, {app: self.enter(app, cookie) for app in ("vibe", "pulse")}

        def check_ended(cookie, issued):
            for app, tokens in issued.items():
                self.assertEqual(self.introspect(app, tokens["access_token"]), {"active": False})
                self.assertEqual(self.token(app, grant_type="refresh_token", refresh_token=tokens["refresh_token"])[0], 400)
            with self.assertRaises(Denied):
                self.call("/api/auth/me", cookie=cookie)
            self.assertEqual([item["sid"] for item in self.ended.get(timeout=5)], [claims(issued["vibe"]["id_token"])["sid"]])

        cookie, issued = enter()
        self.assertEqual(claims(issued["vibe"]["id_token"])["sid"], claims(issued["pulse"]["id_token"])["sid"])
        code, url, cookies = self.call("/logout?" + urlencode({"post_logout_redirect_uri": "https://vibe.example.org/",
                                                               "state": "bye"}), cookie=cookie)
        self.assertEqual((code, url), (302, "https://vibe.example.org/?state=bye"))
        self.assertTrue(cookies[0].startswith("blasto_core=;"))
        check_ended(cookie, issued)
        self.assertEqual(self.call("/logout?post_logout_redirect_uri=https://evil.example.org/")[1], BASE + "/")

        cookie, issued = enter()
        self.assertEqual(self.call("/revoke", {"token": issued["pulse"]["refresh_token"]}), {"ok": True})
        check_ended(cookie, issued)

        cookie, issued = enter()
        [active] = self.api("admin/sso/sessions")["sessions"]
        self.assertNotEqual(active["id"], claims(issued["vibe"]["id_token"])["sid"])
        self.api("admin/sso/sessions/" + active["id"], method="DELETE")
        check_ended(cookie, issued)

    def test_password_grant(self):
        grant = {"grant_type": "password", **self.sam}
        self.assertEqual(self.call("/token", {"client_id": "vibe", **grant})[0], 401)
        self.assertEqual(self.token("vibe", **{**grant, "password": "wrong"})[0], 400)
        self.assertEqual(self.token("pulse", **grant)[:2], (403, {"error": "access_denied"}))
        issued = self.token("vibe", **grant)
        self.assertEqual((issued["app"], issued["role"], issued["user"]["id"]), ("vibe", "developer", "sam"))
        self.assertTrue(self.introspect("vibe", issued["sid"])["active"])
        self.assertEqual(self.call("/introspect", {"token": issued["sid"]})[0], 401)
        self.api("mfa/policy", {"mode": "required"}, "PUT")
        self.assertEqual(self.token("vibe", **grant)[1], {"error": "mfa_required"})
        self.assertFalse(self.introspect("vibe", issued["access_token"])["active"])

    def test_user_passwords(self):
        user = next(u for u in self.api("users")["users"] if u["id"] == "sam")
        self.assertTrue(user["has_password"])
        self.assertFalse({"password", "salt"} & user.keys())
        cookie = self.login({**self.sam, "username": "sam@example.org"})
        me = self.call("/api/auth/me", cookie=cookie)
        self.assertEqual((me["authenticated"], me["login"], me["user"]["apps"]),
                         (True, "sam", {"core": "member", "vibe": "developer"}))
        with self.assertRaises(rbac.Refused):
            self.call("/api/admin/sso/sessions", cookie=cookie)
        change = {"password": secrets.token_hex()}
        with self.assertRaises(rbac.Refused):
            self.call("/api/users/sam/password", change, cookie)
        renewed = self.call("/api/users/sam/password", {**change, "current_password": self.sam["password"]}, cookie)[2]
        with self.assertRaises(Denied):
            self.call("/api/auth/me", cookie=cookie)
        self.assertTrue(self.call("/api/auth/me", cookie=renewed.split(";")[0])["authenticated"])
        self.api("users/sam", {"active": False}, "PATCH")
        with self.assertRaises(Denied):
            self.call("/api/auth/me", cookie=renewed.split(";")[0])
        with self.assertRaises(Denied):
            self.login({"username": "sam", **change})

    def test_owner_signs_in_with_the_user_email(self):
        self.api("users/owner", {"email": "signin@example.org"}, "PATCH")
        cookie = self.login({"username": "SignIn@example.org", "password": self.owner["password"]})
        self.assertEqual(self.call("/api/auth/me", cookie=cookie)["user"]["id"], "owner")
        with self.assertRaises(Denied):
            self.login({"username": "signin@example.org", "password": "wrong"})

    def test_clients(self):
        secret = secrets.token_hex()
        preset = {"bots": {"app": "bots", "redirect_uris": [callback("bots")], "client_secret": secret}}
        with patch.dict(os.environ, SSO_APP_CLIENTS=json.dumps(preset)):
            listed = self.api("admin/sso/clients")
            self.assertEqual(sorted(c["client_id"] for c in listed["clients"] if not c["builtin"]),
                             ["admin", "bots", "pulse", "vibe"])
            self.assertNotIn("secret_hash", json.dumps(listed))
            with self.assertRaises(rbac.Refused):
                self.api("admin/sso/clients/bots", method="DELETE")
        self.assertNotIn("client_secret", self.api("admin/sso/clients", {"client_id": "vibe", "name": "Vibe"}))
        rotated = self.api("admin/sso/clients", {"client_id": "vibe", "rotate_secret": True})["client_secret"]
        self.assertNotEqual(rotated, self.secrets["vibe"])
        for uri in ("https://*.example.org/", "http://vibe.example.org/", "https://a@vibe.example.org/", "javascript:alert(1)"):
            with self.subTest(uri=uri), self.assertRaises(ValueError):
                self.api("admin/sso/clients", {"client_id": "bad", "app": "vibe", "redirect_uris": [uri]})

    def native(self):
        return {c["client_id"]: c for c in self.api("admin/sso/clients")["clients"] if c["client_id"] in NATIVE}

    def test_native_clients_are_built_in(self):
        self.assertEqual(self.native(), {key: {
            "client_id": key, "app": app, "name": idp.BUILTIN[key]["name"], "redirect_uris": uris,
            "post_logout_redirect_uris": uris if key.endswith("-mobile") else [], "backchannel_logout_uri": None,
            "public": True, "has_secret": False, "configured": False, "builtin": True,
        } for key, (app, uris) in NATIVE.items()})
        for client in idp.BUILTIN.values():
            self.assertEqual(idp._client(client), client)
        cookie = self.login(self.owner)
        for key, (app, uris) in NATIVE.items():
            for uri in [u.replace("*", port) for u in uris for port in (("1024", "65535") if "*" in u else ("",))]:
                with self.subTest(client=key, uri=uri):
                    code, url, _ = self.authorize(key, cookie, redirect_uri=uri)
                    self.assertEqual((code, url.split("?")[0]), (302, uri))
                    form = {"client_id": key, "grant_type": "authorization_code", "redirect_uri": uri,
                            "code": parse_qs(urlsplit(url).query)["code"][0], "code_verifier": self.verifier}
                    issued = self.call("/token", form)
                    if key != "node-desktop":
                        self.assertEqual(claims(issued["access_token"])["app"], app)
            with self.subTest(client=key):
                self.assertEqual(self.authorize(key, cookie, redirect_uri="https://evil.example.org/auth/callback")[0], 400)
                self.assertEqual(self.error(self.authorize(key, cookie, redirect_uri=uri, code_challenge_method="plain")),
                                 "invalid_request")
                refused = self.call("/token", {"client_id": key, "grant_type": "password", **self.owner})
                self.assertEqual(refused[:2], (400, {"error": "unauthorized_client"}))
                with self.assertRaises(rbac.Refused) as raised:
                    self.api("admin/sso/clients/" + key, method="DELETE")
                self.assertEqual(raised.exception.code, 409)

    def test_node_desktop_gets_a_session_of_its_own(self):
        browser, back = self.login(self.sam), "blasto-node://auth/callback"
        url = self.authorize("node-desktop", browser, redirect_uri=back)[1]
        form = {"client_id": "node-desktop", "grant_type": "authorization_code", "redirect_uri": back,
                "code": parse_qs(urlsplit(url).query)["code"][0], "code_verifier": self.verifier}
        code, body, cookie = self.call("/token", form)
        self.assertEqual((code, sorted(body), body["token_type"]), (200, ["expires_in", "token_type"], "session"))
        app = cookie[0].split(";")[0]
        self.assertNotEqual(app.split(".")[0], browser.split(".")[0])
        me = self.call("/api/auth/me", cookie=app)
        self.assertEqual((me["authenticated"], me["login"]), (True, "sam"))
        self.assertEqual(self.call("/token", form)[0], 400)  # single use

    def test_node_desktop_gets_a_second_factor_session_of_its_own(self):
        browser, back = self.login(self.owner), "blasto-node://auth/callback"
        setup = self.call("/api/users/owner/mfa/challenge", {"purpose": "enroll", "type": "totp"}, cookie=browser)
        code = mfa.totp_code(setup["secret"], int(time.time() // 30))
        proof = self.call("/api/users/owner/mfa", {"challenge_id": setup["challenge_id"], "code": code},
                          cookie=browser)[2].split(";")[0]
        self.api("mfa/policy", {"mode": "required"}, "PUT")
        url = self.authorize("node-desktop", f"{browser}; {proof}", redirect_uri=back)[1]
        issued = self.call("/token", {"client_id": "node-desktop", "grant_type": "authorization_code", "redirect_uri": back,
                                      "code": parse_qs(urlsplit(url).query)["code"][0], "code_verifier": self.verifier})[2]
        session, second = [line.split(";")[0] for line in issued]
        self.assertTrue(second.startswith("blasto_core_mfa="))
        self.assertNotEqual(second, proof)
        self.assertLessEqual(int(issued[1].rsplit("Max-Age=", 1)[1]), access.SESSION_S)
        self.assertIn("token", self.call("/api/nodes/tokens", {"role": "worker"}, cookie=f"{session}; {second}"))
        with self.assertRaises(rbac.Refused):
            self.call("/api/nodes/tokens", {"role": "worker"}, cookie=session)
        # The browser session passed a factor, but without a live proof Blasto Node asks again.
        self.assertEqual(self.authorize("node-desktop", browser, redirect_uri=back)[0], 403)

    def test_native_clients_can_be_replaced(self):
        def found():
            client = self.native()["vibe-desktop"]
            return client["redirect_uris"], client["public"], client["configured"], client["builtin"]

        builtin = NATIVE["vibe-desktop"][1], True, False, True
        configured, saved = "https://configured.example.org/callback", "https://saved.example.org/callback"
        preset = [{"client_id": "vibe-desktop", "app": "vibe", "public": True, "redirect_uris": [configured]}]
        cookie = self.login(self.owner)
        with patch.dict(os.environ, SSO_APP_CLIENTS=json.dumps(preset)):
            self.assertEqual(found(), ([configured], True, True, False))
            self.assertEqual(self.authorize("vibe-desktop", cookie, redirect_uri=configured)[0], 302)
            self.assertEqual(self.authorize("vibe-desktop", cookie, redirect_uri="blasto-vibe://auth/callback")[0], 400)
            self.api("admin/sso/clients", {**preset[0], "redirect_uris": [saved]})
            self.assertEqual(found(), ([saved], True, True, False))
            self.assertEqual(self.authorize("vibe-desktop", cookie, redirect_uri=saved)[0], 302)
            self.assertEqual(self.authorize("vibe-desktop", cookie, redirect_uri=configured)[0], 400)
        self.assertEqual(found(), ([saved], True, False, False))
        self.api("admin/sso/clients/vibe-desktop", method="DELETE")
        self.assertEqual(found(), builtin)
        # Nothing is copied from the built-in client, so a request without public still makes a confidential one.
        self.assertIn("client_secret", self.api("admin/sso/clients", {
            "client_id": "vibe-desktop", "app": "vibe", "redirect_uris": [saved]}))
        self.assertEqual(found(), ([saved], False, False, False))

    def test_broker_returns_to_the_app(self):
        state = {"sso": dict(sso.DEFAULTS, client_id="alpha", client_secret="test", instance_id="one", org_id="org",
                             providers=["google"], sso_broker_enabled=True)}
        for target, kept in (("/authorize?client_id=vibe", True), ("https://evil.example.org/", False),
                             ("//evil.example.org/", False), ("/authorize?a\r\nSet-Cookie: x=y", False)):
            with patch("blasto_node.sso.discovery", return_value={"authorization_endpoint": sso.ISSUER + "/authorize"}):
                url = sso.route(state, "GET", sso.PREFIX + "start", urlencode({"next": target}), BASE, "", None, {})[1]
            flow = state["sso_flows"][parse_qs(urlsplit(url).query)["state"][0]]
            self.assertEqual(flow["next"], target if kept else None)


class LogoutTokenTests(unittest.TestCase):
    def test_backchannel_token(self):
        state = {"idp_clients": {
            "vibe": {"client_id": "vibe", "backchannel_logout_uri": "https://vibe.example.org/logout"},
            "pulse": {"client_id": "pulse", "backchannel_logout_uri": None}}}
        with patch.dict(os.environ, SSO_APP_CLIENTS=""), patch("urllib.request.build_opener") as opener:
            idp.notify_logout(state, BASE, [{"sid": "one", "user_id": "sam"}])
        [sent] = opener.return_value.open.call_args_list
        self.assertEqual(sent.args[0].full_url, "https://vibe.example.org/logout")
        token = parse_qs(sent.args[0].data.decode())["logout_token"][0]
        self.assertEqual(json.loads(auth.decode(token.split(".")[0]))["typ"], "logout+jwt")
        found = claims(token)
        self.assertEqual((found["aud"], found["sid"], found["sub"], found["events"]), ("vibe", "one", "sam", {EVENT: {}}))


class HttpTests(RepoTestCase):
    def test_form_sign_in(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test", BLASTO_INVITE_CODES="TEST"))
        url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        boss = {"username": "boss", "password": secrets.token_hex()}

        def request(method, path, data=None, kind="application/json", **headers):
            with closing(HTTPConnection(urlsplit(url).netloc, timeout=5)) as conn:
                body = data and (json.dumps(data) if kind == "application/json" else urlencode(data))
                conn.request(method, path, body, {"Origin": url, **({"Content-Type": kind} if data else {}), **headers})
                response = conn.getresponse()
                return response.status, response.headers, response.read().decode()

        form, service = "application/x-www-form-urlencoded", {"Authorization": "Bearer offline-test"}
        self.assertEqual(request("POST", "/auth/setup", {**boss, "invite_code": "TEST", "setup_token": "offline-test"})[0], 200)
        client = {"client_id": "vibe", "app": "vibe", "redirect_uris": [callback("vibe")]}
        secret = json.loads(request("POST", "/api/admin/sso/clients", client, **service)[2])["client_secret"]
        verifier = secrets.token_urlsafe(32)
        query = {"response_type": "code", "client_id": "vibe", "redirect_uri": callback("vibe"), "state": "one",
                 "code_challenge": auth.challenge(verifier), "code_challenge_method": "S256"}
        status, headers, body = request("GET", "/authorize?" + urlencode(query))
        self.assertEqual((status, headers.get_content_type()), (200, "text/html"))
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        self.assertIn('name="password"', body)
        status, headers, _ = request("POST", "/authorize", {**query, **boss}, form)
        self.assertEqual(status, 302)
        cookie, code = headers["Set-Cookie"].split(";")[0], parse_qs(urlsplit(headers["Location"]).query)["code"][0]
        grant = {"grant_type": "authorization_code", "client_id": "vibe", "code": code,
                 "redirect_uri": callback("vibe"), "code_verifier": verifier}
        status, headers, _ = request("POST", "/token", {**grant, "client_secret": "wrong"}, form)
        self.assertEqual((status, headers["WWW-Authenticate"]), (401, 'Basic realm="Blasto Core"'))
        status, headers, body = request("POST", "/token", {**grant, "client_secret": secret}, form)
        self.assertEqual((status, headers["Cache-Control"]), (200, "no-store"))
        self.assertEqual(json.loads(body)["token_type"], "Bearer")
        # Blasto Vibe's server asks for the person with its client secret, without a cookie or a Core origin.
        vibe = {"Origin": "https://vibe.example.org", "X-Blasto-Session": claims(json.loads(body)["access_token"])["sid"],
                "Authorization": "Basic " + base64.b64encode(f"vibe:{secret}".encode()).decode()}
        for method, path, data, status in (
                ("GET", "/api/projects", None, 200), ("GET", "/api/workspaces", None, 200), ("GET", "/api/browser/sessions", None, 200),
                ("DELETE", "/api/workspaces/none", None, 404), ("POST", "/api/browser/sessions/none/control", {"controller": "human"}, 404),
                ("POST", "/api/workspaces", {}, 401), ("GET", "/api/update/check", None, 401)):
            with self.subTest(method=method, path=path):
                self.assertEqual(request(method, path, data, **vibe)[0], status)
        # A browser that also sends its cookie still needs Core's own origin.
        self.assertEqual(request("DELETE", "/api/workspaces/none", **vibe, Cookie=cookie)[0], 403)
        status, headers, _ = request("POST", "/logout", {"state": "x"}, form, Cookie=cookie)
        self.assertEqual((status, headers["Location"]), (302, url + "/"))
        self.assertEqual(sum(value.startswith("blasto_core") for value in headers.get_all("Set-Cookie")), 2)
        self.assertEqual(request("GET", "/api/auth/me", Cookie=cookie)[0], 401)


if __name__ == "__main__":
    unittest.main()
