import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from test_runner import EXAMPLES, QUOTA, RepoTestCase, agent
from test_ui import serve

from blasto_node import ProviderConfig, ProviderRegistry, Task, load_config
from blasto_node.fleet import validate
from blasto_node.i18n import render
from blasto_node.ui import HTML


class ChatTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.requests = []
        self.status = 200
        self.retry = None
        self.reply = json.dumps({"files": {"src/new.txt": "hello"}})
        case = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.requests.append((self.path, self.headers, body))
                self.send_response(case.status)
                if case.retry:
                    self.send_header("Retry-After", case.retry)
                self.end_headers()
                msg = dict(content=case.reply, reasoning_content="reasoning")
                self.wfile.write(json.dumps(dict(choices=[dict(message=msg)])).encode())

            def log_message(self, *args):
                pass

        self.url = serve(self, ThreadingHTTPServer(("127.0.0.1", 0), Handler))

    def provider(self, name, **options):
        return ProviderRegistry().create(ProviderConfig(
            name, model="demo:free", options=dict(base_url=self.url, **options)))

    def test_openrouter(self):
        events = []
        provider = self.provider("openrouter", headers={"X-Title": "Test"})
        with patch.dict(os.environ, OPENROUTER_API_KEY="test-value"):
            result = provider.run("edit", self.repo, event_sink=lambda *args: events.append(args))
        self.assertTrue(result.ok)
        path, headers, body = self.requests[0]
        self.assertEqual(path, "/chat/completions")
        self.assertEqual(headers["Authorization"], "Bearer test-value")
        self.assertEqual(headers["X-Title"], "Test")
        self.assertTrue(headers["HTTP-Referer"])
        self.assertEqual(body["model"], "demo:free")
        self.assertIn("tracked.txt", body["messages"][-1]["content"])
        self.assertNotIn("test-value", repr((body, result, events)))
        self.assertEqual([e[0] for e in events], ["status", "thinking", "file_edit", "result"])
        self.assertEqual((self.repo / "src/new.txt").read_text(), "hello")

    def test_ollama_research(self):
        self.reply = "findings"
        result = self.provider("ollama").run_task("research", "inspect", self.repo)
        self.assertTrue(result.ok)
        self.assertEqual(self.requests[0][0], "/v1/chat/completions")
        self.assertNotIn("Authorization", self.requests[0][1])
        self.assertEqual((self.repo / "report.md").read_text(), self.reply)

    def test_code_chats_get_a_reply_instead_of_file_edits(self):
        runner = self.runner({"ollama": dict(model="demo", options=dict(base_url=self.url))}, default_providers=["ollama"])
        edits, self.reply = self.reply, "It is 3:00 PM."
        [record] = runner.run([Task("chat", "What time is it?", bot_id="helper", work_type="chat")], execute=True)
        self.assertEqual(("review", self.reply), (record.status, Path(record.report_path).read_text()), record.error)
        self.assertIsNone(record.patch_path)
        self.assertNotIn("JSON", self.requests[-1][2]["messages"][0]["content"])
        # Other bot work in a checkout still edits files. Its JSON is not a reply.
        self.reply = edits
        [record] = runner.run([Task("edit", "Add a file", bot_id="helper")], execute=True)
        self.assertIn("src/new.txt", Path(record.patch_path).read_text())
        self.assertIsNone(record.report_path)

    def test_generic_and_credentials(self):
        provider = self.provider("openai_compatible", api_key_env="TEST_CHAT_ENV")
        with patch.dict(os.environ, TEST_CHAT_ENV=""):
            self.assertFalse(provider.check_available())
            self.assertFalse(provider.run("edit", self.repo).ok)
        with patch.dict(os.environ, TEST_CHAT_ENV="offline-test"):
            self.assertTrue(provider.run("edit", self.repo).ok)
            self.assertEqual(self.requests[0][1]["Authorization"], "Bearer offline-test")
            self.reply = "offline-test"
            result = provider.run_task("research", "inspect", self.repo)
            self.assertFalse(result.ok)
            self.assertNotIn(self.reply, repr(result))

    def test_unsafe_paths(self):
        (self.repo / "link").symlink_to(self.tmp)
        for name in ("../escape", str(self.tmp / "escape"), "link/escape", ".git/config"):
            self.reply = json.dumps({"files": {"first": "x", name: "unsafe"}})
            self.assertFalse(self.provider("ollama").run("edit", self.repo).ok)
            self.assertFalse((self.tmp / "escape").exists())
            self.assertFalse((self.repo / "first").exists())

    def test_errors(self):
        for code in (401, 402, 403, 500, 503):
            self.status = code
            result = self.provider("ollama").run("edit", self.repo)
            self.assertEqual(result.outcome, "quota_exceeded" if code < 500 else "rate_limited")
        self.status = 400
        for self.reply in ("quota", "insufficient credits"):
            self.assertTrue(self.provider("ollama").run("edit", self.repo).quota_exceeded)

    def test_retry_after_and_fallback(self):
        self.status, self.retry = 429, "42"
        runner = self.runner({"a": agent(QUOTA), "ollama": dict(model="demo", options=dict(base_url=self.url)),
                              "b": agent("pass")}, default_providers=["a"], default_fallback=["ollama", "b"])
        [record] = runner.run([Task("edit", "change")], execute=True)
        self.assertEqual([a["outcome"] for a in record.attempts], ["quota_exceeded", "rate_limited", "ok"])
        self.assertAlmostEqual(runner.router.metrics()["ollama"]["cooldown_remaining_s"], 42, delta=2)
        self.assertEqual(runner.router.acquire(Task("next", "edit")), "b")


