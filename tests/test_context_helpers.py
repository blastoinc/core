import json
import unittest
from pathlib import Path

from blasto_node.context_limit import estimate_tokens
from blasto_node.context_prompt import build_context_prompt
from blasto_node.redaction import MASK, redact_context


class ContextHelpersTests(unittest.TestCase):
    def test_context_redaction_vectors(self):
        vectors = json.loads(Path(__file__).with_name("context_redaction.json").read_text())
        for kind, values in vectors.items():
            for index, value in enumerate(values):
                for company in (True, False):
                    with self.subTest(kind=kind, index=index, company=company):
                        secret = kind == "secret" or company and kind == "personal"
                        self.assertEqual(redact_context(value, company), MASK if secret else value)
        self.assertEqual(redact_context("Keep this. OTP: 123456. Keep that."), "Keep this. [REDACTED]. Keep that.")

    def test_precedence_and_ranking(self):
        case = json.loads(Path(__file__).with_name("context_prompt.json").read_text())
        entries = [{"active": True, **entry} for entry in case["entries"]]
        self.assertEqual(build_context_prompt(entries, case["query"]), "\n".join(case["expected"]))

    def test_split_and_spillover(self):
        def tier(scope):
            return [dict(active=True, scope=scope, category="goal", content=f"{scope[0]}{i:02}" + "X" * 30)
                    for i in range(15)]

        company, user = tier("global"), tier("user")
        for entries, g, u in [(company + user, 4, 6), (company, 11, 0), (user, 0, 11)]:
            prompt = build_context_prompt(entries, "", 155)
            self.assertLessEqual(estimate_tokens(prompt), 155)
            self.assertEqual((prompt.count("[goal] g"), prompt.count("[goal] u")), (g, u))
            self.assertEqual(build_context_prompt(entries, "", 10), "")
