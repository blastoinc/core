import json
import os
import unittest
from unittest.mock import patch

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import rbac
from blasto_node.ui import HTML, server


def person(key, core="member", **fields):
    return {"id": key, "email": None, "username": key, "display_name": None, "core_role": core, "vibe_role": "none",
            "projects": {}, "active": True, "created_at": None, "updated_at": None, "mfa": [], **fields}


class PermissionTests(unittest.TestCase):
    def test_roles(self):
        member = person("m", projects={"web": "contributor"})
        for user, permission, project, expected in (
            (person("o", "owner"), "mfa:policy", None, True),
            (person("o", "owner"), "vibe:admin", None, True),
            (person("a", "admin"), "users:manage", None, True),
            (person("a", "admin"), "mfa:policy", None, False),
            (person("a", "admin"), "project:manage", "any", True),
            (member, "tasks:write", None, True),
            (member, "connections:manage", None, True),
            (member, "settings:write", None, False),
            (member, "project:write", "web", True),
            (member, "project:approve", "web", False),
            (member, "project:read", "other", False),
            (member, "project:read", None, False),
            (person("v", "viewer"), "connections:manage", None, False),
            (person("v", "viewer", vibe_role="developer"), "vibe:code", None, True),
            (person("v", "viewer", vibe_role="developer"), "vibe:admin", None, False),
            (person("x", "owner", active=False), "tasks:read", None, False),
            (None, "tasks:read", None, False),
        ):
            with self.subTest(user=user and user["id"], permission=permission, project=project):
                self.assertEqual(rbac.has_permission(user, permission, project), expected)
        with self.assertRaises(ValueError):
            rbac.has_permission(member, "unknown")
        with self.assertRaises(rbac.Refused) as caught:
            rbac.require_permission(member, "users:manage")
        self.assertEqual((caught.exception.code, caught.exception.body["permission"]), (403, "users:manage"))

    def test_last_owner(self):
        users = {"a": person("a", "owner"), "b": person("b", "owner", active=False)}
        for change in ({"core_role": "admin"}, {"active": False}):
            with self.assertRaises(rbac.Refused) as caught:
                rbac.save_user(users, "a", change, {}, "now")
            self.assertEqual(caught.exception.code, 409)
        with self.assertRaises(rbac.Refused):
            rbac.delete_user(users, "a")
        rbac.save_user(users, "b", {"active": True}, {}, "now")
        rbac.delete_user(users, "a")
        self.assertEqual(list(users), ["b"])


