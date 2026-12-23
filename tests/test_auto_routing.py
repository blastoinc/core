import json
import os
import re
import threading
import unittest
from argparse import Namespace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import test_fleet
from test_runner import EDIT, ERROR, RepoTestCase, agent
from test_ui import serve

from agent_foreman import presets
from agent_foreman.auto import classify, tier_models
from agent_foreman.fleet import Worker, task_from, validate
from agent_foreman.models import ProviderConfig, ProviderResult, QueueConfig, Task
from agent_foreman.providers import OpenAICompatibleProvider, ProviderRegistry
from agent_foreman.router import TaskRouter
from agent_foreman.ui import HTML, server

AUTO = {"auto_model_selection": True}
HARD = Task("T", "x", difficulty="high")


def router(providers, quota=None, **kwargs):
    kwargs.setdefault("router", AUTO)
    result = TaskRouter(QueueConfig.from_dict({"providers": providers, **kwargs}))
    result.quota = {n: {"quota_remaining_pct": pct} for n, pct in (quota or {}).items()}
    return result


class DifficultyTests(unittest.TestCase):
    def test_heuristic(self):
        cases = {
            "low": ["Fix typo in the README", "Reformat utils.py", "Fix typo in security docs",
                    "Document the migration guide", "Bump the version"],
            "medium": ["Add a GET /users endpoint", "Fix the bug in pagination", "Write tests for the parser",
                       "Add an endpoint with docs", "Do the thing"],
            "high": ["Redesign the architecture of the sync layer", "Fix race condition; add a comment",
                     "Refactor the entire codebase to async", "Audit security of the login flow",
                     "Rename the client across all modules and migrate multiple services",
                     "Write docs. " + "word " * 500],
        }
        for expected, prompts in cases.items():
            for prompt in prompts:
                with self.subTest(prompt=prompt[:60]):
                    self.assertEqual(classify(Task("T", prompt)), expected)

    def test_explicit_kind_and_validation(self):
        self.assertEqual(classify(Task("T", "Fix typo", difficulty="high")), "high")
        self.assertEqual(classify(Task("T", "Fix typo", kind="plan")), "high")
        self.assertEqual(classify(Task("T", "Compare docs", kind="research")), "medium")
        with self.assertRaises(ValueError):
            Task("T", "x", difficulty="extreme")


