import base64
import json
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa

from blasto_node import auth, sso
from blasto_node.fleet import Denied, Fleet
from blasto_node.rbac import Refused, save_user


def encode(value):
    if isinstance(value, int):
        value = value.to_bytes((value.bit_length() + 7) // 8, "big")
    if not isinstance(value, bytes):
        value = json.dumps(value).encode()
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


class SSOTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rsa = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.ed = ed25519.Ed25519PrivateKey.generate()
        pub = cls.rsa.public_key().public_numbers()
        cls.keys = [dict(kid="a", kty="RSA", e=encode(pub.e), n=encode(pub.n)),
                    dict(kid="b", kty="OKP", crv="Ed25519", x=encode(cls.ed.public_key().public_bytes_raw()))]

    def setUp(self):
        now = int(time.time())
        self.enterContext(patch.dict(sso._cache, keys=self.keys, expires=now+600))
        self.config = dict(sso.DEFAULTS, client_id="alpha", instance_id="one", org_id="org", client_secret="test",
                           providers=["google", "github", "x"], sso_broker_enabled=True)
        self.claims = dict(iss=sso.ISSUER, sub="abc", idp="google", upstream_iss="https://accounts.google.com",
                           upstream_sub="123", aud="alpha", azp="alpha", instance_id="one", org_id="org", sid="sid",
                           exp=now+300, iat=now, nonce="nonce", email="sam@example.org", email_verified=True,
                           email_authoritative=True, groups=["work"], amr=["mfa"])
        users = {}
        for uid in ("sam", "ivy"):
            save_user(users, uid, dict(email=uid+"@example.org"), {}, "now")
        self.state = dict(users=users, connections={"sam": ["work"]}, owner={"key": "key", "username": "admin"})

    def sign(self, claims, alg="RS256", typ="JWT"):
        message = (encode(dict(alg=alg, kid="b" if alg == "EdDSA" else "a", typ=typ))+"."+encode(claims)).encode()
        sig = self.ed.sign(message) if alg == "EdDSA" else self.rsa.sign(message, padding.PKCS1v15(), hashes.SHA256())
        return message.decode()+"."+encode(sig)

    def test_claims_and_algorithm(self):
        for alg in ("RS256", "EdDSA"):
            token = self.sign(self.claims, alg)
            self.assertEqual(sso.verify(token, self.config, "nonce"), self.claims)
            for field in ("instance_id", "client_id", "org_id"):
                with self.assertRaises(ValueError):
                    sso.verify(token, self.config | {field: "two"}, "nonce")
        for alg in ("none", "HS256"):
            with self.assertRaises(ValueError):
                sso.verify(self.sign(self.claims, alg), self.config, "nonce")
        for field, value in (("aud", "other"), ("iss", "other"), ("nonce", "other"), ("azp", "other"),
                             ("exp", 1), ("iat", self.claims["iat"]+100), ("iat", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                sso.verify(self.sign(self.claims | {field: value}), self.config, "nonce")

    def test_rotation_rate_limit(self):
        discovery = dict(issuer=sso.ISSUER, authorization_endpoint=sso.ISSUER+"/authorize", jwks_uri=sso.ISSUER+"/.well-known/jwks.json", token_endpoint=sso.ISSUER+"/token")
        with patch("blasto_node.sso.fetch", side_effect=[discovery, {"keys": self.keys}]) as fetch:
            sso._cache["keys"] = self.keys[:1]
            sso.verify(self.sign(self.claims, "EdDSA"), self.config, "nonce")
            with self.assertRaises(ValueError):
                sso.keys("unknown")
            self.assertEqual(fetch.call_count, 2)

    def test_matching_and_link_conflicts(self):
        def match(p, uid=None):
            return sso.match(self.state, self.config, p, uid)
        p = self.claims
        self.assertEqual(self.config["matching"], "verified_email")
        self.config["matching"] = "strict_link_only"
        with self.assertRaises(ValueError):
            match(p)
        self.config["matching"] = "verified_email"
        self.assertEqual(match(p), "sam")
        with self.assertRaises(ValueError):
            match(p, "ivy")
        self.config["matching"] = "verified_email"
        for change in (dict(email_authoritative=False), dict(email_verified=False), dict(idp="github")):
            with self.assertRaises(ValueError):
                match(p | change | {"sub": "fresh"})
        self.assertEqual(match(p), "sam")
        with self.assertRaises(ValueError):
            match(p | {"sub": "second"})
        self.assertEqual(match(p | {"sub": "second"}, "sam"), "sam")
        with self.assertRaises(ValueError):
            match(p | {"email": ""}, "ivy")
        self.assertEqual(self.state["connections"], {"sam": ["work"]})
        self.assertEqual(len(self.state["sso_links"]), 2)
        self.state["users"]["sam"]["active"] = False
        with self.assertRaises(ValueError):
            match(p)

    def test_jit_and_invite(self):
        p = dict(self.claims, email="new@example.org")
        with self.assertRaises(ValueError):
            sso.match(self.state, self.config, p)
        c = dict(self.config, provisioning="jit", domains=["example.org"], require_mfa=True,
                 group_role_mapping={"work": "member"})
        for change in (dict(idp="x"), dict(email="a@other.org"), dict(amr=[])):
            with self.assertRaises(ValueError):
                sso.match(self.state, c, p | change)
        uid = sso.match(self.state, c, p)
        self.assertEqual(self.state["users"][uid]["core_role"], "member")
        self.assertEqual(sso.match(self.state, c, p), uid)
        bare = dict(p, amr=None, groups=None, email="opt@example.org", sub="optional")
        self.assertTrue(sso.match(self.state, dict(self.config, provisioning="jit"), bare).startswith("sso-"))
        self.state["project_shares"] = {"project": {"\0invite@example.org": {"pending": True, "role": "viewer"}}}
        uid = sso.match(self.state, dict(self.config, matching="verified_email"), dict(p, sub="invited", email="invite@example.org"))
        self.assertIn(uid, self.state["project_shares"]["project"])

    def test_fleet_login_isolation_and_logout(self):
        fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        base = "https://app.example.org"

        def request(method, path, data=None, cookie=""):
            return fleet.handle(method, path, data or {}, "", base, cookie, origin=base)

        with patch.dict("os.environ", BLASTO_INVITE_CODES="TEST", CORE_API_TOKEN="", GITHUB_CLIENT_ID=""):
            owner = request("POST", "/auth/setup", dict(invite_code="TEST", username="admin", password="test"))[2].split(";")[0]
        self.assertFalse(request("GET", sso.PREFIX+"providers")["sso_broker_enabled"])
        with self.assertRaises(Denied):
            request("GET", sso.ADMIN)
        request("POST", "/api/users", dict(id="sam", email=self.claims["email"]), owner)
        key = sso.random()
        with patch("blasto_node.auth.exchange", return_value={"ok": True}):
            saved = request("PUT", sso.ADMIN, dict(self.config, matching="verified_email", sso_only=True, break_glass=key), owner)
        self.assertNotIn("client_secret", saved)
        self.assertNotIn("break_glass", saved)
        with self.assertRaises(Denied):
            request("POST", "/auth/login", dict(username="admin", password="test"))
        self.assertEqual(request("POST", "/auth/login", dict(username="admin", password="test", break_glass=key))[0], 200)
        with patch("blasto_node.sso.discovery", return_value={"authorization_endpoint": sso.ISSUER+"/authorize"}):
            _, url, binding = request("GET", sso.PREFIX+"start")
        q = parse_qs(urlsplit(url).query)
        callback = sso.PREFIX+"callback?"+urlencode(dict(state=q["state"][0], code="grant"))
        self.assertEqual(request("GET", callback)[1], "/?sso=error")
        with patch("blasto_node.sso.discovery", return_value={"authorization_endpoint": sso.ISSUER+"/authorize"}):
            _, cancel_url, cancel_binding = request("GET", sso.PREFIX+"start")
        cancel_q = parse_qs(urlsplit(cancel_url).query)
        denied = sso.PREFIX+"callback?"+urlencode(dict(state=cancel_q["state"][0], error="access_denied"))
        self.assertEqual(request("GET", denied, cookie=cancel_binding.split(";")[0])[1], "/?sso=denied")
        token = self.sign(dict(self.claims, nonce=q["nonce"][0]))
        with patch("blasto_node.auth.exchange", return_value={"id_token": token}) as exchange:
            _, dest, header = request("GET", callback, cookie=binding.split(";")[0])
            self.assertEqual(dest, "/")
            self.assertEqual(auth.challenge(exchange.call_args.args[1]["code_verifier"]), q["code_challenge"][0])
            self.assertEqual(request("GET", callback, cookie=binding.split(";")[0])[1], "/?sso=error")
            exchange.assert_called_once()
        cookie = header.split(";")[0]
        personal = request("POST", "/api/users/sam/token", cookie=owner)["token"]
        request("POST", "/api/preferences", {"preferred_language": "es"}, owner)
        with patch("blasto_node.fleet.SecretStore", side_effect=AssertionError("Help loaded fleet secrets")):
            scope = fleet.handle("GET", "/api/help/docs", {}, "Bearer " + personal, base)["user_id"]
            docs = fleet.handle("GET", "/api/help/docs", {}, "", base, cookie, user_id="owner")
            self.assertEqual(docs["user_id"], scope)
            self.assertEqual(docs["language"], "en")
        self.assertEqual(fleet.authorize("", cookie, path="/api/tenants/me", user_id="owner"), "sam")
        with patch("blasto_node.sso.discovery", return_value={"authorization_endpoint": sso.ISSUER+"/authorize"}):
            _, link, _ = fleet.handle("POST", sso.PREFIX+"link/confirm", {}, "Bearer " + personal, base, owner)
        state = parse_qs(urlsplit(link["url"]).query)["state"][0]
        self.assertEqual(fleet.peek()["sso_flows"][state]["explicit"], "sam")
        with patch("blasto_node.sso.fetch", side_effect=OSError()):
            self.assertEqual(request("GET", "/api/tenants/me", cookie=cookie)["user"]["id"], "sam")
            with self.assertRaises(Refused):
                request("GET", sso.ADMIN, cookie=cookie)
        logout = dict(self.claims, jti="unique", events={sso.EVENT: {}})
        logout.pop("nonce")
        self.assertEqual(request("POST", sso.PREFIX+"backchannel-logout",
                                 dict(logout_token=self.sign(logout, typ="logout+jwt"))), {"ok": True})
        self.assertIsNone(sso.identify(fleet.peek(), auth.read_cookie(cookie, "blasto_core")))

    def test_native_handoff(self):
        c = dict(self.config, native_redirects=["http://127.0.0.1:*/auth/callback"])
        q = dict(native_redirect="http://127.0.0.1:45678/auth/callback", native_state="state",
                 native_challenge=auth.challenge("v"*43))
        grant = sso.handoff(c, q, "https://app.example.org")
        with self.assertRaises(ValueError):
            sso.handoff(c, dict(q, native_redirect="http://localhost:45678/auth/callback"), "https://app.example.org")
        self.state.update(sso=c, sso_handoffs={sso.digest("one"): dict(grant, expires=time.time()+60, sid="s",
                                                                     user="sam", key=sso.digest("key"))})

        def redeem():
            return sso.route(self.state, "POST", sso.PREFIX+"handoff", "", "", "", None,
                             dict(code="one", state="state", verifier="v"*43))
        self.assertEqual(sso.identify(self.state, redeem()["token"]).user["id"], "sam")
        self.assertEqual(redeem()[0], 400)
