import json
import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

import test_fleet
from test_auto_routing import AUTO, router
from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node import presets
from blasto_node.auto import classify, classify_work, detect_work, tier_models
from blasto_node.models import WORK_TYPES, ProviderConfig, Task
from blasto_node.ui import server

ROUTING = Path(__file__).parents[1] / "cloudflare/src/routing.ts"
PAIR = {"claude": {}, "codex": {}}


class WorkTypeTests(unittest.TestCase):
    def test_heuristic(self):
        for prompt, expected in {
            "Restyle the login button in CSS": "ui_ux",
            "Make the settings page responsive": "ui_ux",
            "Add a GET /users endpoint with a database query": "backend_code",
            "Write tests for the parser": "backend_code",
            "Fix typo in the README": "quick_edit",
            "Review the authentication module": "review_analysis",
            "How does the scheduler work?": "chat",
            "Start a voice conversation with me": "voice",
            "Do the thing": None,
        }.items():
            with self.subTest(prompt=prompt):
                self.assertEqual(detect_work(Task("T", prompt)), expected)
        self.assertEqual(detect_work(Task("T", "Compare queues", kind="research")), "review_analysis")
        self.assertEqual(classify_work(Task("T", "Do the thing")), "backend_code")

    def test_explicit_type_wins(self):
        for work in WORK_TYPES:
            self.assertEqual(detect_work(Task("T", "Restyle the button", work_type=work)), work)
        self.assertEqual(classify(Task("T", "Do the thing", work_type="chat")), "low")
        self.assertEqual(classify(Task("T", "Do the thing", work_type="chat", difficulty="high")), "high")
        with self.assertRaises(ValueError):
            Task("T", "x", work_type="other")

    def test_strengths(self):
        for work, order in (("ui_ux", ["claude", "codex"]), ("review_analysis", ["claude", "codex"]),
                            ("backend_code", ["codex", "claude"])):
            for providers in (PAIR, dict(reversed(PAIR.items()))):
                with self.subTest(work=work, first=next(iter(providers))):
                    self.assertEqual(router(providers).preview(Task("T", "x", work_type=work)), order)
        # Without evidence of the work type nobody is favored.
        self.assertEqual(router(PAIR).preview(Task("T", "Do the thing")), ["claude", "codex"])

    def test_quota_cost_and_picks_still_win(self):
        ui = Task("T", "x", work_type="ui_ux")
        self.assertEqual(router(PAIR, {"claude": 10}).preview(ui)[0], "codex")
        api = presets.provider_config(presets._BY_ID["anthropic"])
        self.assertEqual(router({"codex": {}, "anthropic": api}).preview(ui), ["codex"])
        self.assertEqual(router(PAIR).preview(Task("T", "x", work_type="ui_ux", provider="codex")), ["codex"])

    def test_voice_uses_the_configured_model(self):
        xai = {"type": "openai_compatible", "model": "grok-4.3", "cost": "free",
               "options": {"base_url": "https://api.x.ai/v1"}}
        r = router({"codex": {}, "xai": xai}, voice_models={"default_model": "grok-voice"})
        task = Task("T", "x", work_type="voice")
        self.assertEqual(r.preview(task)[0], "xai")
        self.assertEqual(r.resolve("xai", task), {
            "speed_mode": "standard",
            "provider": "xai", "model": "grok-voice-fast-1.0", "family": "Grok", "speed": "fast", "work_type": "voice"})


