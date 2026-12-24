import base64
import hashlib
import json
import os
import secrets
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from test_rbac import person
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import mfa
from blasto_node.ui import HTML, server

ORIGIN = "https://core.test"
UP, UV, BE, AT = 0x01, 0x04, 0x08, 0x40


def cbor(value):
    def head(major, n):
        if n < 24:
            return bytes([major << 5 | n])
        return bytes([major << 5 | 24, n]) if n < 256 else bytes([major << 5 | 25]) + n.to_bytes(2, "big")

    match value:
        case int():
            return head(0, value) if value >= 0 else head(1, -1 - value)
        case bytes():
            return head(2, len(value)) + value
        case str():
            return head(3, len(value.encode())) + value.encode()
        case dict():
            return head(5, len(value)) + b"".join(cbor(k) + cbor(v) for k, v in value.items())


class Authenticator:
    """A software security key that signs with a real ES256 key."""

    def __init__(self, origin=ORIGIN, flags=UP | UV):
        self.key, self.id = ec.generate_private_key(ec.SECP256R1()), secrets.token_bytes(20)
        self.origin, self.flags, self.count = origin, flags, 0

    def _client(self, kind, challenge):
        return json.dumps({"type": kind, "challenge": challenge, "origin": self.origin}).encode()

    def _data(self, flags=0, extra=b""):
        rp = hashlib.sha256(mfa.rp_id(self.origin).encode()).digest()
        return rp + bytes([self.flags | flags]) + self.count.to_bytes(4, "big") + extra

    def _result(self, **response):
        return {"id": mfa.encode(self.id), "response": {k: mfa.encode(v) for k, v in response.items()}}

    def create(self, challenge):
        point = self.key.public_key().public_numbers()
        cose = cbor({1: 2, 3: -7, -1: 1, -2: point.x.to_bytes(32, "big"), -3: point.y.to_bytes(32, "big")})
        extra = bytes(16) + len(self.id).to_bytes(2, "big") + self.id + cose
        attestation = cbor({"fmt": "none", "attStmt": {}, "authData": self._data(AT, extra)})
        return self._result(clientDataJSON=self._client("webauthn.create", challenge), attestationObject=attestation)

    def get(self, challenge):
        self.count += 1
        client, data = self._client("webauthn.get", challenge), self._data()
        signature = self.key.sign(data + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return self._result(clientDataJSON=client, authenticatorData=data, signature=signature)


class TotpTests(unittest.TestCase):
    def test_rfc_6238_vectors(self):
        sha1 = base64.b32encode(b"12345678901234567890").decode()
        sha256 = base64.b32encode(b"12345678901234567890123456789012").decode()
        for now, algorithm, secret, code in (
            (59, "SHA1", sha1, "287082"), (1111111109, "SHA1", sha1, "081804"), (2000000000, "SHA1", sha1, "279037"),
            (59, "SHA256", sha256, "119246"), (1111111109, "SHA256", sha256, "084774"),
        ):
            with self.subTest(now=now, algorithm=algorithm):
                self.assertEqual(mfa.totp_code(secret, now // 30, algorithm), code)
                self.assertEqual(mfa.verify_totp(secret, code, now=now, algorithm=algorithm), now // 30)

    def test_drift_and_replay(self):
        secret = mfa.totp_secret()
        code = mfa.totp_code(secret, 100)
        self.assertEqual([mfa.verify_totp(secret, code, now=step * 30) for step in (98, 99, 101, 102)],
                         [None, 100, 100, None])
        self.assertIsNone(mfa.verify_totp(secret, code, now=3000, last=100))
        self.assertEqual(mfa.verify_totp(secret, f"{code[:3]} {code[3:]}", now=3000), 100)
        for bad in ("", "abcdef", None, 123456):
            self.assertIsNone(mfa.verify_totp(secret, bad, now=3000))


class WebAuthnTests(unittest.TestCase):
    def register(self, key, kind="security_key", challenge="abc", expected="abc", origin=ORIGIN):
        return mfa.verify_registration(key.create(challenge), expected, origin, kind)

    def test_round_trip(self):
        for kind, flags in (("security_key", UP), ("passkey", UP | UV | BE)):
            with self.subTest(kind=kind):
                key = Authenticator(flags=flags)
                method = {"type": kind, **self.register(key, kind)}
                self.assertEqual(method["credential_id"], mfa.encode(key.id))
                self.assertEqual(mfa.verify_assertion(key.get("xyz"), "xyz", ORIGIN, method), 1)

    def test_registration_checks(self):
        for name, key, options in (
            ("challenge", Authenticator(), {"expected": "other"}),
            ("origin", Authenticator("https://evil.test"), {}),
            ("presence", Authenticator(flags=0), {}),
            ("passkey needs user verification", Authenticator(flags=UP), {"kind": "passkey"}),
            ("synced credential as a security key", Authenticator(flags=UP | UV | BE), {}),
        ):
            with self.subTest(name), self.assertRaises(ValueError):
                self.register(key, **options)

    def test_assertion_checks(self):
        key, other = Authenticator(), Authenticator()
        method = {"type": "security_key", **self.register(key)}
        for name, credential, challenge, origin in (
            ("challenge", key.get("a"), "b", ORIGIN),
            ("origin", key.get("a"), "a", "https://other.test"),
            ("key", other.get("a") | {"id": mfa.encode(key.id)}, "a", ORIGIN),
        ):
            with self.subTest(name), self.assertRaises(ValueError):
                mfa.verify_assertion(credential, challenge, origin, method)
        with self.assertRaises(ValueError):  # a repeated count means a cloned key
            mfa.verify_assertion(key.get("a"), "a", ORIGIN, method | {"sign_count": key.count})

    def test_malformed_attestation(self):
        for raw in (b"", b"\xff", b"\x5b" + b"\xff" * 8, b"\xa1" * 20):
            credential = Authenticator().create("abc")
            credential["response"]["attestationObject"] = mfa.encode(raw)
            with self.subTest(raw=raw), self.assertRaises((ValueError, KeyError, TypeError)):
                mfa.verify_registration(credential, "abc", ORIGIN, "security_key")


class PolicyTests(unittest.TestCase):
    def test_modes(self):
        bare, totp = person("a", "admin"), person("b", "admin", mfa=[{"id": "1", "type": "totp"}])
        member = person("m")
        roles = mfa.resolve_policy({"mode": "required_for_roles", "required_roles": ["owner", "admin"]})
        required = mfa.resolve_policy({"mode": "required"})
        strict = mfa.resolve_policy({"mode": "required", "required_methods": ["security_key", "passkey"]})
        for policy, user, needed, satisfied, reason in (
            (mfa.resolve_policy(), bare, False, True, "permitted"),
            (required, bare, True, False, "enrollment_required"),
            (required, totp, True, True, "verification_required"),
            (roles, bare, True, False, "enrollment_required"),
            (roles, member, False, True, "permitted"),
            (strict, totp, True, False, "enrollment_required"),
        ):
            with self.subTest(policy=policy, user=user["id"]):
                self.assertEqual(mfa.mfa_required_for_user(user, policy), needed)
                self.assertEqual(mfa.user_satisfies_mfa_policy(user, policy), satisfied)
                self.assertEqual(mfa.enforce_mfa_policy(user, policy)["reason"], reason)
        for method in ("totp", "1"):
            self.assertTrue(mfa.enforce_mfa_policy(totp, required, method)["permitted"])
        self.assertFalse(mfa.enforce_mfa_policy(totp, required, "passkey")["permitted"])
        self.assertFalse(mfa.enforce_mfa_policy(totp, strict, "totp")["permitted"])

    def test_invalid(self):
        for bad in ({"mode": "sometimes"}, {"mode": "required_for_roles"}, {"allowed_methods": []},
                    {"allowed_methods": ["sms"]}, {"allowed_methods": ["totp"], "required_methods": ["passkey"]},
                    {"required_roles": ["king"]}, {"other": 1}, []):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                mfa.resolve_policy(bad)


class MfaApiTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, BLASTO_INVITE_CODES="TEST", CORE_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))
        self.call("/auth/setup", {"username": "owner", "password": secrets.token_hex(), "invite_code": "TEST", "setup_token": "offline-test"})
        self.session = self.cookie
        self.admin = {"Authorization": "Bearer offline-test"}

    def call(self, path, data=None, status=200, headers=None, method=None):
        """Send a request, check its status and return the JSON body. Remembers the cookie it sets."""
        body = None if data is None else json.dumps(data).encode()
        headers = {"Content-Type": "application/json", "Origin": self.url, **(headers or {})}
        try:
            response = urlopen(Request(self.url + path, body, headers, method=method), timeout=5)
        except HTTPError as error:
            response = error
        with response:
            text = response.read().decode()
            self.cookie = (response.headers["Set-Cookie"] or "").split(";")[0]
        self.assertEqual(response.status, status, (path, text))
        return json.loads(text or "{}")

    def owner(self, path, data=None, status=200, proof="", method=None):
        return self.call("/api/" + path, data, status, {"Cookie": f"{self.session}; {proof}"}, method)

    def enroll_totp(self, proof=""):
        """Add TOTP to the owner. Return the secret, the time step used and the verified session's cookie."""
        setup = self.owner("users/owner/mfa/challenge", {"purpose": "enroll", "type": "totp"}, proof=proof)
        self.assertIn(setup["secret"], setup["otpauth_uri"])
        step = int(time.time() // 30)
        code = mfa.totp_code(setup["secret"], step)
        self.owner("users/owner/mfa", {"challenge_id": setup["challenge_id"], "code": code}, proof=proof)
        return setup["secret"], step, self.cookie

    def test_optional_by_default(self):
        self.assertEqual(self.owner("mfa/policy")["policy"], mfa.DEFAULT_POLICY)
        self.assertEqual(mfa.DEFAULT_POLICY["mode"], "optional")
        for path in ("state", "users", "auth/me", "trust/caps"):
            self.owner(path)
        self.enroll_totp()
        self.owner("state")
        self.owner("trust/caps")
        self.owner("users")

    def test_required_with_totp(self):
        self.owner("mfa/policy", {"mode": "required"}, method="PUT")
        self.assertEqual(self.owner("state", status=403)["mfa"]["reason"], "enrollment_required")
        self.owner("users", status=403)
        self.call("/api/state", headers=self.admin)  # the owner's API token is exempt
        setup = self.owner("users/owner/mfa/challenge", {"purpose": "enroll", "type": "totp"})
        self.owner("users/owner/mfa", {"challenge_id": setup["challenge_id"], "code": "wrong"}, 403)
        secret, step, proof = self.enroll_totp()
        self.owner("state", proof=proof)
        self.assertEqual(self.owner("state", status=403)["mfa"]["reason"], "verification_required")
        self.owner("state", proof=proof + "x", status=403)
        # A code works once. A stolen password alone cannot add another method.
        self.owner("users/owner/mfa/verify", {"code": mfa.totp_code(secret, step)}, 403)
        self.owner("users/owner/mfa", {"challenge_id": "x", "code": "1"}, 403)
        verified = self.owner("users/owner/mfa/verify", {"code": mfa.totp_code(secret, step + 1)})
        for header in ("X-Blasto-MFA", "X-Foreman-MFA"):
            self.call("/api/state", headers={"Cookie": self.session, header: verified["mfa_token"]})

        [method] = self.owner("users/owner/mfa", proof=proof)["methods"]
        self.assertEqual(method["type"], "totp")
        self.assertNotIn(secret, json.dumps(self.owner("users", proof=proof)))
        path = "users/owner/mfa/" + method["id"]
        self.assertEqual(self.owner(path, {"label": "Phone"}, proof=proof, method="PATCH")["label"], "Phone")
        self.owner(path, status=409, proof=proof, method="DELETE")
        self.owner(path, {"override": True}, proof=proof, method="DELETE")
        self.owner("state", proof=proof, status=403)  # the session ends with its method

    def test_required_method_types(self):
        _, _, proof = self.enroll_totp()
        self.owner("mfa/policy", {"mode": "required", "required_methods": ["security_key"]}, proof=proof, method="PUT")
        self.owner("state", proof=proof, status=403)
        key, path = Authenticator(self.url), "users/owner/mfa"
        setup = self.owner(path + "/challenge", {"purpose": "enroll", "type": "security_key"}, proof=proof)
        credential = key.create(setup["options"]["challenge"])
        data = {"challenge_id": setup["challenge_id"], "credential": credential, "label": "Key"}
        self.owner(path, data, proof=proof)
        proof = self.cookie
        self.owner("state", proof=proof)
        self.owner(path, data, 403, proof)  # the challenge was consumed

        def verify(status):
            challenge = self.owner(path + "/challenge", {"purpose": "verify"})
            self.owner(path + "/verify", {"challenge_id": challenge["challenge_id"],
                                          "credential": key.get(challenge["options"]["challenge"])}, status)

        verify(200)
        self.owner("state", proof=self.cookie)
        key.count = 0  # a clone starts from an old count
        verify(403)
        self.assertEqual(len(self.owner(path, proof=proof)["methods"]), 2)

    def test_required_for_roles(self):
        tokens = {}
        for name in ("admin", "member"):
            self.owner("users", {"id": name, "username": name, "core_role": name})
            tokens[name] = {"Authorization": "Bearer " + self.owner(f"users/{name}/token", {})["token"]}
        self.owner("mfa/policy", {"mode": "required_for_roles", "required_roles": ["admin"]}, method="PUT")
        self.owner("state")
        self.call("/api/users/member", headers=tokens["member"])
        refused = self.call("/api/users/admin", status=403, headers=tokens["admin"])
        self.assertEqual(refused["mfa"]["user_id"], "admin")
        setup = self.call("/api/users/admin/mfa/challenge", {"purpose": "enroll", "type": "totp"}, headers=tokens["admin"])
        code = mfa.totp_code(setup["secret"], int(time.time() // 30))
        done = self.call("/api/users/admin/mfa", {"challenge_id": setup["challenge_id"], "code": code},
                         headers=tokens["admin"])
        self.assertEqual(self.cookie, "")  # API clients use the header
        proof = {"X-Foreman-MFA": done["mfa_token"]}
        self.call("/api/users/admin", headers=tokens["admin"] | proof)
        # Someone else's proof is worth nothing.
        self.owner("mfa/policy", {"mode": "required"}, method="PUT")
        self.call("/api/users/member", status=403, headers=tokens["member"] | proof)
        self.call("/api/users/admin/mfa", status=403, headers=tokens["member"])

    def test_lockout(self):
        self.enroll_totp()
        for _ in range(5):
            self.owner("users/owner/mfa/verify", {"code": "wrong"}, 403)
        self.owner("users/owner/mfa/verify", {"code": "wrong"}, 429)

    def test_dashboard(self):
        for item in ('id="mfaPolicy"', 'id="methods"', 'id="mfaDialog"', "navigator.credentials", "/verify"):
            self.assertIn(item, HTML)


if __name__ == "__main__":
    unittest.main()
