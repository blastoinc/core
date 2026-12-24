"""Isolated CLI jobs keep a private HOME off the system temporary directory."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node.job_home import is_temporary_path
from blasto_node.models import ProviderConfig
from blasto_node.providers.base import TaskSecrets
from blasto_node.providers.claude import ClaudeProvider
from blasto_node.providers.codex import CodexProvider
from blasto_node.providers.command import CommandProvider


INSPECT = r"""
import json, os, stat
from pathlib import Path
home = Path(os.environ["HOME"])
codex = Path(os.environ["CODEX_HOME"])
claude = Path(os.environ["CLAUDE_CONFIG_DIR"])
def mode(path):
    return stat.S_IMODE(path.stat().st_mode) if path.exists() else None
print(json.dumps({
    "home": str(home),
    "codex_home": str(codex),
    "claude_config_dir": str(claude),
    "home_mode": mode(home),
    "codex_login": (codex / "auth.json").read_text() if (codex / "auth.json").is_file() else None,
    "codex_login_mode": mode(codex / "auth.json"),
    "claude_login": (claude / ".credentials.json").read_text() if (claude / ".credentials.json").is_file() else None,
    "claude_login_mode": mode(claude / ".credentials.json"),
    "claude_user": json.loads((home / ".claude.json").read_text()) if (home / ".claude.json").is_file() else None,
    "ssh": (home / ".ssh" / "id_rsa").exists(),
    "copied_host_file": (home / "host-secret.txt").exists(),
    "openai": os.environ.get("OPENAI_API_KEY"),
    "anthropic": os.environ.get("ANTHROPIC_API_KEY"),
    "ssh_auth_sock": os.environ.get("SSH_AUTH_SOCK"),
    "aws": os.environ.get("AWS_SECRET_ACCESS_KEY"),
}))
"""


class IsolatedCliHomeTests(unittest.TestCase):
    def setUp(self):
        self.host = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {
            "HOME": str(self.host),
            "PATH": os.environ.get("PATH", "/usr/bin"),
            "OPENAI_API_KEY": "host-openai",
            "ANTHROPIC_API_KEY": "host-anthropic",
            "SSH_AUTH_SOCK": "/tmp/ssh-agent.sock",
            "AWS_SECRET_ACCESS_KEY": "host-aws",
        }, clear=False))

    def _secrets(self, owner_user_id="owner", host_cli_login=True):
        secrets = TaskSecrets({})
        secrets.isolated = True
        secrets.lease_id = "lease-test"
        secrets.owner_user_id = owner_user_id
        secrets.host_cli_login = host_cli_login
        return secrets

    def _run(self, provider, owner_user_id="owner", host_cli_login=True):
        secrets = self._secrets(owner_user_id, host_cli_login)
        with patch.object(provider, "build_command", return_value=[sys.executable, "-c", INSPECT]):
            result = provider.with_secrets(secrets).run("hello", self.work)
        self.assertTrue(result.ok, result.error)
        return json.loads(result.stdout), Path(json.loads(result.stdout)["home"])

    def _write_host_login(self):
        (self.host / ".codex").mkdir()
        (self.host / ".codex" / "auth.json").write_text('{"tokens":{"access":"codex-login"}}')
        (self.host / ".codex" / "history.jsonl").write_text("codex-history")
        (self.host / ".claude").mkdir()
        (self.host / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":{"accessToken":"claude-login"}}')
        (self.host / ".claude" / "settings.json").write_text('{"theme":"dark"}')
        (self.host / ".claude.json").write_text(json.dumps({
            "oauthAccount": {"emailAddress": "worker@example.com"},
            "userID": "user-1",
            "projects": {"/secret": {"history": ["do-not-copy"]}},
        }))
        (self.host / ".ssh").mkdir()
        (self.host / ".ssh" / "id_rsa").write_text("PRIVATE KEY")
        (self.host / "host-secret.txt").write_text("do-not-copy")

    def test_isolated_homes_are_not_temporary(self):
        provider = CommandProvider(ProviderConfig("cli", command=[sys.executable, "-c", INSPECT, "{prompt}"]))
        secrets = self._secrets()
        result = provider.with_secrets(secrets).run("hello", self.work)
        self.assertTrue(result.ok, result.error)
        payload = json.loads(result.stdout)
        for key in ("home", "codex_home", "claude_config_dir"):
            path = Path(payload[key])
            self.assertFalse(is_temporary_path(path), path)
            self.assertFalse(str(path).startswith("/tmp/"), path)
            self.assertFalse(path.is_relative_to(Path(tempfile.gettempdir()).resolve()), path)
        home = Path(payload["home"])
        self.assertTrue(Path(payload["codex_home"]).is_relative_to(home))
        self.assertTrue(Path(payload["claude_config_dir"]).is_relative_to(home))
        self.assertEqual(payload["home_mode"], 0o700)
        self.assertFalse(home.exists())

    def test_codex_job_copies_only_login_file(self):
        self._write_host_login()
        payload, home = self._run(CodexProvider(ProviderConfig("codex")))
        self.assertEqual(payload["codex_login"], '{"tokens":{"access":"codex-login"}}')
        self.assertEqual(payload["codex_login_mode"], 0o600)
        self.assertIsNone(payload["claude_login"])
        self.assertIsNone(payload["claude_user"])
        self.assertFalse(payload["ssh"])
        self.assertFalse(payload["copied_host_file"])
        self.assertIsNone(payload["openai"])
        self.assertIsNone(payload["ssh_auth_sock"])
        self.assertIsNone(payload["aws"])
        self.assertFalse(home.exists())
        self.assertTrue((self.host / ".codex" / "history.jsonl").is_file())
        self.assertTrue((self.host / ".ssh" / "id_rsa").is_file())

    def test_claude_job_copies_only_login_files(self):
        self._write_host_login()
        payload, home = self._run(ClaudeProvider(ProviderConfig("claude")))
        self.assertEqual(payload["claude_login"], '{"claudeAiOauth":{"accessToken":"claude-login"}}')
        self.assertEqual(payload["claude_login_mode"], 0o600)
        self.assertIsNone(payload["codex_login"])
        self.assertEqual(payload["claude_user"], {
            "oauthAccount": {"emailAddress": "worker@example.com"},
            "userID": "user-1",
        })
        self.assertNotIn("projects", payload["claude_user"])
        self.assertFalse(payload["ssh"])
        self.assertFalse(payload["copied_host_file"])
        self.assertIsNone(payload["anthropic"])
        self.assertIsNone(payload["ssh_auth_sock"])
        self.assertFalse(home.exists())
        self.assertTrue((self.host / ".claude" / "settings.json").is_file())

    def test_missing_host_login_leaves_job_home_empty_of_credentials(self):
        payload, home = self._run(CodexProvider(ProviderConfig("codex")))
        self.assertIsNone(payload["codex_login"])
        self.assertIsNone(payload["claude_login"])
        self.assertFalse(home.exists())

    def test_jobs_do_not_share_homes(self):
        self._write_host_login()
        first, home1 = self._run(CodexProvider(ProviderConfig("codex")))
        second, home2 = self._run(CodexProvider(ProviderConfig("codex")))
        self.assertNotEqual(first["home"], second["home"])
        self.assertFalse(home1.exists())
        self.assertFalse(home2.exists())

    def test_owner_bot_job_gets_only_active_provider_login(self):
        self._write_host_login()
        payload, home = self._run(CodexProvider(ProviderConfig("codex")), owner_user_id="owner")
        self.assertEqual(payload["codex_login"], '{"tokens":{"access":"codex-login"}}')
        self.assertIsNone(payload["claude_login"])
        self.assertIsNone(payload["claude_user"])
        self.assertFalse(home.exists())

    def test_other_tenant_job_does_not_receive_host_cli_login(self):
        self._write_host_login()
        payload, home = self._run(
            CodexProvider(ProviderConfig("codex")),
            owner_user_id="alice",
            host_cli_login=True,
        )
        self.assertIsNone(payload["codex_login"])
        self.assertIsNone(payload["claude_login"])
        self.assertIsNone(payload["claude_user"])
        self.assertFalse(home.exists())

    def test_unrelated_provider_does_not_receive_cli_logins(self):
        self._write_host_login()
        provider = CommandProvider(ProviderConfig("cli", command=[sys.executable, "-c", INSPECT, "{prompt}"]))
        secrets = self._secrets()
        result = provider.with_secrets(secrets).run("hello", self.work)
        self.assertTrue(result.ok, result.error)
        payload = json.loads(result.stdout)
        self.assertIsNone(payload["codex_login"])
        self.assertIsNone(payload["claude_login"])
        self.assertIsNone(payload["claude_user"])
        self.assertFalse(Path(payload["home"]).exists())
