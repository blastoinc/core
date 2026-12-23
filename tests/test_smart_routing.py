import json
import os
import threading
import unittest
from argparse import Namespace
from unittest.mock import patch
from urllib.request import Request, urlopen

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman.auto import infer_provider, model_catalog
from agent_foreman.fleet import Worker, smart_routing, task_from
from agent_foreman.models import QueueConfig, Task
from agent_foreman.router import TaskRouter
from agent_foreman.ui import server

PROVIDERS = {"claude": {"model": "own"}, "codex": {}}
MIXED = {"type": "openrouter", "model": "base:free",
         "options": {"tier_models": {"low": "small:free", "high": "billable"}}}


def config(auto=None, **extra):
    router = {} if auto is None else {"router": {"auto_model_selection": auto}}
    return QueueConfig.from_dict({"providers": PROVIDERS, **router, **extra})


class TaskRoutingTests(unittest.TestCase):
    def test_a_tasks_own_setting_wins(self):
        for saved, own, model in ((None, None, "own"), (None, True, "opus"), (False, True, "opus"),
                                  (True, None, "opus"), (True, False, "own")):
            with self.subTest(saved=saved, own=own):
                router = TaskRouter(config(saved))
                task = Task("t", "x", difficulty="high", provider="claude", auto_model_selection=own)
                self.assertEqual(router.resolve("claude", task)["model"], model)
                self.assertEqual(router.route(task, "claude") is None, model == "own")
                self.assertEqual(router.acquire(task, cancel=threading.Event()), "claude")
        with self.assertRaises(ValueError):
            Task("t", "x", auto_model_selection=1)

    def test_when_a_submission_turns_it_on(self):
        for raw, data, surface, expected in (
            ({}, {}, "", None),
            ({}, {"difficulty": "high"}, "", None),
            ({}, {"difficulty": "high"}, "web", None),
            ({}, {"bot_id": "b"}, "", None),
            ({}, {}, "bots", True),
            ({}, {}, " Bots ", True),
            ({}, {"surface": "bots"}, "", True),
            ({}, {"bot_id": "b", "difficulty": "auto"}, "", True),
            ({"difficulty": "low"}, {"bot_id": "b"}, "", True),
            ({"provider": "claude"}, {}, "bots", None),
            ({}, {"model": "opus"}, "bots", None),
            ({}, {"auto_model_selection": False}, "bots", False),
            ({}, {"smart_routing": True}, "", True),
            ({"smart_routing": False}, {"auto_model_selection": True}, "", False),
        ):
            with self.subTest(raw=raw, data=data, surface=surface):
                self.assertIs(smart_routing(raw, data, surface), expected)

    def test_model_only_inference(self):
        self.assertEqual(infer_provider(config(), "opus"), "claude")
        self.assertEqual(infer_provider(config(), "own"), "claude")
        self.assertIsNone(infer_provider(config(), "unknown"))
        shared = {"providers": {"claude": {}, "second": {"type": "claude"}}}
        self.assertIsNone(infer_provider(QueueConfig.from_dict(shared), "opus"))
        for paid in (False, True):
            routes = QueueConfig.from_dict({"providers": {"or": MIXED | {"cost": "free"}}, "allow_paid_fallback": paid})
            self.assertEqual(infer_provider(routes, "billable"), "or" if paid else None)
            self.assertEqual(infer_provider(routes, "small:free"), "or")

    def test_catalog(self):
        claude, codex = model_catalog(config(), {"codex"})
        self.assertEqual((claude["connected"], codex["connected"], claude["default_model"]), (False, True, "own"))
        self.assertEqual({m["model"]: m["tiers"] for m in claude["models"]},
                         {"own": [], "haiku": ["low"], "sonnet": ["medium"], "opus": ["high"]})
        self.assertEqual({m["model"]: m["tiers"] for m in codex["models"]},
                         {"gpt-6-luna": ["low"], "gpt-6.2-sol": ["medium", "high"]})
        self.assertEqual(claude["models"][1], {
            "model": "haiku", "tiers": ["low"], "family": "Claude", "speed": "fast", "allowed": True})
        [routes] = model_catalog(QueueConfig.from_dict({"providers": {"or": MIXED}}), set())
        self.assertEqual({m["model"]: m["allowed"] for m in routes["models"]},
                         {"base:free": True, "small:free": True, "billable": False})


