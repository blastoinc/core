import json
import re
import unittest
from pathlib import Path

from blasto_node import connector_rules as rules

SOURCE = (Path(__file__).resolve().parents[1] / "cloudflare/blasto/main.blasto").read_text(encoding="utf8")


def value(facts):
    """Rebuild the value behind the typed evidence of a Blasto policy."""
    root = {}
    for path, fact in facts.items():
        kind, body = fact[0], fact[1:]
        item = {"s": lambda: body.split(":", 1)[1], "i": lambda: int(body), "n": lambda: float(body), "t": lambda: True,
                "f": lambda: False, "z": lambda: None, "o": dict, "a": list, "x": lambda: float("nan")}[kind]()
        if not path:
            continue
        *parents, name = path[1:].split("/")
        target = root
        for parent in parents:
            target = target[int(parent) if isinstance(target, list) else parent]
        if isinstance(target, list):
            target.append(item)
        else:
            target[name] = item
    return root


class ConnectorRuleTests(unittest.TestCase):
    """Both runtimes follow the same connector rules."""

    def replay(self, op, rule):
        cases = re.findall(rf'^test\({op}\(("(?:[^"\\]|\\.)*")\) === (.+)\);$', SOURCE, re.M)
        self.assertGreater(len(cases), 2)
        for given, answer in cases:
            given, answer = json.loads(given), json.loads(answer)
            if isinstance(answer, str) and answer.startswith(("[", "{")):
                answer = json.loads(answer)
            with self.subTest(op=op, given=given):
                self.assertEqual(rule(value(json.loads(given)) if given.startswith("{") else given), answer)

    def test_replay(self):
        self.replay("connectorDetails", lambda p: rules.DETAILS.get(p, []))
        self.replay("connectorSettings", lambda e: rules.settings(**e))
        self.replay("connectorPlan", rules.plan)
        self.replay("connectorOutcome", rules.outcome)
        self.replay("connectorRefresh", rules.refresh)
        self.replay("connectorExpiry", rules.expiry)
        self.replay("connectorProbe", lambda e: rules.probe(**e))
        self.replay("connectorHandshake", lambda e: rules.handshake(**e))
        self.replay("connectorStream", lambda e: rules.stream(**e))
        self.replay("connectorGrant", lambda e: rules.grant(**e))
        self.replay("connectorDeviceRoute", rules.device_route)
        self.replay("connectorDeviceStart", rules.device_start)
        self.replay("connectorDeviceStep", rules.device_step)
        self.replay("connectorReturning", lambda e: rules.returning(**e))
        self.replay("connectorDevicePoll", lambda e: rules.device_poll(**e))
        self.replay("githubRefusal", lambda e: rules.github_refusal(**e))
        self.replay("connectorToolsReply", lambda e: rules.tools_reply(**e))
        self.replay("connectorSecret", rules.secret)
        self.replay("connectorCredentials", rules.credentials)
        self.replay("callbackCompany", lambda e: rules.callback_company(**e))


if __name__ == "__main__":
    unittest.main()
