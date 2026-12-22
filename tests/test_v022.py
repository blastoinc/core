import contextlib
import time
import base64
import hashlib
import json
import os
import secrets
import unittest
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import test_fleet
from test_runner import RepoTestCase
from test_ui import serve

from agent_foreman import JobRecord, Task, auth
from agent_foreman.ui import HTML, format_quota_reset


class ProjectTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": test_fleet.agent("pass")})
        self.url = serve(self, test_fleet.server(self.local, port=0))

    def project(self):
        return self.api("projects", dict(id="demo", name="Demo", repos=["org/api", "org/web"]))

    def test_projects(self):
        self.assertEqual(self.api("projects")["active_project"], "default")
        p = self.project()
        self.assertEqual(p["primary_repo"], "org/api")
        self.rejected(409, "projects", p)
        for change in [{"repos": []}, {"primary_repo": "outside/repo"}, {"name": " "},
                       {"repos": ["../bad"]}, {"tasks_url": "file:///tasks"}]:
            self.rejected(400, "projects/demo", change, "offline-test", "PUT")
        changes = dict(name="Site", primary_repo="org/web", tasks_url="https://example.invalid/tasks")
        updated = self.api("projects/demo", changes, method="PUT")
        self.assertEqual(updated, p | changes)
        result = self.api("projects?project=demo")
        self.assertEqual(result["active_project"], "demo")
        self.assertIn(updated, result["projects"])
        self.rejected(400, "tasks/submit?project=demo", {"repo": "other/repo", "spec": "test"})
        self.rejected(400, "state?project=unknown")

    def register(self, name):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id=name, repo="org/" + name, providers=["codex"],
                  provider_metrics={"codex": {"quota_remaining_pct": 50}}), token)
        return token

    def test_shared_fleet_isolated_queues(self):
        self.project()
        a, b = self.register("api"), self.register("web")
        first = dict(id="a", prompt="service")
        second = dict(id="b", prompt="site", repo="org/web", depends_on=["a"])
        self.api("tasks/submit?project=demo", dict(tasks=[second, first]))
        self.api("tasks/submit", dict(tasks=[first], labels=["other"]))
        self.local.state.save(JobRecord("local", "S", "prompt", status="needs_human"))
        self.rejected(404, "jobs/local?project=demo")
        self.rejected(404, "jobs/local/answer?project=demo", {"answer": "x"})
        self.assertIsNone(self.api("nodes/web/claim", {}, b)["task"])
        lease = self.api("nodes/api/claim", {}, a)
        self.assertEqual(lease["task"]["repo"], "org/api")
        self.api("nodes/api/complete", dict(lease_id=lease["lease_id"], status="needs_human",
                                            human_question="Which version?"), a)
        self.assertEqual(self.api("jobs/a")["status"], "waiting")
        self.assertEqual(self.api("jobs/a?project=demo")["status"], "needs_human")
        self.assertIsNone(self.api("nodes/web/claim", {}, b)["task"])
        self.api("jobs/a/answer", {"project": "demo", "answer": "latest"})
        lease = self.api("nodes/api/claim", {}, a)
        self.api("nodes/api/complete", dict(lease_id=lease["lease_id"], status="review"), a)
        self.assertEqual(self.api("nodes/web/claim", {}, b)["task"]["id"], "b")
        state = self.api("state?project=demo")
        self.assertEqual(state["nodes"][1]["active_leases"][0]["title"], "site")
        self.assertNotIn("title", self.api("nodes")["nodes"][1]["active_leases"][0])
        self.assertEqual(state["counts"]["needs_human"], 0)
        self.assertEqual(self.api("state")["counts"]["needs_human"], 1)
        self.assertEqual(len(state["nodes"]), 2)
        self.assertEqual(state["provider_metrics"]["api/codex"]["quota_remaining_pct"], 50)
        self.assertEqual(self.api("config"), self.api("config?project=demo"))

    def test_project_active_cap(self):
        self.assertIsNone(self.project()["max_active_tasks"])
        for cap in (0, -1, 1.5, "2", True):
            self.rejected(400, "projects/demo", {"max_active_tasks": cap}, "offline-test", "PUT")
        self.rejected(400, "projects", dict(id="bad", name="Bad", repos=["org/api"], max_active_tasks=0))
        created = self.api("projects", dict(id="other", name="Other", repos=["org/api"], max_active_tasks=4))
        self.assertEqual(created["max_active_tasks"], 4)

        def set_cap(cap):
            self.api("projects/demo", {"max_active_tasks": cap}, method="PUT")

        tokens = {}
        for name in ("one", "two"):
            tokens[name] = self.api("nodes/tokens", {})["token"]
            self.api("nodes/register", dict(node_id=name, repo="org/api", providers=["codex"],
                                            max_concurrency=9), tokens[name])

        def claim(name):
            return self.api(f"nodes/{name}/claim", {}, tokens[name])

        def finish(name, lease, **result):
            self.api(f"nodes/{name}/complete", dict(lease_id=lease["lease_id"], **result), tokens[name])

        set_cap(1)
        self.api("tasks/submit?project=demo", dict(tasks=[dict(id=f"d{i}", prompt="x") for i in range(5)]))
        self.api("tasks/submit?project=other", dict(id="o", prompt="x"))
        first = claim("one")
        self.assertEqual(first["task"]["project"], "demo")
        # The cap spans nodes, and a full project does not block the others.
        self.assertEqual(claim("two")["task"]["project"], "other")
        self.assertIsNone(claim("two")["task"])
        # A task waiting for an answer frees its slot.
        finish("one", first, status="needs_human", human_question="Which?")
        second = claim("two")
        self.assertEqual(second["task"]["project"], "demo")
        self.assertIsNone(claim("one")["task"])
        set_cap(2)
        self.assertIsNotNone(claim("one")["task"])
        self.assertIsNone(claim("one")["task"])
        # Lowering the cap keeps running tasks and only blocks new claims.
        set_cap(1)
        self.assertEqual(self.api("state?project=demo")["counts"]["running"], 2)
        finish("two", second, status="review")
        self.assertIsNone(claim("two")["task"])
        set_cap(None)
        self.assertIsNotNone(claim("two")["task"])
        self.assertIsNotNone(claim("two")["task"])

    def test_upgrade_preserves_default_jobs(self):
        root = self.local.state.root
        root.mkdir(exist_ok=True)
        old = dict(tokens={}, nodes={}, config={}, config_version=1,
                   jobs={"old": dict(task_id="old", status="review")})
        (root / "fleet.json").write_text(json.dumps(old))
        self.project()
        self.assertEqual(self.api("jobs/old")["status"], "review")
        self.assertEqual(self.api("jobs/old")["title"], "old")
        self.rejected(404, "jobs/old?project=demo")
        self.api("tasks/submit", dict(project="demo", id="old", prompt="new"))
        self.assertEqual(self.api("jobs/old?project=demo")["status"], "waiting")

    def test_pending(self):
        task = Task("web", "web", repo="org/web", depends_on=["a", "b"])
        for key in task.depends_on:
            self.assertFalse(self.local.pending([task]))
            self.local.state.save(JobRecord(key, "S", "api", status="review"))
        self.assertEqual(self.local.pending([task]), [task])
        with self.assertRaises(ValueError):
            Task("x", "bad", depends_on="a")

    def test_container(self):
        data = dict(name="cloud", max_concurrency=3, providers=["openrouter"], labels=["ci"])
        self.rejected(401, "nodes/container", data, "invalid")
        self.rejected(400, "nodes/container", data | {"max_concurrency": 0})
        result = self.api("nodes/container", data)
        self.assertEqual(result["status"], "setup_required")
        self.assertIn("binding", result["hint"])
        node, = self.api("nodes")["nodes"]
        self.assertTrue(node["managed"])
        self.assertEqual(node["max_concurrency"], 3)
        self.assertEqual(node["status"], "offline")

    def request(self, path, cookie="", method="GET", admin=False, status=200, data=None, origin=None, assertion=""):
        conn = HTTPConnection(urlsplit(self.url).netloc, timeout=3)
        self.addCleanup(conn.close)
        headers = {"Cookie": cookie, "Origin": origin or self.url, "Cf-Access-Jwt-Assertion": assertion}
        if data is not None:
            method = "POST"
            headers["Content-Type"] = "application/json"
        if admin:
            headers["Authorization"] = "Bearer offline-test"
        conn.request(method, path, json.dumps(data) if data is not None else None, headers)
        response = conn.getresponse()
        body = response.read().decode()
        self.assertEqual(response.status, status, path)
        return response.headers, body

    def test_https_proxy_origin(self):
        data = dict(username="owner", password=secrets.token_hex(), setup_token="offline-test")
        with patch.dict(os.environ, FOREMAN_PUBLIC_URL="https://Dashboard.test:443/"):
            self.request("/auth/setup", data=data, origin="http://dashboard.test", status=403)
            self.request("/auth/setup", data=data, origin="https://dashboard.test:8443", status=403)
            self.request("/auth/setup", data=data, origin="https://dashboard.test")

    def test_owner(self):
        data = dict(username="owner", password=secrets.token_urlsafe())
        self.assertIn('data-mode="protected"', self.request("/")[1])
        for path in ("state", "auth/me", "events", "openrouter/oauth/callback"):
            self.request("/api/" + path, status=401)
        self.request("/auth/setup", data=data, status=401)
        setup = data | dict(setup_token="offline-test")
        headers, _ = self.request("/auth/setup", data=setup)
        for flag in ("Secure", "HttpOnly", "SameSite=Lax"):
            self.assertIn(flag, headers["Set-Cookie"])
        self.request("/auth/setup", data=setup, status=409)
        self.request("/auth/login", data=data | dict(password="wrong"), status=401)
        cookie = self.request("/auth/login", data=data)[0]["Set-Cookie"].split(";")[0]
        self.request("/api/state", cookie)
        self.request("/api/state", cookie + "x", status=401)
        self.request("/api/state", status=401)
        self.request("/api/auth/token", admin=True, data={}, status=401)
        self.request("/api/auth/token", cookie, data={}, origin="https://other.test", status=403)
        def rotate():
            return json.loads(self.request("/api/auth/token", cookie, data={})[1])["token"]
        token = rotate()
        self.api("state", token=token)
        other = rotate()
        self.rejected(401, "state", None, token)
        node = self.api("nodes/tokens", {}, other)["token"]
        self.request("/api/auth/token", cookie, data={"revoke": True})
        self.rejected(401, "state", None, other)
        self.api("config", token=node)
        self.api("state")
        change = dict(username="new", password=secrets.token_urlsafe(), current="wrong")
        self.request("/api/auth/password", cookie, data=change, status=403)
        self.request("/api/auth/password", cookie, data=change | dict(current=data["password"]))
        self.request("/api/state", cookie, status=401)
        fresh = self.request("/auth/login", data=change)[0]["Set-Cookie"].split(";")[0]
        self.assertIn("Max-Age=0", self.request("/auth/logout", fresh, "POST")[0]["Set-Cookie"])

    def test_setup_race(self):
        from concurrent.futures import ThreadPoolExecutor
        with patch.dict(os.environ, FOREMAN_API_TOKEN=""):
            self.assertIn('data-mode="setup"', self.request("/")[1])
            def claim(name):
                conn = HTTPConnection(urlsplit(self.url).netloc, timeout=5)
                with contextlib.closing(conn):
                    conn.request("POST", "/auth/setup", json.dumps(dict(username=name, password=secrets.token_hex())),
                                 {"Origin": self.url, "Content-Type": "application/json"})
                    return conn.getresponse().status
            with ThreadPoolExecutor(2) as pool:
                self.assertEqual(sorted(pool.map(claim, ["sam", "jo"])), [200, 409])

    def test_github_login(self):
        github = dict(id="client", secret=secrets.token_hex(), user="Sam")
        data = dict(username="owner", password=secrets.token_hex(), setup_token="offline-test", github=github)
        cookie = self.request("/auth/setup", data=data)[0]["Set-Cookie"].split(";")[0]
        self.assertNotIn(github["secret"], self.request("/api/auth/settings", cookie)[1])
        for login, status in [("Jo", 403), ("sam", 302)]:
            headers, _ = self.request("/auth/github/login", status=302)
            state = parse_qs(urlsplit(headers["Location"]).query)["state"][0]
            callback = "/auth/github/callback?code=test&state=" + state
            self.request(callback, status=403)
            with patch.object(auth, "exchange", return_value={"access_token": secrets.token_hex()}), \
                    patch("agent_foreman.fleet.request_json", return_value={"login": login}):
                result, _ = self.request(callback, headers["Set-Cookie"].split(";")[0], status=status)
        self.request("/api/state", result["Set-Cookie"].split(";")[0])
        self.request("/api/auth/providers", cookie, data={})
        self.request("/auth/github/login", status=401)

    def test_access(self):
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
        data = dict(username="owner", password=secrets.token_hex(), setup_token="offline-test")
        cookie = self.request("/auth/setup", data=data)[0]["Set-Cookie"].split(";")[0]
        access = dict(domain="team.cloudflareaccess.com", aud="app", email="Sam@example.org")
        self.request("/api/auth/providers", cookie, data={"access": access | dict(domain="localhost")}, status=400)
        self.request("/api/auth/providers", cookie, data={"access": access})
        key = rsa.generate_private_key(65537, 2048)
        numbers = key.public_key().public_numbers()
        def enc(value):
            return base64.urlsafe_b64encode(value).decode().rstrip("=")
        jwk = dict(kid="key", kty="RSA", n=enc(numbers.n.to_bytes(256)), e="AQAB")
        claims = dict(iss="https://" + access["domain"], aud=["app"], email="sam@example.org", exp=time.time()+60)
        with patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps({"keys":[jwk]})
            for change in ({}, dict(aud="wrong"), dict(email="jo"), dict(exp=1), dict(nbf=time.time()+90),
                           dict(iss="other"), dict(bad=True)):
                msg = enc(json.dumps(dict(alg="RS256", kid="key")).encode())+"."+enc(json.dumps(claims|change).encode())
                sig = key.sign(msg.encode(), padding.PKCS1v15(), hashes.SHA256())
                self.request("/api/state", assertion=msg+"."+enc(sig[::-1] if change.get("bad") else sig),
                             status=401 if change else 200)
            opener.return_value.open.assert_called_once_with(claims["iss"]+"/cdn-cgi/access/certs", timeout=5)

    def test_openrouter_pkce(self):
        key, received = secrets.token_hex(), {}

        class Exchange(BaseHTTPRequestHandler):
            def do_POST(self):
                received.update(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"key": key}).encode())

            def log_message(self, *args):
                pass

        mock = serve(self, ThreadingHTTPServer(("127.0.0.1", 0), Exchange))
        self.enterContext(patch.object(auth, "OPENROUTER_KEYS", mock))
        headers, _ = self.request("/api/openrouter/oauth/start", admin=True, status=302)
        params = parse_qs(urlsplit(headers["Location"]).query)
        self.assertEqual(params["code_challenge_method"], ["S256"])
        callback = urlsplit(params["callback_url"][0])
        url = callback.path + "?" + callback.query + "&code=test"
        cookie = headers["Set-Cookie"].split(";")[0]
        self.request(url, status=401)
        self.request(url.replace("state=", "state=x"), cookie, admin=True, status=403)
        headers, body = self.request(url, cookie, admin=True, status=302)
        self.assertEqual(headers["Location"], "/#settings")
        self.assertNotIn(key, body)
        self.request(url, cookie, admin=True, status=403)
        digest = hashlib.sha256(received["code_verifier"].encode()).digest()
        self.assertEqual(params["code_challenge"], [base64.urlsafe_b64encode(digest).decode().rstrip("=")])
        self.assertEqual(self.api("openrouter/status"), {"connected": True, "key_masked": "sk-or-****"})
        for path in ("state", "config", "openrouter/status"):
            self.assertNotIn(key, json.dumps(self.api(path)))
        self.api("openrouter/disconnect", {})
        self.assertFalse(self.api("openrouter/status")["connected"])


    def test_openrouter_connection(self):
        key = secrets.token_hex()
        entry = self.api("connections", {"provider": "openrouter", "env": {"OPENROUTER_API_KEY": key}})
        self.assertEqual(entry["masked_preview"], {"OPENROUTER_API_KEY": "****" + key[-4:]})
        for path in ("state", "config", "connections", "connections/context"):
            self.assertNotIn(key, json.dumps(self.api(path)))
        self.api("connections/" + entry["id"], method="DELETE")
        self.assertFalse(self.api("connections")["connections"])


class DisplayTests(unittest.TestCase):
    def test_countdown(self):
        now = datetime(2026, 12, 22, 0, 58, tzinfo=timezone.utc)
        for delta, expected in [(timedelta(days=4, hours=16), "4d 16h left · resets Dec 26, 4:58 PM"),
                                (timedelta(hours=14, minutes=22), "14h 22m left · resets Dec 22, 3:20 PM"),
                                (timedelta(seconds=-1), "Reset due")]:
            self.assertEqual(format_quota_reset((now + delta).isoformat(), now), expected)
        self.assertEqual(format_quota_reset("tomorrow", now), "tomorrow")

    def test_dashboard(self):
        for item in ("Project Switcher", "+ New Project", ".track", ".fill", "% quota remaining",
                     "formatQuotaReset", "Add Cloudflare Container Worker", "Containers are ephemeral",
                     "Connections &amp; Secrets", "Custom Secret", "Add Connection", "claude auth login",
                     'id="github"', "'https://github.com/'+r", "a.target='_blank'"):
            self.assertIn(item, HTML)
        self.assertNotIn("'progress'", HTML)
