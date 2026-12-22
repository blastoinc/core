import base64
import hmac
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman.licensing import LicenseManager
from agent_foreman.providers.base import execution_env
from agent_foreman.ui import server


def signed(**claims):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    payload = encode(json.dumps(claims).encode())
    signature = encode(hmac.digest(b"test-secret", payload, "sha256"))
    return "BLASTO-" + (payload + b"." + signature).decode()


class LicenseTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, clear=True))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.manager = LicenseManager(self.root)

    def test_self_hosted(self):
        self.assertEqual(self.manager.status(), {
            "ok": True, "api_version": "1", "mode": "self_hosted", "valid": True,
            "status": "active", "plan": "self_hosted", "is_comped": False, "is_trial": False,
            "trial_days_remaining": None, "expires_at": None, "grace_until": None,
            "entitlements": {"products": ["core", "vibe", "bots", "pulse"], "max_users": 0,
                             "max_workers": 0, "max_bots": 0, "max_projects": 0,
                             "storage_gb": 0, "shared_spaces": True, "ai_features": True},
        })
        self.assertFalse(list(self.root.iterdir()))
        os.environ["BLASTO_ADMIN_URL"] = "https://admin.test"
        self.assertFalse(self.manager.status()["valid"])

    @patch("urllib.request.urlopen")
    def test_offline(self, http):
        os.environ.update(BLASTO_LICENSE_SIGNING_SECRET="test-secret", BLASTO_ADMIN_URL="https://admin.test",
                          BLASTO_LICENSE_KEY=signed(plan="pro", is_trial=True, expires_at="2030-01-02T00:00:00Z"))
        with patch("time.time", return_value=1893456000):
            result = self.manager.status()
            self.assertEqual(result["trial_days_remaining"], 1)
            self.assertEqual(result["plan"], "pro")
        with patch("time.time", return_value=1893542400):
            self.assertEqual(self.manager.status()["status"], "expired")
        os.environ["BLASTO_LICENSE_SIGNING_SECRET"] = "wrong"
        self.assertFalse(self.manager.status()["valid"])
        self.assertEqual(execution_env(os.environ), {"BLASTO_ADMIN_URL": "https://admin.test"})
        http.assert_not_called()

    @patch("urllib.request.urlopen")
    def test_online_grace(self, http):
        os.environ.update(BLASTO_ADMIN_URL="https://admin.test/", BLASTO_LICENSE_KEY="private")
        http.return_value.__enter__.return_value.read.return_value = b'{"valid":true,"plan":"team","license_key":"private"}'
        with patch("time.time", return_value=1000) as now:
            result = self.manager.status()
            self.assertEqual(result["plan"], "team")
            self.assertNotIn("private", json.dumps(result))
            request = http.call_args.args[0]
            self.assertEqual(request.full_url, "https://admin.test/api/licenses/verify")
            self.assertEqual(json.loads(request.data), {"license_key": "private"})
            self.assertEqual(request.get_method(), "POST")
            http.side_effect = TimeoutError()
            restarted = LicenseManager(self.root)
            now.return_value += 167 * 3600
            self.assertEqual(restarted.status()["mode"], "grace")
            self.assertFalse(restarted.activate("other")["valid"])
            now.return_value += 3600
            self.assertFalse(restarted.status()["valid"])

    @patch("agent_foreman.licensing._post")
    def test_grace_limits_and_denial(self, post):
        os.environ.update(BLASTO_ADMIN_URL="https://admin.test", BLASTO_LICENSE_KEY="a",
                          BLASTO_LICENSE_GRACE_HOURS="1")
        post.side_effect = [{"valid": True}, TimeoutError(), TimeoutError(),
                            HTTPError("url", 503, "", {}, None), {"valid": False}, TimeoutError()]
        with patch("time.time", return_value=0) as now:
            self.assertTrue(self.manager.status()["valid"])
            now.return_value = 3600
            self.assertFalse(self.manager.status()["valid"])
            now.return_value = 1
            os.environ["BLASTO_LICENSE_KEY"] = "b"
            self.assertFalse(self.manager.status()["valid"])
            os.environ["BLASTO_LICENSE_KEY"] = "a"
            self.assertTrue(self.manager.status()["valid"])
            self.assertFalse(self.manager.status()["valid"])
            self.assertFalse(self.manager.status()["valid"])

    @patch("agent_foreman.licensing._post")
    def test_trial_and_admin_deadlines_during_outage(self, post):
        os.environ.update(BLASTO_ADMIN_URL="https://admin.test", BLASTO_LICENSE_KEY="trial")
        post.side_effect = [{"valid": True, "is_trial": True, "expires_at": 120, "grace_until": 150},
                            TimeoutError(), TimeoutError(), {"valid": False, "status": "revoked"}]
        with patch("time.time", return_value=100) as now:
            self.assertTrue(self.manager.status()["valid"])
            now.return_value = 120
            self.assertEqual(self.manager.status()["status"], "expired")
            now.return_value = 150
            self.assertEqual(self.manager.status()["status"], "unavailable")
            self.assertEqual(self.manager.status()["status"], "revoked")

    def test_activation(self):
        os.environ["BLASTO_LICENSE_SIGNING_SECRET"] = "test-secret"
        self.assertTrue(self.manager.activate(signed(plan="team"))["valid"])
        self.assertFalse(self.manager.activate("BLASTO-bad.sig")["valid"])
        self.assertEqual(LicenseManager(self.root).status()["plan"], "team")
        self.assertEqual((self.root / "license.json").stat().st_mode & 0o777, 0o600)

    @patch("agent_foreman.licensing._post")
    def test_redeem(self, post):
        os.environ["BLASTO_ADMIN_URL"] = "https://admin.test"
        post.side_effect = [{"license_key": "abc"}, {"valid": True, "is_comped": True}, TimeoutError()]
        self.assertTrue(self.manager.redeem("coupon")["is_comped"])
        self.assertEqual(post.call_args_list[0].args, ("https://admin.test", "redeem", {"code": "coupon"}))
        self.assertEqual(post.call_args_list[1].args[2], {"license_key": "abc"})
        self.assertTrue(LicenseManager(self.root).status()["is_comped"])


class EndpointTests(RepoTestCase):
    def test_license_routes(self):
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="admin", BLASTO_LICENSE_KEY="",
                                     BLASTO_ADMIN_URL="https://admin.test", BLASTO_LICENSE_SIGNING_SECRET="test-secret"))
        url = serve(self, server(self.runner({"fake": agent("pass")}), port=0)) + "/api/license/"

        def api(path, data=None, token="admin"):
            request = Request(url + path, json.dumps(data).encode() if data else None,
                              {"Content-Type": "application/json", "Authorization": "Bearer " + token})
            with urlopen(request, timeout=5) as response:
                return json.load(response)

        with self.assertRaises(HTTPError) as err:
            api("status", token="worker")
        self.assertEqual(err.exception.code, 401)
        self.assertEqual(api("activate", {"license_key": signed(plan="team")})["plan"], "team")
        self.assertEqual(api("status")["plan"], "team")
        with patch("agent_foreman.licensing._post", return_value={"license_key": signed(is_trial=True)}):
            self.assertTrue(api("redeem", {"code": "invite"})["is_trial"])
        self.assertTrue(api("status")["is_trial"])
