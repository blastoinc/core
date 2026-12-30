"""Isolated CLI jobs keep a private HOME off the system temporary directory."""

import base64
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from blasto_node.i18n import t
from blasto_node.job_home import is_temporary_path, persist_cli_logins
from blasto_node.models import ProviderConfig
from blasto_node.providers.base import TaskSecrets
from blasto_node.providers.claude import ClaudeProvider
from blasto_node.providers.codex import CodexProvider
from blasto_node.providers.command import CommandProvider


# Windows keeps these private with access lists, which file modes do not show.
PRIVATE_FILE, PRIVATE_DIR = (0o666, 0o777) if os.name == "nt" else (0o600, 0o700)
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
    "claude_env_login": bool(os.environ.get("CLAUDE_CODE_OAUTH_TOKEN")),
    "ssh_auth_sock": os.environ.get("SSH_AUTH_SOCK"),
    "aws": os.environ.get("AWS_SECRET_ACCESS_KEY"),
}))
"""

# Answers like `codex app-server` and records who asked, with the home it was asked for.
CODEX_SERVER = r"""
import json, os, sys, time
with open(os.environ["HOME"] + "/asked", "a") as log:
    log.write(json.dumps([sys.argv[1:], os.environ["HOME"], os.environ.get("CODEX_HOME")]) + "\n")
answer = json.load(open(os.environ["HOME"] + "/answer.json"))
if answer == "hang":
    time.sleep(60)
if answer == "crash":
    sys.exit(1)
for line in sys.stdin:
    request = json.loads(line)
    if request["method"] == "getAuthStatus":
        print(json.dumps({"method": "notice"}))
        print(answer if isinstance(answer, str) else json.dumps({"id": request["id"], **answer}), flush=True)
    elif "id" in request:
        print(json.dumps({"id": request["id"], "result": {}}), flush=True)
