"""Exercise the dashboard and node APIs through the local HTTP server."""

import base64
import io
import json
import os
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import JobRecord, auth
from blasto_node.cli import build_parser
from blasto_node.connections import SecretStore, redact
from blasto_node.fleet import Worker
from blasto_node.ui import server


class ConnectionsTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected
    node = test_fleet.FleetTests.node

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test", FOREMAN_PUBLIC_URL="",
                                     FOREMAN_SECRET_KEY="", GITHUB_CLIENT_ID="", GITHUB_CLIENT_SECRET="",
                                     FOREMAN_OAUTH_GITHUB_CLIENT_ID="", FOREMAN_OAUTH_GITHUB_CLIENT_SECRET="",
                                     BLASTO_OAUTH_GITHUB_DEVICE_CLIENT_ID="", BLASTO_OAUTH_GITHUB_CLIENT_ID=""))
        self.runner_local = self.runner({"fake": agent("pass")})
        self.root = self.runner_local.state.root
        self.url = serve(self, server(self.runner_local, port=0))

    def test_cold_reads_create_no_state(self):
        for path in ("connections/catalog", "connections/context", "connections", "secrets", "state"):
            self.api(path)
        self.assertFalse(self.root.exists())

    def test_upgrade_preserves_sign_in_and_retires_shared_tokens(self):
        os.environ.update(FOREMAN_SECRET_KEY=secrets.token_hex(), FOREMAN_PUBLIC_URL="https://core.example.org")
        self.api("nodes/tokens", {})
        path = self.root / "fleet.json"
        state = json.loads(path.read_text())
        app = {"id": "app-id", "secret": "app-secret"}
        state.update(github="legacy-pat", login="old", github_mode="pat", openrouter="legacy-openrouter",
                     gh_app=app, gh_users={"7": "Alex"})
        path.write_text(json.dumps(state))
        catalog = self.api("connections/catalog")["catalog"]
        self.assertTrue(next(c for c in catalog if c["provider"] == "github")["oauth_available"])
        self.assertEqual(self.api("connections")["connections"], [])
        self.api("secrets", {"name": "FOO", "value": "new-value"})
        self.assertEqual(SecretStore(self.root).resolve(), {"FOO": "new-value"})
        self.assertEqual(SecretStore(self.root).app, app)
        self.assertEqual(json.loads(path.read_text())["gh_users"], {"7": "Alex"})
        for value in ("legacy-pat", "legacy-openrouter", "app-secret", "new-value"):
            self.assertNotIn(value, path.read_text())
            self.assertNotIn(value, (self.root / "secrets.json").read_text())

    def test_custom_crud_atomic_and_private(self):
        value = secrets.token_hex()
        entry = self.api("secrets", {"name": "DB_PASSWORD", "label": "Database", "value": value})
        self.assertEqual(entry["masked_preview"], {"DB_PASSWORD": "****" + value[-4:]})
        self.assertEqual(entry["account_label"], "Database")
        self.assertNotIn(value, json.dumps(entry))
        path = self.root / "secrets.json"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(SecretStore(self.root).resolve(), {"DB_PASSWORD": value})
        self.assertEqual(self.api("connections")["connections"], [entry])
        route = "secrets/" + entry["id"]
        updated = self.api(route, {"name": "DB_KEY", "projects": ["demo"], "label": "Key"}, method="PATCH")
        self.assertEqual(updated["created_at"], entry["created_at"])
        self.assertEqual(updated["account_label"], "Key")
        self.assertEqual(SecretStore(self.root).resolve(), {})
        self.assertEqual(SecretStore(self.root).resolve("demo"), {"DB_KEY": value})
        rotated = self.api(route, {"value": "tiny"}, method="PUT")
        self.assertEqual(rotated["masked_preview"]["DB_KEY"], "****")
        self.assertNotIn(value, path.read_text())
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.api(route, method="DELETE")
        self.assertEqual(SecretStore(self.root).list(), [])

    def test_authenticated_envelope_rejects_wrong_key_and_tampering(self):
        key, value = secrets.token_hex(), secrets.token_hex()
        os.environ["FOREMAN_SECRET_KEY"] = key
        store = SecretStore(self.root)
        store.create({"name": "TOKEN", "value": value})
        first = store.path.read_bytes()
        self.assertNotIn(value.encode(), first)
        self.assertNotIn(key.encode(), first)
        self.assertEqual(store.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(SecretStore(self.root).resolve()["TOKEN"], value)
        store.set_app({"id": "client", "secret": "stored-client-secret"})
        self.assertNotIn("stored-client-secret", store.path.read_text())
        self.assertEqual(SecretStore(self.root).resolve(), {"TOKEN": value})
        doc = json.loads(store.path.read_text())
        raw = bytearray(base64.b64decode(doc["encrypted"]))
        self.assertNotEqual(raw[:32], base64.b64decode(json.loads(first)["encrypted"])[:32])
        for bad in ("", "wrong-key"):
            with patch.dict(os.environ, FOREMAN_SECRET_KEY=bad), self.assertRaises(ValueError):
                SecretStore(self.root)
        raw[-2] ^= 1
        doc["encrypted"] = base64.b64encode(raw).decode()
        store.path.write_text(json.dumps(doc))
        with self.assertRaisesRegex(ValueError, "authentication failed"):
            SecretStore(self.root)

    def test_validation_and_admin_boundaries(self):
        node = self.node("node")
        for path in ("connections", "secrets", "connections/context", "connections/catalog"):
            self.rejected(401, path, None, node)
        self.rejected(401, "connections", {"name": "ONE", "value": "value1"}, node)
        for data in ({"name": "INVALID-NAME"}, {"name": "EMPTY", "value": ""},
                     {"name": "X", "projects": []}, {"name": "X", "projects": ["*", "demo"]},
                     {"name": "X", "account_label": "x\nY"}, {"name": "X", "is_default": "true"},
                     {"provider": "aws"}, {"provider": "unknown"},
                     {"provider": "openai", "env": {"OTHER_KEY": "unknown"}},
                     {"provider": "github", "auth_mode": "oauth"}):
            with self.subTest(data=data):
                self.rejected(400, "connections", {"value": "value1"} | data)
        self.assertEqual(self.api("connections")["connections"], [])
        self.api("connections", {"provider": "github", "env": {"GH_TOKEN": "token1"}})
        for name in ("GITHUB_TOKEN", "GH_TOKEN"):
            self.rejected(400, "secrets", {"name": name, "value": "conflicting"})

    def test_parallel_adds_defaults_and_scope(self):
        def create(i):
            return self.api("connections", dict(provider="cloudflare", account_label=f"Cloud {i}",
                projects=["demo"] if i else ["*"], is_default=i == 0,
                env={"CLOUDFLARE_API_TOKEN": f"account-token-{i}", "CLOUDFLARE_ACCOUNT_ID": f"account-id-{i}"}))

        with ThreadPoolExecutor(4) as pool:
            entries = list(pool.map(create, range(5)))
        self.assertEqual(len(self.api("connections")["connections"]), 5)
        route = "connections/" + entries[3]["id"]
        self.api(route, {"is_default": True, "env": {"CLOUDFLARE_API_TOKEN": "rotated-token"}}, method="PATCH")
        store = SecretStore(self.root)
        self.assertEqual([i["id"] for i in store.list() if i["is_default"]], [entries[3]["id"]])
        self.assertEqual(store.resolve("demo"), {"CLOUDFLARE_API_TOKEN": "rotated-token",
                                                "CLOUDFLARE_ACCOUNT_ID": "account-id-3"})
        self.assertEqual(store.resolve()["CLOUDFLARE_API_TOKEN"], "account-token-0")
        self.api(route, method="DELETE")
        self.assertEqual(sum(i["is_default"] for i in SecretStore(self.root).list()), 1)

    def test_context_and_all_public_reads_hide_values(self):
        value = secrets.token_hex()
        self.api("connections", {"provider": "aws", "account_label": "Prod", "projects": ["prod"],
            "env": {"AWS_ACCESS_KEY_ID": value, "AWS_SECRET_ACCESS_KEY": "aws-private-key",
                    "AWS_DEFAULT_REGION": "region-hidden", "AWS_SESSION_TOKEN": "session-hidden"}})
        self.api("secrets", {"name": "DB_URL", "value": value, "label": "Customer DB"})
        self.runner_local.state.save(JobRecord("local", "S", "old task", error=value))
        self.api("tasks/submit", {"id": "remote", "prompt": "test"})
        before = {f: f.stat().st_mtime_ns for f in self.root.glob("*.json")}
        context = self.api("connections/context?project=prod")
        self.assertEqual(context["project"], "prod")
        aws, = context["connections"]
        self.assertEqual((aws["provider"], aws["account_label"], aws["is_default"]), ("aws", "Prod", True))
        self.assertEqual(aws["auth_mode"], "api_key")
        self.assertEqual(aws["status"], "connected")
        self.assertIn("AWS_SESSION_TOKEN", aws["env_vars"])
        self.assertEqual(context["custom_secrets"][0]["name"], "DB_URL")
        for item in ("AWS", "Prod", "AWS_SECRET_ACCESS_KEY", "Customer DB", "DB_URL"):
            self.assertIn(item, context["prompt_snippet"])
        self.assertNotIn("AWS", self.api("connections/context")["prompt_snippet"])
        for path in ("secrets", "connections", "connections/context", "connections/context?project=prod",
                     "connections/catalog", "state", "jobs/local", "jobs/remote", "config", "github/status"):
            response = json.dumps(self.api(path))
            for raw in (value, "aws-private-key", "region-hidden", "session-hidden"):
                self.assertNotIn(raw, response, path)
        self.assertEqual(before, {f: f.stat().st_mtime_ns for f in self.root.glob("*.json")})

    def test_github_repositories_pulls_and_merge(self):
        primary, second = "work-pat-123", "home-pat-456"
        self.api("connections", {"provider": "github", "account_label": "Work", "token": primary})
        other = self.api("connections", {"provider": "github", "account_label": "Home",
                                         "env": {"GH_TOKEN": second}, "projects": ["default"]})
        self.api("projects", {"id": "client", "name": "Client", "repos": ["org/app"]})
        with patch("blasto_node.fleet.request_json", return_value=[]) as upstream:
            self.api("github/repos")
            self.assertEqual(upstream.call_args.args[1], primary)
            self.api("github/pulls?repo=org/app&account_id=" + other["id"])
            self.assertEqual(upstream.call_args.args[1], second)
            self.api("github/pulls/merge", {"repo": "org/app", "number": 9, "sha": "abc", "account_id": other["id"]})
            upstream.assert_called_with("https://api.github.com/repos/org/app/pulls/9/merge", second,
                                        {"sha": "abc"}, "PUT")
            self.rejected(401, "github/repos?project=client&account_id=" + other["id"])
            self.assertEqual(upstream.call_count, 3)
            self.api("connections/" + other["id"], {"is_default": True}, method="PATCH")
            self.api("github/repos")
            self.assertEqual(upstream.call_args.args[1], second)
        listed = [
            {"full_name": "blastoinc/core", "name": "core", "private": True,
             "html_url": "https://github.com/blastoinc/core", "default_branch": "main",
             "owner": {"login": "blastoinc"}},
            {"full_name": "blastoinc/vibe", "name": "vibe", "private": False,
             "html_url": "https://github.com/blastoinc/vibe", "default_branch": "main",
             "owner": {"login": "blastoinc"}},
        ]
        created = {"full_name": "blastoinc/fresh", "name": "fresh", "private": True,
                   "html_url": "https://github.com/blastoinc/fresh", "default_branch": "main",
                   "owner": {"login": "blastoinc"}}
        with patch("blasto_node.fleet.request_json", side_effect=lambda url, token, data=None, method=None: (
                created if method == "POST" else listed if "page=1" in url else [])) as upstream:
            repos = self.api("github/repos?q=CORE")
            self.assertEqual([item["full_name"] for item in repos], ["blastoinc/core"])
            self.assertEqual(repos[0]["default_branch"], "main")
            self.rejected(400, "github/repos", {"name": "bad name"})
            self.rejected(400, "github/repos", {"name": "fresh", "org": "-bad"})
            body = self.api("github/repos", {"name": "fresh", "org": "blastoinc", "private": True})
            self.assertEqual(body["full_name"], "blastoinc/fresh")
            self.assertEqual(body["repo"]["owner"], "blastoinc")
            self.assertEqual(body["repo"]["default_branch"], "main")
            self.assertEqual(upstream.call_args.args[0], "https://api.github.com/orgs/blastoinc/repos")
            self.assertEqual(upstream.call_args.args[2]["auto_init"], True)
            self.assertEqual(upstream.call_args.args[3], "POST")
        state = (self.root / "fleet.json").read_text()
        for value in (primary, second):
            self.assertNotIn(value, state)
        self.assertNotIn("github", json.loads(state))
        self.rejected(404, "github/connect", {"token": primary})

    def test_leased_scope_and_ingestion_redaction(self):
        a, b = self.node("a"), self.node("b")
        secret = 'long-value"here'
        entry = self.api("secrets", {"name": "TEST_KEY", "value": secret, "projects": ["default"]})
        hidden = self.api("secrets", {"name": "OTHER", "value": "wrong-project", "projects": ["elsewhere"]})
        self.api("connections", {"provider": "openai", "account_label": "Dev", "token": "provider-token"})
        self.api("tasks/submit", {"id": "build", "prompt": "go"})
        endpoint = "nodes/secrets"
        task = {"task_id": "build"}
        for token in ("", "offline-test", "invalid", a):
            self.rejected(401, endpoint, task, token)
        claim = self.api("nodes/a/claim", {}, a)
        lease = dict(task, lease_id=claim["lease_id"])
        self.assertNotIn(secret, str(claim))
        self.assertNotIn("OTHER", claim["task"]["prompt_snippet"])
        self.rejected(401, endpoint, lease, b)
        self.rejected(401, endpoint, {}, a)
        self.rejected(401, endpoint, dict(lease, lease_id="wrong"), a)
        self.rejected(401, endpoint, dict(lease, node_id="b"), a)
        self.rejected(401, endpoint, dict(lease, connection_ids=[hidden["id"]]), a)
        self.assertEqual(self.api(endpoint, dict(lease, project="elsewhere"), a),
                         {"env": {"TEST_KEY": secret, "OPENAI_API_KEY": "provider-token"}})
        self.assertEqual(self.api(endpoint, dict(task, secret_ids=[entry["id"]]), a), {"env": {"TEST_KEY": secret}})
        self.assertEqual(self.api(endpoint, dict(task, secret_ids=[]), a), {"env": {}})
        with patch("blasto_node.fleet.time.time", return_value=claim["lease_expires_at"]):
            self.rejected(401, endpoint, lease, a)
        event = {"summary": json.dumps(secret), "data": {"nested": [secret, "provider-token"]}}
        self.api("nodes/a/heartbeat", {"lease_id": lease["lease_id"],
                 "streams": {lease["lease_id"]: [event]}}, a)
        self.assertEqual(self.api("jobs/build")["events"][0]["data"]["nested"], ["[REDACTED]"] * 2)
        self.api("nodes/a/complete", dict(lease, error=secret, events=[event], status="blocked"), a)
        self.rejected(401, endpoint, lease, a)
        self.rejected(401, "nodes/github-token", None, a)
        self.assertNotIn("long-value", (self.root / "fleet.json").read_text())
        self.assertEqual(self.api("jobs/build")["error"], "[REDACTED]")
        self.assertEqual(redact("12345 123456", ["12345", "123456", ""]), "12345 [REDACTED]")

    def oauth(self, path, status, data=None, cookie=""):
        connection = HTTPConnection(urlsplit(self.url).netloc, timeout=3)
        self.addCleanup(connection.close)
        headers = {"Cookie": cookie, "Content-Type": "application/json"}
        if data is not None:
            headers["Authorization"] = "Bearer offline-test"
        connection.request("POST" if data is not None else "GET", "/api/connections/oauth/" + path,
                           None if data is None else json.dumps(data), headers)
        response = connection.getresponse()
        body = response.read()
        self.assertEqual(response.status, status, path)
        return response.headers, body

    def test_github_sign_in_with_a_code(self):
        start = {"device_code": "private-device-code", "user_code": "WDJB-MJHT", "expires_in": 899, "interval": 5,
                 "verification_uri": "https://github.com/login/device"}
        path, poll = "connections/device/github", "connections/device/github/poll"
        clock = time.time()

        def code(status, *args, **kwargs):
            with self.assertRaises(HTTPError) as caught:
                self.api(*args, **kwargs)
            self.assertEqual(caught.exception.code, status)
            return json.load(caught.exception).get("code")

        # The shipped public client ID is used when nothing is configured.
        self.assertEqual(auth.CATALOG["github"]["oauth"]["device_client_id"], "Ov23liU8JxCDohK0e2vU")
        self.assertEqual(auth.device_client(), "Ov23liU8JxCDohK0e2vU")
        # An empty catalog ID and no override leave nothing to sign in with, and nothing is asked.
        with patch.dict(auth.CATALOG["github"]["oauth"], {"device_client_id": ""}), patch.object(auth, "exchange") as exchange:
            self.assertEqual(code(409, path, {}), "device_unavailable")
            exchange.assert_not_called()
        self.enterContext(patch.dict(os.environ, BLASTO_OAUTH_GITHUB_DEVICE_CLIENT_ID="public-id"))
        self.rejected(401, path, {}, "wrong")
        self.assertEqual(self.api(poll, {}), {"status": "expired"})
        with patch("blasto_node.auth.time.time", side_effect=lambda: clock), patch.object(auth, "exchange") as exchange:
            exchange.side_effect = OSError()
            self.assertEqual(code(503, path, {}), "device_busy")
            exchange.side_effect = None
            exchange.return_value = {"error": "device_flow_disabled"}
            self.assertEqual(code(409, path, {}), "device_unavailable")
            exchange.return_value = dict(start, verification_uri="https://evil.example/login")
            self.assertEqual(code(409, path, {}), "device_unavailable")
            exchange.reset_mock()
            exchange.return_value = start
            shown = self.api(path, {})
            self.assertEqual(shown, {"user_code": "WDJB-MJHT", "verification_uri": "https://github.com/login/device",
                                     "expires_in": 899, "interval": 5})
            self.assertEqual(exchange.call_args.args, ("https://github.com/login/device/code",
                                                       {"client_id": "public-id", "scope": "repo"}))
            self.assertNotIn("private-device-code", (self.root / "fleet.json").read_text())
            # A second window continues with the same code. Asking too early does not reach GitHub.
            self.assertEqual(self.api(path, {}), shown)
            self.assertEqual(self.api(poll, {}), {"status": "pending", "interval": 5})
            self.assertEqual(exchange.call_count, 1)
            for reply, answer in (({"error": "authorization_pending"}, 5), ({"error": "slow_down"}, 10)):
                clock += 20
                exchange.return_value = reply
                self.assertEqual(self.api(poll, {}), {"status": "pending", "interval": answer})
            clock += 9
            self.assertEqual(self.api(poll, {})["status"], "pending")
            self.assertEqual(exchange.call_count, 3)
            clock += 1
            exchange.side_effect = OSError()
            self.assertEqual(self.api(poll, {}), {"status": "pending", "interval": 10})
            clock += 10
            exchange.side_effect = None
            exchange.return_value = {"access_token": "gho_private-token"}
            with patch("blasto_node.fleet.request_json", return_value={"login": "casey", "id": 7}):
                done = self.api(poll, {})
            self.assertEqual(exchange.call_args.args[1]["device_code"], "private-device-code")
            self.assertEqual((done["status"], done["account"]["account_label"], done["account"]["auth_mode"]),
                             ("connected", "casey", "oauth"))
            self.assertNotIn("gho_private-token", json.dumps(done))
            # The answer can get lost on the way, so it stays until the code ends.
            self.assertEqual(self.api(poll, {}), done)
            self.assertEqual(SecretStore(self.root).resolve("demo"), {"GITHUB_TOKEN": "gho_private-token"})
            # The same account signs in again: its token is replaced, not added.
            exchange.return_value = start
            self.api(path, {})
            clock += 6
            exchange.return_value = {"access_token": "gho_second-token"}
            # A label that the user chose stays, and the login can change. The ID of the person does not.
            self.api("connections/" + done["account"]["id"], {"account_label": "Mine"}, method="PATCH")
            with patch("blasto_node.fleet.request_json", return_value={"login": "casey-new", "id": 7}):
                again = self.api(poll, {})["account"]
            self.assertEqual((again["id"], again["account_label"]), (done["account"]["id"], "Mine"))
            self.assertNotIn("person", again)
            self.assertEqual(len(self.api("connections")["connections"]), 1)
            self.assertEqual(SecretStore(self.root).resolve("demo"), {"GITHUB_TOKEN": "gho_second-token"})
            # A refused or ended code is over.
            for error, status in (("access_denied", "declined"), ("expired_token", "expired")):
                exchange.return_value = start
                self.api(path, {})
                clock += 6
                exchange.return_value = {"error": error}
                self.assertEqual(self.api(poll, {}), {"status": status})
                self.assertEqual(self.api(poll, {}), {"status": "expired"})
            exchange.return_value = start
            self.api(path, {"account_label": "Team"})
            clock += 900
            self.assertEqual(self.api(poll, {}), {"status": "expired"})
            exchange.return_value = dict(start, user_code="NEXT-CODE")
            self.assertEqual(self.api(path, {"account_label": "Team"})["user_code"], "NEXT-CODE")
            clock += 6
            # GitHub gives the token once, so it is saved even when the name of the account cannot be read.
            exchange.return_value = {"access_token": "gho_third-token"}
            with patch("blasto_node.fleet.request_json", side_effect=OSError()):
                self.assertEqual(self.api(poll, {})["account"]["account_label"], "Team")
        self.assertNotIn("gho_", (self.root / "fleet.json").read_text())

    def test_github_refusals_carry_a_code(self):
        def refused(status, body):
            return HTTPError("https://api.github.com/", status, "", {}, io.BytesIO(json.dumps(body).encode()))

        def answer(status, path, data=None):
            with self.assertRaises(HTTPError) as caught:
                self.api(path, data)
            self.assertEqual(caught.exception.code, status)
            return json.load(caught.exception).get("code")

        self.assertEqual(answer(403, "github/repos", {"name": "shop"}), "github_not_connected")
        self.api("connections", {"provider": "github", "token": "github-private"})
        taken = {"message": "Repository creation failed.", "errors": [{"field": "name", "message": "name already exists on this account"}]}
        for status, body, org, code in ((422, taken, "", "name_taken"), (422, {"message": "No"}, "", None),
                                        (401, {"message": "Bad credentials"}, "", "github_sign_in_ended"),
                                        (403, {"message": "Blocked"}, "acme", "github_org_blocked")):
            with patch("blasto_node.fleet.request_json", side_effect=refused(status, body)):
                self.assertEqual(answer(status, "github/repos", {"name": "shop", "org": org}), code)
        with patch("blasto_node.fleet.request_json", side_effect=refused(401, {})):
            self.assertEqual(answer(400, "github/repos"), "github_sign_in_ended")

    def test_oauth_availability_state_cookie_and_replay(self):
        def catalog():
            return {c["provider"]: c for c in self.api("connections/catalog")["catalog"]}

        initial = catalog()
        self.assertEqual(len(initial), 38)
        for provider in ("bitbucket", "origin"):
            self.assertEqual(initial[provider]["auth_modes"], ["api_key"])
        self.assertEqual({p for p, c in initial.items() if "oauth" in c["auth_modes"]},
                         {"github", "gitlab", "gcp", "digitalocean", "vercel", "netlify", "linear", "notion", "slack"})
        self.assertTrue(all("api_key" in c["auth_modes"] for c in initial.values()))
        self.assertIn("API Key / Token", initial["github"]["oauth_reason"])
        os.environ["FOREMAN_PUBLIC_URL"] = "https://core.example.org"
        self.assertFalse(catalog()["github"]["oauth_available"])
        self.oauth("github/start", 400, {})
        os.environ.update(GITHUB_CLIENT_ID="gh-client", GITHUB_CLIENT_SECRET="private-client-value")
        self.assertTrue(catalog()["github"]["oauth_available"])
        with patch.dict(os.environ, FOREMAN_PUBLIC_URL="https://[broken"):
            self.assertFalse(catalog()["github"]["oauth_available"])
        self.assertFalse(catalog()["openai"]["oauth_available"])
        self.rejected(401, "connections/oauth/github/start", {}, "wrong")
        headers, body = self.oauth("github/start?project=demo", 200,
                                   {"account_label": "Team GitHub", "projects": ["demo"]})
        params = parse_qs(urlsplit(json.loads(body)["url"]).query)
        self.assertEqual(params["redirect_uri"], ["https://core.example.org/api/connections/oauth/github/callback"])
        self.assertNotIn(b"private-client-value", body)
        callback = "github/callback?code=fake&state=" + params["state"][0]
        cookie = headers["Set-Cookie"].split(";")[0]
        with patch.object(auth, "exchange", return_value={"access_token": "oauth-private-token"}) as exchange:
            self.oauth(callback, 403)
            self.oauth(callback + "x", 403, cookie=cookie)
            exchange.assert_not_called()
            headers, body = self.oauth(callback, 302, cookie=cookie)
            self.assertEqual(headers["Location"], "/?project=demo#settings")
            self.assertNotIn(b"oauth-private-token", body)
            self.oauth(callback, 403, cookie=cookie)
            exchange.assert_called_once()
        headers, body = self.oauth("github/start", 200, {})
        cookie = headers["Set-Cookie"].split(";")[0]
        cancel = "github/callback?error=access_denied&state=" + parse_qs(urlsplit(json.loads(body)["url"]).query)["state"][0]
        headers, _ = self.oauth(cancel, 302, cookie=cookie)
        self.assertIn("oauth=connect", headers["Location"])
        account, = self.api("connections")["connections"]
        self.assertEqual((account["account_label"], account["auth_mode"]), ("Team GitHub", "oauth"))
        self.assertEqual(SecretStore(self.root).resolve("demo"), {"GITHUB_TOKEN": "oauth-private-token"})
        self.assertEqual(SecretStore(self.root).resolve(), {})
        self.assertNotIn("oauth-private-token", (self.root / "fleet.json").read_text())

    def test_other_oauth_clients_and_failed_exchange(self):
        os.environ["FOREMAN_PUBLIC_URL"] = "https://core.example.org"
        for provider in ("vercel", "notion", "gitlab"):
            prefix = "FOREMAN_OAUTH_" + provider.upper()
            os.environ[prefix + "_CLIENT_ID"] = "client"
            os.environ[prefix + "_CLIENT_SECRET"] = "client-credential"
            headers, body = self.oauth(provider + "/start", 200, {})
            params = parse_qs(urlsplit(json.loads(body)["url"]).query)
            cb = provider + "/callback?code=abc&state=" + params["state"][0]
            cookie = headers["Set-Cookie"].split(";")[0]
            with patch.object(auth, "exchange", return_value={"access_token": provider + "-key"}) as send:
                self.oauth(cb, 302, cookie=cookie)
                if provider == "vercel":
                    self.assertEqual(params["code_challenge"], [auth.challenge(send.call_args.args[1]["code_verifier"])])
                if provider == "notion":
                    self.assertEqual(send.call_args.kwargs["basic"], "client:client-credential")
                self.assertEqual(send.call_args.kwargs["form"], provider != "notion")
        headers, body = self.oauth("gitlab/start", 200, {})
        cookie = headers["Set-Cookie"].split(";")[0]
        cb = "gitlab/callback?code=no&state=" + parse_qs(urlsplit(json.loads(body)["url"]).query)["state"][0]
        with patch.object(auth, "exchange", return_value={"error": "invalid_grant"}):
            self.oauth(cb, 400, cookie=cookie)
            self.oauth(cb, 403, cookie=cookie)

    def test_leased_subprocess_injection_and_redacted_completion(self):
        value = secrets.token_hex()
        self.api("secrets", {"name": "VENDOR_KEY", "value": value, "label": "Example Vendor"})
        self.api("secrets", {"name": "OTHER", "value": "another-value", "projects": ["other"]})
        cfg = self.tmp / "machine.json"
        code = """
import os, sys
assert 'OTHER' not in os.environ
assert 'VENDOR_KEY' in sys.argv[1] and 'Example Vendor' in sys.argv[1]
print(os.environ['VENDOR_KEY'])
print(os.environ['VENDOR_KEY'], file=sys.stderr)
"""
        cfg.write_text(json.dumps(self.config({"codex": agent(code)}, state_dir=".node")))
        token = self.api("nodes/tokens", {})["token"]
        args = build_parser().parse_args(["worker", "--control-plane", "https://core.example.org",
                                          "--token", token, "--node-id", "machine", "--local-config", str(cfg)])
        worker = Worker(args)
        worker.base = self.url + "/api/"
        self.api("config", {"providers": {"codex": {}}}, method="PUT")
        worker.reload()
        self.addCleanup(worker.pool.shutdown)
        self.api("connections", {"provider": "github", "token": "private-spec-token"})
        self.api("tasks/submit", {"id": "test", "prompt": "https://github.com/org/app/blob/main/spec.md"})
        claim = worker.api("nodes/machine/claim", {})
        with patch("blasto_node.sources.urllib.request.urlopen") as fetch:
            fetch.return_value.__enter__.return_value.read.return_value = b"test"
            worker.licensed_until = float("inf")  # Direct execution skips the Core heartbeat.
            result = worker.execute(claim["task"], worker.runner, threading.Event())
            request = fetch.call_args.args[0]
            self.assertEqual(request.full_url, "https://raw.githubusercontent.com/org/app/main/spec.md")
            self.assertEqual(request.get_header("Authorization"), "Bearer private-spec-token")
        self.assertEqual(result["status"], "review", result["error"])
        worker.api("nodes/machine/complete", dict(result, lease_id=claim["lease_id"]))
        job = self.api("jobs/test")
        self.assertNotIn(value, json.dumps(job))
        self.assertIn("[REDACTED]", json.dumps(job["events"]))
        log = (worker.runner.state.job_dir("test") / "1-codex.log").read_text()
        self.assertNotIn(value, log)
        self.assertEqual(log.count("[REDACTED]"), 2)


class OAuthRefreshTests(ConnectionsTests):
    def test_region_is_not_treated_as_secret(self):
        from blasto_node.providers.base import TaskSecrets
        store = SecretStore(self.root)
        store.create({"provider": "aws", "env": {"AWS_ACCESS_KEY_ID": "AKIAEXAMPLEKEY",
                     "AWS_SECRET_ACCESS_KEY": "aws-private-key", "AWS_DEFAULT_REGION": "us-east-1"}})
        secrets = self.runner_local.local_secrets()
        self.assertNotIn("us-east-1", secrets.values)
        self.assertIn("aws-private-key", secrets.values)
        self.assertEqual(store.resolve()["AWS_DEFAULT_REGION"], "us-east-1")

    def test_expiring_oauth_token_is_refreshed(self):
        import time
        os.environ.update(FOREMAN_PUBLIC_URL="https://core.example.org",
                          FOREMAN_OAUTH_GITLAB_CLIENT_ID="client", FOREMAN_OAUTH_GITLAB_CLIENT_SECRET="cred")
        store = SecretStore(self.root)
        store.create({"provider": "gitlab", "auth_mode": "oauth", "env": {"GITLAB_TOKEN": "old-gitlab-token"},
                      "oauth": {"refresh_token": "gitlab-refresh", "expires_at": time.time() - 1}})
        self.assertNotIn("gitlab-refresh", json.dumps(store.list()))
        with patch.object(auth, "exchange", return_value={
                "access_token": "new-gitlab-token", "refresh_token": "next-refresh", "expires_in": 7200}) as send:
            self.assertEqual(SecretStore(self.root).resolve(), {"GITLAB_TOKEN": "new-gitlab-token"})
        self.assertEqual(send.call_args.args[1]["grant_type"], "refresh_token")
        saved = SecretStore(self.root)
        self.assertEqual(saved._items[0]["oauth"]["refresh_token"], "next-refresh")
        self.assertGreater(saved._items[0]["oauth"]["expires_at"], time.time() + 7000)
        self.assertIn("next-refresh", saved.values())

    def test_refresh_without_an_end_is_not_repeated(self):
        import time
        os.environ.update(FOREMAN_PUBLIC_URL="https://core.example.org",
                          FOREMAN_OAUTH_GITLAB_CLIENT_ID="client", FOREMAN_OAUTH_GITLAB_CLIENT_SECRET="cred")
        SecretStore(self.root).create({"provider": "gitlab", "auth_mode": "oauth", "env": {"GITLAB_TOKEN": "old-gitlab-token"},
                                       "oauth": {"refresh_token": "gitlab-refresh", "expires_at": time.time() + 30}})
        with patch.object(auth, "exchange", return_value={"access_token": "new-gitlab-token"}) as send:
            for _ in range(2):
                self.assertEqual(SecretStore(self.root).resolve(), {"GITLAB_TOKEN": "new-gitlab-token"})
        self.assertEqual(send.call_count, 1)
        self.assertEqual(SecretStore(self.root)._items[0]["oauth"], {"refresh_token": "gitlab-refresh"})

    def test_metadata_edit_keeps_oauth_grant(self):
        store = SecretStore(self.root)
        created = store.create({"provider": "gitlab", "auth_mode": "oauth", "env": {"GITLAB_TOKEN": "gitlab-token"},
                                "oauth": {"refresh_token": "gitlab-refresh", "expires_at": 1}})
        key = created.get("id") or store._items[0]["id"]
        store.update(key, {"label": "Renamed"})
        self.assertEqual(SecretStore(self.root)._items[0]["oauth"]["refresh_token"], "gitlab-refresh")

    def test_refresh_does_not_overwrite_concurrent_vault_edits(self):
        import time
        os.environ.update(FOREMAN_PUBLIC_URL="https://core.example.org",
                          FOREMAN_OAUTH_GITLAB_CLIENT_ID="client", FOREMAN_OAUTH_GITLAB_CLIENT_SECRET="cred")
        store = SecretStore(self.root)
        store.create({"provider": "gitlab", "auth_mode": "oauth", "env": {"GITLAB_TOKEN": "old-gitlab-token"},
                      "oauth": {"refresh_token": "gitlab-refresh", "expires_at": time.time() - 1}})
        stale = SecretStore(self.root)

        def exchange(*args, **kwargs):
            SecretStore(self.root).create({"provider": "custom", "env": {"NEW_SECRET": "added-during-refresh"}})
            return {"access_token": "new-gitlab-token", "expires_in": 7200}

        with patch.object(auth, "exchange", side_effect=exchange):
            self.assertEqual(stale.resolve()["GITLAB_TOKEN"], "new-gitlab-token")
        self.assertIn("added-during-refresh", SecretStore(self.root).values())

    def test_owner_github_client_enables_connection_oauth(self):
        os.environ["FOREMAN_PUBLIC_URL"] = "https://core.example.org"
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "fleet.json").write_text(json.dumps({"tokens": {}, "nodes": {}, "jobs": {},
            "owner": {"username": "owner", "github": {"id": "owner-app", "secret": "owner-secret", "user": "owner"}}}))
        catalog = self.api("connections/catalog")["catalog"]
        self.assertTrue(next(c for c in catalog if c["provider"] == "github")["oauth_available"])

    def test_refresh_inside_fleet_lock_does_not_deadlock(self):
        import time
        from blasto_node.fleet import Fleet
        os.environ.update(FOREMAN_PUBLIC_URL="https://core.example.org",
                          FOREMAN_OAUTH_GITLAB_CLIENT_ID="client", FOREMAN_OAUTH_GITLAB_CLIENT_SECRET="cred")
        store = SecretStore(self.root)
        store.create({"provider": "gitlab", "auth_mode": "oauth", "env": {"GITLAB_TOKEN": "old-gitlab-token"},
                      "oauth": {"refresh_token": "gitlab-refresh", "expires_at": time.time() - 1}})
        fleet = Fleet(self.root)
        done = []

        def run():
            with fleet._lock():
                with fleet._lock():
                    SecretStore(self.root).resolve()
            done.append(True)

        with patch.object(auth, "exchange", return_value={"access_token": "new-gitlab-token", "expires_in": 7200}):
            t = threading.Thread(target=run, daemon=True)
            t.start()
            t.join(10)
        self.assertEqual(done, [True])
        self.assertEqual(SecretStore(self.root)._items[0]["env"]["GITLAB_TOKEN"], "new-gitlab-token")
