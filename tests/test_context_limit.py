"""The context ceiling and attachment passthrough, alone and through job submission."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node.context_limit import (
    MAX_ATTACHMENT_CHARS, MAX_ATTACHMENTS, bound_attachments, context_window, enforce, estimate_tokens,
    reply_budget,
)
from blasto_node.fleet import Fleet, validate
from blasto_node.i18n import CATALOGS
from blasto_node.models import ProviderConfig
from blasto_node.providers import ProviderRegistry
from blasto_node.trust import Reject


class LimitTests(unittest.TestCase):
    def test_windows(self):
        for model, kind, expected in (
            ("claude-opus-5-6", "openai_compatible", 200_000), ("sonnet", "claude", 200_000),
            ("default", "claude", 200_000), ("anthropic/claude-sonnet-5.6", "openrouter", 200_000),
            ("gemini-2.5-pro", "gemini_cli", 200_000), ("gemini-2.0-flash", "", 200_000),
            ("gpt-6.3-astra", "codex", 200_000), ("gemini-4-fable", "gemini_cli", 200_000),
            ("gpt-4.1", "", 200_000), ("gpt-5-mini", "codex", 200_000), ("openai/o3", "openrouter", 200_000),
            ("o4-mini", "", 200_000), ("grok-4.3", "grok", 128_000), ("qwen3", "ollama", 32_000),
            ("custom", "model_server", 32_000), ("@cf/zai-org/glm-5.3", "workers_ai", 32_000),
            ("phi-4", "", 32_000), ("unknown", "", 128_000), (None, "", 128_000),
        ):
            with self.subTest(model=model, kind=kind):
                self.assertEqual(context_window(model, kind), expected)
        self.assertEqual(context_window("qwen3", "ollama", {"context_window": 64_000}), 64_000)
        self.assertEqual(context_window("qwen3", "ollama", {"max_context_tokens": 50_000}), 50_000)

    def test_reply_budget(self):
        for window, expected in ((200_000, 16_384), (128_000, 16_384), (32_000, 6_400), (10_000, 4_096), (4_000, 2_000)):
            self.assertEqual(reply_budget(window), expected)

    def test_estimate(self):
        for text, expected in (("", 0), ("a", 1), ("a" * 40, 11), ("é" * 10, 11), ("😀" * 5, 11)):
            self.assertEqual(estimate_tokens(text), expected)

    def test_enforce(self):
        options = {"context_window": 10_000}  # 5,904 tokens for the prompt
        enforce("a" * 21_469, options=options)
        with self.assertRaises(Reject) as caught:
            enforce("a" * 21_470, "m", options=options)
        self.assertEqual(caught.exception.details, dict(
            model="m", estimated_tokens=5_905, max_input_tokens=5_904, context_window=10_000, reply_budget=4_096))

    def test_attachment_bounds(self):
        def bound(files):
            item = {"attachments": files}
            bound_attachments(item)
            return item

        for files in (None, []):
            self.assertEqual(bound(files), {})
        for files in ("x", {}, ["x"], [None]):
            with self.assertRaises(ValueError):
                bound(files)
        many = bound([{"id": str(i)} for i in range(MAX_ATTACHMENTS + 2)])
        self.assertEqual((len(many["attachments"]), many["attachments_omitted"]), (MAX_ATTACHMENTS, 2))
        self.assertEqual(bound([{"text": "x" * MAX_ATTACHMENT_CHARS}, {"id": "a"}]),
                         {"attachments": [{"id": "a"}], "attachments_omitted": 1})
        self.assertEqual(bound([{"id": "a", "image_data_url": "data:image/png;base64,AA=="}]),
                         {"attachments": [{"id": "a"}]})
        for path in ("/api/attachments/a", "files/notes..md"):
            self.assertEqual(bound([{"download_path": path}]), {"attachments": [{"download_path": path}]})
        for path in ("../a", "/a/../b", "/a/..", "..\\a", "//host/a", "https://host/a", None, 1):
            self.assertEqual(bound([{"download_path": path}]), {"attachments": [], "attachments_omitted": 1})

    def test_provider_option(self):
        for options in ({"context_window": 9_000}, {"max_context_tokens": 9_000}):
            validate({"providers": {"codex": {"options": options}}})
            ProviderRegistry().create(ProviderConfig("codex", options=options))
        for options in ({"context_window": 0}, {"context_window": "9"}, {"max_context_tokens": True},
                        {"max_context_tokens": "secret"}):
            with self.assertRaises(ValueError):
                validate({"providers": {"codex": {"options": options}}})


class SubmitTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="installation-test"))
        self.fleet = Fleet(Path(self.enterContext(tempfile.TemporaryDirectory())))
        self.api("config", {"providers": {
            "codex": {}, "small": {"type": "openai_compatible", "model": "m", "cost": "free",
                                   "options": {"base_url": "http://localhost:1/v1", "context_window": 10_000}},
        }}, "PUT")

    def api(self, path, data=None, method=None, status=200, token="installation-test"):
        result = self.fleet.handle(method or ("GET" if data is None else "POST"), "/api/" + path,
                                   data or {}, "Bearer " + token, "")
        code, body, _ = result if isinstance(result, tuple) else (200, result, "")
        self.assertEqual(code, status, (path, body))
        return body

    def test_ceiling(self):
        self.api("tasks/submit", {"id": "fits", "prompt": "a" * 21_469, "provider": "small"})
        long = "a" * 21_470
        body = self.api("tasks/submit", {"id": "long", "prompt": long, "provider": "small"}, status=413)
        self.assertEqual(body, dict(
            ok=False, api_version="v1", code="CONTEXT_LIMIT_EXCEEDED",
            error=CATALOGS["en"]["trust_CONTEXT_LIMIT_EXCEEDED"], model="m", estimated_tokens=5_905,
            max_input_tokens=5_904, context_window=10_000, reply_budget=4_096))
        # One long task leaves the whole batch out.
        self.api("tasks/submit", {"provider": "small", "tasks": [
            {"id": "short", "prompt": "x"}, {"id": "long", "prompt": long}]}, status=413)
        self.api("tasks/submit", {"id": "other", "prompt": long, "provider": "codex"})
        self.assertEqual({j["task_id"] for j in self.api("state")["jobs"]}, {"fits", "other"})
        self.api("preferences", {"preferred_language": "es"})
        self.assertEqual(self.api("tasks/submit", {"prompt": long, "provider": "small"}, status=413)["error"],
                         CATALOGS["es"]["trust_CONTEXT_LIMIT_EXCEEDED"])

    def test_attachments(self):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": "one", "providers": ["codex"]}, token=token)
        files = [{"id": "a", "name": "notes.md", "outline": ["Plan"], "download_path": "/api/attachments/a"}]
        self.api("tasks/submit", {"id": "one", "prompt": "Read it", "attachments": files, "provider": "codex"})
        self.assertEqual(self.api("jobs/one")["attachments"], files)
        self.assertNotIn("attachments", self.api("state")["jobs"][0])
        self.assertEqual(self.api("nodes/one/claim", {}, token=token)["task"]["attachments"], files)
        self.api("tasks/submit", {"attachments": files, "tasks": [
            {"id": "own", "prompt": "x", "attachments": [{"id": "b"}]}, {"id": "shared", "prompt": "x"}]})
        self.assertEqual(self.api("jobs/own")["attachments"], [{"id": "b"}])
        self.assertEqual(self.api("jobs/shared")["attachments"], files)

    def test_plain_job_is_unchanged(self):
        result = self.api("tasks/submit", {"id": "plain", "prompt": "Fix tests"})
        self.assertEqual(result["task_ids"], ["plain"])
        self.assertFalse({"attachments", "attachments_omitted"} & self.api("jobs/plain").keys())


if __name__ == "__main__":
    unittest.main()