class ResolvedTests(RepoTestCase):
    def test_every_route_resolves(self):
        task = Task("T", "Do the thing")
        for spec, config, model, family, speed in (
            ("claude", {"model": "opus"}, "opus", "Claude", "deep"),
            ("claude", {}, "default", "Claude", "standard"),
            ("codex", {"options": {"reasoning_effort": "low"}}, "default", "Codex / OpenAI", "fast"),
            ("ollama", {"model": "qwen3-coder:30b"}, "qwen3-coder:30b", "Local", "standard"),
        ):
            with self.subTest(provider=spec, config=config):
                self.assertEqual(router({spec: config}, router={}).resolve(spec, task), {
                    "speed_mode": "standard",
                    "provider": spec, "model": model, "family": family, "speed": speed, "work_type": "backend_code"})
        quick = Task("T", "Fix typo in the README")
        self.assertEqual(router(PAIR).resolve("claude", quick), {
            "speed_mode": "standard",
            "provider": "claude", "model": "haiku", "family": "Claude", "speed": "fast", "work_type": "quick_edit"})

    def test_run_records_the_route(self):
        runner = self.runner({"a": agent(EDIT, model="m")})
        [planned] = runner.run([Task("T", "x", speed_mode="speed")])
        [record] = runner.run([Task("T", "x", speed_mode="speed")], execute=True)
        self.assertEqual(record.resolved, planned.resolved)
        self.assertEqual(record.resolved["speed_mode"], "speed")
        self.assertEqual((record.resolved["provider"], record.resolved["model"]), ("a", "m"))
        self.assertEqual({k: record.attempts[0][k] for k in ("family", "speed", "speed_mode")},
                         {k: record.resolved[k] for k in ("family", "speed", "speed_mode")})
        self.assertEqual(runner.state.load("T").resolved, record.resolved)

    def test_typescript_has_the_same_tiers(self):
        source = ROUTING.read_text()
        tiers = json.loads(re.search(r"defaultTiers: Record<string, string\[\]> = (\{.*?\n\})", source, re.S)[1])
        for key, models in tiers.items():
            if "." in key:
                spec = ProviderConfig("api", type="openai_compatible", model="m",
                                      options={"base_url": f"https://{key}/v1"})
            else:
                spec = ProviderConfig(key, model="m" if key == "openrouter" else None)
            with self.subTest(key=key):
                self.assertEqual(models, list(tier_models(spec).values()))
        self.assertEqual({k for k in tiers if "." in k}, set(presets._BY_HOST))


class FleetTests(RepoTestCase):
    api, node, rejected = (getattr(test_fleet.FleetTests, n) for n in ("api", "node", "rejected"))

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    def test_submission_shows_the_route(self):
        self.api("config", {"providers": PAIR, "router": AUTO}, method="PUT")
        result = self.api("tasks/submit", {"id": "ui", "spec": "Restyle the login button"})
        route = {"provider": "claude", "model": "sonnet", "family": "Claude", "speed": "standard",
                 "speed_mode": "standard", "work_type": "ui_ux"}
        self.assertEqual(result, {"task_ids": ["ui"], "routes": [{"task_id": "ui", **route}]})
        self.assertEqual(self.api("jobs/ui")["resolved"], route)
        self.assertEqual(self.api("state")["jobs"][0]["resolved"], route)
        [route] = self.api("tasks/submit", {"tasks": [
            {"prompt": "Do the thing", "work_type": "backend_code"}]})["routes"]
        self.assertEqual((route["provider"], route["family"]), ("codex", "Codex / OpenAI"))
        self.rejected(400, "tasks/submit", {"spec": "x", "work_type": "other"})

    def test_result_replaces_the_prediction(self):
        token = self.node("one")
        self.api("tasks/submit", {"id": "T", "spec": "x", "work_type": "chat"})
        lease = self.api("nodes/one/claim", {}, token)
        self.assertEqual(lease["task"]["work_type"], "chat")
        ran = {"provider": "codex", "model": "m", "family": "Codex / OpenAI", "speed": "fast", "work_type": "chat"}
        self.api("nodes/one/complete", {"lease_id": lease["lease_id"], "status": "review", "provider": "codex",
                                        "model": "m", "resolved": {**ran, "extra": "dropped"}}, token)
        self.assertEqual(self.api("jobs/T")["resolved"], ran)

    def test_older_worker_result(self):
        token = self.node("one")
        self.api("tasks/submit", {"id": "T", "spec": "x"})
        lease = self.api("nodes/one/claim", {}, token)
        self.api("nodes/one/complete", {"lease_id": lease["lease_id"], "status": "review", "provider": "codex",
                                        "model": "gpt-6-luna"}, token)
        route = self.api("jobs/T")["resolved"]
        self.assertEqual((route["model"], route["speed"]), ("gpt-6-luna", "fast"))


if __name__ == "__main__":
    unittest.main()