class SelectionTests(unittest.TestCase):
    PAIR = {"claude": {"max_concurrency": 4}, "codex": {"max_concurrency": 4}}

    def test_models_follow_difficulty_without_mutating_config(self):
        r = router({"claude": {"model": "sonnet"}, "codex": {}})
        for difficulty, claude, codex in (("low", "haiku", "gpt-6-luna"), ("high", "opus", "gpt-6.2-sol")):
            task = Task("T", "x", difficulty=difficulty)
            self.assertEqual(r.route(task, "claude").config.model, claude)
            route = r.route(task, "codex")
            self.assertEqual((route.config.model, route.config.options), (codex, {"reasoning_effort": difficulty}))
        self.assertEqual(r.config.providers["claude"].model, "sonnet")
        self.assertEqual(r.config.providers["codex"].options, {})

    def test_overrides_and_unknown_models(self):
        r = router({
            "claude": {"options": {"tier_models": {"medium": "m", "high": "h"}, "effort": "max"}},
            "mine": {"type": "openai_compatible", "model": "own", "cost": "free",
                     "options": {"base_url": "http://localhost:1/v1"}},
        })
        self.assertEqual(r.route(HARD, "claude").config.model, "h")
        self.assertEqual(r.route(HARD, "claude").config.options["effort"], "max")
        self.assertEqual(r.route(Task("T", "x", difficulty="low"), "claude").config.model, "m")
        self.assertEqual(r.route(HARD, "mine").config.model, "own")
        # A free model is never swapped for a paid one.
        free = ProviderConfig("openrouter", model="a:free")
        self.assertEqual((free.cost, tier_models(free)), ("free", {}))
        mixed = ProviderConfig("openrouter", model="a:free", options={"tier_models": {"high": "b"}})
        self.assertEqual(mixed.cost, "paid")

    def test_capability_beats_quota(self):
        providers = {"ollama": {"model": "small"}, "claude": {}}
        self.assertEqual(router(providers).preview(HARD), ["claude", "ollama"])

    def test_quota_switches_family(self):
        self.assertEqual(router(self.PAIR, {"claude": 78, "codex": 30}).preview(HARD), ["claude", "codex"])
        self.assertEqual(router(self.PAIR, {"claude": 20, "codex": 90}).preview(HARD), ["codex", "claude"])

    def test_reserve(self):
        # Even a busier or unknown family wins over one at its reserve, which stays the last resort.
        r = router(self.PAIR, {"claude": 10})
        self.assertEqual([r.acquire(HARD) for _ in range(3)], ["codex"] * 3)
        self.assertEqual(r.acquire(HARD, exclude=["codex"]), "claude")
        r = router(self.PAIR, {"claude": 10, "codex": 5}, router={**AUTO, "quota_reserve_pct": 5})
        self.assertEqual(r.preview(HARD)[0], "claude")

    def test_reset_urgency(self):
        now = datetime.now(timezone.utc)
        r = router(self.PAIR, {"claude": 30, "codex": 50})
        self.assertEqual(r.preview(HARD)[0], "codex")
        r.quota["claude"]["quota_reset_at"] = (now + timedelta(hours=1)).isoformat()
        self.assertEqual(r.preview(HARD)[0], "claude")
        # After the reset an old reading says nothing, even one below the reserve.
        r.quota["claude"] = {"quota_remaining_pct": 0, "quota_reset_at": (now - timedelta(hours=1)).isoformat()}
        self.assertIn("quota unknown", r.route(HARD, "claude").reason)

    def test_malformed_quota_is_neutral(self):
        for bad in ("50", None, True, float("nan")):
            r = router(self.PAIR, {"claude": bad})
            self.assertIn("quota unknown", r.route(HARD, "claude").reason)
        r.quota = {"claude": "broken"}
        self.assertEqual(len(r.preview(HARD)), 2)

    def test_load(self):
        r = router(self.PAIR)
        self.assertEqual({r.acquire(HARD), r.acquire(HARD)}, {"claude", "codex"})
        r = router({"claude": {}, "codex": {}}, {"claude": 90, "codex": 40})
        self.assertEqual([r.reserve(HARD), r.reserve(HARD), r.reserve(HARD)], ["claude", "codex", None])

    def test_cooldown_and_spending_limits(self):
        providers = {"claude": {}, "codex": {}, "openai": presets.provider_config(presets._BY_ID["openai"])}
        r = router(providers, {"codex": 20})
        self.assertNotIn("openai", r.preview(HARD))
        r.report("claude", ProviderResult(False, quota_exceeded=True))
        self.assertEqual(r.reserve(HARD), "codex")
        r = router(providers, {"codex": 20}, allow_paid_fallback=True)
        self.assertEqual(r.preview(HARD), ["claude", "codex", "openai"])
        self.assertEqual(r.reserve(HARD), "claude")

    MIXED = {"type": "openrouter", "cost": "free", "model": "base:free",
             "options": {"tier_models": {"low": "small:free", "high": "billable"}}}

    def test_paid_tier_model_needs_paid_fallback(self):
        easy = Task("E", "x", difficulty="low")
        for pick in ({}, {"provider": "or"}):
            hard = Task("T", "x", difficulty="high", **pick)
            with self.subTest(pick=pick):
                r = router({"or": self.MIXED})
                self.assertEqual((r.preview(hard), r.acquire(hard), r.reserve(hard)), ([], None, None))
                self.assertFalse(r.permits("or", hard))
                self.assertEqual((r.preview(easy), r.acquire(easy)), (["or"], "or"))
                r = router({"or": self.MIXED}, allow_paid_fallback=True)
                self.assertEqual((r.preview(hard), r.acquire(hard)), (["or"], "or"))
                config = r.route(hard, "or").config
                self.assertEqual((config.model, config.cost), ("billable", "paid"))
        self.assertEqual(r.config.providers["or"].cost, "free")
        # Manual routing keeps the configured model and cost.
        self.assertEqual(router({"or": self.MIXED}, router={}).preview(HARD), ["or"])

    def test_paid_tier_model_ranks_as_paid(self):
        providers = {"or": self.MIXED, "local": {"type": "ollama", "model": "m"}}
        self.assertEqual(router(providers).preview(HARD), ["local"])
        r = router(providers, allow_paid_fallback=True)
        self.assertEqual(r.preview(HARD), ["local", "or"])
        self.assertEqual(r.preview(Task("T", "x", difficulty="low"))[0], "or")

    def test_routes_and_pins_still_limit_choice(self):
        r = router(self.PAIR, {"claude": 90, "codex": 20}, routes=[{"stream": "S", "providers": ["codex"]}])
        self.assertEqual(r.preview(Task("T", "x", stream="S")), ["codex"])
        self.assertEqual(r.acquire(Task("T", "x", difficulty="high", provider="codex")), "codex")

    def test_task_pick_wins(self):
        providers = {"claude": {"fallback_order": ["codex"], "options": {"tier_models": {"high": "tier"}}},
                     "codex": {}, "grok": {}}
        r = router(providers, {"claude": 5, "codex": 90})
        seen = []
        r._gate = lambda spec, task: seen.append(spec.model) or True
        task = Task("T", "x", difficulty="high", provider="claude", model="mine")
        # The picked provider goes first even at its reserve; only its own fallbacks may follow.
        self.assertEqual(r.preview(task), ["claude", "codex"])
        self.assertEqual(r.acquire(task), "claude")
        self.assertEqual(seen, ["mine"])
        route = r.route(task, "claude")
        self.assertEqual(route.config, r.config.resolve("claude", task))
        self.assertTrue(route.reason.startswith("picked: high difficulty -> claude/mine "))
        # The picked model is for that provider only; without one the tier model applies.
        self.assertEqual(r.route(task, "codex").config.model, "gpt-6.2-sol")
        self.assertEqual(r.route(Task("T", "x", difficulty="high", provider="claude"), "claude").config.model, "tier")

    def test_gate_sees_selected_model(self):
        seen = []
        r = router({"claude": {}})
        r._gate = lambda spec, task: seen.append(spec.model) or True
        r.acquire(HARD)
        self.assertEqual(seen, ["opus"])

    def test_disabled_keeps_manual_routing(self):
        task = Task("T", "Redesign the architecture", difficulty="high")
        for setting in ({}, {"auto_model_selection": False}):
            r = router({"a": {}, "b": {}, "c": {}}, {"a": 0, "b": 90}, router=setting,
                       default_providers=["a", "b"], default_fallback=["c"])
            names = []
            for _ in range(4):
                names.append(r.acquire(task))
                r.release(names[-1])
            self.assertEqual(names, ["a", "b", "a", "b"])
            self.assertEqual(r.preview(task), ["a", "b", "c"])
            self.assertIsNone(r.route(task, "a"))