class FallbackTests(RepoTestCase):
    def test_gemini(self):
        config = ProviderConfig("gemini_cli", model="flash")
        provider = ProviderRegistry().create(config)
        self.assertEqual(provider.build_command("go"), ["gemini", "-p", "go", "-m", "flash", "--yolo"])
        with patch.dict(os.environ, GOOGLE_API_KEY="unused", GEMINI_API_KEY="unused"):
            for key in provider.api_key_vars:
                self.assertNotIn(key, provider.build_env())
        for error in ("RESOURCE_EXHAUSTED", "quota", "429"):
            config.command = [sys.executable, "-c", f"import sys; print('start'); sys.exit('{error}')"]
            events = []
            result = provider.run("go", self.repo, event_sink=lambda *args: events.append(args))
            self.assertEqual(result.outcome, "rate_limited" if error == "429" else "quota_exceeded")
            self.assertEqual({e[0] for e in events}, {"stdout", "stderr"})

    def test_paid_last_and_priority(self):
        providers = {"paid": dict(type="openrouter", model="billable", priority=-1),
                     "b": agent("pass", priority=2), "a": agent("pass", fallback_order=["free"]),
                     "free": dict(type="openrouter", model="demo:free")}
        task = Task("T", "edit")
        for enabled in (False, True):
            router = self.runner(providers, default_providers=["paid", "b", "a"],
                                 allow_paid_fallback=enabled).router
            order = ["a", "b", "free"] + (["paid"] if enabled else [])
            self.assertEqual(router.preview(task), order)
            for i, name in enumerate(order):
                self.assertEqual(router.acquire(task, order[:i]), name)
                router.release(name)
            self.assertIsNone(router.acquire(task, order))

    def test_paid_execution_requires_opt_in(self):
        providers = {"paid": agent("pass", cost="paid"), "missing": dict(type="codex", command=["missing-cli-test"])}
        for enabled in (False, True):
            runner = self.runner(providers, allow_paid_fallback=enabled)
            [record] = runner.run([Task(str(enabled), "edit")], execute=True)
            names = [a["provider"] for a in record.attempts]
            self.assertEqual(names, ["missing", "paid"] if enabled else ["missing"])
        providers["paid"]["included_only"] = True
        router = self.runner(providers, allow_paid_fallback=True).router
        self.assertEqual(router.preview(Task("T", "edit")), ["missing"])

    def test_paid_only(self):
        task = Task("T", "edit")
        runner = self.runner({"paid": dict(type="openrouter", model="demo")})
        self.assertIsNone(runner.router.reserve(task))
        self.assertIsNone(runner.run([task])[0].provider)
        self.assertEqual(runner.run([task], execute=True)[0].attempts, [])

    def test_presets_and_global_settings(self):
        path = EXAMPLES / "fallback-free-providers.json"
        self.assertEqual(load_config(path).providers["openrouter"].cost, "free")
        data = json.loads(path.read_text())
        data["providers"]["openrouter"]["options"] = {"api_key_env": "OPENROUTER_API_KEY"}
        validate(data)
        for html in (HTML, render((EXAMPLES.parent / "cloudflare/src/ui.ts").read_text())):
            for label in ("Codex CLI", "Claude Code CLI", "Gemini CLI", "OpenRouter Free",
                          "OpenRouter Paid", "Ollama Local", "OpenAI-Compatible", "Allow paid fallback"):
                self.assertIn(label, html)
