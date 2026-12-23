import base64
import hashlib
import json
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from blasto_node import core_safety
from blasto_node.ui import server
from test_runner import RepoTestCase, agent
from test_ui import serve


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class SafetyTests(RepoTestCase):
    path = "/api/capabilities?a=%2F&b=2"

    def setUp(self):
        super().setUp()
        self.private = Ed25519PrivateKey.generate()
        public = self.private.public_key()
        self.key = encode(public.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))
        self.pem = public.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()
        self.enterContext(patch.dict(os.environ, BLASTO_CORE_SAFETY_PUBLIC_KEY=self.key,
                                     CORE_SAFETY_PUBLIC_KEY="", CORE_SAFETY_REQUIRED="", BLASTO_CORE_SAFETY_REQUIRED=""))
        self.url = serve(self, server(self.runner({"a": agent("pass")}), port=0), verify_safety=True)

    def sign(self, body=b"", header=None, **changes):
        now = int(time.time())
        claims = dict(decision_id="test", decision="allow", categories=[], method="GET", path=self.path,
                      body_hash=encode(hashlib.sha256(body).digest()), screened=False, path_type="fast",
                      iat=now, exp=now + 60, nonce=str(uuid.uuid4()))
        head = dict(alg="EdDSA", typ="JWT", kid=self.key)
        data = ".".join(encode(json.dumps(x).encode()) for x in (head | (header or {}), claims | changes))
        return data + "." + encode(self.private.sign(data.encode()))

    def request(self, token="", path=None, body=None, method="GET"):
        headers = {"X-Core-Safety-Decision": "allow", "Accept-Language": "es", "Content-Type": "application/json"}
        if token:
            headers["X-Core-Safety-Attestation"] = token
        try:
            with urlopen(Request(self.url + (path or self.path), body, headers, method=method)) as response:
                return response.status, response.read()
        except HTTPError as error:
            return error.code, error.read()

    def denied(self, *args, **kwargs):
        status, raw = self.request(*args, **kwargs)
        self.assertEqual(status, 403)
        result = json.loads(raw)
        self.assertIn("verificar", result["error"])
        self.assertEqual(result, dict(ok=False, api_version="v1", code="safety_attestation_required", error=result["error"]))

    def test_configuration(self):
        os.environ.pop("BLASTO_CORE_SAFETY_PUBLIC_KEY")
        self.denied()
        self.denied(self.sign())
        os.environ["CORE_SAFETY_REQUIRED"] = "invalid"
        self.denied()
        os.environ["CORE_SAFETY_PUBLIC_KEY"] = self.key
        self.denied()
        self.assertEqual(self.request(self.sign())[0], 200)
        for flag in ("false", "0"):
            os.environ["BLASTO_CORE_SAFETY_REQUIRED"] = flag
            self.assertEqual(self.request("bad")[0], 200)

    def test_signed_sso_fast_path(self):
        path = "/api/auth/sso/providers"
        self.denied(path=path)
        status, raw = self.request(self.sign(path=path), path)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["providers"], [])

    def test_signed_oidc_form(self):
        def post(body, token):
            headers = {"Content-Type": "application/x-www-form-urlencoded", "X-Core-Safety-Attestation": token}
            try:
                with urlopen(Request(self.url + "/token", body, headers), timeout=5) as response:
                    return response.status, json.loads(response.read())
            except HTTPError as error:
                return error.code, json.loads(error.read())
        body = b"grant_type=authorization_code&client_id=missing&code=x"
        status, result = post(body, self.sign(body, method="POST", path="/token"))
        self.assertEqual((status, result["error"]), (401, "invalid_client"))
        status, result = post(body + b"y", self.sign(body, method="POST", path="/token"))
        self.assertEqual((status, result["code"]), (403, "safety_attestation_required"))

    def test_formats_and_replay(self):
        for key in (self.key, self.pem, json.dumps(dict(kty="OKP", crv="Ed25519", x=self.key))):
            os.environ["BLASTO_CORE_SAFETY_PUBLIC_KEY"] = key
            token = self.sign()
            self.assertEqual(self.request(token)[0], 200)
            self.denied(token)
        os.environ["BLASTO_CORE_SAFETY_PUBLIC_KEY"] = "bad"
        self.denied(self.sign())

    def test_invalid(self):
        for path in ("/api/health", "/api/workers/list", "/api/waitlist", "/auth/setup", "/"):
            self.denied(path=path)
        self.denied(method="OPTIONS", path="/api/waitlist")
        self.denied("bad")
        self.denied(self.sign().rsplit(".", 1)[0] + "." + encode(bytes(64)))
        now = int(time.time())
        for change in (dict(path=self.path[:-1]), dict(method="POST"), dict(body=b" "),
                       dict(iat=now-60, exp=now), dict(iat=now+10, exp=now+70), dict(exp=now+90),
                       dict(nonce=""), dict(decision="block"), dict(screened=True), dict(categories=""),
                       dict(header={"alg": "none"}), dict(header={"kid": "unknown"}), dict(header={"typ": "other"})):
            with self.subTest(change=change):
                self.denied(self.sign(**change))

    def test_raw_body_and_fast_path(self):
        path = "/api/waitlist"
        body = b' { "email": "test@example.org" }\n'
        token = self.sign(body, path=path, method="POST", screened=True, path_type="screened")
        with patch("blasto_node.signup.waitlist", return_value=(200, {})) as submit:
            self.denied(token, path, body.strip(), "POST")
            submit.assert_not_called()
            self.assertEqual(self.request(token, path, body, "POST")[0], 200)
            self.assertEqual(submit.call_args.args[0], json.loads(body))
        health = "/api/health"
        self.assertNotIn(b"safety_attestation_required", self.request(self.sign(path=health), health)[1])

    def test_atomic_bounded_cache(self):
        with patch.object(core_safety, "_seen", {}), patch.object(core_safety, "_MAX_NONCES", 1), \
                patch.object(core_safety.time, "time", return_value=100) as clock:
            with ThreadPoolExecutor(4) as pool:
                self.assertEqual(sum(pool.map(lambda _: core_safety._consume("a", 100, 160), range(8))), 1)
            self.assertFalse(core_safety._consume("b", 100, 160))
            self.assertFalse(core_safety._consume("a", 100, 160))
            clock.return_value = 160
            self.assertTrue(core_safety._consume("b", 160, 220))
