import json
import os
import socket
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.auth import is_exposed
from blasto_node.providers.base import execution_env
from blasto_node.ui import server


class InstallerTests(unittest.TestCase):
    def test_installer(self):
        root = Path(__file__).resolve().parents[1]
        subprocess.run(["bash", "-n", "install.sh"], cwd=root, check=True)
        help_text = subprocess.check_output(["./install.sh", "--help"], cwd=root, text=True)
        self.assertIn("--no-worker", help_text)
        for name in ("docker-compose.yml", "Caddyfile", ".env.example"):
            self.assertTrue((root / name).is_file())


class EndpointTests(RepoTestCase):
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

    def serve(self, **env):
        self.enterContext(patch.dict(os.environ, env))
        return serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    def post(self, url, data=None, token=None, status=200, **headers):
        headers = {"Content-Type": "application/json", "Origin": url.split("/api/")[0].split("/auth/")[0], **headers}
        if token:
            headers["Authorization"] = "Bearer " + token
        request = Request(url, None if data is None else json.dumps(data).encode(), headers)
        try:
            with urlopen(request, timeout=5) as response:
                code, body = response.status, response.read()
        except HTTPError as error:
            with error:
                code, body = error.code, error.read()
        self.assertEqual(code, status, body)
        return json.loads(body)

    def test_old_license_settings_limit_nothing_and_contact_no_one(self):
        lookups = []
        lookup = socket.getaddrinfo

        def record(host, *args, **kwargs):
            lookups.append(host)
            return lookup("127.0.0.1", *args, **kwargs)

        self.enterContext(patch("socket.getaddrinfo", record))
        url = self.serve(BLASTO_LICENSE_KEY="expired-key", LICENSE_ED25519_PUBLIC_KEY="other",
                         LICENSE_TENANT_ID="other", BLASTO_INVITE_SERVICE_SECRET="old", ADMIN_API_URL="",
                         BLASTO_ADMIN_URL="", ADMIN_PUBLIC_URL="https://admin.test", CORE_API_TOKEN="admin")
        self.assertNotIn("BLASTO_LICENSE_KEY", execution_env(os.environ))  # an old key still stays out of jobs
        self.post(url + "/api/license/status", token="worker", status=401)
        status = self.post(url + "/api/license/status", token="admin")
        self.assertEqual((status["valid"], status["status"], status["plan"], status["entitlements"]),
                         (True, "active", "community", {"products": ["*"]}))
        for path, data in (("activate", {"license_key": "issued-key"}), ("redeem", {"code": "invite"})):
            self.assertEqual(self.post(url + "/api/license/" + path, data, "admin"), status)
        self.post(url + "/auth/setup", dict(username="sam", password="owner-password", setup_token="admin"))
        joined = self.post(url + "/api/waitlist", dict(name="Ana", email="ana@example.org"))["data"]["request"]
        self.assertEqual(joined["status"], "pending")
        listed = self.post(url + "/api/waitlist", token="admin")["requests"]
        self.assertEqual([row["id"] for row in listed], [joined["id"]])

        worker = self.post(url + "/api/nodes/tokens", {}, "admin")["token"]
        # Older workers still send a machine hash. Core does not check or keep it.
        self.post(url + "/api/nodes/register", dict(node_id="n1", providers=["codex"], machine_hash="old"), worker)
        self.assertNotIn("machine_hash", self.post(url + "/api/workers", token="admin")["workers"][0])
        tasks = [dict(id=f"job-{i}", prompt="work") for i in range(60)]  # the old free plan stopped at 50 a day
        self.post(url + "/api/tasks/submit", dict(tasks=tasks), "admin")
        self.assertEqual(set(lookups) - {"127.0.0.1", "localhost"}, set())

    def test_first_owner(self):
        owner = dict(username="sam", password="owner-password")
        clear = dict(CORE_API_TOKEN="", FOREMAN_TOKEN="", FOREMAN_PUBLIC_URL="", BLASTO_INVITE_CODES="")
        for name, env, headers, expected in (
            ("a public address", dict(BLASTO_PUBLIC_URL="https://core.test"), dict(Origin="https://core.test"), 403),
            ("a public host name", dict(BLASTO_PUBLIC_URL=""), dict(Host="core.test", Origin="http://core.test"), 403),
            ("this computer", dict(BLASTO_PUBLIC_URL=""), {}, 200),
        ):
            with self.subTest(name), patch.dict(os.environ):
                url = self.serve(**clear, **env)
                body = self.post(url + "/auth/setup", owner, status=expected, **headers)
                if expected == 403:
                    self.assertEqual(body["error"], "SETUP_TOKEN_REQUIRED")
                    self.assertIn("CORE_API_TOKEN", body["message"])
        # A local Host header from another computer is not proof of a local install.
        with patch.dict(os.environ, clear | dict(BLASTO_PUBLIC_URL="")):
            self.assertTrue(is_exposed("http://localhost:8765", "203.0.113.9"))
            self.assertFalse(is_exposed("http://localhost:8765", "127.0.0.1"))

    def test_login_page_asks_for_a_code_only_when_some_are_set(self):
        for codes, shown in (("", "false"), (" , ", "false"), ("TEST", "true")):
            with self.subTest(codes), patch.dict(os.environ):
                url = self.serve(BLASTO_INVITE_CODES=codes, CORE_API_TOKEN="")
                with urlopen(url, timeout=5) as response:
                    self.assertIn(f'data-invites="{shown}"', response.read().decode())
