import io
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError

from blasto_node.models import ProviderConfig
from blasto_node.providers import CodingProvider, ProviderRegistry
from blasto_node.i18n import t
from blasto_node.providers.base import TaskSecrets, classify_failure, user_facing_cli_error


def make(type_name, **kwargs):
    return ProviderRegistry().create(ProviderConfig(name="p", type=type_name, **kwargs))


def script(code, **kwargs):
    return make("command", command=[sys.executable, "-c", code, "{prompt}"], **kwargs)


class CommandTests(unittest.TestCase):
    def test_codex(self):
        provider = make(
            "codex",
            model="m",
            options={"reasoning_effort": "high", "service_tier": "fast"},
            extra_args=["--json"],
        )
        self.assertEqual(
            provider.build_command("-do it"),
            ["codex", "exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"',
             "--model", "m", "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="fast"',
             "--json", "--", "-do it"],
        )

    def test_codex_omits_unset_options(self):
        self.assertEqual(
            make("codex").build_command("x"),
            ["codex", "exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"', "--", "x"],
        )

    def test_codex_read_only_keeps_approvals(self):
        self.assertEqual(
            make("codex", options={"sandbox": "read-only"}).build_command("x"),
            ["codex", "exec", "--sandbox", "read-only", "--", "x"],
        )

    def test_speed_modes_do_not_change_model_or_replace_explicit_tier(self):
        for mode in ("standard", "fast", "speed"):
            options = {"speed_mode": mode}
            codex = make("codex", model="gpt-5.4", options=options).build_command("x")
            self.assertIn("gpt-6.3-astra", codex)
            self.assertEqual('service_tier="fast"' in codex, mode != "standard")
            pinned = make("codex", options={**options, "service_tier": "explicit"})
            self.assertIn('service_tier="explicit"', pinned.build_command("x"))
            for kind in ("claude", "codex", "grok", "gemini_cli"):
                self.assertEqual(make(kind, options=options).build_env()["BLASTO_NODE_SPEED_MODE"], mode)
            template = make("command", command=["cli", "{speed_mode}", "{prompt}"], options=options)
            self.assertEqual(template.build_command("{speed_mode}"), ["cli", mode, "{speed_mode}"])

    def test_claude(self):
        provider = make("claude", model="sonnet", options={"effort": "high", "permission_mode": "plan"})
        self.assertEqual(
            provider.build_command("x"),
            ["claude", "-p", "--permission-mode", "plan", "--model", "sonnet",
             "--effort", "high", "--", "x"],
        )

    def test_claude_headless_default_allows_shell(self):
        self.assertEqual(
            make("claude").build_command("x"),
            ["claude", "-p", "--permission-mode", "bypassPermissions", "--", "x"],
        )
        provider = make("claude")
        self.assertIn("non-interactive headless", provider.headless_prompt("fix tests"))
        self.assertIn("Node 22", provider.headless_prompt("fix tests"))

    def test_grok(self):
        self.assertEqual(
            make("grok", model="m", extra_args=["-v"]).build_command("x"),
            ["grok", "-p", "x", "-v", "--model", "m"],
        )
        custom = make("grok", model="m", command=["other", "--use={model}", "{prompt}"])
        self.assertEqual(custom.build_command("x"), ["other", "--use=m", "x"])

    def test_command_does_not_expand_placeholders_in_prompt(self):
        provider = make("command", model="m", command=["a", "{model}", "{prompt}"])
        self.assertEqual(provider.build_command("say {model}"), ["a", "m", "say {model}"])

    def test_invalid_configuration(self):
        for kwargs in (
            {"type_name": "command"},
            {"type_name": "command", "command": ["agent"]},
            {"type_name": "command", "command": ["agent", "{model}", "{prompt}"]},
            {"type_name": "codex", "options": {"reasoning": "high"}},
        ):
            with self.subTest(kwargs), self.assertRaises(ValueError):
                make(**kwargs)


class EnvironmentTests(unittest.TestCase):
    KEYS = {"claude": "ANTHROPIC_API_KEY", "codex": "OPENAI_API_KEY"}

    def test_api_keys_stripped_unless_disabled(self):
        for name, key in self.KEYS.items():
            with self.subTest(name), mock.patch.dict(os.environ, {key: "dummy"}):
                self.assertNotIn(key, make(name).build_env())
                self.assertNotIn(key, make(name, env={key: "dummy"}).build_env())
                self.assertEqual(make(name, included_only=False).build_env()[key], "dummy")

    @mock.patch.dict(os.environ, CLOUDFLARE_API_TOKEN="test", FOREMAN_NODE_TOKEN="test")
    def test_fleet_credentials_stay_out_of_cli_processes(self):
        env = make("codex", included_only=False).build_env()
        self.assertNotIn("CLOUDFLARE_API_TOKEN", env)
        self.assertNotIn("FOREMAN_NODE_TOKEN", env)

    def test_proxy_passthrough(self):
        proxies = {"HTTP_PROXY": "http://a", "https_proxy": "http://b", "NO_PROXY": "localhost"}
        with mock.patch.dict(os.environ, proxies, clear=True):
            for name in ("claude", "codex", "grok"):
                env = make(name).build_env()
                for key, value in (("HTTP_PROXY", "http://a"), ("HTTPS_PROXY", "http://b"),
                                   ("NO_PROXY", "localhost")):
                    self.assertEqual(env[key], value)
                    self.assertEqual(env[key if os.name == "nt" else key.lower()], value)

            env = make("claude", env={"http_proxy": "http://c"}).build_env()
            self.assertEqual({env[key] for key in env if key.upper() == "HTTP_PROXY"}, {"http://c"})

            env = make("claude", proxy_passthrough=False, env={"HTTPS_PROXY": "http://d"}).build_env()
            self.assertEqual(env["HTTPS_PROXY"], "http://d")
            self.assertNotIn("HTTP_PROXY", env)


class FleetProviderTests(unittest.TestCase):
    reply = {"choices": [{"message": {"content": "[]"}}]}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = temp.name

    def test_fixed_endpoints(self):
        for name in ("workers_ai", "model_server"):
            for option in ("api_key_env", "base_url", "headers"):
                with self.subTest(name=name, option=option), self.assertRaises(ValueError):
                    make(name, options={option: "custom"})

    @mock.patch("urllib.request.urlopen")
    def test_speed_hint_and_openai_service_tier(self, send):
        for host in ("api.openai.com", "api.x.ai", "localhost"):
            for mode in ("standard", "fast", "speed"):
                with self.subTest(host=host, mode=mode):
                    options = {"base_url": f"https://{host}/v1", "speed_mode": mode}
                    provider = make("openai_compatible", model="demo", options=options)
                    send.return_value = io.BytesIO(json.dumps(self.reply).encode())
                    self.assertTrue(provider.run_task("plan", "plan", self.root).ok)
                    request = send.call_args.args[0]
                    self.assertEqual(request.get_header("X-blasto-speed-mode"), mode if mode != "standard" else None)
                    data = json.loads(request.data)
                    if host == "api.openai.com" and mode != "standard":
                        self.assertEqual(data["service_tier"], "priority")
                    else:
                        self.assertNotIn("service_tier", data)
                    self.assertNotIn("speed_mode", data)

    @mock.patch.dict(os.environ, clear=True)
    @mock.patch("urllib.request.urlopen")
    def test_workers_ai(self, send):
        provider = make("workers_ai", model="@cf/custom")
        self.assertEqual(provider.config.cost, "paid")
        self.assertFalse(provider.check_available())
        os.environ.update(CLOUDFLARE_ACCOUNT_ID="account", CLOUDFLARE_API_TOKEN="test-value")
        Path(self.root, ".dev.vars").write_text("CLOUDFLARE_API_TOKEN=test-value")
        self.assertTrue(provider.check_available())
        send.return_value = io.BytesIO(json.dumps(self.reply).encode())
        self.assertTrue(provider.run_task("plan", "design", self.root).ok)
        request = send.call_args.args[0]
        self.assertEqual(request.full_url,
                         "https://api.cloudflare.com/client/v4/accounts/account/ai/v1/chat/completions")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-value")
        self.assertEqual(json.loads(request.data)["model"], "@cf/custom")
        self.assertNotIn(b"test-value", request.data)
        echoed = {"choices": [{"message": {"content": "[]", "reasoning": "test-value"}}]}
        send.return_value = io.BytesIO(json.dumps(echoed).encode())
        events = []
        result = provider.run_task("plan", "design", self.root, event_sink=lambda *e: events.append(e))
        self.assertFalse(result.ok)
        self.assertNotIn("test-value", repr((result, events)))

        provider.api = mock.Mock(return_value=self.reply)
        self.assertTrue(provider.run_task("plan", "design", self.root).ok)
        provider.api.assert_called_once_with("nodes/workers-ai", json.loads(request.data), timeout=120)
        self.assertEqual(send.call_count, 2)

    @mock.patch("urllib.request.urlopen")
    def test_permanent_model_failures_preserve_last_error(self, send):
        provider = make("model_server", model="demo", options={"timeout": 600})

        def server(name):
            return {"reservation_id": name, "server": {"node_id": name, "endpoint_url": "http://" + name}}

        provider.api = mock.Mock(side_effect=[server("a"), {}, server("b"), {}, {"server": None}])
        send.side_effect = [HTTPError("http://server", code, "", {}, io.BytesIO()) for code in (400, 422)]
        result = provider.run_task("plan", "design", self.root, timeout=500)
        self.assertEqual(provider.api.call_args_list[0].args[1]["timeout"], 500)
        self.assertFalse(result.rate_limited)
        self.assertIn("422", result.error)

    @mock.patch("urllib.request.urlopen")
    def test_model_server_release_and_retry(self, send):
        provider = make("model_server", model="demo")
        self.assertEqual(provider.config.cost, "free")
        self.assertFalse(provider.check_available())
        first = {"reservation_id": "one", "server": {"node_id": "a", "endpoint_url": "http://a"}}
        second = {"reservation_id": "two", "server": {"node_id": "b", "endpoint_url": "http://b/v1/"}}
        provider.api = mock.Mock(side_effect=[first, {}, second, TimeoutError()])
        send.side_effect = [io.BytesIO(b"{}"), io.BytesIO(json.dumps(self.reply).encode())]
        self.assertTrue(provider.run_task("plan", "design", self.root).ok)
        self.assertEqual(provider.api.call_args_list, [
            mock.call("nodes/model-route", {"model": "demo", "timeout": 120, "exclude": []}),
            mock.call("nodes/model-release", {"reservation_id": "one", "failed": True}),
            mock.call("nodes/model-route", {"model": "demo", "timeout": 120, "exclude": ["a"]}),
            mock.call("nodes/model-release", {"reservation_id": "two", "failed": False}),
        ])
        for host, call in zip("ab", send.call_args_list, strict=True):
            request = call.args[0]
            self.assertEqual(request.full_url, f"http://{host}/v1/chat/completions")
            self.assertIsNone(request.get_header("Authorization"))
        provider.api = mock.Mock(return_value={"server": None})
        self.assertTrue(provider.run("edit", self.root).rate_limited)


class RegistryTests(unittest.TestCase):
    class Custom(CodingProvider):
        def build_command(self, prompt):
            return ["custom", prompt]

    def test_register(self):
        registry = ProviderRegistry()
        registry.register("custom", self.Custom)
        self.assertIsInstance(registry.create(ProviderConfig("custom")), self.Custom)
        with self.assertRaises(ValueError):
            registry.register("bad", dict)

    def test_dynamic_loading(self):
        module = types.ModuleType("fake_agents")
        module.Custom = self.Custom
        with mock.patch.dict(sys.modules, fake_agents=module):
            provider = make("fake_agents:Custom", options={"anything": 1})
            self.assertEqual(provider.build_command("x"), ["custom", "x"])
            with self.assertRaises(ValueError):
                make("fake_agents:Missing")

    def test_unknown_types(self):
        for name in ("nope", "missing_module_xyz:Cls", "collections:OrderedDict"):
            with self.subTest(name), self.assertRaises(ValueError):
                make(name)


class RunTests(unittest.TestCase):
    def test_classification(self):
        quota = ["insufficient_quota", "Quota exceeded", "Claude AI usage limit reached",
                 "You've hit your weekly limit", "Credit balance is too low"]
        rate = ["rate limit reached", "Rate-limited", "429 Too Many Requests", "HTTP/1.1 429", "API Error: 429"]
        for text in quota:
            self.assertEqual(classify_failure("", text), (True, False), text)
        for text in rate:
            self.assertEqual(classify_failure(text, ""), (False, True), text)
        self.assertEqual(classify_failure("", "syntax error on line 429"), (False, False))
        self.assertEqual(classify_failure("rate limit" + " " * 5000, "boom"), (False, False))

    def test_success_is_never_classified(self):
        result = script("print('added rate limit handling')").run("x", ".")
        self.assertTrue(result.ok)
        self.assertEqual(result.outcome, "ok")
        self.assertIn("rate limit", result.stdout)

    def test_failures(self):
        result = script("import sys; sys.exit('quota exceeded')").run("x", ".")
        self.assertEqual((result.outcome, result.exit_code), ("quota_exceeded", 1))
        result = script("import sys; sys.exit('too many requests')").run("x", ".")
        self.assertEqual(result.outcome, "rate_limited")
        result = script("import sys; sys.exit('boom')").run("x", ".")
        self.assertEqual(result.outcome, "error")
        self.assertIn("boom", result.error)

    def test_auth_failures_are_plain_language(self):
        expired = '{"type":"result","is_error":true,"result":"Failed to authenticate: OAuth session expired and could not be refreshed"}'
        result = script(f"import sys; sys.stdout.write({expired!r}); sys.exit(1)").run("x", ".")
        self.assertEqual(result.error, t("cli_session_expired"))
        self.assertNotIn("{", result.error)
        self.assertNotIn("OAuth session expired", result.error)
        missing = script("import sys; sys.exit('Not logged in. Set CODEX_API_KEY')").run("x", ".")
        self.assertEqual(missing.error, t("cli_not_signed_in"))
        self.assertEqual(
            user_facing_cli_error("", "login_expired", 1),
            t("cli_session_expired"),
        )

    def test_cli_failures_use_the_job_owners_language(self):
        for code, key in (
            ("import sys; sys.exit('OAuth session expired')", "cli_session_expired"),
            ("import sys; sys.exit('Not logged in')", "cli_not_signed_in"),
            ("import sys; sys.exit('Login expired. Please run /login')", "cli_not_signed_in"),
            ("print('{\"failed\":1}'); raise SystemExit(1)", "cli_run_failed"),
        ):
            for language in ("es", "en", None):
                with self.subTest(key=key, language=language):
                    secrets = TaskSecrets({})
                    secrets.language = language
                    result = script(code).with_secrets(secrets).run("x", ".")
                    self.assertEqual(result.error, t(key, language))

    def test_cli_json_failures_stay_out_of_chat(self):
        blob = '{"ok":0,"failed":0,"usage":{"input":12,"output":3}}'
        result = script(f"import sys; sys.stdout.write({blob!r}); sys.exit(1)").run("x", ".")
        self.assertEqual(result.error, t("cli_run_failed"))
        self.assertNotIn("{", result.error)
        self.assertNotIn("failed\":0", result.error)
        self.assertNotIn("exit code", result.error)
        self.assertIn(blob, result.stdout)

    def test_timeout_kills_child_processes(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp, "marker")
            child = f"import time; time.sleep(1.5); open({str(marker)!r}, 'w')"
            code = f"import subprocess, sys; subprocess.run([sys.executable, '-c', {child!r}])"
            result = script(code).run("x", tmp, timeout=0.5)
            self.assertIn("timed out", result.error)
            time.sleep(1.5)
            self.assertFalse(marker.exists())

    def test_cancel(self):
        cancel = threading.Event()
        cancel.set()
        result = script("import time; time.sleep(30)").run("x", ".", cancel=cancel)
        self.assertEqual(result.error, "cancelled")
        self.assertLess(result.duration_s, 10)

    def test_missing_executable(self):
        provider = make("command", command=["no-such-agent-xyz", "{prompt}"])
        self.assertFalse(provider.check_available())
        self.assertIn("could not start", provider.run("x", ".").error)
        self.assertTrue(script("").check_available())


if __name__ == "__main__":
    unittest.main()