class RunTests(RepoTestCase):
    def tiered(self, code, **tiers):
        spec = agent(code, model="base", options={"tier_models": tiers})
        spec["command"].append("{model}")
        return spec

    def test_model_is_applied_and_recorded(self):
        code = "import sys; open('out', 'w').write(sys.argv[2])"
        runner = self.runner({"a": self.tiered(code, low="small", high="big")}, router=AUTO)
        tasks = [Task("L", "Fix typo"), Task("H", "Redesign the architecture")]
        self.assertEqual([r.model for r in runner.run(tasks)], ["small", "big"])
        records = runner.run(tasks, execute=True)
        for record, difficulty, model in zip(records, ("low", "high"), ("small", "big")):
            self.assertIn("+" + model, Path(record.patch_path).read_text())
            self.assertEqual((record.model, record.difficulty), (model, difficulty))
            self.assertEqual(record.routing_reason,
                             f"auto: {difficulty} difficulty -> a/{model} (quota unknown, 1/1 slots)")
            self.assertEqual(record.attempts[0]["routing_reason"], record.routing_reason)
            self.assertEqual(record.attempts[0]["model"], model)
            self.assertEqual(runner.state.load(record.task_id).routing_reason, record.routing_reason)
        self.assertEqual(runner.providers["a"].config.model, "base")

    def test_picked_model_is_not_replaced(self):
        code = "import sys; open('out', 'w').write(sys.argv[2])"
        runner = self.runner({"a": self.tiered(code, high="big"), "b": self.tiered(code, high="big")}, router=AUTO)
        task = Task("T", "x", difficulty="high", provider="b", model="mine")
        for execute in (False, True):
            [record] = runner.run([task], execute=execute)
            self.assertEqual((record.provider, record.model, record.pick), ("b", "mine", "b/mine"))
        self.assertIn("+mine", Path(record.patch_path).read_text())

    def test_concurrent_jobs_get_their_own_model(self):
        # Both agents wait for each other, so the models are in use at the same time.
        code = ("import pathlib, sys, time\n"
                f"d = pathlib.Path({str(self.tmp)!r}); (d / sys.argv[2]).touch(); end = time.time() + 20\n"
                "while not ((d / 'small').exists() and (d / 'big').exists()):\n"
                "    assert time.time() < end; time.sleep(0.01)\n"
                "open('out', 'w').write(sys.argv[2])")
        runner = self.runner({"a": self.tiered(code, low="small", high="big") | {"max_concurrency": 2}},
                             router=AUTO, max_jobs=2)
        records = runner.run([Task("L", "x", difficulty="low"), Task("H", "x", difficulty="high")], execute=True)
        self.assertEqual([r.status for r in records], ["review"] * 2)
        for record, model in zip(records, ("small", "big")):
            self.assertIn("+" + model, Path(record.patch_path).read_text())

    def test_failover_records_each_reason(self):
        runner = self.runner({"a": agent(ERROR), "b": agent(EDIT)}, router=AUTO)
        runner.router.quota = {"a": {"quota_remaining_pct": 90}, "b": {"quota_remaining_pct": 40}}
        [record] = runner.run([Task("T", "x")], execute=True)
        self.assertEqual([a["provider"] for a in record.attempts], ["a", "b"])
        self.assertIn("40% quota remaining", record.routing_reason)
        self.assertIn("90% quota remaining", record.attempts[0]["routing_reason"])

    def test_reserved_slot_cannot_run_a_paid_model(self):
        # The slot is reserved for a free tier, then the task turns out to need the paid one.
        for allowed in (False, True):
            runner = self.runner({"or": SelectionTests.MIXED}, router=AUTO, allow_paid_fallback=allowed)
            task = Task("T", "x", difficulty="low")
            name = runner.router.reserve(task)
            self.assertEqual(name, "or")
            task.difficulty = "high"
            with self.subTest(allowed=allowed), \
                    patch.object(OpenAICompatibleProvider, "run_task", return_value=ProviderResult(ok=True)) as run:
                record = runner.run_task(task, runner.resolve_ref(), threading.Event(), name)
            self.assertEqual((run.called, record.status), (allowed, "review" if allowed else "waiting"))
            self.assertEqual(runner.router.states["or"].active, 0)

    def test_disabled_records_nothing_new(self):
        [record] = self.runner({"a": agent(EDIT, model="m")}).run([Task("T", "x")], execute=True)
        self.assertEqual((record.model, record.difficulty, record.routing_reason), ("m", None, None))
        self.assertNotIn("routing_reason", record.attempts[0])


