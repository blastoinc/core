import base64
import io
import json
import os
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.licensing import LicenseManager
from blasto_node.providers.base import execution_env
from blasto_node.ui import server


PRIVATE = Ed25519PrivateKey.generate()
PUBLIC = base64.urlsafe_b64encode(PRIVATE.public_key().public_bytes(
    Encoding.DER, PublicFormat.SubjectPublicKeyInfo)).rstrip(b"=").decode()


def signed(**claims):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    payload = encode(json.dumps({
        "access": "active", "state": "active", "tenant_id": "t1", "license_id": "l1",
        "plan": "team", "entitlements": {"products": ["core"]}, "expires_at": None,
        "issuedAt": "1970-01-01T00:00:00Z", "nextCheckInAt": "2100-01-01T00:00:00Z",
        "offlineGraceHours": 72, "renewUrl": "https://admin.test/pay", **claims,
    }).encode())
    signature = encode(PRIVATE.sign(payload))
    return (payload + b"." + signature).decode()


class LicenseTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, clear=True))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.manager = LicenseManager(self.root)

        os.environ.update(LICENSE_ED25519_PUBLIC_KEY=PUBLIC, BLASTO_LICENSE_KEY="issued-key", LICENSE_TENANT_ID="t1")

    @patch("blasto_node.licensing._post", return_value={"ok": True, "signed": signed()})
    def test_signature_activation_and_expiry(self, post):
        self.assertEqual(self.manager.status()["plan"], "team")
        body = {"license_key": "issued-key", "tenant_id": "t1"}
        from blasto_node.fleet import machine_hash
        if digest := machine_hash():
            body["machine_hash"] = digest
        post.assert_called_once_with("https://admin.blasto.dev", "checkin", body)
        for token in (signed(expires_at="2000-01-01T00:00:00Z"), signed(tenant_id="other"),
                      signed(entitlements={"products": ["bots"]}), signed(state="revoked"),
                      signed(issuedAt="2099-01-01T00:00:00Z"), signed().split(".")[0] + "." + signed(plan="other").split(".")[1]):
            with self.subTest(token=token):
                post.return_value = {"ok": True, "signed": token}
                self.assertFalse(self.manager.activate("replacement")["valid"])
        post.return_value = {"ok": True, "signed": signed(plan="pro", entitlements={"products": ["*"]})}
        self.assertTrue(self.manager.activate("replacement")["valid"])
        self.assertEqual(LicenseManager(self.root).status()["plan"], "pro")
        self.assertEqual((self.root / "license.json").stat().st_mode & 0o777, 0o600)
        self.assertNotIn("BLASTO_LICENSE_KEY", execution_env(os.environ))

    @patch("blasto_node.licensing.time.time", return_value=0)
    @patch("blasto_node.licensing._post")
    def test_clock_skew(self, post, clock):
        for stamp, valid in [("00:00.001", True), ("01:00", True), ("05:00", True), ("05:00.001", False)]:
            with self.subTest(stamp=stamp):
                post.return_value = {"signed": signed(issuedAt=f"1970-01-01T00:{stamp}Z")}
                self.assertEqual(self.manager.status()["valid"], valid)
        clock.return_value = 301
        post.return_value = {"signed": signed()}
        self.assertTrue(self.manager.status()["valid"])
        post.side_effect = TimeoutError()
        clock.return_value = 1
        self.assertTrue(self.manager.status()["valid"])
        clock.return_value = 0
        self.assertEqual(self.manager.status()["code"], "LICENSE_UNAVAILABLE")

    @patch("blasto_node.licensing._post")
    def test_requests_during_a_checkin_share_it(self, post):
        started, answer = Event(), Event()

        def slow(*_):
            started.set()
            answer.wait(5)
            return {"signed": signed()}

        post.side_effect = slow
        with ThreadPoolExecutor(20) as pool:
            first = pool.submit(self.manager.status, periodic=True)
            self.assertTrue(started.wait(5))
            others = [pool.submit(self.manager.status, periodic=True) for _ in range(19)]
            while pool._work_queue.qsize():
                pass
            Event().wait(0.1)
            answer.set()
            self.assertTrue(all(result.result(5)["valid"] for result in [first, *others]))
        post.assert_called_once()

    @patch("urllib.request.build_opener")
    def test_transient_checkin_preserves_cache(self, opener):
        request = opener.return_value.open
        request.return_value.__enter__.return_value.read.return_value = json.dumps({"signed": signed()}).encode()
        self.assertTrue(self.manager.status()["valid"])
        saved = self.manager.path.read_bytes()
        for code in (302, 408, 429, 503):
            with self.subTest(code=code):
                request.side_effect = HTTPError("https://admin.test", code, "offline", {}, None)
                result = LicenseManager(self.root).status()
                self.assertTrue(result["valid"])
                self.assertEqual(result["mode"], "grace")
                self.assertEqual(self.manager.path.read_bytes(), saved)
                self.assertEqual(LicenseManager().status()["code"], "LICENSE_UNAVAILABLE")

    @patch("blasto_node.licensing._post")
    def test_grace_and_revocation(self, post):
        with patch("blasto_node.licensing.time.time", return_value=1000) as clock:
            post.return_value = {"ok": True, "signed": signed()}
            self.assertTrue(self.manager.status()["valid"])
            post.side_effect = TimeoutError()
            clock.return_value += 72 * 3600 - 1
            self.assertEqual(LicenseManager(self.root).status()["mode"], "grace")
            clock.return_value += 1
            self.assertFalse(self.manager.status()["valid"])
            post.side_effect = [{"ok": True, "signed": signed()}, {"valid": False}, TimeoutError(), {"ok": True, "signed": signed()}]
            self.assertTrue(self.manager.status()["valid"])
            self.assertFalse(self.manager.status()["valid"])
            self.assertFalse(self.manager.status()["valid"])
            self.assertTrue(self.manager.status()["valid"])

    @patch("blasto_node.licensing._post")
    def test_signed_grace_boundary(self, post):
        post.return_value = {"signed": signed(nextCheckInAt="1970-01-01T01:00:00Z", offlineGraceHours=1)}
        with patch("blasto_node.licensing.time.time", return_value=3600) as clock:
            self.assertEqual(self.manager.status()["status"], "grace")
            post.side_effect = TimeoutError()
            clock.return_value = 7200
            self.assertFalse(self.manager.status()["valid"])

    @patch("urllib.request.build_opener")
    def test_signed_denial_cancels_grace(self, opener):
        request = opener.return_value.open
        request.return_value.__enter__.return_value.read.return_value = json.dumps({"signed": signed()}).encode()
        self.assertTrue(self.manager.status()["valid"])
        url = "https://admin.blasto.dev/api/v1/licenses/checkin"
        self.assertEqual(request.call_args.args[0].full_url, url)
        body = json.dumps({"ok": False, "code": "LICENSE_SUSPENDED",
                           "signed": signed(access="suspended_unpaid", state="suspended_unpaid")})
        request.side_effect = HTTPError(url, 402, "blocked", {}, io.BytesIO(body.encode()))
        denied = self.manager.status()
        self.assertEqual(denied["renewUrl"], "https://admin.test/pay")
        self.assertEqual(denied["code"], "LICENSE_SUSPENDED")
        self.assertNotIn("signed", LicenseManager(self.root).cache)
        request.side_effect = TimeoutError()
        self.assertFalse(self.manager.status()["valid"])

    @patch("blasto_node.licensing._post")
    def test_machine_claim_clears_cached_grant(self, post):
        post.return_value = {"ok": True, "signed": signed()}
        self.assertTrue(self.manager.status()["valid"])
        post.return_value = {"ok": False, "code": "machine_already_claimed"}
        denied = self.manager.status()
        self.assertEqual(denied["code"], "MACHINE_ALREADY_CLAIMED")
        self.assertNotIn("signed", LicenseManager(self.root).cache)
        post.side_effect = TimeoutError()
        self.assertEqual(self.manager.status()["code"], "LICENSE_UNAVAILABLE")

    @patch("blasto_node.licensing._post")
    def test_registration_distinguishes_denial_from_outage(self, post):
        os.environ["BLASTO_CORE_SAFETY_REQUIRED"] = "false"
        with patch("blasto_node.ui.ThreadingHTTPServer") as factory:
            server(SimpleNamespace(state=SimpleNamespace(root=self.root), license=self.manager))
            handler = factory.call_args.args[1]
        post.side_effect = [{"ok": False, "signed": signed()}, TimeoutError()]
        for status, code in [(402, "LICENSE_SUSPENDED"), (503, "LICENSE_UNAVAILABLE")]:
            sock = Mock()
            sock.makefile.return_value = io.BytesIO(
                b"POST /api/nodes/register HTTP/1.0\r\nHost: example.test\r\nContent-Type: application/json\r\n"
                b"Content-Length: 2\r\n\r\n{}")
            handler(sock, ("127.0.0.1", 12), Mock())
            headers, body = b"".join(call.args[0] for call in sock.sendall.call_args_list).split(b"\r\n\r\n", 1)
            self.assertIn(f" {status} ".encode(), headers)
            self.assertEqual(json.loads(body)["code"], code)

    def test_installer(self):
        root = Path(__file__).resolve().parents[1]
        subprocess.run(["bash", "-n", "install.sh"], cwd=root, check=True)
        help_text = subprocess.check_output(["./install.sh", "--help"], cwd=root, text=True)
        self.assertIn("--no-worker", help_text)
        for name in ("docker-compose.yml", "Caddyfile", ".env.example"):
            self.assertTrue((root / name).is_file())

    @patch("blasto_node.licensing._post")
    def test_free_plan_includes_core(self, post):
        post.return_value = {"ok": True, "signed": signed(plan="free", entitlements={})}
        state = self.manager.status()
        self.assertTrue(state["valid"])
        self.assertEqual(state["plan"], "free")
        self.assertEqual(state["entitlements"]["max_workers"], 1)
        self.assertEqual(state["entitlements"]["max_users"], 1)
        self.assertEqual(state["entitlements"]["max_projects"], 1)
        self.assertIn("core", state["entitlements"]["products"])
        self.assertIsNone(state["expires_at"])

    @patch("blasto_node.licensing._post")
    def test_expired_trial_drops_to_free(self, post):
        post.return_value = {"ok": True, "signed": signed(
            plan="trial", is_trial=True, expires_at="2000-01-01T00:00:00Z",
            entitlements={"products": ["core"], "max_workers": 3, "max_users": 1, "max_projects": 5})}
        state = self.manager.status()
        self.assertTrue(state["valid"])
        self.assertEqual(state["plan"], "free")
        self.assertFalse(state["is_trial"])
        self.assertEqual(state["entitlements"]["max_workers"], 1)
        self.assertIsNone(state["expires_at"])
        post.return_value = {"ok": False, "signed": signed(
            plan="trial", is_trial=True, expires_at="2000-01-01T00:00:00Z",
            entitlements={"products": ["core"], "max_workers": 3})}
        dropped = LicenseManager(self.root).status()
        self.assertTrue(dropped["valid"])
        self.assertEqual(dropped["plan"], "free")
        post.return_value = {"ok": True, "signed": signed(expires_at="2000-01-01T00:00:00Z")}
        self.assertFalse(self.manager.activate("paid")["valid"])

    @patch("blasto_node.licensing._post")
    def test_expired_trial_keeps_checkin_deadline(self, post):
        post.return_value = {"ok": True, "signed": signed(
            plan="trial", is_trial=True, expires_at="2000-01-01T00:00:00Z",
            nextCheckInAt="2000-01-01T00:00:00Z", offlineGraceHours=1,
            entitlements={"products": ["core"], "max_workers": 3})}
        state = self.manager.status()
        self.assertFalse(state["valid"])
        self.assertEqual(state["status"], "suspended_unpaid")


