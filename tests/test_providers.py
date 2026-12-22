import os
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

from agent_foreman.models import ProviderConfig
from agent_foreman.providers import CodingProvider, ProviderRegistry
from agent_foreman.providers.base import classify_failure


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
            ["codex", "exec", "--sandbox", "workspace-write", "--model", "m",
             "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="fast"',
             "--json", "--", "-do it"],
        )

    def test_codex_omits_unset_options(self):
        self.assertEqual(
            make("codex").build_command("x"),
            ["codex", "exec", "--sandbox", "workspace-write", "--", "x"],
        )

    def test_claude(self):
        provider = make("claude", model="sonnet", options={"effort": "high", "permission_mode": "plan"})
        self.assertEqual(
            provider.build_command("x"),
            ["claude", "-p", "--permission-mode", "plan", "--model", "sonnet",
             "--effort", "high", "--", "x"],
        )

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

    def test_proxy_passthrough(self):
        proxies = {"HTTP_PROXY": "http://a", "https_proxy": "http://b", "NO_PROXY": "localhost"}
        with mock.patch.dict(os.environ, proxies, clear=True):
            for name in ("claude", "codex", "grok"):
                env = make(name).build_env()
                for key, value in (("HTTP_PROXY", "http://a"), ("HTTPS_PROXY", "http://b"),
                                   ("NO_PROXY", "localhost")):
                    self.assertEqual(env[key], value)
                    self.assertEqual(env[key.lower()], value)

            env = make("claude", env={"http_proxy": "http://c"}).build_env()
            self.assertEqual((env["HTTP_PROXY"], env["http_proxy"]), ("http://c", "http://c"))

            env = make("claude", proxy_passthrough=False, env={"HTTPS_PROXY": "http://d"}).build_env()
            self.assertEqual(env["HTTPS_PROXY"], "http://d")
            self.assertNotIn("HTTP_PROXY", env)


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
