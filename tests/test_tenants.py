import os
import tempfile
import unittest
from unittest.mock import patch

from blasto_node.fleet import Denied, Fleet
from blasto_node.tenants import route


class TenantTests(unittest.TestCase):
    def setUp(self):
        self.root = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="test"))

    def api(self, path, data=None, user="", method=None, auth="Bearer test"):
        return Fleet(self.root).handle(method or ("GET" if data is None else "POST"),
                                       "/api/" + path, data or {}, auth, "", user_id=user)

    def test_discovery_and_owner(self):
        info = self.api("capabilities", auth="")
        self.assertEqual(info["api_version"], "2026-12-22")
        for key in ("multi_tenant_workspaces", "project_sharing", "system_wide_bots", "shared_spaces",
                    "vibe_bot_activity"):
            self.assertIs(info["capabilities"][key], True)
        with self.assertRaises(Denied):
            self.api("tenants/me", user="alice", auth="")
        with patch.dict(os.environ, CORE_API_TOKEN="", GITHUB_CLIENT_ID=""):
            me = self.api("tenants/me", auth="")
            self.assertEqual(me["claims"]["sub"], "owner")
            self.assertEqual(me["capabilities"] | dict(setup_code_required=True), info["capabilities"])
            with self.assertRaises(Denied):
                self.api("tenants/provision", {"user_id": "alice"}, auth="")

    def test_isolation_and_provision(self):
        spaces = self.api("users/alice/workspaces")["workspaces"]
        self.assertEqual(spaces["bots"]["id"], "ws_bots_alice")
        self.assertEqual(spaces["vibe"]["id"], "ws_vibe_alice")
        self.assertNotEqual(spaces["bots"]["id"], self.api("users/Alice/workspaces")["workspaces"]["bots"]["id"])
        self.assertNotEqual(self.api("users/a%2Eb/workspaces")["workspaces"]["bots"]["id"],
                            self.api("users/a-b/workspaces")["workspaces"]["bots"]["id"])
        first = self.api("tenants/provision", dict(user_id="alice", email="A@example.org", display_name="A"))
        self.assertTrue(first["created"])
        again = self.api("tenants/provision", dict(user_id="alice"))
        self.assertFalse(again["created"])
        me = self.api("tenants/me", user="alice")
        self.assertEqual(me["user"], first["user"])
        self.assertEqual(me["workspaces"], spaces)
        self.assertEqual(me["claims"]["email"], "a@example.org")
        for service in spaces:
            self.assertEqual(me["claims"][service + "_workspace_id"], spaces[service]["id"])

    def test_shared_model_uses_the_readers_provider(self):
        project = dict(id="default", provider="chat", model="gpt-4o")
        state = dict(projects={"default": project}, project_shares={"default": {
            user: {"role": "viewer"} for user in ("alice", "bob")}},
            user_configs={"bob": {"providers": {"chat": {"type": "ollama"}}}})
        for user, model in (("alice", "gpt-6.3-astra"), ("bob", "gpt-4o")):
            result = route(state, "GET", "/api/projects/shared", {}, user)
            self.assertEqual(result["projects"], [dict(project, role="viewer", model=model)])
        self.assertEqual(project["model"], "gpt-4o")

    def test_shares(self):
        path = "projects/default/shares"
        for data in (dict(role="viewer"), dict(user_id="bob", role="owner")):
            with self.assertRaises(ValueError):
                self.api(path, data)
        self.api(path, dict(email="bob@example.org", role="viewer"))
        self.assertEqual(self.api("projects/shared", user="bob@example.org")["projects"], [])
        self.api("tenants/provision", dict(user_id="bob", email="Bob@example.org"))
        self.assertEqual(self.api(path)["shares"][0]["user_id"], "bob")
        self.api(path, dict(user_id="bob", role="editor"))
        self.assertEqual(len(self.api(path)["shares"]), 1)
        self.assertEqual(self.api("projects/shared", user="bob")["projects"][0]["role"], "editor")
        self.assertEqual(self.api("projects/shared", user="alice")["projects"], [])
        self.assertTrue(self.api(path + "/bob", method="DELETE")["deleted"])
        self.assertEqual(self.api("projects/shared", user="bob")["projects"], [])