class EndpointTests(RepoTestCase):
    mock_license = False

    @patch("blasto_node.licensing._post", return_value={
        "ok": False, "signed": signed(access="suspended_unpaid", state="suspended_unpaid")})
    def test_denied_license_blocks_registration(self, post):
        for local in ("false", "true"):
            with self.subTest(local=local), patch.dict(os.environ, BLASTO_LOCAL_MODE=local,
                    LICENSE_ED25519_PUBLIC_KEY=PUBLIC, BLASTO_LICENSE_KEY="issued-key",
                    ADMIN_PUBLIC_URL="https://admin.test"):
                url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
                with self.assertRaises(HTTPError) as blocked:
                    urlopen(Request(url + "/api/nodes/register", b"{}", {"Content-Type": "application/json"}))
                self.assertEqual(blocked.exception.code, 402)
                self.assertEqual(json.load(blocked.exception)["code"], "LICENSE_SUSPENDED")
        self.assertEqual(post.call_count, 2)

    def test_local_cookie_and_cors(self):
        self.enterContext(patch.dict(os.environ, BLASTO_LOCAL_MODE="true", BLASTO_PUBLIC_URL=""))
        url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        for host, origin, local in [
            ("localhost:8765", "http://bots.localhost:8082", True),
            ("127.0.0.1", "http://localhost:8081", True),
            ("app.localhost", "https://admin.localhost", True),
            ("localhost.example.org", "http://localhost.example.org", False),
        ]:
            request = Request(url + "/auth/logout", b"{}", {"Content-Type": "application/json",
                              "Host": host, "Origin": origin})
            with urlopen(request, timeout=5) as response:
                cookies = response.headers.get_all("Set-Cookie")
                self.assertEqual([c.split("=")[0] for c in cookies], ["blasto_core", "foreman"])
                for cookie in cookies:
                    self.assertEqual("Secure" in cookie, not local)
                    self.assertIn("Max-Age=0", cookie)
                self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), origin if local else None)
                if local:
                    for name in ("X-Blasto-MFA", "X-Foreman-MFA"):
                        self.assertIn(name, response.headers["Access-Control-Allow-Headers"])

    @patch("blasto_node.licensing._post", return_value={"ok": True, "signed": signed()})
    def test_license_routes(self, post):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin", BLASTO_LICENSE_KEY="",
                                     BLASTO_ADMIN_URL="https://admin.test", LICENSE_ED25519_PUBLIC_KEY=PUBLIC, BLASTO_LOCAL_MODE="true"))
        url = serve(self, server(self.runner({"fake": agent("pass")}), port=0)) + "/api/license/"

        def api(path, data=None, token="admin"):
            request = Request(url + path, json.dumps(data).encode() if data else None,
                              {"Content-Type": "application/json", "Authorization": "Bearer " + token})
            with urlopen(request, timeout=5) as response:
                return json.load(response)

        with self.assertRaises(HTTPError) as err:
            api("status", token="worker")
        self.assertEqual(err.exception.code, 401)
        with self.assertRaises(HTTPError) as blocked:
            urlopen(Request(url.replace("license/", "nodes/register"), b"{}", {"Content-Type": "application/json"}))
        self.assertEqual(blocked.exception.code, 402)
        body = json.load(blocked.exception)
        self.assertEqual(body["code"], "LICENSE_SUSPENDED")
        self.assertEqual(body["renewUrl"], "https://admin.test/renew")
        self.assertEqual(api("activate", {"license_key": "issued-key"})["plan"], "team")
        self.assertEqual(api("status")["plan"], "team")
        post.return_value = {"ok": True, "signed": signed(is_trial=True)}
        with patch("blasto_node.licensing._post", side_effect=[{"license_key": "trial"}, post.return_value]):
            self.assertTrue(api("redeem", {"code": "invite"})["is_trial"])
        self.assertTrue(api("status")["is_trial"])
