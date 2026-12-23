"""Upgrades must keep existing queues, credentials and clients usable."""

import io
import os
import unittest
from contextlib import chdir
from email.parser import BytesParser
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch

from blasto_node import QueueConfig, QueueRunner, Task, access, auth, environment, updater
from blasto_node.cli import build_parser, default_config
from blasto_node.connections import SecretStore
from blasto_node.providers.base import CodingProvider, execution_env
from blasto_node.ui import server


class CompatibilityTests(unittest.TestCase):
    def test_imports_share_classes(self):
        from agent_foreman import QueueRunner as OldRunner
        from agent_foreman.models import Task as OldTask
        from agent_foreman.providers.base import CodingProvider as OldProvider

        self.assertIs(OldRunner, QueueRunner)
        self.assertIs(OldTask, Task)
        self.assertIs(OldProvider, CodingProvider)

    def test_distribution_fallback(self):
        old = Mock()
        old.get_all.return_value = ["Repository, https://github.com/team/core"]
        with patch.object(updater, "metadata", side_effect=[updater.PackageNotFoundError(), old]) as metadata:
            self.assertEqual(updater.repository(), "team/core")
            self.assertEqual(metadata.call_args_list, [call("blasto-node"), call("agent-foreman")])

    def test_queue_and_state_precedence(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(chdir(root))
        self.assertEqual(default_config(), "blasto-node.json")
        for name in ("agent-foreman.json", "blasto-node.json", "queue.json"):
            Path(name).touch()
            self.assertEqual(default_config(), name)

        def state(**options):
            config = QueueConfig.from_dict(dict(repo=str(root), providers={"codex": {}}, **options))
            return QueueRunner(config).state.root

        current, old = root / ".blasto-node", root / ".agent-foreman"
        self.assertEqual(state(), current)
        old.mkdir()
        self.assertEqual(state(), old)
        current.mkdir()
        self.assertEqual(state(), current)
        self.assertEqual(state(state_dir=".agent-foreman"), old)

    def test_token_names_and_precedence(self):
        args = ["worker", "--control-plane", "https://core.test"]
        for name in ("FOREMAN_NODE_TOKEN", "AGENT_FOREMAN_TOKEN"):
            with patch.dict(os.environ, {name: "previous"}, clear=True):
                self.assertEqual(build_parser().parse_args(args).token, "previous")
                os.environ["BLASTO_NODE_TOKEN"] = "current"
                self.assertEqual(build_parser().parse_args(args).token, "current")
        with patch.dict(os.environ, FOREMAN_API_TOKEN="previous", clear=True):
            self.assertEqual(environment.api_token(), "previous")
            os.environ["CORE_API_TOKEN"] = "current"
            self.assertEqual(environment.api_token(), "current")

    def test_watch_sync_preserves_custom_and_legacy_token_selection(self):
        with patch.dict(os.environ, FOREMAN_NODE_TOKEN="node", AGENT_FOREMAN_TOKEN="sync", CUSTOM="other", clear=True):
            self.assertEqual(environment.sync_token("BLASTO_NODE_TOKEN"), "sync")
            self.assertEqual(environment.node_token(), "node")
            os.environ["BLASTO_NODE_TOKEN"] = "current"
            self.assertEqual(environment.sync_token("AGENT_FOREMAN_TOKEN"), "current")
            self.assertEqual(environment.sync_token("CUSTOM"), "other")

    def test_encrypted_store_survives_upgrade(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        with patch.dict(os.environ, FOREMAN_SECRET_KEY="original", clear=True):
            SecretStore(root).create({"name": "EXAMPLE", "value": "private"})
            os.environ.update(CORE_SECRET_KEY="original", FOREMAN_SECRET_KEY="other")
            self.assertEqual(SecretStore(root).resolve(), {"EXAMPLE": "private"})

    def test_credentials_stay_private_under_both_names(self):
        names = ("CORE_API_TOKEN", "FOREMAN_API_TOKEN", "CORE_SECRET_KEY", "FOREMAN_SECRET_KEY",
                 "BLASTO_NODE_TOKEN", "FOREMAN_NODE_TOKEN", "AGENT_FOREMAN_TOKEN",
                 "BLASTO_NODE_WORKER_TOKEN", "FOREMAN_WORKER_TOKEN", "CORE_GIT_TOKEN", "FOREMAN_GIT_TOKEN",
                 "BLASTO_OAUTH_GITHUB_CLIENT_SECRET", "FOREMAN_OAUTH_GITHUB_CLIENT_SECRET")
        values = {name: name.lower() for name in names}
        self.assertEqual(execution_env(values), {})
        with patch.dict(os.environ, values, clear=True):
            store = SecretStore(Path(self.enterContext(TemporaryDirectory())))
            self.assertTrue(set(values.values()) <= set(store.redaction_values()))

    def test_mfa_aliases(self):
        self.assertEqual(access.session_token("", "foreman_mfa=old"), "old")
        self.assertEqual(access.session_token("", "foreman_mfa=old; blasto_core_mfa=new"), "new")
        self.assertEqual(auth.mfa_header({"X-Foreman-MFA": "old"}), "old")
        self.assertEqual(auth.mfa_header({"X-Foreman-MFA": "old", "X-Blasto-MFA": "new"}), "new")

    def test_local_preflight_and_logout(self):
        self.enterContext(patch.dict(os.environ, BLASTO_LOCAL_MODE="true", BLASTO_CORE_SAFETY_REQUIRED="false", clear=True))
        runner = Mock()
        runner.state.root = Path(self.enterContext(TemporaryDirectory()))
        with patch("blasto_node.ui.ThreadingHTTPServer") as http:
            server(runner)
            handler = http.call_args.args[1]

        def request(method, path, status):
            raw = (f"{method} {path} HTTP/1.0\r\nHost: localhost\r\nOrigin: http://bots.localhost\r\n"
                   "Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
            stream, output = Mock(), io.BytesIO()
            stream.makefile.return_value = io.BytesIO(raw.encode())
            stream.sendall.side_effect = output.write
            handler(stream, ("127.0.0.1", 0), Mock())
            line, rest = output.getvalue().split(b"\r\n", 1)
            self.assertEqual(int(line.split()[1]), status)
            return BytesParser().parsebytes(rest)

        preflight = request("OPTIONS", "/api/state", 200)
        for name in ("X-Blasto-MFA", "X-Foreman-MFA"):
            self.assertIn(name, preflight["Access-Control-Allow-Headers"])
        for path in ("/api/waitlist", "/api/v1/waitlist"):
            public = request("OPTIONS", path, 204)
            self.assertEqual(public["Access-Control-Allow-Origin"], "*")
            self.assertNotIn("Access-Control-Allow-Credentials", public)
        cookies = request("POST", "/auth/logout", 200).get_all("Set-Cookie")
        self.assertEqual([c.split("=")[0] for c in cookies], ["blasto_core", "foreman"])
        self.assertTrue(all("Max-Age=0" in c and "Secure" not in c for c in cookies))