"""


def chatgpt_token(claims):
    return "head." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".signature"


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
        # Use the fixture home even when the test runner has a separate CLI login directory.
        for name in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"):
            os.environ.pop(name, None)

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
        self.assertEqual(payload["home_mode"], PRIVATE_DIR)
        self.assertFalse(home.exists())

    def test_codex_job_copies_only_login_file(self):
        self._write_host_login()
        payload, home = self._run(CodexProvider(ProviderConfig("codex")))
        self.assertEqual(payload["codex_login"], '{"tokens":{"access":"codex-login"}}')
        self.assertEqual(payload["codex_login_mode"], PRIVATE_FILE)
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
        self.assertEqual(payload["claude_login_mode"], PRIVATE_FILE)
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

    def test_claude_token_of_the_worker_reaches_only_the_owners_claude_jobs(self):
        # On macOS the login is in the Keychain, so there is no login file to copy.
        with patch.dict(os.environ, {"CLAUDE_CODE_OAUTH_TOKEN": "host-claude-token"}):
            for provider, owner, login, expected in (
                (ClaudeProvider(ProviderConfig("claude")), "owner", True, True),
                (ClaudeProvider(ProviderConfig("claude")), "alice", True, False),
                (ClaudeProvider(ProviderConfig("claude")), "owner", False, False),
                (CodexProvider(ProviderConfig("codex")), "owner", True, False),
            ):
                with self.subTest(provider=provider.config.type, owner=owner, login=login):
                    payload, _ = self._run(provider, owner, login)
                    self.assertEqual(payload["claude_env_login"], expected)
                    self.assertIsNone(payload["claude_login"])

    def test_claude_token_of_the_worker_stays_out_of_the_output(self):
        with patch.dict(os.environ, {"CLAUDE_CODE_OAUTH_TOKEN": "host-claude-token"}):
            result = self._run_script(
                ClaudeProvider(ProviderConfig("claude")),
                "import os; print('token', os.environ['CLAUDE_CODE_OAUTH_TOKEN'])",
            )
        self.assertTrue(result.ok, result.error)
        self.assertIn("token", result.stdout)
        self.assertNotIn("host-claude-token", result.stdout)

    def _keychain(self, *logins):
        """Act as a Mac whose Keychain holds each login in turn, keeping the last. Records every command."""
        left, calls, real = list(logins), [], subprocess.run

        def run(args, **options):
            if args[0] not in ("claude", "/usr/bin/security"):
                return real(args, **options)
            calls.append((args, options))
            if args[0] == "claude":
                return subprocess.CompletedProcess(args, 0)
            login = left.pop(0) if len(left) > 1 else left[0]
            return subprocess.CompletedProcess(args, 0 if login else 44, json.dumps(login).encode() if login else b"")

        self.enterContext(patch("blasto_node.job_home.sys", SimpleNamespace(platform="darwin")))
        self.enterContext(patch("subprocess.run", run))
        os.environ.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        os.environ.pop("CLAUDE_CONFIG_DIR", None)
        return calls

    @staticmethod
    def _login(token, seconds):
        return {"claudeAiOauth": {
            "accessToken": token, "refreshToken": "keychain-refresh", "expiresAt": int((time.time() + seconds) * 1000)}}

    SHOW = "import os; t = os.environ.get('CLAUDE_CODE_OAUTH_TOKEN', ''); print(t[::-1], t, 'keychain-refresh' in str(os.environ))"

    def test_keychain_login_reaches_only_the_owners_claude_jobs(self):
        calls = self._keychain(self._login("keychain-access", 3600))
        for provider, owner, login, expected in (
            (ClaudeProvider(ProviderConfig("claude")), "alice", True, False),
            (ClaudeProvider(ProviderConfig("claude")), "owner", False, False),
            (CodexProvider(ProviderConfig("codex")), "owner", True, False),
            (ClaudeProvider(ProviderConfig("claude")), "owner", True, True),
        ):
            with self.subTest(provider=provider.config.type, owner=owner, login=login):
                payload, _ = self._run(provider, owner, login)
                self.assertEqual(payload["claude_env_login"], expected)
                self.assertEqual(len(calls), int(expected))  # nobody else's job even opens the Keychain

    def test_keychain_access_token_is_passed_and_redacted_without_the_refresh_token(self):
        self._keychain(self._login("keychain-access", 3600))
        result = self._run_script(ClaudeProvider(ProviderConfig("claude")), self.SHOW)
        self.assertTrue(result.ok, result.error)
        self.assertIn("keychain-access"[::-1], result.stdout)
        self.assertNotIn("keychain-access", result.stdout)
        self.assertIn("False", result.stdout)

    def test_expired_keychain_login_is_renewed_by_claude_with_the_host_home(self):
        old, new = self._login("old-access", -5), self._login("new-access", 3600)
        calls = self._keychain(old, old, new)
        result = self._run_script(ClaudeProvider(ProviderConfig("claude")), self.SHOW)
        self.assertTrue(result.ok, result.error)
        self.assertIn("new-access"[::-1], result.stdout)
        renewals = [(args, options) for args, options in calls if args[0] == "claude"]
        self.assertEqual(len(renewals), 1)
        args, options = renewals[0]
        self.assertEqual(args[args.index("--tools") + 1], "")
        self.assertEqual(options["env"]["HOME"], str(self.host))
        self.assertNotIn("CLAUDE_CONFIG_DIR", options["env"])
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", options["env"])

    def test_login_that_cannot_be_used_is_not_passed_on(self):
        for login in (None, {}, {"claudeAiOauth": None}, {"mcpOAuth": {}}, self._login("old-access", -5)):
            with self.subTest(login=login):
                self._keychain(login)
                payload, _ = self._run(ClaudeProvider(ProviderConfig("claude")))
                self.assertFalse(payload["claude_env_login"])

    # Like Claude Code: a refused login ends the run before the agent does anything.
    REFUSE = """
import json, os, sys
from pathlib import Path
token = os.environ["CLAUDE_CODE_OAUTH_TOKEN"]
with open(sys.argv[1], "a") as log:
    log.write(token[::-1] + " ")
if token.startswith("old"):
    if sys.argv[2] == "worked":
        print(json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}}))
    print(json.dumps({"type": "result", "result": "Failed to authenticate. API Error: 401 OAuth token has been revoked."}))
    sys.exit(1)
