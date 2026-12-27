"""Going back to before a merged pull request, against a small GitHub."""
import json
import unittest
from io import BytesIO
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, unquote, urlsplit

from blasto_node import access, restore
from blasto_node.restore import Restorer
import test_connector_rules

ROOT = "https://api.github.com/repos/demo/app/"


class Conflict(Exception):
    pass


def merged(number, sha, owns, commits=1):
    return {"number": number, "commits": commits, "merged": True, "merged_at": "2026-01-01", "state": "closed", "merge_commit_sha": sha,
            "owns": owns, "head": {"ref": f"blasto/t{number}"}, "base": {"ref": "main"}}


class Forge:
    def __init__(self, refuse=()):
        self.refuse, self.writes = list(refuse), []
        self.trees = {"c0": "empty", "w1": "one", "c1": "one", "c2": "two"}
        self.parents = {"c0": [], "w1": ["c0"], "c1": ["c0", "w1"], "c2": ["c1"]}
        self.refs = {"main": "c2"}
        self.pulls = {1: merged(1, "c1", ["w1", "c1"]), 2: merged(2, "c2", ["c2"], 3)}

    def commit(self, sha):
        return {"sha": sha, "tree": {"sha": self.trees[sha]}, "parents": [{"sha": row} for row in self.parents[sha]]}

    def later(self, start, end):
        steps = 0
        while end:
            if end == start:
                return steps
            steps, end = steps + 1, (self.parents[end] or [None])[0]
        return None

    def refused(self, code):
        return HTTPError("https://api.github.com", code, "no", {}, BytesIO(b"{}"))

    def __call__(self, url, token, data=None, method=None):
        assert url.startswith(ROOT) and token == "gh-token"
        parts = urlsplit(url)
        path = unquote(parts.path.removeprefix("/repos/demo/app/"))
        if data is not None:
            self.writes.append(f"{method} {path}")
        kind, _, rest = path.partition("/")
        if path == "git/commits":
            sha = f"abc{len(self.trees):037d}"
            self.trees[sha], self.parents[sha] = data["tree"], data["parents"]
            return self.commit(sha)
        if path == "git/refs":
            name = data["ref"].removeprefix("refs/heads/")
            if name in self.refs:
                raise self.refused(422)
            self.refs[name] = data["sha"]
            return {}
        if path.startswith("git/commits/"):
            return self.commit(rest.partition("/")[2])
        if path.startswith("git/ref/heads/"):
            return {"object": {"sha": self.refs[path.removeprefix("git/ref/heads/")]}}
        if kind == "commits":
            return [row for row in self.pulls.values() if rest.partition("/")[0] in row["owns"]]
        if kind == "compare":
            later = self.later(*rest.split("..."))
            return {"status": "diverged" if later is None else "ahead" if later else "identical", "ahead_by": later or 0}
        if rest.endswith("/merge"):
            if self.refuse and (code := self.refuse.pop(0)):
                raise self.refused(code)
            pull, sha = self.pulls[int(rest.partition("/")[0])], "f" * 39 + rest[0]
            self.trees[sha], self.parents[sha] = self.trees[data["sha"]], [self.refs["main"], data["sha"]]
            self.refs["main"] = sha
            pull.update(merged=True, merged_at="2026-01-01", merge_commit_sha=sha, state="closed", owns=[data["sha"], sha])
            return {"merged": True, "sha": sha}
        if data:
            number = max(self.pulls) + 1
            self.pulls[number] = {"number": number, "commits": 1, "merged": False, "state": "open", "owns": [self.refs[data["head"]]],
                                  "head": {"ref": data["head"]}, "base": {"ref": data["base"]},
                                  "html_url": f"https://github.com/demo/app/pull/{number}"}
            return self.pulls[number]
        if rest:
            return self.pulls[int(rest)]
        head = parse_qs(parts.query)["head"][0]
        return [row for row in self.pulls.values() if row["state"] == "open" and "demo:" + row["head"]["ref"] == head]


class RestoreTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("blasto_node.restore.time.sleep"))

    def work(self, forge, number):
        return Restorer("demo/app", number, "gh-token", forge, Conflict, "Go back")

    def test_rules_match_the_worker(self):
        replay = test_connector_rules.ConnectorRuleTests().replay
        replay("restoreState", lambda e: restore.restore_state(**e))
        replay("restoreAllowed", lambda e: restore.restore_allowed(e["state"], e.get("seen"), e["head"]))
        replay("restoreBranchName", restore.restore_branch_name)
        replay("restoreNext", lambda e: restore.restore_next(**e))
        self.assertEqual(restore.restore_branch(12, "abcdef1234567890"), "blasto/restore-12-abcdef1")

    def test_undo_and_bring_back(self):
        forge = Forge()
        self.assertEqual(self.work(forge, 1).look()["view"], {"state": "kept", "later": 1, "sha": "c2", "by": None})
        for seen in ("old", None):
            with self.assertRaises(Conflict):
                self.work(forge, 1).restore(seen)
        self.assertEqual(forge.writes, [])
        self.assertEqual(self.work(forge, 1).restore("c2"),
                         {"restored": True, "number": 3, "url": "https://github.com/demo/app/pull/3"})
        self.assertEqual((forge.trees[forge.refs["main"]], forge.parents[forge.refs["main"]][0]), ("empty", "c2"))
        # Real versions are hexadecimal, so the branch of the restore is recognized.
        forge.pulls[3]["head"]["ref"] = "blasto/restore-1-abcdef1"
        view = self.work(forge, 1).look()["view"]
        self.assertEqual((view["state"], view["by"]), ("undone", 3))
        self.assertTrue(self.work(forge, view["by"]).restore(view["sha"])["restored"])
        self.assertEqual(forge.trees[forge.refs["main"]], "two")

    def test_waits_stays_open_and_continues(self):
        self.assertTrue(self.work(Forge([405]), 2).restore("c2")["restored"])
        self.assertFalse(self.work(Forge([405, 405, 405]), 2).restore("c2")["restored"])
        forge = Forge([403])
        self.assertFalse(self.work(forge, 2).restore("c2")["restored"])
        self.assertTrue(self.work(forge, 2).restore("c2")["restored"])
        self.assertEqual(len(forge.pulls), 3)
        forge = Forge()
        forge.refs["blasto/restore-2-c2"] = "c1"
        with self.assertRaises(Conflict):
            self.work(forge, 2).restore("c2")

    def test_nothing_to_go_back_to(self):
        forge = Forge()
        forge.trees["c3"], forge.parents["c3"], forge.refs["main"] = "three", ["c2"], "c3"
        forge.pulls[2] = merged(2, "c3", ["c2", "c3"], 2)
        forge.pulls[4] = merged(4, None, []) | {"merged": False}
        for number in (2, 4):
            self.assertEqual(self.work(forge, number).look()["view"]["state"], "none")

    def test_permissions(self):
        for method, needed in (("GET", ("tasks:read", "project:read")), ("POST", ("tasks:write", "project:approve"))):
            self.assertEqual(access._needs(method, "/api/github/restore", "demo"), ("demo", needed))


if __name__ == "__main__":
    unittest.main()