class ConfigTests(unittest.TestCase):
    def test_router_settings(self):
        base = {"providers": {"codex": {}}}
        validate({**base, "router": {**AUTO, "quota_reserve_pct": 12.5}})
        self.assertFalse(QueueConfig.from_dict(base).router.auto_model_selection)
        for bad in ({"auto_model_selection": 1}, {"quota_reserve_pct": 101}, {"quota_reserve_pct": True},
                    {"other": 1}, []):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate({**base, "router": bad})

    def test_tier_models(self):
        validate({"providers": {"claude": {"options": {"tier_models": {"high": "opus"}}}}})
        for bad in ({"huge": "x"}, {"low": ""}, {"low": 1}, ["x"], None):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate({"providers": {"claude": {"options": {"tier_models": bad}}}})


class PresetTests(unittest.TestCase):
    def test_catalog(self):
        labels = {c: {p["label"] for p in presets.PRESETS if p["category"] == c} for c in presets.CATEGORIES}
        self.assertEqual(labels, {
            "subscription_cli": {"Claude Code CLI", "Codex CLI", "Gemini CLI", "Aider", "OpenCode"},
            "cloud_api": {"Anthropic API", "OpenAI API", "xAI Grok API", "Google Gemini API",
                          "Cloudflare Workers AI", "OpenRouter Free", "OpenRouter Paid", "DeepSeek API", "Groq",
                          "Fireworks AI", "Together AI", "Mistral (Codestral / Devstral)", "Amazon Bedrock",
                          "Azure OpenAI"},
            "self_hosted": {"Ollama Local", "vLLM", "llama.cpp", "LM Studio", "Generic OpenAI-Compatible Server"},
        })
        self.assertEqual(len(presets._BY_ID), len(presets.PRESETS))
        for p in presets.PRESETS:
            self.assertEqual(tuple(p["models"]), presets.TIERS)
            self.assertIn(p["auth"], ("subscription_cli", "api_key", "cloudflare_ai", "local_server"))

    def test_no_secrets(self):
        for p in presets.PRESETS:
            if p["api_key_env"]:
                self.assertRegex(p["api_key_env"], r"^[A-Z][A-Z0-9_]+$")
        self.assertIsNone(re.search(r"sk-|gsk_|AIza|xai-[a-z0-9]{8}|AKIA|Bearer |ghp_", presets.ui_json()))

    def test_configs_are_valid(self):
        for p in presets.PRESETS:
            with self.subTest(preset=p["id"]):
                cfg = {"providers": {p["id"]: presets.provider_config(p)}, "allow_paid_fallback": True}
                queue = QueueConfig.from_dict({**cfg, "router": AUTO})
                spec = queue.providers[p["id"]]
                self.assertEqual(spec.cost, p["cost"])
                self.assertTrue(queue.permits(p["id"]))
                ProviderRegistry().create(spec)
                if p["command"]:
                    with self.assertRaises(ValueError):
                        validate(cfg)
                else:
                    validate(cfg)
                if p["category"] != "self_hosted":
                    self.assertEqual(TaskRouter(queue).route(HARD, p["id"]).config.model, p["models"]["high"])

    def test_dashboards_embed_the_catalog(self):
        ts = (Path(__file__).parents[1] / "cloudflare/src/ui.ts").read_text()
        for html in (HTML, ts):
            data = html.split("const presets=", 1)[1]
            self.assertEqual(json.JSONDecoder().raw_decode(data)[0], json.loads(presets.ui_json()))
            self.assertIn('id="autoPick"', html)


