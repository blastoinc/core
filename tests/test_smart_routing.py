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

from blasto_node import SPEED_MODES, canonical_model, migrate_config, speed_mode
from blasto_node.auto import infer_provider, model_catalog
from blasto_node.fleet import Worker, smart_routing, task_from, user_config
from blasto_node.models import QueueConfig, Task, parse_tasks
from blasto_node.router import TaskRouter
from blasto_node.ui import server

PROVIDERS = {"claude": {"model": "own"}, "codex": {}}
MIXED = {"type": "openrouter", "model": "base:free",
         "options": {"tier_models": {"low": "small:free", "high": "billable"}}}


def config(auto=None, **extra):
    router = {} if auto is None else {"router": {"auto_model_selection": auto}}
    return QueueConfig.from_dict({"providers": PROVIDERS, **router, **extra})


class TaskRoutingTests(unittest.TestCase):
    def test_worker_mode_negotiation_preserves_project_query(self):
        worker = Worker(Namespace(control_plane="https://example.org?project=demo", node_id="n", token="test"))
        with patch("blasto_node.fleet.request_json") as call:
            worker.api("config?speed_modes=1")
        self.assertEqual(call.call_args.args[0], "https://example.org/api/config?speed_modes=1&project=demo")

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
        self.assertEqual(infer_provider(config(), "opus-4.6"), "claude")
        self.assertEqual(infer_provider(config(), "gpt-5.3-codex"), "codex")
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
                         {"own": [], "haiku": ["low"], "sonnet": ["medium"], "opus": ["high"],
                          "claude-haiku-5-5": [], "claude-sonnet-5-6": [], "claude-opus-5-5": [], "claude-fable-5-2": [],
                          "claude-opus-5-6": []})
        self.assertEqual({m["model"]: m["tiers"] for m in codex["models"]},
                         {"gpt-6-luna": ["low"], "gpt-6.2-sol": ["medium", "high"], "gpt-6.3-astra": []})
        self.assertEqual(claude["models"][1], {
            "speed_mode": "standard", "speed_modes": ["standard", "fast", "speed"], "online": False, "status": "offline",
            "model": "haiku", "tiers": ["low"], "family": "Claude", "speed": "fast", "allowed": True})
        [routes] = model_catalog(QueueConfig.from_dict({"providers": {"or": MIXED}}), set())
        allowed = {m["model"]: m["allowed"] for m in routes["models"]}
        self.assertTrue(allowed["base:free"] and allowed["small:free"])
        self.assertFalse(allowed["billable"] or allowed["openai/gpt-6.3-astra"])

    def test_speed_mode_preserves_work_affinity_quota_and_manual_fallbacks(self):
        self.assertEqual(SPEED_MODES, ("standard", "fast", "speed"))
        self.assertEqual(speed_mode(), "standard")
        for mode in SPEED_MODES:
            with self.subTest(mode=mode):
                r = TaskRouter(config(True))
                task = Task("t", "Implement an API endpoint", speed_mode=mode)
                self.assertEqual(r.preview(task), ["codex", "claude"])
                self.assertEqual(r.resolve("codex", task)["speed_mode"], mode)
                self.assertEqual(r.route(task, "codex").config.options["speed_mode"], mode)
                self.assertNotIn("speed_mode", r.config.providers["codex"].options)
                r.quota = {"codex": {"quota_remaining_pct": 2}}
                self.assertEqual(r.preview(task)[0], "claude")
                r = TaskRouter(config(False, providers={"codex": {"fallback_order": ["claude"]}, "claude": {}}))
                pinned = Task("t", "x", provider="codex", model="gpt-4o", speed_mode=mode)
                self.assertEqual(r.preview(pinned), ["codex", "claude"])
                self.assertEqual(r.effective("codex", pinned).model, "gpt-6.3-astra")
                self.assertIsNone(r.effective("claude", pinned).model)
                self.assertEqual(r.resolve("claude", pinned)["speed_mode"], mode)

    def test_local_speed_and_saved_config_migration(self):
        first, second = parse_tasks({"speed_mode": "fast", "tasks": [
            {"prompt": "x"}, {"prompt": "y", "speed_mode": "standard"}]})
        self.assertEqual((first.speed_mode, second.speed_mode), ("fast", "standard"))
        old = {"providers": {"codex": {"model": "gpt-4o", "options": {"tier_models": {"low": "gpt-4o-mini"}}}}}
        self.assertEqual(migrate_config(old)["providers"]["codex"]["model"], canonical_model("gpt-4o"))
        state = {"config": old, "user_configs": {"sam": old}, "config_version": 3}
        for uid in ("owner", "sam"):
            spec = user_config(state, uid)["providers"]["codex"]
            self.assertEqual((spec["model"], spec["options"]["tier_models"]["low"]), ("gpt-6.3-astra", "gpt-6-luna"))
            version = state["config_version"]
            user_config(state, uid)
            self.assertEqual(state["config_version"], version)
        self.assertEqual(old["providers"]["codex"]["model"], "gpt-4o")