class SmartFleetTests(RepoTestCase):
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        self.api("config", {"providers": PROVIDERS}, method="PUT")

    def api(self, path, data=None, token="offline-test", method=None, **headers):
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token,
                   **{k.replace("_", "-"): v for k, v in headers.items()}}
        body = None if data is None else json.dumps(data).encode()
        with urlopen(Request(self.url + "/api/" + path, body, headers, method=method), timeout=5) as result:
            return json.load(result)

    def register(self, name="n", **fields):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": name, "providers": ["claude"], **fields}, token)
        return token

    def test_bots_turn_routes_without_the_saved_setting(self):
        result = self.api("tasks/submit", {"id": "t", "prompt": "x", "difficulty": "high"}, X_Blasto_Surface="bots")
        self.assertEqual(result["routes"][0]["model"], "opus")
        self.assertIs(self.api("jobs/t")["auto_model_selection"], True)
        self.assertNotIn("router", self.api("config")["config"])

    def test_older_payloads_are_unchanged(self):
        result = self.api("tasks/submit", {"id": "t", "prompt": "x", "difficulty": "high"})
        self.assertEqual((result["routes"][0]["provider"], result["routes"][0]["model"]), ("claude", "own"))
        self.assertIsNone(self.api("jobs/t")["auto_model_selection"])
        self.rejected(400, "tasks/submit", {"prompt": "x", "model": "alone"})

    def test_top_level_defaults_and_picks(self):
        tasks = [{"id": "a", "prompt": "x"}, {"id": "b", "prompt": "x", "difficulty": "low", "smart_routing": False}]
        routes = self.api("tasks/submit", {"tasks": tasks, "difficulty": "high", "smart_routing": True})["routes"]
        self.assertEqual([r["model"] for r in routes], ["opus", "own"])
        self.assertEqual([self.api("jobs/" + i)["difficulty"] for i in "ab"], ["high", "low"])
        for pick in ({"model": "gpt-6-luna"}, {"provider": "codex", "model": "gpt-6-luna"}):
            [route] = self.api("tasks/submit", {"prompt": "x", **pick}, X_Blasto_Surface="bots")["routes"]
            self.assertEqual((route["provider"], route["model"]), ("codex", "gpt-6-luna"))
        for bad in ({"auto_model_selection": "yes"}, {"smart_routing": 1}, {"difficulty": "extreme"}):
            self.rejected(400, "tasks/submit", {"tasks": [{"prompt": "x"}], **bad})

    def test_catalog_shows_live_providers_per_user(self):
        def connected(**headers):
            catalog = self.api("config", **headers)["model_catalog"]
            return {p["provider"]: p["connected"] for p in catalog["providers"]}

        self.assertEqual(connected(), {"claude": False, "codex": False})
        token = self.register(provider_metrics={"codex": {"cooldown_remaining_s": 60}}, providers=["claude", "codex"])
        self.assertEqual(connected(), {"claude": True, "codex": False})
        self.assertNotIn("model_catalog", self.api("config", token=token))
        # A tenant sees its own providers, and a personal token cannot select another user.
        self.assertEqual(set(connected(X_Blasto_User_Id="alice")), {"codex", "claude", "grok"})
        self.api("users", {"id": "sam", "username": "sam", "core_role": "admin"})
        sam = self.api("users/sam/token", {})["token"]
        self.assertEqual(set(connected(token=sam, X_Blasto_User_Id="owner")), {"codex", "claude", "grok"})

    def test_catalog_requires_a_connected_credential(self):
        self.register(requires_env={"claude": "ANTHROPIC_API_KEY"})
        live = lambda: self.api("config")["model_catalog"]["providers"][0]["connected"]
        self.assertFalse(live())
        self.api("connections", {"name": "ANTHROPIC_API_KEY", "value": "private-value"})
        self.assertTrue(live())
        self.assertNotIn("private-value", json.dumps(self.api("config")))

    def test_only_workers_that_honor_it_get_a_model_from_the_task(self):
        spec = {"type": "openai_compatible", "cost": "free",
                "options": {"base_url": "https://llm.example/v1", "tier_models": {"low": "small"}}}
        self.api("config", {"providers": {"api": spec}}, method="PUT")
        self.api("tasks/submit", {"id": "t", "prompt": "x", "smart_routing": True})
        fields = {"providers": ["api"], "requires_model": ["api"]}
        old, new = self.register("old", **fields), self.register("new", **fields, task_routing=True)
        self.assertIsNone(self.api("nodes/old/claim", {}, old)["task"])
        task = task_from(self.api("nodes/new/claim", {}, new)["task"])
        self.assertIs(task.auto_model_selection, True)

    def test_a_task_that_turns_it_off_needs_a_configured_model(self):
        spec = {"type": "openai_compatible", "cost": "free",
                "options": {"base_url": "https://llm.example/v1", "tier_models": {"low": "small"}}}
        saved = {"providers": {"api": spec}, "router": {"auto_model_selection": True}}
        self.api("config", saved, method="PUT")
        token = self.register(providers=["api"], task_routing=True)
        self.api("tasks/submit", {"id": "t", "prompt": "x", "auto_model_selection": False})
        self.assertIsNone(self.api("nodes/n/claim", {}, token)["task"])
        self.api("config", {**saved, "providers": {"api": spec | {"model": "base"}}}, method="PUT")
        self.assertEqual(self.api("nodes/n/claim", {}, token)["task"]["id"], "t")

    def test_worker_advertises_support_and_receives_voice_models(self):
        self.api("voice-models", {"default_model": "grok-voice"}, method="PUT")
        token = self.api("nodes/tokens", {})["token"]
        local = self.tmp / "machine.json"
        local.write_text(json.dumps({"repo": str(self.repo)}))
        worker = Worker(Namespace(control_plane="https://example.org", node_id="n", token=token, labels="",
                                  local_config=str(local), auto_pr=False, execute=True, poll_interval=1))
        worker.api = lambda path, data=None: self.api(path, data, token)
        worker.reload()
        self.addCleanup(worker.pool.shutdown)
        self.assertEqual(worker.runner.config.voice_models["default_model"], "grok-voice")
        self.assertIs(self.api("nodes")["nodes"][0]["task_routing"], True)


if __name__ == "__main__":
    unittest.main()