print(json.dumps({"type": "result", "result": "Hello"}))
"""

    def _refused(self, *logins, worked="", stream=True):
        """Run a job whose first token is refused. Return its result, the tokens it used and the renewals."""
        log = self.host / "tokens"
        log.unlink(missing_ok=True)
        calls = self._keychain(*logins)
        provider = ClaudeProvider(ProviderConfig("claude", options={"stream_json": stream}))
        command = [sys.executable, "-c", self.REFUSE, str(log), worked]
        with patch.object(provider, "build_command", return_value=command):
            result = provider.with_secrets(self._secrets("owner", True)).run("hello", self.work)
        renewals = [options for args, options in calls if args[0] == "claude"]
        return result, [token[::-1] for token in log.read_text().split()], renewals

    def test_refused_keychain_login_is_renewed_once(self):
        old, new = self._login("old-access", 3600), self._login("new-access", 3600)
        result, tokens, renewals = self._refused(old, old, old, new)
        self.assertTrue(result.ok, result.error)
        self.assertEqual(tokens, ["old-access", "new-access"])
        self.assertEqual([options["env"]["HOME"] for options in renewals], [str(self.host)])
        self.assertNotIn("CLAUDE_CONFIG_DIR", renewals[0]["env"])
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", renewals[0]["env"])

    def test_refused_keychain_login_that_someone_else_renewed_is_read_again(self):
        result, tokens, renewals = self._refused(self._login("old-access", 3600), self._login("new-access", 3600))
        self.assertTrue(result.ok, result.error)
        self.assertEqual((tokens, renewals), (["old-access", "new-access"], []))

    def test_refused_login_ends_the_job_when_a_second_run_cannot_help(self):
        old, new = self._login("old-access", 3600), self._login("new-access", 3600)
        for name, logins, options in (("not renewed", [old], {}), ("work was done", [old, new], {"worked": "worked"}),
                                      ("work is unknown", [old, new], {"stream": False})):
            with self.subTest(name):
                result, tokens, _ = self._refused(*logins, **options)
                self.assertEqual((result.error, tokens), (t("cli_session_expired"), ["old-access"]))

    def test_token_of_the_worker_wins_over_the_keychain(self):
        calls = self._keychain(self._login("keychain-access", 3600))
        with patch.dict(os.environ, {"CLAUDE_CODE_OAUTH_TOKEN": "host-claude-token"}):
            payload, _ = self._run(ClaudeProvider(ProviderConfig("claude")))
        self.assertTrue(payload["claude_env_login"])
        self.assertEqual(calls, [])

    TOKEN = chatgpt_token({"https://api.openai.com/auth": {"chatgpt_account_id": "account-1"}})

    def _codex(self, answer):
        """Return a Codex provider whose host login is in the system's credential store, not in a file."""
        script = self.host / "codex.py"
        script.write_text(CODEX_SERVER)
        (self.host / "answer.json").write_text(json.dumps(answer))
        (self.host / "asked").unlink(missing_ok=True)
        return CodexProvider(ProviderConfig("codex", command=[sys.executable, str(script)]))

    def _asked(self):
        log = self.host / "asked"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def test_codex_login_without_a_file_reaches_only_the_owners_codex_jobs(self):
        signed_in = {"result": {"authMethod": "chatgpt", "authToken": self.TOKEN}}
        for owner, login, expected in (("alice", True, False), ("owner", False, False), ("owner", True, True)):
            with self.subTest(owner=owner, login=login):
                payload, home = self._run(self._codex(signed_in), owner, login)
                self.assertEqual(bool(payload["codex_login"]), expected)
                # Nobody else's job even asks. Codex is asked with the host's home, not the job's.
                self.assertEqual(self._asked(), [[["app-server"], str(self.host), None]] if expected else [])
                self.assertFalse(home.exists())
        saved = json.loads(payload["codex_login"])
        self.assertEqual(saved["auth_mode"], "chatgpt")
        self.assertEqual(saved["tokens"], {
            "id_token": "[REDACTED]", "access_token": "[REDACTED]", "refresh_token": "", "account_id": "account-1"})
        self.assertEqual(payload["codex_login_mode"], PRIVATE_FILE)

    def test_codex_login_without_a_file_uses_the_hosts_codex_home(self):
        with patch.dict(os.environ, {"CODEX_HOME": str(self.host / "custom")}):
            payload, _ = self._run(self._codex({"result": {"authMethod": "chatgpt", "authToken": self.TOKEN}}))
        self.assertTrue(payload["codex_login"])
        self.assertEqual(self._asked()[0][2], str(self.host / "custom"))

    def test_borrowed_codex_login_is_redacted_and_never_saved_on_the_host(self):
        provider = self._codex({"result": {"authMethod": "chatgpt", "authToken": self.TOKEN}})
        result = self._run_script(provider, (
            "from pathlib import Path; import json, os\n"
            "p = Path(os.environ['CODEX_HOME']) / 'auth.json'\n"
            "token = json.loads(p.read_text())['tokens']['access_token']\n"
            "p.write_text('{\"changed\":true}')\n"
            "print('token', token[::-1], token)\n"
        ))
        self.assertTrue(result.ok, result.error)
        self.assertIn(self.TOKEN[::-1], result.stdout)
        self.assertNotIn(self.TOKEN, result.stdout)
        self.assertFalse((self.host / ".codex" / "auth.json").exists())

    def test_codex_login_file_wins_over_the_credential_store(self):
        self._write_host_login()
        payload, _ = self._run(self._codex({"result": {"authMethod": "chatgpt", "authToken": self.TOKEN}}))
        self.assertEqual(payload["codex_login"], '{"tokens":{"access":"codex-login"}}')
        self.assertEqual(self._asked(), [])

    def test_codex_login_that_cannot_be_used_is_not_passed_on(self):
        self.enterContext(patch("blasto_node.job_home._CODEX_S", 1))
        for answer in (
            {"result": {"authMethod": None, "authToken": None}},
            {"result": {"authMethod": "chatgpt", "authToken": None}},  # expired, and Codex could not renew it
            {"result": {"authMethod": "apikey", "authToken": "sk-key"}},
            {"result": {"authMethod": "chatgpt", "authToken": "opaque"}},
            {"result": {"authMethod": "chatgpt", "authToken": chatgpt_token({"sub": "nobody"})}},
            {"result": []}, {"result": None}, {"error": {"message": "unknown method"}}, "not json", "[]", "crash", "hang",
        ):
            with self.subTest(answer=answer):
                payload, _ = self._run(self._codex(answer))
                self.assertEqual(len(self._asked()), 1)
                self.assertIsNone(payload["codex_login"])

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

    def _run_script(self, provider, code, owner_user_id="owner", host_cli_login=True):
        secrets = self._secrets(owner_user_id, host_cli_login)
        with patch.object(provider, "build_command", return_value=[sys.executable, "-c", code]):
            return provider.with_secrets(secrets).run("hello", self.work)

    def test_claude_job_writes_refreshed_credentials_back(self):
        self._write_host_login()
        refreshed = '{"claudeAiOauth":{"accessToken":"claude-refreshed","refreshToken":"rotated"}}'
        code = (
            "from pathlib import Path; import os, sys\n"
            "p = Path(os.environ['CLAUDE_CONFIG_DIR']) / '.credentials.json'\n"
            f"p.write_text({refreshed!r})\n"
            "print('ok')\n"
        )
        result = self._run_script(ClaudeProvider(ProviderConfig("claude")), code)
        self.assertTrue(result.ok, result.error)
        host = self.host / ".claude" / ".credentials.json"
        self.assertEqual(host.read_text(), refreshed)
        self.assertEqual(stat.S_IMODE(host.stat().st_mode), PRIVATE_FILE)

    def test_codex_job_writes_refreshed_auth_back(self):
        self._write_host_login()
        refreshed = '{"tokens":{"access":"codex-refreshed","refresh":"rotated"}}'
        code = (
            "from pathlib import Path; import os\n"
            "p = Path(os.environ['CODEX_HOME']) / 'auth.json'\n"
            f"p.write_text({refreshed!r})\n"
            "print('ok')\n"
        )
        result = self._run_script(CodexProvider(ProviderConfig("codex")), code)
        self.assertTrue(result.ok, result.error)
        host = self.host / ".codex" / "auth.json"
        self.assertEqual(host.read_text(), refreshed)
        self.assertEqual(stat.S_IMODE(host.stat().st_mode), PRIVATE_FILE)

    def test_refreshed_credentials_are_saved_when_the_job_fails(self):
        self._write_host_login()
        refreshed = '{"claudeAiOauth":{"accessToken":"claude-after-error"}}'
        code = (
            "from pathlib import Path; import os, sys\n"
            "p = Path(os.environ['CLAUDE_CONFIG_DIR']) / '.credentials.json'\n"
            f"p.write_text({refreshed!r})\n"
            "sys.exit(1)\n"
        )
        result = self._run_script(ClaudeProvider(ProviderConfig("claude")), code)
        self.assertFalse(result.ok)
        self.assertEqual((self.host / ".claude" / ".credentials.json").read_text(), refreshed)

    def test_unchanged_credentials_stay_on_the_host(self):
        self._write_host_login()
        original = (self.host / ".claude" / ".credentials.json").read_text()
        payload, home = self._run(ClaudeProvider(ProviderConfig("claude")))
        self.assertFalse(home.exists())
        self.assertEqual((self.host / ".claude" / ".credentials.json").read_text(), original)
        self.assertEqual(payload["claude_login"], original)

    def test_other_tenant_job_does_not_write_host_credentials(self):
        self._write_host_login()
        original = (self.host / ".codex" / "auth.json").read_text()
        code = (
            "from pathlib import Path; import os\n"
            "p = Path(os.environ['CODEX_HOME']) / 'auth.json'\n"
            "p.write_text('{\"tokens\":{\"access\":\"stolen\"}}')\n"
            "print('ok')\n"
        )
        result = self._run_script(
            CodexProvider(ProviderConfig("codex")), code, owner_user_id="alice", host_cli_login=True
        )
        self.assertTrue(result.ok, result.error)
        self.assertEqual((self.host / ".codex" / "auth.json").read_text(), original)

    def test_concurrent_credential_write_back_keeps_a_complete_file(self):
        self._write_host_login()
        dest = self.host / ".claude" / ".credentials.json"
        homes = []
        for token in ("one", "two"):
            home = self.host / f"job-{token}"
            (home / ".claude").mkdir(parents=True)
            (home / ".claude" / ".credentials.json").write_text(
                json.dumps({"claudeAiOauth": {"accessToken": token}})
            )
            homes.append(home)

        def write(home):
            persist_cli_logins(home, provider="claude", allow_host_login=True, copied={
                dest: b'{"claudeAiOauth":{"accessToken":"claude-login"}}',
            })

        threads = [threading.Thread(target=write, args=(home,)) for home in homes]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        payload = json.loads(dest.read_text())
        self.assertIn(payload["claudeAiOauth"]["accessToken"], {"one", "two", "claude-login"})
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), PRIVATE_FILE)

    def test_newest_refresh_wins_in_any_finishing_order(self):
        self._write_host_login()
        logins = {"claude": (".claude", ".credentials.json"), "codex": (".codex", "auth.json")}
        for provider, parts in logins.items():
            for order in (("older", "newer"), ("newer", "older")):
                for signed_in in (True, False):
                    with self.subTest(provider=provider, order=order, signed_in=signed_in):
                        dest = self.host.joinpath(*parts)
                        dest.write_text('{"token":"original"}')
                        copied = {dest: dest.read_bytes()} if signed_in else {}
                        if not signed_in:
                            dest.unlink()
                        now = time.time()
                        for token in order:
                            home = self.host / f"job-{token}"
                            job_file = home.joinpath(*parts)
                            job_file.parent.mkdir(parents=True, exist_ok=True)
                            job_file.write_text(json.dumps({"token": token}))
                            # Both jobs refreshed before either one finished.
                            refreshed = now - (20 if token == "older" else 10)
                            os.utime(job_file, (refreshed, refreshed))
                            persist_cli_logins(home, provider=provider, allow_host_login=True, copied=copied)
                        self.assertEqual(json.loads(dest.read_text()), {"token": "newer"})
                        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), PRIVATE_FILE)

    def test_owner_choice_on_the_host_during_a_job_is_kept(self):
        self._write_host_login()
        logins = {"claude": (".claude", ".credentials.json"), "codex": (".codex", "auth.json")}
        # Signed out (file gone), signed out (login removed from the file), switched accounts.
        for provider, parts in logins.items():
            for choice in (None, "{}", '{"token":"other-account"}'):
                for earlier_save in (False, True):
                    with self.subTest(provider=provider, choice=choice, earlier_save=earlier_save):
                        dest = self.host.joinpath(*parts)
                        dest.write_text('{"token":"original"}')
                        copied = {dest: dest.read_bytes()}
                        tokens = ["first", "second"] if earlier_save else ["second"]
                        for token in tokens:
                            if token == "second":
                                dest.unlink()
                                if choice is not None:
                                    dest.write_text(choice)
                            home = self.host / f"job-{token}"
                            job_file = home.joinpath(*parts)
                            job_file.parent.mkdir(parents=True, exist_ok=True)
                            job_file.write_text(json.dumps({"token": token}))
                            # The job refreshed its login after the owner's change.
                            later = time.time() + 10
                            os.utime(job_file, (later, later))
                            persist_cli_logins(home, provider=provider, allow_host_login=True, copied=copied)
                            if token == "first":
                                self.assertEqual(json.loads(dest.read_text()), {"token": "first"})
                        self.assertEqual(dest.read_text() if dest.exists() else None, choice)

    def test_sign_out_during_a_running_job_is_kept(self):
        self._write_host_login()
        host = self.host / ".codex" / "auth.json"
        code = (
            "from pathlib import Path; import os\n"
            f"Path({str(host)!r}).unlink()\n"
            "(Path(os.environ['CODEX_HOME']) / 'auth.json').write_text('{\"tokens\":{\"access\":\"new\"}}')\n"
        )
        result = self._run_script(CodexProvider(ProviderConfig("codex")), code)
        self.assertTrue(result.ok, result.error)
        self.assertFalse(host.exists())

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