class UserApiTests(RepoTestCase):
    api, node, rejected = (getattr(test_fleet.FleetTests, n) for n in ("api", "node", "rejected"))

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))
        self.api("projects", {"id": "demo", "name": "Demo", "repos": ["org/api"]})

    def user(self, name, **fields):
        """Create a user and return their API token."""
        self.api("users", {"id": name, "username": name, **fields})
        return self.api(f"users/{name}/token", {})["token"]

    def test_node_selection_and_claim(self):
        sam = self.user("sam", projects={"demo": "contributor"}, node_access=["two"])
        one, two = self.node("one"), self.node("two")
        self.assertEqual([n["node_id"] for n in self.api("nodes", token=sam)["nodes"]], ["two"])
        self.api("tasks/submit?project=demo", {"id": "T", "spec": "x"}, sam)
        self.assertFalse(self.api("nodes/one/claim", {}, one).get("task"))
        self.api("users/sam", {"node_access": "none"}, method="PATCH")
        self.assertEqual(self.api("state?project=demo", token=sam)["nodes"], [])
        self.assertFalse(self.api("nodes/two/claim", {}, two).get("task"))
        self.api("users/sam", {"node_access": "all"}, method="PATCH")
        self.assertTrue(self.api("nodes/two/claim", {}, two).get("task"))
        self.rejected(400, "users/sam", {"node_access": []}, method="PATCH")

    def test_shared_connection(self):
        sam, pat = self.user("sam"), self.user("pat")
        key = self.api("connectors/accounts", dict(provider="github", credentials={"token": "private-sample"}))["account"]["id"]
        grant = dict(account_id=key, user_id="sam", action="read", scope="test/example")
        self.rejected(403, "connectors/shares", grant, sam)
        self.rejected(403, "connectors/shares", grant | {"action": "merge"})
        self.rejected(403, "connectors/shares", grant | {"scope": "test/.."})
        saved = self.api("connectors/shares", grant)["grant"]
        shared = "connectors/shared"
        self.assertEqual(self.api(shared, token=pat)["grants"], [])
        self.assertEqual(self.api(shared, token=sam)["grants"], [saved])
        body = dict(id=saved["id"], action="pull", scope="evil/example", input={"path": "README.md"})
        self.rejected(403, shared, body, pat)
        with patch("blasto_node.connectors.request", return_value={"name": "README.md", "download_url": "hidden"}) as send:
            self.assertEqual(self.api(shared, body, sam)["result"], {"name": "README.md"})
            self.assertEqual(send.call_args.args[:2], ("GET", "https://api.github.com/repos/test/example/contents/README.md"))
            self.api("connectors/shares", {"revoke": saved["id"]})
            self.rejected(403, shared, body, sam)
            send.assert_called_once()
        log = self.api("connectors/shares")["history"]
        self.assertEqual([e["event"] for e in log], ["grant", "request", "completed", "revoke"])
        self.assertNotIn("private-sample", str(log))

    def test_custom_grant_uses_owner_operation_and_expires_on_edit(self):
        sam = self.user("sam")
        custom = self.api("connectors/custom", dict(type="rest", url="https://example.org",
            credentials={"token": "private-sample"}, actions={"list": dict(method="GET", path="/items")}))
        key = custom["connector"]["id"]
        grant = self.api("connectors/shares", dict(account_id=key, user_id="sam", action="request", scope="list"))["grant"]
        request = dict(id=grant["id"], input={"action": "other"})
        with patch("blasto_node.connectors.request", return_value={"name": "ok", "token": "private-sample"}) as send:
            result = self.api("connectors/shared", request, sam)
            self.assertNotIn("private-sample", str(result))
            self.assertEqual(send.call_args.args[:2], ("GET", "https://example.org/items"))
            self.api("connectors/custom/" + key, {"url": "https://example.net"}, method="PATCH")
            self.assertEqual(self.api("connectors/shared", token=sam)["grants"], [])
            self.rejected(403, "connectors/shared", request, sam)
            send.assert_called_once()

    def test_github_branch_and_pull_are_independent(self):
        sam = self.user("sam")
        key = self.api("connections", dict(provider="github", account_label="Work", token="private-sample"))["id"]
        grant = dict(account_id="saved-" + key, user_id="sam", scope="org/project")
        with patch("blasto_node.connectors.request", return_value={"number": 7}) as send:
            for op, route in (("branch", "git/refs"), ("pull", "pulls")):
                saved = self.api("connectors/shares", grant | {"action": op})["grant"]
                self.api("connectors/shared", dict(id=saved["id"], input=dict(
                    branch="topic", sha="a" * 40, title="Proposed changes", base="main")), sam)
                self.assertEqual(send.call_args.args[:2], ("POST", "https://api.github.com/repos/org/project/" + route))
            self.assertNotIn("private-sample", str(self.api("connectors/shared", token=sam)))
            self.assertEqual(self.api("connectors/accounts")["accounts"], [])

    def test_crud(self):
        [owner] = self.api("users")["users"]
        self.assertEqual((owner["id"], owner["core_role"], owner["active"]), ("owner", "owner", True))
        self.assertEqual({app: owner["apps"][app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        user = self.api("users", {"email": "sam@example.org", "projects": {"demo": "viewer"}})
        self.assertEqual((user["core_role"], user["vibe_role"], user["mfa_methods"]), ("member", "developer", []))
        path = "users/" + user["id"]
        changed = self.api(path, {"display_name": "Sam", "vibe_role": "developer"}, method="PATCH")
        self.assertEqual(changed["email"], "sam@example.org")
        self.assertEqual(self.api(path, changed | {"core_role": "viewer"}, method="PUT")["core_role"], "viewer")
        self.assertEqual(self.api(path)["display_name"], "Sam")
        self.rejected(409, "users", {"email": "SAM@example.org"})
        for bad in ({}, {"email": "nope"}, {"username": "x", "core_role": "king"}, {"username": "x", "extra": 1},
                    {"username": "x", "projects": {"missing": "viewer"}}, {"id": "../x", "username": "x"}):
            with self.subTest(bad=bad):
                self.rejected(400, "users", bad)
        self.api(path, method="DELETE")
        self.rejected(404, path)
        self.assertEqual(len(self.api("users")["users"]), 1)

    def test_new_users_can_use_vibe(self):
        def role(name, token="offline-test", **fields):
            user = self.api("users", {"id": name, "username": name, **fields}, token)
            self.assertEqual(user["apps"]["vibe"]["role"], user["vibe_role"])
            return user["vibe_role"]

        self.assertEqual(role("sam"), "developer")
        for permission, allowed in (("vibe:code", True), ("vibe:admin", False)):
            found = self.api("rbac/check", {"user_id": "sam", "app": "vibe", "permission": permission})
            self.assertEqual(found["allowed"], allowed)
        self.assertEqual(role("ada", core_role="admin"), "developer")
        self.assertEqual(role("vic", core_role="viewer"), "none")
        self.assertEqual(role("val", apps={"core": {"role": "viewer"}}), "none")
        self.assertEqual(role("nia", core_role="none"), "none")
        # The request's own choice wins, and a later change does not bring the default back.
        self.assertEqual(role("kim", vibe_role="none"), "none")
        self.assertEqual(role("pat", apps={"vibe": {"role": "viewer"}}), "viewer")
        self.assertEqual(self.api("users/kim", {"display_name": "Kim"}, method="PATCH")["vibe_role"], "none")
        self.assertEqual(role("one", self.api("users/ada/token", {})["token"]), "developer")

    def test_new_user_defaults(self):
        self.assertEqual(self.api("rbac/defaults"), {"projects": {}, "sso_role": "viewer"})
        self.api("projects", {"id": "site", "name": "Site", "repos": ["org/site"]})
        saved = {"projects": {"default": "contributor", "site": "viewer"}, "sso_role": "viewer"}
        self.assertEqual(self.api("rbac/defaults", {"projects": saved["projects"]}, method="PUT"), saved)
        self.assertEqual(self.api("rbac/defaults", {"sso_role": "member"}, method="PUT"), {**saved, "sso_role": "member"})
        for bad in ({"sso_role": "admin"}, {"sso_role": "owner"}, {"projects": {"missing": "viewer"}},
                    {"projects": {"site": "king"}}, {"projects": []}, {"core_role": "member"}):
            with self.subTest(bad=bad):
                self.rejected(400, "rbac/defaults", bad, method="PUT")

        def projects(name, **fields):
            return self.api("users", {"id": name, "username": name, **fields})["projects"]

        self.assertEqual(projects("sam"), saved["projects"])
        self.assertEqual(projects("vic", core_role="viewer"), saved["projects"])
        # The request's own choice wins, and someone without a role in Core gets no project.
        self.assertEqual(projects("kim", projects={}), {})
        self.assertEqual(projects("nia", core_role="none"), {})
        self.api("users/kim", {"display_name": "Kim"}, method="PATCH")
        self.assertEqual(self.api("users/kim")["projects"], {})
        # Whoever manages users sees the defaults. Only an owner changes them.
        projects("ada", core_role="admin")
        ada, sam = (self.api(f"users/{name}/token", {})["token"] for name in ("ada", "sam"))
        self.assertEqual(self.api("rbac/defaults", token=ada)["sso_role"], "member")
        self.rejected(403, "rbac/defaults", {"sso_role": "viewer"}, ada, "PUT")
        self.rejected(403, "rbac/defaults", None, sam)

    def test_defaults_skip_deleted_projects(self):
        saved = {"projects": {"default": "viewer", "gone": "contributor"}, "sso_role": "member"}
        self.assertEqual(rbac.new_user_defaults(saved, {"default": {}}), {"projects": {"default": "viewer"}, "sso_role": "member"})

    def test_owner_guard(self):
        self.rejected(409, "users/owner", None, "offline-test", "DELETE")
        for change in ({"core_role": "member"}, {"active": False}):
            self.rejected(409, "users/owner", change, "offline-test", "PATCH")
        self.assertEqual(self.api("users/owner", {"display_name": "Boss"}, method="PATCH")["display_name"], "Boss")
        self.assertEqual(self.api("users/owner")["core_role"], "owner")

    def test_demoting_a_secondary_owner_revokes_derived_apps(self):
        self.api("users", {"id": "pat", "username": "pat", "core_role": "owner"})
        owner = self.api("users/pat")
        self.assertEqual({app: owner["apps"][app]["role"] for app in rbac.OWNER_APP_ROLES}, rbac.OWNER_APP_ROLES)
        demoted = self.api("users/pat", {"core_role": "viewer"}, method="PATCH")
        self.assertEqual(demoted["core_role"], "viewer")
        for app in ("admin", "command_center", "bots"):
            self.assertNotIn(app, demoted["apps"])
            self.assertFalse(self.api("rbac/check", {"user_id": "pat", "app": app,
                                                    "permission": rbac.APP_ROLES[app][rbac.OWNER_APP_ROLES[app]][0]})["allowed"])
        self.api("users", {"id": "kim", "username": "kim", "core_role": "owner"})
        self.api("users/kim", {"apps": {"admin": {"role": "admin"}, "bots": {"role": "admin"}}}, method="PATCH")
        kept = self.api("users/kim", {"core_role": "viewer"}, method="PATCH")
        self.assertEqual((kept["apps"]["admin"]["role"], kept["apps"]["bots"]["role"]), ("admin", "admin"))
        self.assertNotIn("command_center", kept["apps"])

    def test_member_is_limited_to_their_projects(self):
        token = self.user("sam", projects={"demo": "contributor"})
        self.api("state?project=demo", token=token)
        self.rejected(403, "state", None, token)
        self.assertEqual([p["id"] for p in self.api("projects?project=demo", token=token)["projects"]], ["demo"])
        self.api("tasks/submit?project=demo", {"id": "T", "spec": "x"}, token)
        self.rejected(403, "tasks/submit", {"spec": "x"}, token)
        self.rejected(403, "tasks/submit", {"spec": "x", "project": "default"}, token)
        self.api("config", token=token)
        self.api("connections/context?project=demo", token=token)
        config = self.api("config")["config"]
        for path, data, method in (
            ("config", config, "PUT"), ("voice-models", {}, "PUT"), ("connectors/shares", None, None),
            ("connectors/1password/status", None, None), ("secrets/match?domain=example.org", None, None), ("users", None, None),
            ("users/owner", None, None), ("users/sam", {"core_role": "owner"}, "PATCH"), ("users/sam/token", {}, None),
            ("nodes/tokens", {}, None), ("control", {"action": "pause"}, None), ("mfa/policy", {}, "PUT"),
            ("projects/demo?project=demo", {"name": "X"}, "PUT"), ("update", {}, None),
            ("review?project=demo", {"action": "approve", "items": []}, None), ("auth/token", {}, None),
        ):
            with self.subTest(path=path, method=method):
                self.rejected(403, path, data, token, method)
        self.assertEqual(self.api("users/sam", token=token)["id"], "sam")

    def test_member_manages_only_their_own_connections(self):
        sam, kim = self.user("sam"), self.user("kim")
        github = dict(provider="github", account_label="Mine", token="sam-sample")
        saved = self.api("connections", github, sam)["id"]
        self.api("connections", dict(provider="custom", name="DB_URL", value="sam-database"), sam)
        account = self.api("connectors/accounts", dict(provider="gitlab", credentials={"token": "sam-gitlab"}), sam)["account"]["id"]
        self.assertEqual(len(self.api("connections", token=sam)["connections"]), 2)
        self.assertEqual([a["id"] for a in self.api("connectors/accounts", token=sam)["accounts"]], [account])
        self.assertTrue(self.api("connectors/providers", token=sam)["providers"])
        for other in (kim, "offline-test"):  # Another member and the owner.
            with self.subTest(other=other == kim and "member" or "owner"):
                self.assertEqual(self.api("connections", token=other)["connections"], [])
                self.assertEqual(self.api("connectors/accounts", token=other)["accounts"], [])
                self.rejected(404, "connections/" + saved, None, other, "DELETE")
                self.rejected(400, "connectors/accounts/" + account, None, other, "DELETE")
        self.api("connections/" + saved, {"account_label": "Work"}, sam, "PATCH")
        self.api("connections/" + saved, token=sam, method="DELETE")
        self.api("connectors/accounts/" + account, token=sam, method="DELETE")
        self.assertEqual(self.api("connectors/accounts", token=sam)["accounts"], [])

    def test_viewer_cannot_write(self):
        token = self.user("vic", core_role="viewer", projects={"demo": "owner"})
        self.api("state?project=demo", token=token)
        self.rejected(403, "tasks/submit?project=demo", {"spec": "x"}, token)
        self.rejected(403, "config", None, token)
        for path in ("connections", "secrets", "connectors/accounts", "connectors/providers"):
            self.rejected(403, path, None, token)

    def test_admin_cannot_touch_owners(self):
        token = self.user("ada", core_role="admin")
        self.api("users", {"id": "new", "username": "new"}, token)
        self.api("state?project=demo", token=token)
        for path, data, method in (
            ("users", {"username": "x", "core_role": "owner"}, None), ("users/ada", {"core_role": "owner"}, "PATCH"),
            ("users/owner", {"display_name": "x"}, "PATCH"), ("mfa/policy", {"mode": "required"}, "PUT"),
        ):
            with self.subTest(path=path, data=data):
                self.rejected(403, path, data, token, method)

    def test_tokens(self):
        first = self.user("sam", core_role="admin")
        second = self.api("users/sam/token", {})["token"]
        self.rejected(401, "state", None, first)
        self.api("state", token=second)
        self.api("users/sam", {"active": False}, method="PATCH")
        self.rejected(401, "state", None, second)
        self.api("users/sam", {"active": True}, method="PATCH")
        self.api("users/sam/token", {"revoke": True})
        self.rejected(401, "state", None, second)
        third = self.api("users/sam/token", {})["token"]
        saved = json.loads((self.local.state.root / "fleet.json").read_text())["users"]["sam"]
        self.assertNotIn(third, json.dumps(saved))
        self.assertNotIn(saved["token"], json.dumps(self.api("users")))
        self.assertTrue(self.api("users/sam")["has_token"])

    def test_roles_and_check(self):
        token = self.user("sam", projects={"demo": "maintainer"})
        self.assertEqual(self.api("rbac/roles", token=token)["project"]["viewer"], ["project:read"])
        check = {"permission": "project:approve", "project": "demo"}
        self.assertTrue(self.api("rbac/check", check, token)["allowed"])
        self.assertFalse(self.api("rbac/check", check | {"project": "default"}, token)["allowed"])
        self.assertFalse(self.api("rbac/check", check | {"user_id": "nobody"})["allowed"])
        self.assertTrue(self.api("rbac/check", check | {"user_id": "sam"})["allowed"])
        self.rejected(403, "rbac/check", check | {"user_id": "owner"}, token)
        self.rejected(400, "rbac/check", {"permission": "unknown"})

    def test_dashboard(self):
        for item in ("Team &amp; Permissions", 'id="newUser"', 'id="userProjects"', "rbac/roles"):
            self.assertIn(item, HTML)


if __name__ == "__main__":
    unittest.main()