class SmartFleetTests(RepoTestCase):
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))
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

    def test_offline_catalog_remains_visible_when_another_provider_connects(self):
        catalog = self.api("config")["model_catalog"]
        self.assertEqual(catalog["speed_modes"], ["standard", "fast", "speed"])
        self.assertEqual(catalog["model_aliases"]["gpt-4o-mini"], "gpt-6-luna")

        def check(claude):
            for path in ("state", "projects", "health/fleet"):
                entries = self.api(path)["providers"]
                for name, online in (("claude", claude), ("codex", False)):
                    provider = entries[name]
                    self.assertTrue(provider["models"])
                    for row in [provider, *provider["models"]]:
                        self.assertIs(row["online"], online)
                        self.assertEqual(row["status"], "online" if online else "offline")
                        self.assertEqual(row["speed_modes"], catalog["speed_modes"])

        check(False)
        local = self.api("state")["providers"]["fake"]
        self.assertEqual((local["status"], local["online"], local["active"]), ("offline", False, 0))
        self.register()
        check(True)
        self.api("nodes/n/revoke", {})
        check(False)

    def test_mode_precedence_migration_and_worker_compatibility(self):
        opts = {"speed_mode": "fast", "tier_models": {"high": "gpt-5.2"}}
        cfg = {"providers": {"codex": {"model": "gpt-4o-mini", "options": opts}}}
        saved = self.api("config", cfg, method="PUT")
        provider = saved["model_catalog"]["providers"][0]
        self.assertEqual((provider["default_model"], provider["speed_mode"]), ("gpt-6-luna", "fast"))
        self.assertEqual(self.api("tasks/submit", {"id": "a", "prompt": "hi", "model": "gpt-4o"})["routes"][0],
                         {"task_id": "a", "provider": "codex", "model": "gpt-6.3-astra", "speed": "deep",
                          "speed_mode": "fast", "work_type": "chat", "family": "Codex / OpenAI"})
        project = self.api("projects/default", {"provider": "codex", "model": "gpt-5", "speed_mode": "speed"},
                           method="PUT")
        self.assertEqual(project["model"], "gpt-6.3-astra")
        self.assertEqual(self.api("tasks/submit", {"id": "b", "prompt": "x"})["routes"][0]["speed_mode"], "speed")
        body = {"speed_mode": "fast", "tasks": [
            {"id": "c", "prompt": "x", "model": "gpt-5.3-codex"}, {"id": "d", "prompt": "x", "speed_mode": "standard"}]}
        self.assertEqual([r["speed_mode"] for r in self.api("tasks/submit", body)["routes"]], ["fast", "standard"])
        for bad in (True, "deep", "turbo"):
            self.rejected(400, "tasks/submit", {"prompt": "bad", "speed_mode": bad})
        self.rejected(400, "config", {"providers": {"codex": {"options": {"speed_mode": "turbo"}}}},
                      "offline-test", "PUT")
        token = self.register(providers=["codex"], speed_modes=True)
        self.assertNotIn("speed_mode", self.api("config", token=token)["config"]["providers"]["codex"]["options"])
        worker = self.api("config?speed_modes=1", token=token)["config"]
        self.assertEqual(worker["providers"]["codex"]["options"]["speed_mode"], "fast")
        for key, mode in (("a", "fast"), ("b", "speed"), ("c", "fast"), ("d", "standard")):
            lease = self.api("nodes/n/claim", {}, token)
            task = task_from(lease["task"])
            self.assertEqual((task.id, task.model), (key, "gpt-6.3-astra"))
            route = TaskRouter(QueueConfig.from_dict(worker)).resolve("codex", task)
            self.assertEqual(route["speed_mode"], mode)
            self.api("nodes/n/complete", {"lease_id": lease["lease_id"], "status": "review",
                                           "provider": "codex", "model": task.model, "resolved": route}, token)
            self.assertEqual(self.api("jobs/" + key)["resolved"], route)

    def test_bot_pick_migrates_under_its_scoped_lease(self):
        context = {"task_id": "chat", "bot_id": "bot"}
        grant = self.api("trust/leases", {**context, "scopes": ["jobs:submit"]})
        body = dict(context, id="chat", lease_token=grant["lease_token"], prompt="Hello",
                    model="claude-3-7-sonnet", speed_mode="speed")
        [route] = self.api("tasks/submit", body)["routes"]
        self.assertEqual((route["provider"], route["model"], route["speed_mode"]),
                         ("claude", "claude-sonnet-5-6", "speed"))
        token = self.register(speed_modes=True)
        job = self.api("nodes/n/claim", {}, token)["task"]
        self.assertEqual((job["bot_id"], job["model"], job["speed_mode"]), ("bot", route["model"], "speed"))
        self.assertNotIn(grant["lease_token"], json.dumps(job))

    def test_pinned_pick_can_lease_only_its_own_fallback_chain(self):
        cfg = {"providers": {"codex": {"fallback_order": ["claude"]}, "claude": {}, "grok": {}},
               "default_fallback": ["grok"]}
        self.api("config", cfg, method="PUT")
        self.api("tasks/submit", {"id": "t", "prompt": "Implement a service", "provider": "codex",
                                  "model": "gpt-5", "speed_mode": "fast", "smart_routing": True})
        unrelated = self.register("other", providers=["grok"], task_routing=True, speed_modes=True)
        fallback = self.register("worker", providers=["claude"], task_routing=True, speed_modes=True)
        self.assertIsNone(self.api("nodes/other/claim", {}, unrelated)["task"])
        task = task_from(self.api("nodes/worker/claim", {}, fallback)["task"])
        self.assertEqual((task.provider, task.model), ("codex", "gpt-6.3-astra"))
        router = TaskRouter(QueueConfig.from_dict(cfg))
        route = router.resolve("claude", task)
        self.assertEqual((route["model"], route["speed_mode"]), ("sonnet", "fast"))

    def test_legacy_queue_migrates_before_lease_and_keeps_historical_results(self):
        token = self.register(providers=["codex"])
        self.api("tasks/submit", {"id": "old", "prompt": "keep gpt-4o here", "provider": "codex", "model": "gpt-4o"})
        path = self.local.state.root / "fleet.json"
        state = json.loads(path.read_text())
        state["queues"]["default"]["old"]["model"] = "gpt-4o"
        path.write_text(json.dumps(state))
        self.assertEqual(self.api("jobs/old")["model"], "gpt-6.3-astra")
        lease = self.api("nodes/n/claim", {}, token)
        self.assertEqual(lease["task"]["model"], "gpt-6.3-astra")
        self.assertEqual(lease["task"]["prompt"], "keep gpt-4o here")
        self.api("nodes/n/complete", {"lease_id": lease["lease_id"], "status": "review",
                                       "provider": "codex", "model": "gpt-4o"}, token)
        completed = self.api("jobs/old")
        self.assertEqual((completed["result_model"], completed["resolved"]["model"]), ("gpt-4o", "gpt-4o"))

    def test_catalog_requires_a_connected_credential(self):
        self.register(requires_env={"claude": "ANTHROPIC_API_KEY"})
        live = lambda: self.api("config")["model_catalog"]["providers"][0]["connected"]
        self.assertFalse(live())
        self.api("connections", {"name": "ANTHROPIC_API_KEY", "value": "private-value"})
        self.assertTrue(live())
        self.assertNotIn("private-value", json.dumps(self.api("config")))

    def test_ai_models_endpoint_is_scoped_and_resolves_known_aliases(self):
        self.assertEqual(self.api("ai/models"), self.api("config")["model_catalog"])
        for model, expected in (("gpt-4o-mini", "gpt-6-luna"), ("claude-3-5-sonnet-20241022", "claude-sonnet-5-6"),
                                ("grok-2", "grok-4.7"), ("gemini-2.5-pro", "gemini-4-carbon"), ("mine", "mine")):
            with self.subTest(model=model):
                self.assertEqual(self.api("ai/models?model=" + model)["canonical_model"], expected)
        self.rejected(400, "ai/models?model=bad%20model")
        self.rejected(400, "ai/models?model=gpt-4o&provider=other")
        self.rejected(401, "ai/models", None, self.register())
        self.api("users", {"id": "reader", "username": "reader", "core_role": "viewer"})
        reader = self.api("users/reader/token", {})["token"]
        self.rejected(403, "ai/models", None, reader)
        self.api("config", {"providers": {"local": {"type": "ollama", "model": "gpt-4o"}}},
                 method="PUT", X_Blasto_User_Id="alice")
        result = self.api("ai/models?model=gpt-4o&provider=local", X_Blasto_User_Id="alice")
        self.assertEqual(result["canonical_model"], "gpt-4o")
        self.assertEqual([p["provider"] for p in result["providers"]], ["local"])
        self.rejected(400, "ai/models?model=gpt-4o&provider=local")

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
        self.assertIs(self.api("nodes")["nodes"][0]["speed_modes"], True)


if __name__ == "__main__":
    unittest.main()
