"""Exercise the same tenant boundaries with delegated requests and personal tokens."""

import json
import os
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from blasto_node import voice
from blasto_node.access import theme_cookie
from blasto_node.browser import BrowserSessions
from blasto_node.connections import SecretStore
from blasto_node.control_plane import browser_api, workspace_request
from blasto_node.fleet import DEFAULT, Denied, Fleet, Worker
from blasto_node.models import ProviderConfig
from blasto_node.providers.base import TaskSecrets
from blasto_node.providers.command import CommandProvider
from blasto_node.tenants import validate_user_id
from blasto_node.workspaces import WorkspaceManager


class IsolationCases:
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, {
            "CORE_API_TOKEN": "service-test",
            "BLASTO_PUBLIC_URL": "https://core.blasto.dev",
            "BLASTO_OAUTH_GOOGLE_CLIENT_ID": "app",
            "BLASTO_OAUTH_GOOGLE_CLIENT_SECRET": "google-secret",
            "BLASTO_OAUTH_GITHUB_CLIENT_ID": "app",
            "BLASTO_OAUTH_GITHUB_CLIENT_SECRET": "github-secret",
        }, clear=True))
        self.tokens = {}
        for uid in ("alice", "bob"):
            # Equal roles ensure that isolation is independent of permission checks.
            self.api("owner", "users", dict(id=uid, username=uid, core_role="owner"))
            self.tokens[uid] = self.api("owner", f"users/{uid}/token", {})["token"]

    def identity(self, uid):
        if self.personal and uid != "owner":
            return "Bearer " + self.tokens[uid], "alice" if uid == "bob" else "owner"
        return "Bearer service-test", uid

    def api(self, uid, path, data=None, method=None, cookies="", token=None):
        auth, header = self.identity(uid)
        return self.fleet.handle(method or ("GET" if data is None else "POST"), "/api/" + path,
                                 data or {}, "Bearer " + token if token else auth, "", cookies, user_id=header)

    def test_accounts_custom_connectors_and_bridge(self):
        def hub(uid, path, *args):
            return self.api(uid, "connectors/" + path, *args)

        apple = dict(provider="apple", auth_mode="device_bridge")
        hub("alice", "apple/device-bridge", {"snapshot": {"reminders": [{"title": "private"}]}})
        account = hub("alice", "accounts", apple)["account"]["id"]
        custom = hub("alice", "custom", dict(type="rest", url="https://example.org",
                                              actions={"list": dict(method="GET", path="/items")}))["connector"]["id"]
        with patch("blasto_node.connectors.request") as send:
            for uid in ("bob", "owner"):
                for kind, key in (("accounts", account), ("custom", custom)):
                    self.assertEqual(hub(uid, kind)[kind], [])
                    path = kind + "/" + key
                    for suffix, method in (("", "GET"), ("", "PATCH"), ("", "DELETE"), ("/test", "POST")):
                        self.assertEqual(hub(uid, path + suffix, {"account_label": "changed"}, method)[0], 400)
                self.assertEqual(hub(uid, "custom/" + custom + "/invoke", {"action": "list"})[0], 400)
                self.assertEqual(hub(uid, "tasks?account_id=" + account)[0], 400)
                other = hub(uid, "accounts", apple)["account"]["id"]
                self.assertEqual(hub(uid, "tasks?account_id=" + other)["items"], [])
            send.assert_not_called()
        self.assertEqual(hub("alice", "tasks?account_id=" + account)["items"][0]["title"], "private")
        self.assertEqual(hub("alice", "custom")["custom"][0]["id"], custom)
        self.assertTrue((self.root / "connectors.enc").exists())

    def test_hub_state_cannot_be_consumed_by_another_user(self):
        path = "connectors/oauth/google/"
        start = self.api("alice", path + "start", {})
        callback = dict(state=start["state"], code="code")
        with patch("blasto_node.connectors.exchange", return_value={"access_token": "private-token"}) as exchange:
            for uid in ("bob", "owner"):
                self.assertEqual(self.api(uid, path + "callback", callback)[0], 400)
            exchange.assert_not_called()
            self.assertIn("account", self.api("alice", path + "callback", callback))
            self.assertEqual(self.api("alice", path + "callback", callback)[0], 400)
            exchange.assert_called_once()

    def test_connection_oauth_and_refresh(self):
        path = "connections/oauth/github/"
        _, result, cookie = self.api("alice", path + "start", {})
        state = parse_qs(urlsplit(result["url"]).query)["state"][0]
        callback = path + "callback?code=example&state=" + state
        self.api("bob", path + "start", {})
        with patch("blasto_node.auth.exchange", return_value=dict(
                access_token="alice-token", refresh_token="alice-refresh", expires_in=1)) as exchange:
            for uid in ("bob", "owner"):
                self.assertEqual(self.api(uid, callback, cookies=cookie.split(";")[0])[0], 403)
            exchange.assert_not_called()

            def redirect():
                return self.fleet.handle("GET", "/api/" + callback, {}, "", "", cookie.split(";")[0])[0]

            self.assertEqual(redirect(), 302)
            self.assertEqual(redirect(), 403)
            store = SecretStore(self.root)
            self.assertEqual(store.resolve(owner_user_id="bob"), {})
            exchange.assert_called_once()
            exchange.return_value = {"access_token": "new-token", "expires_in": 3600}
            self.assertEqual(store.resolve(owner_user_id="alice")["GITHUB_TOKEN"], "new-token")
            self.assertEqual(exchange.call_count, 2)
            self.assertFalse(self.api("bob", "github/status")["connected"])

    def test_github_account_from_connectors(self):
        def add(uid, label, **credentials):
            return self.api(uid, "connectors/accounts", dict(
                provider="github", account_label=label, credentials=credentials))["account"]["id"]

        def listed(uid):
            return self.api(uid, "connections")["connections"]

        self.assertFalse(self.api("alice", "github/status")["connected"])
        one = add("alice", "Work", token="alice-hub-one")
        two = add("alice", "Second", GITHUB_TOKEN="alice-hub-two")
        add("alice", "Copy", access_token="alice-hub-one")
        status = self.api("alice", "github/status")
        self.assertEqual([status[k] for k in ("connected", "login", "auth_mode", "token_masked")],
                         [True, "Work", "api_key", "****"])
        self.assertEqual([(c["id"], c["is_default"], c["source"], c["projects"]) for c in listed("alice")],
                         [(one, True, "connectors", ["*"]), (two, False, "connectors", ["*"])])
        self.assertEqual(listed("alice")[0]["masked_preview"], {"GITHUB_TOKEN": "****-one"})
        self.assertTrue(listed("alice")[0]["created_at"] and listed("alice")[0]["updated_at"])
        repo = dict(full_name="tester/app", name="alice-hub-one", private=True, html_url="https://github.com/tester/app")
        with patch("blasto_node.fleet.request_json", return_value=[repo]) as send:
            repos = self.api("alice", "github/repos")
            self.assertEqual((repos[0]["full_name"], repos[0]["name"]), ("tester/app", "[REDACTED]"))
            self.assertEqual(send.call_args.args[1], "alice-hub-one")
            self.api("alice", "github/pulls?repo=tester/app&account_id=" + two)
            self.assertEqual(send.call_args.args[1], "alice-hub-two")
            send.return_value = repo
            code, body, _ = self.api("alice", "github/repos", {"name": "app"})
            self.assertEqual((code, body["full_name"]), (201, "tester/app"))
            self.assertEqual(send.call_args.args[1::2], ("alice-hub-one", "POST"))
            self.assertNotIn("alice-hub", json.dumps([body, listed("alice"), status]))
            # Another user sees nothing, even with the account ID.
            count = send.call_count
            for uid in ("bob", "owner"):
                self.assertEqual(listed(uid), [])
                self.assertFalse(self.api(uid, "github/status")["connected"])
                with self.assertRaises(Denied):
                    self.api(uid, "github/repos?account_id=" + one)
            self.assertEqual(send.call_count, count)
        # Saved Keys and coding jobs never receive the account.
        self.assertEqual(self.api("alice", "secrets")["secrets"], [])
        self.assertEqual(self.api("alice", "connections/context")["connections"], [])
        self.assertEqual(SecretStore(self.root).resolve(owner_user_id="alice"), {})
        self.assertEqual(self.api("alice", "connections/" + one, {}, "DELETE")[0], 404)
        # A saved account comes first, and the same token is listed once.
        saved = self.api("alice", "connections", dict(provider="github", account_label="Saved", token="alice-hub-two"))["id"]
        self.assertEqual([(c["id"], c["is_default"]) for c in listed("alice")], [(saved, True), (one, False)])
        self.assertEqual(self.api("alice", "github/status")["login"], "Saved")
        self.assertEqual(self.api("alice", "github/status?account_id=" + one)["login"], "Work")
        # A changed connector key does not hide the accounts saved in Connections.
        with patch.dict(os.environ, BLASTO_CONNECTOR_KEY="changed"):
            self.assertEqual([c["id"] for c in listed("alice")], [saved])

    def test_github_requests_renew_connector_sign_in(self):
        path = "connectors/oauth/github/"
        for method, data in (("GET", None), ("POST", {"name": "app"})):
            state = self.api("alice", path + "start", {})["state"]
            with patch("blasto_node.connectors.exchange", return_value=dict(
                    access_token="stale-token", refresh_token="once-token", expires_in=30)) as exchange, \
                    patch("blasto_node.fleet.request_json", return_value={} if data else []) as send:
                account = self.api("alice", path + "callback", dict(state=state, code="code"))["account"]["id"]
                self.assertEqual(self.api("alice", "connections")["connections"][0]["auth_mode"], "oauth")
                self.assertEqual(exchange.call_count, 1, "listing accounts never renews")
                exchange.side_effect = OSError("offline")
                self.api("alice", "github/repos", data)
                self.assertEqual(send.call_args.args[1], "stale-token")
                exchange.side_effect = None
                exchange.return_value = dict(access_token="fresh-token", refresh_token="next-token", expires_in=3600)
                self.api("alice", "github/repos", data)
                self.assertEqual(exchange.call_args.args[1]["refresh_token"], "once-token")
                self.assertEqual(send.call_args.args[1], "fresh-token")
                self.api("alice", "github/repos", data)
                self.assertEqual(exchange.call_count, 3, method)
            self.api("alice", path + "revoke", {"account_id": account})

    def test_connections_and_defaults(self):
        self.api("owner", "connections", dict(provider="openai", token="owner-value"))
        self.api("alice", "connections", dict(provider="openai", token="old-value"))
        key = self.api("alice", "connections", dict(provider="openai", token="alice-value",
                                                      account_label="Private", is_default=True))["id"]
        self.api("alice", "secrets", dict(name="PRIVATE_KEY", value="alice-custom", owner_user_id="bob"))
        self.assertEqual(self.api("bob", "connections")["connections"], [])
        self.assertEqual(self.api("bob", "connections/context")["prompt_snippet"], "")
        store = SecretStore(self.root)
        self.assertEqual(store.resolve(owner_user_id="bob"), {})
        self.assertNotIn("alice-value", store.values("bob"))
        self.assertEqual(store.resolve()["OPENAI_API_KEY"], "owner-value")
        self.assertEqual(store.resolve(owner_user_id="alice"),
                         {"OPENAI_API_KEY": "alice-value", "PRIVATE_KEY": "alice-custom"})
        self.assertEqual(store.context(selected=True, owner_user_id="alice")["connections"][0]["id"], key)
        for uid in ("bob", "owner"):
            with self.assertRaises(PermissionError):
                store.resolve(ids=[key], owner_user_id=uid)
            for method in ("PATCH", "DELETE"):
                self.assertEqual(self.api(uid, "connections/" + key, {"value": "changed"}, method)[0], 404)
        self.api("bob", "connections", dict(provider="openai", token="bob-value", is_default=True))
        self.assertEqual(SecretStore(self.root).resolve(owner_user_id="alice")["OPENAI_API_KEY"], "alice-value")

    def test_worker_lease_selects_credentials(self):
        for uid in ("owner", "alice"):
            self.api(uid, "connections", dict(name="MY_KEY", value=uid + "-credential"))
            self.api(uid, "workers-ai/connect", dict(account_id=uid, token=uid + "-cloud"))
        self.api("bob", "workers-ai/disconnect", {})
        self.assertFalse(self.api("bob", "workers-ai/status")["connected"])
        self.assertEqual(self.api("owner", "workers-ai/status")["account_id"], "owner")
        self.assertEqual(self.api("alice", "workers-ai/status")["account_id"], "alice")
        worker = self.api("owner", "nodes/tokens", {})["token"]
        self.api("owner", "nodes/register", dict(node_id="cpu", providers=["workers_ai"], max_concurrency=2),
                 token=worker)
        leases = {}
        for uid in ("alice", "bob"):
            self.api(uid, "config", dict(providers={"workers_ai": {"model": "@cf/test"}},
                                         allow_paid_fallback=True), "PUT")
            self.api(uid, "tasks/submit", dict(id=uid, prompt="hello", provider="workers_ai"))
            task = self.api("owner", "nodes/cpu/claim", {}, token=worker)["task"]
            self.assertEqual(task["owner_user_id"], uid)
            leases[uid] = task["lease_id"]
            env = self.api("owner", "nodes/secrets", dict(lease_id=leases[uid], owner_user_id="owner"),
                           token=worker)["env"]
            self.assertEqual(env, {"MY_KEY": "alice-credential"} if uid == "alice" else {})
            self.assertEqual("MY_KEY" in task.get("prompt_snippet", ""), uid == "alice")
        for uid in ("alice", "bob", "owner"):
            leases_seen = self.api(uid, "state")["nodes"][0]["active_leases"]
            self.assertEqual([lease["task_id"] for lease in leases_seen], [] if uid == "owner" else [uid])
        with self.assertRaises(Denied):
            self.api("owner", "nodes/secrets", dict(lease_id=leases["bob"], task_id="alice"), token=worker)
        payload = dict(model="@cf/test", messages=[dict(role="user", content="hello")])
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "ok"}}]}) as send:
            with self.assertRaises(Denied):
                self.api("owner", "nodes/workers-ai", payload, token=worker)
            self.assertEqual(self.api("owner", "nodes/workers-ai", dict(payload, lease_id=leases["bob"]),
                                      token=worker)[0], 503)
            self.api("owner", "nodes/workers-ai", dict(payload, lease_id=leases["alice"]), token=worker)
            send.assert_called_once()
            self.assertEqual(send.call_args.args[1], "alice-cloud")

    def test_vault_remote_and_onepassword(self):
        login = dict(kind="login", label="Site", domains=["example.org"], username="alice", password="private")
        item = self.api("alice", "secrets", login)["secret"]["id"]
        op = "connectors/1password"
        self.api("alice", op + "/configure", dict(mode="mock", vaults=[dict(id="v", name="Work")]))
        session = self.api("alice", "remote-sessions", {})["session"]["id"]
        for uid in ("owner", "bob"):
            self.assertFalse(self.api(uid, "secrets")["secrets"])
            self.assertFalse(self.api(uid, "secrets/match?domain=example.org")["matches"])
            with self.assertRaises(ValueError):
                self.api(uid, "secrets/" + item, method="DELETE")
            self.assertFalse(self.api(uid, op + "/status")["configured"])
            self.api(uid, op, method="DELETE")
            self.assertFalse(self.api(uid, "remote-sessions")["sessions"])
            for method in ("GET", "PATCH", "DELETE"):
                self.assertEqual(self.api(uid, "remote-sessions/" + session, {}, method)[0], 404)
            other = self.api(uid, "remote-sessions", {})["session"]["id"]
            with self.assertRaises(ValueError):
                self.api(uid, f"remote-sessions/{other}/fill-credential",
                         dict(provider="core_secrets", item_id=item, fields=["password"]))
        self.assertTrue(self.api("alice", op + "/status")["configured"])
        self.assertEqual(self.api("alice", "secrets")["secrets"][0]["id"], item)
        self.assertEqual(self.api("alice", "remote-sessions/" + session)["session"]["id"], session)

    def test_configuration_voice_and_preferences(self):
        email = "notifications/email/preferences"
        for uid in ("owner", "alice"):
            cfg = dict(providers={uid: dict(type="codex", model=uid + "-model")})
            self.api(uid, "config", cfg, "PUT")
            self.api(uid, "voice-models", dict(default_model="gemini-live"), "PUT")
            self.api(uid, "preferences", dict(locale="es"))
            self.api(uid, email, dict(activity=False), "PUT")
        self.assertEqual(self.api("bob", "config")["config"], DEFAULT)
        self.assertEqual(self.api("bob", "voice-models"), voice.resolve())
        self.assertEqual(self.api("bob", "preferences")["preferred_language"], "en")
        self.assertTrue(self.api("bob", email)["activity"])
        self.assertFalse(self.api("alice", email)["activity"])
        self.assertEqual(self.api("alice", "preferences")["preferred_language"], "es")
        self.assertEqual(self.api("alice", "voice-models")["default_model"], "gemini-live")
        self.assertEqual(list(self.api("owner", "config")["config"]["providers"]), ["owner"])
        with self.assertRaises(ValueError):
            self.api("bob", "tasks/submit", dict(prompt="test", provider="alice"))
        self.api("alice", "tasks/submit", dict(prompt="test", provider="alice"))
        project = dict(id="sample", name="Sample", repos=["blastoinc/core"], provider="alice")
        with self.assertRaises(ValueError):
            self.api("bob", "projects", project)
        self.api("alice", "projects", project)
        with self.assertRaises(ValueError):
            self.api("bob", "projects/sample", {"provider": "alice"}, "PUT")

    def test_theme_preference(self):
        self.assertEqual(self.api("alice", "profile/theme"), {"theme_preference": "system"})
        for bad in ("sepia", "Dark", "", None, True, ["dark"]):
            for path in ("profile/theme", "preferences"):
                self.assertEqual(self.api("alice", path, {"theme_preference": bad}, "POST")[0], 400)
        self.assertEqual(self.api("alice", "profile/theme", {"theme": "dark"}, "PUT")[0], 400)
        self.api("alice", "preferences", {"preferred_language": "es"})
        for method, theme in (("PUT", "dark"), ("PATCH", "light"), ("POST", "dark")):
            status, saved, _ = self.api("alice", "profile/theme", {"theme_preference": theme}, method)
            self.assertEqual((status, saved), (200, {"theme_preference": theme}))
        # Language and theme are saved separately.
        self.assertEqual(self.api("alice", "preferences"), {"preferred_language": "es", "theme_preference": "dark"})
        _, saved, cookie = self.api("alice", "preferences", {"theme_preference": "light"})
        self.assertEqual(saved, {"preferred_language": "es", "theme_preference": "light"})
        self.assertIn("blasto_theme_preference=light", cookie)
        self.api("alice", "preferences", {"preferred_language": "en"})
        self.assertEqual(self.api("alice", "profile/theme"), {"theme_preference": "light"})
        for uid in ("bob", "owner"):
            self.assertEqual(self.api(uid, "profile/theme"), {"theme_preference": "system"})

    def test_chat_send_mode(self):
        self.assertEqual(self.api("alice", "profile/chat"), {"chat_send_mode": "queue"})
        self.api("alice", "profile/theme", {"theme_preference": "dark"}, "PUT")
        self.assertEqual(self.api("alice", "profile/chat", {"chat_send_mode": "steer"}, "PUT"), {"chat_send_mode": "steer"})
        for bad in ("Steer", "later", "", None, True, ["steer"]):
            self.assertEqual(self.api("alice", "profile/chat", {"chat_send_mode": bad}, "PUT")[0], 400)
        self.assertEqual(self.api("alice", "profile/chat", {}, "PUT")[0], 400)
        self.assertEqual(self.api("alice", "profile/chat", {"chat_send_mode": "queue"}, "POST")[0], 405)
        self.assertEqual(self.api("alice", "profile/chat"), {"chat_send_mode": "steer"})
        self.assertEqual(self.api("alice", "profile/theme"), {"theme_preference": "dark"})
        for uid in ("bob", "owner"):
            self.assertEqual(self.api(uid, "profile/chat"), {"chat_send_mode": "queue"})

    def test_theme_cookie(self):
        common = "blasto_theme_preference=dark; Path=/; Max-Age=31536000; SameSite=Lax"
        for base, extra in (("https://core.blasto.dev", "; Domain=.blasto.dev; Secure"), ("https://blasto.dev", "; Domain=.blasto.dev; Secure"),
                            ("https://notblasto.dev", "; Secure"), ("http://127.0.0.1:8787", "")):
            self.assertEqual(theme_cookie("dark", base), common + extra)

    def test_get_redaction_is_private(self):
        self.api("alice", "connections", dict(name="PRIVATE_KEY", value="shared-phrase"))
        for uid in ("alice", "bob"):
            self.api(uid, "tasks/submit", dict(id=uid, prompt="shared-phrase"))
        self.assertEqual(self.api("bob", "jobs/bob")["prompt"], "shared-phrase")
        self.assertNotIn("shared-phrase", self.api("alice", "jobs/alice")["prompt"])

    def test_jobs_and_grants(self):
        self.api("alice", "tasks/submit", dict(id="private", prompt="private text"))
        for uid in ("bob", "owner"):
            self.assertEqual(self.api(uid, "state")["jobs"], [])
            self.assertEqual(self.api(uid, "jobs/private")[0], 404)
            for action in ("stop", "delete", "append"):
                self.assertEqual(self.api(uid, "jobs/private/" + action, {"text": "change"})[0], 404)
        self.assertEqual(self.api("alice", "jobs/private")["owner_user_id"], "alice")
        self.api("alice", "projects/default/shares", dict(user_id="bob", role="editor"))
        self.assertEqual(self.api("bob", "state")["jobs"][0]["task_id"], "private")
        self.api("bob", "jobs/private/pause", {})
        self.assertEqual(self.api("alice", "jobs/private")["status"], "paused")
        self.api("alice", "projects/default/shares/bob", method="DELETE")
        self.assertEqual(self.api("bob", "state")["jobs"], [])
        self.api("owner", "users/bob", {"projects": {"default": "viewer"}}, "PATCH")
        self.assertEqual(self.api("owner", "jobs/private", token=self.tokens["bob"])["status"], "paused")

    def test_browser_and_workspaces(self):
        manager = WorkspaceManager(self.root / "workspaces")
        sessions = BrowserSessions(self.root)
        made = sessions.for_user("alice").create({}, lambda *_: {"node_id": "cpu"})
        workspace_request(manager, "POST", "/api/workspaces", dict(workspace_id="work", owner_user_id="bob"), "alice")
        for uid in ("bob", "owner"):
            auth, header = self.identity(uid)
            current = self.fleet.authorize(auth, "", path="/api/workspaces", user_id=header)
            self.assertFalse(workspace_request(manager, "GET", "/api/workspaces", {}, current)[1]["workspaces"])
            for method, suffix in (("GET", ""), ("DELETE", ""), ("POST", "/exec"), ("POST", "/reset")):
                status, _ = workspace_request(manager, method, "/api/workspaces/work" + suffix,
                                              dict(command=["pwd"], owner_user_id="alice"), current)
                self.assertEqual(status, 404)
            path = "/api/browser/sessions"
            self.assertFalse(browser_api(self.fleet, sessions, "GET", path, {}, auth, "",
                                         user_id=header)[1]["sessions"])
            for method in ("GET", "DELETE"):
                status, _ = browser_api(self.fleet, sessions, method, path + "/" + made["id"], {}, auth, "",
                                        user_id=header)
                self.assertEqual(status, 404)
        self.assertEqual(manager.get("work", "alice").owner_user_id, "alice")
        with patch("blasto_node.workspaces.run") as run:
            manager.exec("work", ["pwd"], owner_user_id="alice")
            self.assertEqual(run.call_args.args[0][:2], ["docker", "run"])
        self.assertEqual(sessions.for_user("alice").get(made["id"]), made)


