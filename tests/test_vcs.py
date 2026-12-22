import json
import os
import tempfile
import unittest
from unittest.mock import patch

from agent_foreman import vcs
from agent_foreman.fleet import Fleet


class VCSTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-token",
                                     ORIGIN_API_URL="https://origin.example/v1"))
        self.fleet = Fleet(self.enterContext(tempfile.TemporaryDirectory()))
        self.http = self.enterContext(patch("agent_foreman.vcs.urlopen"))
        self.response = self.http.return_value.__enter__.return_value
        self.response.read.return_value = b""
        for provider in vcs.PROVIDERS:
            self.api("connections", dict(provider=provider, token=provider + "-secret"))

    def api(self, path, data=None, method=None):
        return self.fleet.handle(method or ("GET" if data is None else "POST"), "/api/" + path,
                                 data or {}, "Bearer offline-token", "https://example.org")

    def req(self, verb, suffix):
        req = self.http.call_args.args[0]
        self.assertEqual(req.get_method(), verb)
        self.assertTrue(req.full_url.endswith(suffix), req.full_url)
        return json.loads(req.data) if req.data else None

    def test_detection_and_rejection(self):
        for url, provider in [
            ("https://github.com/blastoinc/core.git", "github"),
            ("git@bitbucket.org:blastoinc/core.git", "bitbucket"),
            ("origin://blastoinc/core", "origin"),
            ("https://origin.cursor.com/blastoinc/core", "origin"),
            ("https://origin.grok.com/blastoinc/core", "origin"),
        ]:
            self.assertEqual(vcs.repository(url), dict(provider=provider, repo="blastoinc/core"))
        for path in ("prs/0", "prs/3/merge", "actions/../cancel"):
            with self.assertRaises(ValueError):
                self.api("vcs/" + path + "?repo=blastoinc/core")
        with self.assertRaises(ValueError):
            self.api("vcs/prs", dict(repo="origin://blastoinc/core", provider="github"))
        self.http.assert_not_called()

    def test_provider_metadata(self):
        result = self.api("vcs/providers")
        self.assertEqual(tuple(result["providers"]), ("github", "bitbucket", "origin"))
        self.assertEqual(tuple(result["products"]), ("core", "vibe", "bots", "blasto"))
        self.assertEqual(result["api_version"], "2026-12")
        capabilities = result["capabilities"]
        self.assertEqual(capabilities["vcs_providers"], result["providers"])
        for feature in ("actions", "pulls", "reviews", "merge_management", "cross_product_bindings"):
            self.assertIs(capabilities[feature], True)

    def test_bindings_and_credentials(self):
        for product in vcs.PRODUCTS:
            for provider in vcs.PROVIDERS:
                binding = dict(product=product, provider=provider, repo="blastoinc/core")
                self.api("vcs/bindings", binding)
                self.assertEqual(self.api("vcs/bindings")[product]["provider"], provider)
                self.response.read.return_value = json.dumps({"body": provider + "-secret"}).encode()
                result = self.api("vcs/prs/1?product=" + product)
                req = self.http.call_args.args[0]
                self.assertEqual(req.get_header("Authorization"), "Bearer " + provider + "-secret")
                self.assertNotIn(provider + "-secret", str(result))
            self.api("vcs/bindings", {"product": product}, "DELETE")
        self.assertFalse(self.api("vcs/bindings"))

    def test_project_and_account_scope(self):
        self.api("projects", dict(id="team", name="Team", repos=["blastoinc/vibe"]))
        with self.assertRaises(ValueError):
            self.api("vcs/bindings?project=team", dict(product="vibe", repo="blastoinc/core"))
        self.api("vcs/bindings?project=team", dict(product="vibe", repo="origin://blastoinc/vibe"))
        self.assertFalse(self.api("vcs/bindings"))
        account = self.api("connections", dict(provider="origin", token="private-secret", projects=["default"]))
        with self.assertRaises(PermissionError):
            self.api("vcs/prs?project=team&product=vibe&account_id=" + account["id"])
        self.http.assert_not_called()

    def test_bitbucket(self):
        target = dict(repo="blastoinc/core", provider="bitbucket")
        self.api("vcs/prs", dict(target, title="Fix", head="fix", base="main"))
        self.assertEqual(self.req("POST", "/pullrequests")["source"]["branch"]["name"], "fix")
        self.api("vcs/prs/2/comments", dict(target, body="ok"))
        self.assertEqual(self.req("POST", "/comments"), {"content": {"raw": "ok"}})
        self.api("vcs/prs/2/reviews", dict(target, event="APPROVE"))
        self.req("POST", "/approve")
        self.api("vcs/actions/trigger", dict(target, ref="main", workflow="build"))
        self.assertEqual(self.req("POST", "/pipelines")["target"]["selector"]["pattern"], "build")
        self.api("vcs/actions/1/steps/%7Babc%7D/trigger", target)
        self.req("POST", "/pipelines/1/steps/%7Babc%7D/start")
        self.api("vcs/actions/%7Babc%7D/cancel", target)
        self.req("POST", "/pipelines/%7Babc%7D/stopPipeline")
        self.response.read.return_value = b'{"values":[1]}'
        for path in ("actions", "actions/1/steps", "prs", "prs/1/comments"):
            self.assertEqual(self.api("vcs/" + path + "?repo=blastoinc/core&provider=bitbucket"), [1])

    def test_bitbucket_checks(self):
        for flags, expected in [([False], True), ([False, True], False), ([], None)]:
            self.response.read.return_value = json.dumps({"values": [{"blocking": flag} for flag in flags]}).encode()
            status = self.api("vcs/prs/1/merge-status?repo=blastoinc/core&provider=bitbucket")
            self.assertIs(status["mergeable"], expected)

    def test_explicit_merge(self):
        self.response.read.return_value = b'{"state":"OPEN"}'
        for provider in vcs.PROVIDERS:
            status = self.api("vcs/prs/2/merge-status?repo=blastoinc/core&provider=" + provider)
            self.assertIsNone(status["mergeable"])
            self.req("GET", {"origin": "/mergeability", "bitbucket": "/mergeability/checks", "github": "/2"}[provider])
            for strategy, mapped in vcs.STRATEGIES.items():
                self.api("vcs/prs/2/merge", dict(repo="blastoinc/core", provider=provider, method=strategy))
                body = self.req("PUT" if provider == "github" else "POST", "/2/merge")
                self.assertEqual(list(body.values()), [mapped if provider == "bitbucket" else strategy])

    def test_workflows_and_reviews(self):
        for provider in ("github", "origin"):
            target = dict(repo="blastoinc/core", provider=provider)
            self.api("vcs/actions/trigger", dict(target, workflow="ci.yml", ref="main"))
            self.assertEqual(self.req("POST", "/actions/workflows/ci.yml/dispatches")["ref"], "main")
            if provider == "origin":
                self.assertTrue(self.http.call_args.args[0].full_url.startswith("https://origin.example/v1/"))
            self.api("vcs/actions/42/cancel", target)
            self.req("POST", "/runs/42/cancel")
            self.api("vcs/prs/5/reviews", dict(target, event="approve"))
            self.assertEqual(self.req("POST", "/pulls/5/reviews")["event"], "APPROVE")
            self.api("vcs/prs/5/comments", dict(target, body="ok"))
            self.req("POST", "/issues/5/comments" if provider == "github" else "/pulls/5/comments")
