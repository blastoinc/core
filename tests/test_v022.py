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

from blasto_node import JobRecord, Task, auth
from blasto_node.sources import digest
from blasto_node.ui import HTML, format_quota_reset


class ProjectTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, BLASTO_INVITE_CODES="TEST", FOREMAN_API_TOKEN="offline-test"))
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

    def review_task(self, node, token, key, project="demo", **result):
        repo = "org/" + node
        self.api("tasks/submit", dict(project=project, repo=repo, id=key, prompt="work"))
        lease = self.api(f"nodes/{node}/claim", {}, token)
        self.api(f"nodes/{node}/complete", dict(lease_id=lease["lease_id"], status="review", patch="+line", **result), token)
        return dict(project=project, task_id=key, repo=repo, number=42)

    def connect_github(self):
        gh = self.enterContext(patch("blasto_node.fleet.request_json", return_value={"login": "tester"}))
        self.account = self.api("connections", {"provider": "github", "token": "test-token"})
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
        self.api("connections/" + self.account["id"], method="DELETE")
        self.api(path, dict(project="demo", task_id="a", number=None))
        job = self.api("jobs/a?project=demo")
        self.assertFalse({"pr", "pr_head", "pr_title", "branch", "merge_status", "merge_commit"} & job.keys())
        self.assertEqual((job["status"], job["patch"]), ("review", "+line"))

    def test_auto_pr_merge_and_persistent_unlink(self):
        self.project()
        gh = self.connect_github()
        token = self.register("api")
        url = "https://github.com/org/api/pull/42"
        link = self.review_task("api", token, "a", pr_url=url)
        detail = "jobs/a?project=demo"
        job = self.api(detail)
        self.assertEqual((job["pr"], job["merge_status"]), (url, "open"))
        gh.return_value = dict(merged=True, sha="commit")
        self.api("github/pulls/merge", link | {"sha": "head"})
        job = self.api(detail)
        self.assertEqual((job["merge_status"], job["merge_commit"]), ("merged", "commit"))
        self.api("github/pulls/link", link | {"number": None})
        self.api("github/pulls/merge", link | {"sha": "head"})
        for job in (self.api(detail), self.api("state?project=demo")["jobs"][0]):
            self.assertFalse({"pr", "pr_head", "merge_status", "merge_commit"} & job.keys())
            self.assertTrue(job["pr_unlinked"])

    def test_first_merge_upgrades_legacy_auto_pr_review(self):
        self.project()
        gh = self.connect_github()
        url = "https://github.com/org/api/pull/42"
        link = self.review_task("api", self.register("api"), "a", pr_url=url)
        path = self.local.state.root / "fleet.json"
        state = json.loads(path.read_text())
        job = state["queues"]["demo"]["a"]
        for key in ("pr", "merge_status", "resolved"):
            job.pop(key, None)
        legacy = digest(json.dumps(["demo", None, job], sort_keys=True))
        review = dict(cleared=True, trashed=True, folder="Team", labels=["QA"], version="saved")
        state["reviews"] = {"demo": {"a": dict(result=legacy, review=review)}}
        path.write_text(json.dumps(state))
        gh.return_value = dict(merged=True, sha="commit")
        self.api("github/pulls/merge", link | {"sha": "head"})
        job = self.api("jobs/a?project=demo")
        self.assertEqual(job["review"], review)
        self.assertEqual((job["pr"], job["merge_status"], job["merge_commit"]), (url, "merged", "commit"))

    def test_review_survives_link_refresh_and_merge(self):
        self.project()
        gh = self.connect_github()
        link = self.review_task("api", self.register("api"), "a")
        detail = "jobs/a?project=demo"
        for action, value in (("move", "Team"), ("add_label", "QA"), ("approve", None), ("trash", None)):
            item = dict(task_id="a", version=self.api(detail)["review"]["version"])
            self.api("review?project=demo", dict(action=action, items=[item]) | ({"value": value} if value else {}))
        saved = self.api(detail)["review"]
        self.api("github/pulls/link", link)
        self.assertEqual(self.api(detail)["review"], saved)
        gh.return_value["head"]["sha"] = "next"
        self.api("github/pulls/link", link)
        self.assertEqual(self.api(detail)["review"], saved)
        gh.return_value = dict(merged=True, sha="commit")
        self.api("github/pulls/merge", link | {"sha": "next"})
        self.assertEqual(self.api(detail)["review"], saved)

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

    def test_form_invite(self):
        from urllib.parse import urlencode

        with contextlib.closing(HTTPConnection(urlsplit(self.url).netloc, timeout=3)) as conn:
            data = dict(username="sam", password=secrets.token_hex(), setup_token="offline-test", inviteCode="test")
            conn.request("POST", "/auth/setup", urlencode(data),
                         {"Origin": self.url, "Content-Type": "application/x-www-form-urlencoded"})
            self.assertEqual(conn.getresponse().status, 200)

    def test_invite_gate(self):
        from io import BytesIO
        from urllib.error import HTTPError

        login = dict(username="sam", password=secrets.token_hex())
        setup = dict(login, setup_token="offline-test")
        with patch.dict(os.environ, BLASTO_INVITE_CODES="", BLASTO_INVITE_SERVICE_SECRET="",
                        ADMIN_API_URL="https://admin.test/"), \
                patch("blasto_node.signup.exchange") as exchange:
            for path in ("/auth/setup", "/api/auth/password"):
                _, body = self.request(path, data=setup, status=400)
                self.assertEqual(json.loads(body)["error"], "INVITE_REQUIRED")
            _, body = self.request("/auth/setup", data=dict(setup, invite_code="TEST"), status=503)
            self.assertEqual(json.loads(body)["error"], "INVITE_SERVICE_UNAVAILABLE")
            exchange.assert_not_called()
            os.environ["BLASTO_INVITE_SERVICE_SECRET"] = "fixture"
            for status in (401, 503, 429):
                exchange.side_effect = HTTPError("https://admin.test", status, "", {}, BytesIO())
                _, body = self.request("/auth/setup", data=dict(setup, invite_code="TEST"),
                                       status=429 if status == 429 else 503)
                expected = "RATE_LIMITED" if status == 429 else "INVITE_SERVICE_UNAVAILABLE"
                self.assertEqual(json.loads(body)["error"], expected)
            for reason in ("INVALID", "EXPIRED", "REVOKED", "EXHAUSTED"):
                status = 404 if reason == "INVALID" else 410
                error = dict(ok=False, api_version="1", error="INVITE_" + reason, message="Rejected", locale="en")
                exchange.side_effect = HTTPError("https://admin.test", status, "", {}, BytesIO(json.dumps(error).encode()))
                _, body = self.request("/auth/setup", data=dict(setup, invite_code=reason), status=status)
                self.assertEqual(json.loads(body), error)
            exchange.reset_mock(side_effect=True)
            exchange.return_value = dict(ok=True, api_version="1", data=dict(redeemed=True))
            self.request("/api/auth/password", data=dict(setup, inviteCode=" test "))
            self.request("/auth/login", data=login)
            exchange.assert_called_once_with("https://admin.test/api/v1/invites/redeem",
                                             dict(code="TEST", email="", username="sam", product="core"),
                                             headers={"X-Blasto-Service-Secret": "fixture"})

    def test_core_has_no_waitlist_and_leaves_an_earlier_copy_alone(self):
        self.project()
        fleet, = self.tmp.rglob("fleet.json")
        saved = [dict(id="a", status="pending", email="ana@example.org")]
        fleet.write_text(json.dumps(dict(json.loads(fleet.read_text()), waitlist=saved)))
        capabilities = json.loads(self.request("/api/capabilities")[1])["capabilities"]
        self.assertTrue(capabilities["invite_codes"])
        self.assertFalse({"waitlist", "waitlist_enabled"} & set(capabilities))
        join = dict(name="Ana", email="ana@example.org")
        with patch("blasto_node.signup.exchange") as exchange:
            for path in ("/api/waitlist", "/api/v1/waitlist"):
                self.request(path, method="OPTIONS", status=404)
                self.request(path, data=join, status=401)
                self.request(path, data=join, admin=True, status=404)
                self.request(path, admin=True, status=404)
            self.request("/api/waitlist/a", method="DELETE", admin=True, status=404)
            self.request("/api/waitlist/bulk-approve", data=dict(ids=["a"]), admin=True, status=404)
            exchange.assert_not_called()
        self.api("projects/demo", dict(name="Site"), method="PUT")
        self.assertEqual(json.loads(fleet.read_text())["waitlist"], saved)

    def test_https_proxy_origin(self):
        data = dict(username="owner", password=secrets.token_hex(), invite_code="TEST", setup_token="offline-test")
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
        setup = data | dict(invite_code="TEST", setup_token="offline-test")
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
                    conn.request("POST", "/auth/setup", json.dumps(dict(username=name, password=secrets.token_hex(), invite_code="TEST")),
                                 {"Origin": self.url, "Content-Type": "application/json"})
                    return conn.getresponse().status
            with ThreadPoolExecutor(2) as pool:
                self.assertEqual(sorted(pool.map(claim, ["sam", "jo"])), [200, 409])

    def test_github_login(self):
        github = dict(id="client", secret=secrets.token_hex(), user="Sam")
        data = dict(username="owner", password=secrets.token_hex(), invite_code="TEST", setup_token="offline-test", github=github)
        cookie = self.request("/auth/setup", data=data)[0]["Set-Cookie"].split(";")[0]
        self.assertNotIn(github["secret"], self.request("/api/auth/settings", cookie)[1])
        for login, status in [("Jo", 302), ("sam", 302)]:
            headers, _ = self.request("/auth/github/login", status=302)
            state = parse_qs(urlsplit(headers["Location"]).query)["state"][0]
            callback = "/auth/github/callback?code=test&state=" + state
            failed, _ = self.request(callback, status=302)
            self.assertEqual(failed["Location"], "/?oauth=error")
            with patch.object(auth, "exchange", return_value={"access_token": secrets.token_hex()}), \
                    patch("blasto_node.fleet.request_json", return_value={"login": login}):
                result, _ = self.request(callback, headers["Set-Cookie"].split(";")[0], status=status)
            if login == "Jo":
                self.assertEqual(result["Location"], "/?oauth=error")
        self.request("/api/state", result["Set-Cookie"].split(";")[0])
        self.request("/api/auth/providers", cookie, data={})
        self.request("/auth/github/login", status=401)

    def test_access(self):
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
        data = dict(username="owner", password=secrets.token_hex(), invite_code="TEST", setup_token="offline-test")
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
        for item in ("Connections &amp; Secrets", "Custom Secret", "Add Connection", 'id="vibeLink"'):
            self.assertIn(item, HTML)
        for item in ("Project Switcher", "+ New Project", "formatQuotaReset", "Add Cloudflare Container Worker"):
            self.assertNotIn(item, HTML)
        self.assertNotIn("'progress'", HTML)