class ServiceIsolation(IsolationCases, unittest.TestCase):
    personal = False

    def test_stream_view_token_with_language_cookie(self):
        sessions = BrowserSessions(self.root)
        alice = sessions.for_user("alice")
        key = alice.create({}, lambda *_: {"node_id": "cpu"})["id"]
        token = alice.view_token(key)
        path = "/api/browser/sessions/" + key

        def view(suffix):
            return browser_api(self.fleet, sessions, "GET", path + suffix + "?view_token=" + token,
                               {}, "", "", cookies="blasto_language=es")

        status, frame = view("/stream")
        self.assertEqual(status, 200)
        self.assertEqual(frame["view_token"], token)
        with self.assertRaises(Denied):
            view("")

    def test_isolated_cli_home(self):
        script = ("import json, os; assert os.path.isdir(os.environ['HOME']); "
                  "print(json.dumps([os.environ[k] for k in "
                  "('HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME')]))")
        provider = CommandProvider(ProviderConfig("cli", command=[sys.executable, "-c", script, "{prompt}"]))
        secrets = TaskSecrets({})
        secrets.isolated = True
        with patch.dict(os.environ, HOME=str(self.root)):
            result = provider.with_secrets(secrets).run("hello", self.root)
        self.assertTrue(result.ok, result.error)
        home, *dirs = map(Path, json.loads(result.stdout))
        self.assertNotEqual(home, self.root)
        self.assertFalse(home.is_relative_to(Path(tempfile.gettempdir()).resolve()))
        self.assertTrue(all(d.is_relative_to(home) for d in dirs))
        self.assertFalse(home.exists())

    def test_tenant_runner_keeps_worker_limits_and_proxies_workers_ai(self):
        self.api("alice", "workers-ai/connect", dict(account_id="alice", token="alice-cloud"))
        cfg = dict(providers={"workers_ai": {"model": "@cf/test"}, "codex": {}}, allow_paid_fallback=True)
        self.api("alice", "config", cfg, "PUT")
        self.api("alice", "tasks/submit", dict(id="chat", prompt="hello", provider="workers_ai"))
        token = self.api("owner", "nodes/tokens", {})["token"]
        local = self.root / "worker.json"
        local.write_text(json.dumps(dict(repo=str(self.root), provider_metrics={"codex": {"quota_remaining_pct": 5}})))
        worker = Worker(Namespace(control_plane="https://core.blasto.dev", node_id="cpu", token=token,
                                  labels="", local_config=str(local), auto_pr=False))
        worker.api = lambda path, data=None, **kw: self.api("owner", path, data, token=token)
        with patch.dict(os.environ, FOREMAN_PROVIDERS="workers_ai"), \
                patch("blasto_node.providers.base.CodingProvider.check_available", return_value=True):
            worker.reload()
        self.addCleanup(worker.pool.shutdown)
        job = worker.api("nodes/cpu/claim", {})["task"]
        runner = worker.job_runner(job)
        self.assertFalse(runner.router._gate(runner.config.providers["codex"], None))
        self.assertTrue(runner.router._gate(runner.config.providers["workers_ai"], None))
        self.assertIs(runner.router.quota, worker.quota)
        secrets = TaskSecrets({})
        secrets.isolated = True
        secrets.lease_id = job["lease_id"]
        provider = runner.providers["workers_ai"].with_secrets(secrets)
        self.assertTrue(provider.check_available())
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "ok"}}]}) as send:
            provider._request(dict(model="@cf/test", messages=[dict(role="user", content="hello")]), 15, None)
            self.assertEqual(send.call_args.args[1], "alice-cloud")

    def test_user_id_validation(self):
        for invalid in ("../other", "a..b", "a/b", "a\\b", "a\x00b", "a\nb", "a\x7fb", " ", 1, "x" * 129):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.api(invalid, "connections")
        with self.assertRaises(ValueError):
            validate_user_id("")
        self.assertEqual(validate_user_id("x" * 128), "x" * 128)

    def test_session_ignores_delegation(self):
        from blasto_node.auth import sign_session

        state = self.fleet.peek()
        state["owner"] = {"username": "owner", "key": "ab" * 32}
        (self.root / "fleet.json").write_text(json.dumps(state))
        cookie = "foreman=" + sign_session(state["owner"])
        self.api("alice", "preferences", {"locale": "es"})
        result = self.fleet.handle("GET", "/api/preferences", {}, "", "", cookies=cookie, user_id="alice")
        self.assertEqual(result["preferred_language"], "en")

    def test_legacy_data(self):
        store = SecretStore(self.root)
        store.create(dict(name="OLD_KEY", value="legacy-value"))
        del store._items[0]["owner_user_id"]
        store._save()
        self.api("owner", "tasks/submit", dict(id="legacy", prompt="old"))
        state = self.fleet.peek()
        del state["queues"]["default"]["legacy"]["owner_user_id"]
        state["preferred_language"] = "es"
        (self.root / "fleet.json").write_text(json.dumps(state))
        manager = WorkspaceManager(self.root / "workspaces")
        manager.create(workspace_id="legacy")
        records = json.loads(manager.metadata.read_text())
        del records[0]["owner_user_id"]
        manager.metadata.write_text(json.dumps(records))
        manager = WorkspaceManager(manager.root)
        self.assertEqual(len(manager.list()), 1)
        self.assertEqual(SecretStore(self.root).resolve()["OLD_KEY"], "legacy-value")
        self.assertEqual(self.api("owner", "jobs/legacy")["prompt"], "old")
        self.assertEqual(self.api("owner", "preferences")["preferred_language"], "es")
        for uid in ("alice", "bob"):
            self.assertFalse(manager.list(owner_user_id=uid))
            self.assertFalse(self.api(uid, "connections")["connections"])
            self.assertEqual(self.api(uid, "jobs/legacy")[0], 404)
            self.assertEqual(self.api(uid, "preferences")["preferred_language"], "en")


class TokenIsolation(IsolationCases, unittest.TestCase):
    personal = True

    def test_http_header_cannot_override_token(self):
        from test_ui import serve
        from blasto_node.models import QueueConfig
        from blasto_node.runner import QueueRunner
        from blasto_node.ui import server

        runner = QueueRunner(QueueConfig.from_dict(DEFAULT))
        runner.state.root = self.root
        url = serve(self, server(runner, port=0)) + "/api/preferences"
        self.api("owner", "preferences", {"locale": "es"}, token=self.tokens["alice"])
        for token, expected in (("service-test", "es"), (self.tokens["bob"], "en")):
            req = Request(url, headers={"Authorization": "Bearer " + token, "X-Blasto-User-Id": "alice"})
            with urlopen(req, timeout=5) as result:
                self.assertEqual(json.load(result)["preferred_language"], expected)
        for uid in ("../other", "", "x" * 129):
            req = Request(url, headers={"Authorization": "Bearer service-test", "X-Blasto-User-Id": uid})
            with self.assertRaises(HTTPError) as error:
                urlopen(req, timeout=5)
            self.assertEqual(error.exception.code, 400)
            error.exception.close()