class AutoFleetTests(RepoTestCase):
    api, node = test_fleet.FleetTests.api, test_fleet.FleetTests.node
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    def test_fleet_round_trip(self):
        token = self.node("one")
        self.api("config", {"providers": {"codex": {}}, "router": AUTO}, method="PUT")
        self.rejected(400, "tasks/submit", {"spec": "x", "difficulty": "extreme"})
        self.api("tasks/submit", {"tasks": [{"id": "T", "prompt": "x", "difficulty": "high"}]})
        lease = self.api("nodes/one/claim", {}, token)
        self.assertEqual(lease["task"]["difficulty"], "high")
        self.api("nodes/one/complete", {"lease_id": lease["lease_id"], "status": "review",
                                        "routing_reason": "auto: why"}, token)
        self.assertEqual(self.api("jobs/T")["routing_reason"], "auto: why")

    def test_claim_checks_the_selected_models_cost(self):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": "one", "hostname": "h", "repo": None, "labels": [], "version": "1",
                                    "providers": ["or"], "requires_model": [], "max_concurrency": 9,
                                    "provider_metrics": {}}, token)
        config = {"providers": {"or": SelectionTests.MIXED}, "router": AUTO}
        self.api("config", config, method="PUT")
        self.api("tasks/submit", {"tasks": [
            {"id": "pool", "prompt": "x", "difficulty": "high"},
            {"id": "pin", "prompt": "x", "difficulty": "high", "provider": "or"},
            {"id": "easy", "prompt": "x", "difficulty": "low"},
        ]})
        claim = lambda: (self.api("nodes/one/claim", {}, token)["task"] or {}).get("id")
        self.assertEqual([claim(), claim()], ["easy", None])
        self.api("config", {**config, "allow_paid_fallback": True}, method="PUT")
        self.assertEqual({claim(), claim()}, {"pool", "pin"})

    def test_local_command_preset_is_not_routable(self):
        preset = presets._BY_ID["aider"]
        with self.assertRaises(ValueError):
            validate({"providers": {"aider": presets.provider_config(preset)}})
        self.rejected(400, "tasks/submit", {"prompt": "x", "provider": "aider"})

    def test_worker_supplies_quota(self):
        local = self.tmp / "machine.json"
        local.write_text(json.dumps({"repo": str(self.repo),
                                     "provider_metrics": {"claude": {"quota_remaining_pct": 5}}}))
        worker = Worker(Namespace(control_plane="https://example.org", node_id="n", token="t", labels="",
                                  local_config=str(local), auto_pr=False, execute=True, poll_interval=1))
        doc = {"config": {"providers": {"claude": {}, "codex": {}}, "router": AUTO}, "config_version": 1}
        with patch.object(worker, "api", return_value=doc), \
                patch("agent_foreman.providers.base.CodingProvider.check_available", return_value=True):
            worker.reload()
        self.addCleanup(worker.pool.shutdown)
        self.assertEqual(worker.runner.router.acquire(HARD, cancel=threading.Event()), "codex")

    def http_worker(self, auto, options):
        """Return a worker whose only provider is an HTTP API with a key but no base model."""
        spec = {"type": "openai_compatible", "cost": "free",
                "options": {"base_url": "https://llm.example/v1", "api_key_env": "LLM_API_KEY", **options}}
        self.api("config", {"providers": {"api": spec}, "router": {"auto_model_selection": auto}}, method="PUT")
        token = self.api("nodes/tokens", {})["token"]
        self.nodes = getattr(self, "nodes", 0) + 1  # a node ID belongs to the token that registered it
        local = self.tmp / "machine.json"
        local.write_text(json.dumps({"repo": str(self.repo)}))
        worker = Worker(Namespace(control_plane="https://example.org", node_id=f"n{self.nodes}", token=token, labels="",
                                  local_config=str(local), auto_pr=False, execute=True, poll_interval=1))
        worker.api = lambda path, data=None: self.api(path, data, token)
        with patch.dict(os.environ, LLM_API_KEY="k"):
            worker.reload()
        self.addCleanup(worker.pool.shutdown)
        return worker

    def run_claimed(self, worker):
        """Claim and run one job. Return its id, result and the models that were called."""
        lease = worker.api(worker.prefix + "claim", {})
        models = []

        def run(provider, *args, **kwargs):
            models.append(provider.config.model)
            return ProviderResult(ok=True)

        with patch.object(OpenAICompatibleProvider, "run_task", run):
            worker.licensed_until = float("inf")  # Direct execution skips the Core heartbeat.
            result = worker.execute(lease["task"], worker.runner, threading.Event())
        worker.api(worker.prefix + "complete", {**result, "lease_id": lease["lease_id"]})
        return lease["task"]["id"], result, models

    def test_auto_supplies_the_model_for_a_provider_without_one(self):
        known = {"base_url": "https://api.openai.com/v1"}
        for options, expected in (
            ({"tier_models": {"low": "small", "high": "big"}}, "big"),
            ({"tier_models": {"low": "small"}}, "small"),  # one tier serves every difficulty
            (known, tier_models(ProviderConfig("openai_compatible", options=known))["high"]),
        ):
            for pick in ({}, {"provider": "api"}):
                with self.subTest(options=options, pick=pick):
                    worker = self.http_worker(True, options)
                    self.api("tasks/submit", {"prompt": "x", "difficulty": "high", **pick})
                    _, result, models = self.run_claimed(worker)
                    self.assertEqual((models, result["model"]), ([expected], expected))

    def test_provider_without_any_model_needs_a_pick(self):
        tiers = {"tier_models": {"low": "small", "high": "big"}}
        for auto, options in ((False, tiers), (True, {})):
            with self.subTest(auto=auto):
                worker = self.http_worker(auto, options)
                ids = [self.api("tasks/submit", {"prompt": "x", **pick})["task_ids"][0]
                       for pick in ({}, {"provider": "api"}, {"provider": "api", "model": "own"})]
                task_id, _, models = self.run_claimed(worker)
                self.assertEqual((task_id, models), (ids[2], ["own"]))
                self.assertIsNone(worker.api(worker.prefix + "claim", {})["task"])
                # Even if such a job reached the worker, it would not run.
                for task_id in ids[:2]:
                    self.assertIsNone(worker.runner.router.acquire(task_from(self.api("jobs/" + task_id))))


if __name__ == "__main__":
    unittest.main()
