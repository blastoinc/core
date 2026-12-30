"""Chats start at once, even on workers that are busy with coding."""

import json
import os
import threading
from argparse import Namespace
from unittest.mock import patch

import test_smart_routing
from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.fleet import Worker
from blasto_node.models import QueueConfig, Task
from blasto_node.router import TaskRouter
from blasto_node.ui import server

CODE = [{"id": i, "prompt": i} for i in "abcd"]


def chat(id="hello"):
    return {"id": id, "prompt": id, "kind": "research", "work_type": "chat"}


class InteractiveFleetTests(RepoTestCase):
    api, register = test_smart_routing.SmartFleetTests.api, test_smart_routing.SmartFleetTests.register

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        self.api("config", {"providers": {"claude": {}, "codex": {}}}, method="PUT")

    def claim(self, token, node="n"):
        task = self.api(f"nodes/{node}/claim", {}, token)["task"]
        return task and task["id"]

    def test_workers_may_fill_every_slot_with_one_provider_unless_it_has_a_limit(self):
        token = self.register()

        def limits(query):
            providers = self.api("config" + query, token=token)["config"]["providers"]
            return {name: spec["max_concurrency"] for name, spec in providers.items()}

        self.assertEqual(set(limits("?speed_modes=1").values()), {4})
        self.assertEqual(set(limits("").values()), {4})
        config = self.api("config")["config"]
        self.assertNotIn("max_concurrency", config["providers"]["claude"])  # the saved settings stay as they are
        config["max_jobs"] = 6
        config["providers"]["codex"]["max_concurrency"] = 2
        self.api("config", config, method="PUT")
        self.assertNotIn("codex", self.api("config", token=token)["unlimited_providers"])
        self.assertIn("claude", self.api("config", token=token)["unlimited_providers"])
        saved = limits("?speed_modes=1")
        self.assertEqual((saved["codex"], saved["claude"]), (2, 6))

    def test_coding_leaves_the_last_slot_of_a_worker_to_chats(self):
        token = self.register(max_concurrency=4)
        self.api("tasks/submit", {"tasks": CODE})
        self.assertEqual([self.claim(token) for _ in range(4)], ["a", "b", "c", None])
        self.api("tasks/submit", chat())
        self.assertEqual([self.claim(token), self.claim(token)], ["hello", None])
        self.assertEqual(self.claim(self.register("other", max_concurrency=4), "other"), "d")

    def test_a_chat_starts_before_coding_that_waited_longer(self):
        token = self.register(max_concurrency=2)
        self.api("tasks/submit", {"tasks": CODE[:2]})
        self.api("tasks/submit", chat())
        self.assertEqual([self.claim(token) for _ in range(3)], ["hello", "a", None])

    def test_a_small_worker_still_fills_every_slot_with_coding(self):
        token = self.register(max_concurrency=2)
        self.api("tasks/submit", {"tasks": CODE[:2]})
        self.assertEqual([self.claim(token), self.claim(token)], ["a", "b"])

    def test_bots_start_while_a_coding_job_runs(self):
        config = self.api("config?speed_modes=1", token=self.register())["config"]
        only = {"providers": {"claude": config["providers"]["claude"]}}
        router, stop = TaskRouter(QueueConfig.from_dict(only)), threading.Event()
        self.assertEqual(router.acquire(Task(id="code", prompt="x")), "claude")
        timer = threading.Timer(5, stop.set)
        timer.start()
        self.addCleanup(timer.cancel)
        self.assertEqual([router.acquire(Task(id=i, prompt="x"), (), stop) for i in ("one", "two")], ["claude"] * 2)


    def test_a_worker_with_more_slots_than_core_fills_them_unless_a_limit_is_set(self):
        local = self.tmp / "machine.json"
        for core, unlimited, own, expected in (
            ({"max_concurrency": 4}, ["claude"], {}, 8),  # what Core sends when the provider has no limit
            ({}, None, {}, 8),  # an older Core sends nothing
            ({"max_concurrency": 4}, [], {}, 4),  # someone saved this limit
            ({"max_concurrency": 4}, ["claude"], {"max_concurrency": 3}, 3),
        ):
            with self.subTest(core=core, unlimited=unlimited, own=own):
                local.write_text(json.dumps({"repo": str(self.repo), "max_jobs": 8, "providers": {"claude": own}}))
                worker = Worker(Namespace(control_plane="https://example.org", node_id="n", token="t", labels="",
                                          local_config=str(local), auto_pr=False, execute=True, poll_interval=1))
                doc = {"config": {"max_jobs": 4, "providers": {"claude": core}}, "config_version": 1}
                if unlimited is not None:
                    doc["unlimited_providers"] = unlimited
                with patch.object(worker, "api", return_value=doc), \
                        patch("blasto_node.providers.base.CodingProvider.check_available", return_value=True):
                    worker.reload()
                self.addCleanup(worker.pool.shutdown)
                self.assertEqual(worker.runner.config.providers["claude"].max_concurrency, expected)
