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

    def review_task(self, node, token, key, project="demo"):
        repo = "org/" + node
        self.api("tasks/submit", dict(project=project, repo=repo, id=key, prompt="work"))
        lease = self.api(f"nodes/{node}/claim", {}, token)
        self.api(f"nodes/{node}/complete", dict(lease_id=lease["lease_id"], status="review", patch="+line"), token)
        return dict(project=project, task_id=key, repo=repo, number=42)

    def connect_github(self):
        gh = self.enterContext(patch("agent_foreman.fleet.request_json", return_value={"login": "tester"}))
        self.api("github/connect", {"token": "test-token"})
        gh.reset_mock()
        gh.return_value = dict(number=42, state="open", merged=False, merge_commit_sha="preview",
                               head=dict(sha="head", ref="feature"), title="Feature")
        return gh

    def test_link_refresh_and_unlink_pull_request(self):
        self.project()
        token = self.register("api")
        link = self.review_task("api", token, "a")
        path = "github/pulls/link"
        self.rejected(400, path, link)
        gh = self.connect_github()
        self.rejected(401, path, link, token)
        self.api("tasks/submit", dict(project="demo", id="queued", prompt="later"))
        for invalid in (dict(task_id="queued"), dict(task_id="missing"), dict(repo="org/web"),
                        dict(repo="outside/repo"), dict(number=True), dict(number=0)):
            self.rejected(400, path, link | invalid)
        gh.assert_not_called()
        self.api(path, link)
        gh.assert_called_once_with("https://api.github.com/repos/org/api/pulls/42", "test-token")
        job = self.api("jobs/a?project=demo")
        self.assertEqual(job["pr"], "https://github.com/org/api/pull/42")
        self.assertEqual((job["pr_head"], job["branch"], job["pr_title"]), ("head", "feature", "Feature"))
        self.assertEqual((job["merge_status"], job["merge_commit"]), ("open", None))
        self.rejected(409, path, link | {"number": 43})
        original = gh.return_value
        for invalid in (dict(number=43), dict(merged="false"), dict(head={"sha": ""})):
            gh.return_value = original | invalid
            self.rejected(400, path, link)
            self.assertEqual(self.api("jobs/a?project=demo"), job)
        gh.return_value = original
        for merged, status, commit in ((False, "closed", None), (True, "merged", "merged-sha")):
            gh.return_value.update(state="closed", merged=merged, merge_commit_sha="merged-sha")
            self.api(path, link)
            job = self.api("jobs/a?project=demo")
            self.assertEqual((job["merge_status"], job["merge_commit"]), (status, commit))
        gh.return_value.update(state="open", merged=False)
        self.rejected(409, path, link)
        self.assertEqual(self.api("jobs/a?project=demo")["merge_status"], "merged")
        self.api("github/disconnect", {})
        self.api(path, dict(project="demo", task_id="a", number=None))
        job = self.api("jobs/a?project=demo")
        self.assertFalse({"pr", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"} & job.keys())
        self.assertEqual((job["status"], job["patch"]), ("review", "+line"))

    def test_merge_updates_only_tasks_sharing_project_and_pr(self):
        self.project()
        gh = self.connect_github()
        api, web = self.register("api"), self.register("web")
        for link in (self.review_task("api", api, "a"), self.review_task("api", api, "b"),
                     self.review_task("web", web, "c"), self.review_task("api", api, "a", "default")):
            self.api("github/pulls/link", link)
        merge = dict(project="demo", repo="org/api", number=42, sha="head")
        for merged in (False, True):
            gh.return_value = dict(merged=merged, sha="result")
            self.api("github/pulls/merge", merge)
            gh.assert_called_with("https://api.github.com/repos/org/api/pulls/42/merge", "test-token",
                                  {"sha": "head"}, "PUT")
            for job in self.api("state?project=demo")["jobs"]:
                linked = merged and job["task_id"] in ("a", "b")
                self.assertEqual(job["merge_status"], "merged" if linked else "open")
                self.assertEqual(job["merge_commit"], "result" if linked else None)
                self.assertEqual(job["status"], "review")
            self.assertEqual(self.api("jobs/a")["merge_status"], "open")
        self.api("tasks/submit", dict(project="demo", id="next", prompt="ship", depends_on=["a", "b"]))
        self.assertEqual(self.api("nodes/api/claim", {}, api)["task"]["id"], "next")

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

    def request(self, path, cookie="", method="GET", admin=False, status=200):
        conn = HTTPConnection(urlsplit(self.url).netloc, timeout=3)
        self.addCleanup(conn.close)
        headers = {"Cookie": cookie}
        if admin:
            headers["Authorization"] = "Bearer offline-test"
        conn.request(method, path, headers=headers)
        response = conn.getresponse()
        body = response.read().decode()
        self.assertEqual(response.status, status, path)
        return response.headers, body

    def test_github_login(self):
        self.enterContext(patch.dict(os.environ, GITHUB_CLIENT_ID="client", GITHUB_CLIENT_SECRET="test",
                                     ALLOWED_GITHUB_USERS="Sam, Jo"))
        self.assertIn("Sign in with GitHub", self.request("/")[1])
        self.assertFalse(auth.verify_session(auth.sign_session("jo", 1)))
        self.assertFalse(auth.verify_session(auth.sign_session("jo") + "x"))
        self.assertTrue(auth.verify_session(auth.sign_session("JO")))
        self.request("/api/state", status=401)
        self.request("/api/state", admin=True)
        for user, status in [("other", 403), ("sam", 302)]:
            headers, _ = self.request("/auth/github/login", status=302)
            state = parse_qs(urlsplit(headers["Location"]).query)["state"][0]
            callback = "/auth/github/callback?code=test&state=" + state
            self.request(callback, status=403)
            with patch.object(auth, "exchange", return_value={"access_token": secrets.token_hex()}), \
                    patch("agent_foreman.fleet.request_json", return_value={"login": user}):
                headers, _ = self.request(callback, headers["Set-Cookie"].split(";")[0], status=status)
        cookie = headers["Set-Cookie"]
        self.assertIn("HttpOnly; Secure; SameSite=Lax", cookie)
        session = cookie.split(";")[0]
        self.assertEqual(json.loads(self.request("/api/auth/me", session)[1])["login"], "sam")
        self.assertTrue(json.loads(self.request("/api/github/status", session)[1])["connected"])
        self.assertIn("Max-Age=0", self.request("/auth/logout", session, "POST")[0]["Set-Cookie"])

    def follow(self, target, headers, user, status=302):
        """Return from GitHub to the callback as the given account."""
        params = parse_qs(urlsplit(target).query)
        self.assertNotIn("scope", params)
        self.assertEqual(params["client_id"], ["app-id"])
        callback = "/auth/github/callback?code=test&state=" + params["state"][0]
        with patch.object(auth, "exchange", return_value={"access_token": secrets.token_hex()}), \
                patch("agent_foreman.fleet.request_json", return_value=user):
            return self.request(callback, headers["Set-Cookie"].split(";")[0], status=status)[0]

    def test_token_needed_once(self):
        self.enterContext(patch.dict(os.environ, FOREMAN_PUBLIC_URL="https://foreman.example.org/",
                                     GITHUB_CLIENT_ID="", GITHUB_CLIENT_SECRET="", ALLOWED_GITHUB_USERS=""))
        self.assertIn('data-mode="setup"', self.request("/")[1])
        self.assertIn("Project Switcher", self.request("/?auth=token")[1])
        self.request("/auth/github/login", status=401)
        self.request("/auth/github/setup", method="POST", status=401)

        headers, body = self.request("/auth/github/setup", method="POST", admin=True)
        setup = json.loads(body)
        manifest = setup["manifest"]
        self.assertEqual(manifest["default_permissions"], {})
        self.assertEqual(manifest["callback_urls"], ["https://foreman.example.org/auth/github/callback"])
        self.assertLessEqual(len(manifest["name"]), 34)
        created = "/auth/github/app?code=abc&" + urlsplit(setup["action"]).query
        cookie = headers["Set-Cookie"].split(";")[0]
        app = {"client_id": "app-id", "client_secret": "app-secret"}
        with patch.object(auth, "exchange", return_value=app) as exchange:
            self.request(created, status=403)
            self.request(created.replace("state=", "state=x"), cookie, status=403)
            exchange.assert_not_called()
            headers, _ = self.request(created, cookie, status=302)
            self.request(created, cookie, status=403)

        headers = self.follow(headers["Location"], headers, {"id": 7, "login": "Sam"})
        self.assertEqual(headers["Location"], "/")
        session = headers["Set-Cookie"].split(";")[0]
        self.assertEqual(json.loads(self.request("/api/auth/me", session)[1])["login"], "Sam")
        self.request("/api/config", session)
        self.request("/api/state", status=401)
        self.assertIn("Project Switcher", self.request("/", session)[1])
        self.assertIn('data-mode="ready"', self.request("/")[1])
        # Sign-in does not replace the repository credential
        self.assertFalse(self.api("github/status")["connected"])

        # Later sign-ins need no token, and a renamed account is still recognized
        def login(user):
            headers, _ = self.request("/auth/github/login", status=302)
            return self.follow(headers["Location"], headers, user)

        self.assertEqual(login({"id": 7, "login": "Samantha"})["Location"], "/")
        self.request("/api/config", session, status=401)
        for stranger in ({"id": 8, "login": "jo"}, {"id": 9, "login": "Samantha"}):
            headers = login(stranger)
            self.assertEqual(headers["Location"], "/#unlinked")
            self.assertNotIn("foreman=", headers["Set-Cookie"])

        # A session cannot link accounts, the token can
        session = login({"id": 7, "login": "Sam"})["Set-Cookie"].split(";")[0]
        self.request("/auth/github/setup", session, "POST", status=401)
        self.request("/auth/github/reset", session, "POST", status=401)
        headers, body = self.request("/auth/github/setup", method="POST", admin=True)
        self.assertEqual(self.follow(json.loads(body)["url"], headers, {"id": 8, "login": "jo"})["Location"], "/")
        self.assertEqual(login({"id": 8, "login": "jo"})["Location"], "/")
        self.assertNotIn("app-secret", json.dumps([self.api("state"), self.api("config"), self.api("github/status")]))

        self.request("/auth/github/reset", method="POST", admin=True)
        self.request("/api/config", session, status=401)
        self.assertIn('data-mode="setup"', self.request("/")[1])

    def test_sign_in_needs_public_url(self):
        self.enterContext(patch.dict(os.environ, FOREMAN_PUBLIC_URL="", GITHUB_CLIENT_ID=""))
        self.assertIn('data-mode="token"', self.request("/")[1])
        self.request("/auth/github/setup", method="POST", admin=True, status=400)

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
        self.request(url, status=403)
        self.request(url.replace("state=", "state=x"), cookie, status=403)
        headers, body = self.request(url, cookie, status=302)
        self.assertEqual(headers["Location"], "/#settings")
        self.assertNotIn(key, body)
        self.request(url, cookie, status=403)
        digest = hashlib.sha256(received["code_verifier"].encode()).digest()
        self.assertEqual(params["code_challenge"], [base64.urlsafe_b64encode(digest).decode().rstrip("=")])
        self.assertEqual(self.api("openrouter/status"), {"connected": True, "key_masked": "sk-or-****"})
        for path in ("state", "config", "openrouter/status"):
            self.assertNotIn(key, json.dumps(self.api(path)))
        self.api("openrouter/disconnect", {})
        self.assertFalse(self.api("openrouter/status")["connected"])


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
                     "Sign in with GitHub", "Sign in with OpenRouter", "claude login",
                     'id="github"', "'https://github.com/'+r", "a.target='_blank'"):
            self.assertIn(item, HTML)
        self.assertNotIn("'progress'", HTML)
