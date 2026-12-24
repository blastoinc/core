import io
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from blasto_node.fleet import Denied, Fleet
from blasto_node.secrets_vault import totp, unseal

SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
LOGIN = dict(
    label="Example",
    kind="login",
    username="alice",
    password="private-password",
    totp_secret=SEED,
    domains=["example.org"],
)
OP = "connectors/1password"


class RemoteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fleet = Fleet(tmp.name)
        self.enterContext(
            patch.dict(
                os.environ, CORE_API_TOKEN="test", BLASTO_WORKER_KEY="worker-key"
            )
        )
        self.id = self.api(
            "remote-sessions",
            dict(
                viewport_width=800, viewport_height=600, url="https://app.example.org"
            ),
        )["session"]["id"]
        self.path = "remote-sessions/" + self.id

    def without_ephemeral(self, value):
        if isinstance(value, dict):
            return {k: self.without_ephemeral(v) for k, v in value.items() if k not in ("expires_at", "sealed")}
        if isinstance(value, list):
            return [self.without_ephemeral(v) for v in value]
        return value

    def api(self, path, b=None, method=None):
        r = self.fleet.handle(
            method or ("GET" if b is None else "POST"),
            "/api/" + path,
            b or {},
            "Bearer test",
            "",
        )
        state = (self.fleet.root / "fleet.json").read_text()
        for secret in (
            SEED,
            LOGIN["password"],
            "secret-token",
            "private-note",
        ):
            self.assertNotIn(secret, json.dumps(r))
            self.assertNotIn(secret, state)
        # The six-digit TOTP can appear by chance inside expires_at or sealed ciphertext.
        self.assertNotIn("287082", json.dumps(self.without_ephemeral(r)))
        self.assertNotIn("287082", json.dumps(self.without_ephemeral(json.loads(state))))
        return r

    def test_session(self):
        with self.assertRaises(Denied):
            self.fleet.handle("GET", "/api/remote-sessions", {}, "", "")
        self.assertIn(
            "remote_desktop_control", self.api("capabilities")["capabilities"]
        )
        self.assertEqual(self.api("remote-sessions")["api_version"], "2026-12-22")
        p = self.path
        self.api(p, dict(quality=50, fps=6, scale=0.5), "PATCH")
        self.api(p + "/frame", dict(frame_url="/frame", width=400, height=300))
        self.assertEqual(self.api(p + "/frame")["frame"]["quality"], 50)
        self.assertEqual(self.api(p + "/input", dict(type="click"))[0], 409)
        self.api(p + "/control", dict(action="takeover"))
        e = self.api(
            p + "/input", dict(type="drag", nx=0.25, y=300, to_x=600, to_ny=0.1)
        )["input"]
        self.assertEqual(
            [e[k] for k in ("x", "ny", "to_nx", "to_y")], [200, 0.5, 0.75, 60]
        )
        self.api(p + "/control", dict(action="pause_ai"))
        self.assertEqual(
            self.api(p + "/input", dict(type="click", source="ai"))[0], 409
        )
        self.api(p + "/control", dict(action="release_to_ai"))
        self.api(p + "/input", dict(type="shortcut", shortcut="Ctrl+C", source="ai"))
        self.api(p + "/windows", dict(windows=[dict(id="a")]))
        self.assertEqual(self.api(p + "/windows")["windows"][0]["id"], "a")
        s = self.api(p + "/focus", dict(mode="app", window_id="a"))["session"]
        self.assertEqual(s["active_window_id"], "a")
        self.assertEqual(s["audit_trail"][-2]["action"], "release_to_ai")
        self.api(p, method="DELETE")
        self.assertFalse(self.api("remote-sessions")["sessions"])

    def test_vault(self):
        self.assertEqual(totp(SEED, 59), "287082")
        i = self.api("secrets", LOGIN)["secret"]
        self.assertTrue(i["has_totp"])
        self.api("secrets", dict(kind="note", value="private-note", label="note"))
        self.assertEqual(len(self.api("secrets?kind=login")["secrets"]), 1)
        self.assertFalse(self.api("secrets?workspace=other")["secrets"])
        self.assertFalse(self.api("secrets/match?domain=badexample.org")["matches"])
        self.assertEqual(
            self.api("secrets/match?url=https://app.example.org")["matches"], [i]
        )
        with patch("blasto_node.secrets_vault.time.time", return_value=59):
            self.api(
                self.path + "/fill-credential",
                dict(
                    provider="core_secrets",
                    item_id=i["id"],
                    fields=["username", "password", "totp"],
                ),
            )
        self.assertTrue(self.api(self.path)["session"]["audit_trail"][-1]["masked"])
        cmd = self.api(self.path + "/pending", dict(worker="default"))["commands"][0]
        self.assertEqual(
            unseal("worker-key", cmd["sealed"], self.id),
            ["alice", LOGIN["password"], "287082"],
        )
        self.api("secrets/" + i["id"], method="DELETE")
        self.assertFalse(self.api("secrets?kind=login")["secrets"])

    def test_connector(self):
        vaults = [dict(id="v", name="Example")]
        item = dict(
            id="i",
            title="Site",
            urls=[dict(href="https://example.org")],
            fields=[
                dict(purpose="PASSWORD", value=LOGIN["password"]),
                dict(type="OTP", value=SEED),
            ],
        )

        def connect(req, timeout):
            self.assertEqual(req.get_header("Authorization"), "Bearer secret-token")
            return io.BytesIO(
                json.dumps(
                    {
                        "/v1/vaults": vaults,
                        "/v1/vaults/v/items": [dict(id="i", title="Site")],
                        "/v1/vaults/v/items/i": item,
                    }[req.selector]
                ).encode()
            )

        self.enterContext(patch("urllib.request.urlopen", connect))
        for config in [
            dict(mode="mock", vaults=vaults, items=[item]),
            dict(
                mode="connect",
                connect_url="https://connect.example.org",
                connect_token="secret-token",
            ),
        ]:
            self.api(OP + "/configure", config)
            self.assertTrue(self.api(OP + "/status")["healthy"])
            self.assertEqual(self.api(OP + "/vaults")["vaults"], vaults)
            self.assertTrue(
                self.api(OP + "/items?vault=v&url=https://example.org")["items"][0][
                    "has_totp"
                ]
            )
            self.api(
                self.path + "/fill-credential",
                dict(
                    provider="1password", vault_id="v", item_id="i", fields=["password"]
                ),
            )
            self.api(OP, method="DELETE")
            self.assertFalse(self.api(OP + "/status")["configured"])

    def test_bridge(self):
        p = self.path + "/webauthn/challenges"
        for status in ("approved", "cancelled", "expired"):
            c = self.api(
                p,
                dict(
                    rp_id="example.org",
                    origin="https://example.org",
                    operation="get",
                    timeout_ms=0 if status == "expired" else 5000,
                ),
            )["challenge"]
            if status != "expired":
                self.api(
                    p + "/" + c["id"] + "/respond",
                    dict(status=status, assertion={"id": "abc"}),
                )
            self.assertEqual(self.api(p)["challenges"][-1]["status"], status)

    def test_worker_commands_and_bridge_isolation(self):
        p = self.path
        self.api(p + "/control", {"action": "takeover"})
        types = "mouse_move mouse_down mouse_up click double_click right_click drag scroll key_down key_up type_text shortcut".split()
        for t in types:
            self.api(
                p + "/input",
                {
                    "type": t,
                    "nx": 0,
                    "ny": 1,
                    "to_x": 25,
                    "to_y": 50,
                    "dx": 12,
                    "dy": -10,
                    "key": "a",
                    "text": "abc",
                    "shortcut": "Alt+Tab",
                },
            )
        path = p + "/webauthn/challenges"
        c = self.api(
            path,
            dict(rp_id="example.org", origin="https://example.org", operation="create"),
        )["challenge"]
        respond = path + "/" + c["id"] + "/respond"
        self.api(respond, {"status": "fallback"})
        with self.assertRaises(ValueError):
            self.api(respond, {"status": "approved"})
        with self.assertRaises(ValueError):
            self.api(p + "/pending", {"worker": "wrong"})
        self.assertNotIn("queue", self.api(p)["session"])
        commands = self.api(
            p + "/pending", {"worker": "default", "display_only": True}
        )["commands"]
        self.assertEqual([e["type"] for e in commands], types)
        self.assertEqual(commands[0]["y"], 600)
        result = self.api(p + "/pending", {"worker": "default", "webauthn_only": True})[
            "commands"
        ]
        self.assertEqual(result[0]["status"], "fallback")
        self.assertFalse(self.api(p)["session"]["pending_count"])

    def test_worker_browser_fill_is_bound_to_origin(self):
        from unittest.mock import Mock
        from blasto_node.remote_worker import Display

        display = Display(False)
        display.web = True
        display.page = Mock(url="https://other.example.org")
        command = {"url": "https://example.org", "fields": ["password"]}
        display.fill(command, ["fixture"])
        display.page.evaluate.assert_not_called()
        display.page.url = "https://example.org/login"
        display.fill(command, ["fixture"])
        display.page.evaluate.assert_called_once()

    def test_op_adapter(self):
        with patch(
            "subprocess.check_output", return_value=b'[{"id":"vault","name":"Example"}]'
        ) as op:
            status = self.api(
                OP + "/configure",
                {"mode": "service_account", "service_account_token": "secret-token"},
            )
            self.assertTrue(status["healthy"])
            self.assertEqual(
                op.call_args.kwargs["env"]["OP_SERVICE_ACCOUNT_TOKEN"], "secret-token"
            )
            self.assertNotIn("secret-token", str(op.call_args.args))
