import json
import os
from unittest.mock import patch

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node import __version__, help_docs
from blasto_node.ui import server


class HelpTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def test_docs(self):
        self.rejected(401, "help/docs", None, "wrong")
        caps = self.api("capabilities")["capabilities"]
        self.assertTrue(caps["in_app_docs"] and caps["help_assistant"])
        en, es = [self.api("help/docs?lang=" + lang) for lang in ("en", "es")]
        self.assertEqual(en["app_version"], __version__)
        self.assertEqual(es["language"], "es")
        self.assertEqual(len(en["articles"]), 6)
        for left, right in zip(en["articles"], es["articles"], strict=True):
            self.assertEqual(left["id"], right["id"])
            self.assertNotEqual(left["body"], right["body"])
        self.assertEqual(help_docs.retrieve(es["articles"], "¿Cómo uso la boveda?")[0]["id"], "vault")
        self.assertEqual(len(help_docs.retrieve(en["articles"], "the")), 3)
        self.api("preferences", {"preferred_language": "es"})
        self.assertEqual(self.api("help/docs?lang=en")["language"], "es")

    def test_ask(self):
        question = {"role": "user", "content": "OAuth"}
        for messages in ([], [question] * 25, [dict(question, content=" ")], [dict(question, content="x" * 4001)],
                         [dict(question, role="assistant")], [dict(question, role="system")]):
            self.rejected(400, "help/ask", {"messages": messages})
        with patch("blasto_node.help_docs.complete", side_effect=OSError("sensitive")):
            result = self.api("help/ask", {"language": "es", "messages": [question]})
        self.assertFalse(result["ai_configured"])
        self.assertEqual(result["citations"][0]["id"], "vault")
        self.assertIn("fragmentos", result["answer"])
        self.assertNotIn("sensitive", result["answer"])

    def test_personal_provider_and_external_docs(self):
        for name in ("sam", "lee"):
            self.api("users", {"id": name, "username": name})
        sam, lee = [self.api(f"users/{name}/token", {})["token"] for name in ("sam", "lee")]
        scope = self.api("help/docs", None, sam)["user_id"]
        secret = "BLASTO_AI_" + scope.encode().hex()
        config = dict(provider="openai", model="gpt-4o", api_key="private")
        body = dict(product="pulse", messages=[dict(role="user", content="Reports")],
                    docs=[dict(id="report", title="Reports", body="Choose Export.")])
        with patch.dict(os.environ, {secret: json.dumps(config)}), patch.object(help_docs, "complete") as call:
            call.return_value = "Choose Export. [report]"
            result = self.api("help/ask", body, sam)
            self.assertTrue(result["ai_configured"])
            self.assertEqual((result["model"], call.call_args.args[0]["model"]), ("gpt-6.3-astra",) * 2)
            self.assertNotIn("private", json.dumps(result))
            self.assertEqual(json.loads(call.call_args.args[2])["index"], [["report", "Reports"]])
            other = self.api("help/ask", dict(body, user_id=scope), lee)
            self.assertFalse(other["ai_configured"])
            self.assertIn("Choose Export.", other["answer"])
            self.assertEqual(other["citations"], [dict(id="report", title="Reports", category="")])
            call.assert_called_once()
            call.side_effect = TimeoutError("private")
            self.assertFalse(self.api("help/ask", body, sam)["ai_configured"])
